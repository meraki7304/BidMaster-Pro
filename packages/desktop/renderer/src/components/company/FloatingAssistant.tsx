import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Info,
  PanelRightClose,
  PanelRightOpen,
  Quote,
  RotateCcw,
  Send,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import {
  companyApi,
  formatCitationLocation,
  getApiErrorMessage,
  getAssistantPageContext,
  getProjectStageBadge,
  getProjectStageStarterQuestions,
  getRouteStarterQuestions,
  isProjectAssistantRoute,
  normalizeAssistantActionRoute,
  OPEN_GLOBAL_ASSISTANT_EVENT,
  OPEN_PLACEMENT_ADVISOR_EVENT,
  parseAdvisorUrlTrigger,
  parseAssistantBlocks,
  readFloatingAdvisorDocked,
  writeFloatingAdvisorDocked,
  type AssistantActionItem,
  type AssistantHistoryItem,
  type AssistantInlineToken,
  type OpenGlobalAssistantDetail,
  type ProjectAssistantCitation,
} from '../../services/companyApi';
import { buildCleanAssistantHistory } from './companyHelpers';
import { useAppStore } from '../../stores/appStore';
import { useAssistantContextStore } from '../../stores/assistantContextStore';
import { useCanHover } from '@/hooks/useCanHover';
import { useResponsive } from '../../hooks/useResponsive';
import Tooltip from '@/components/common/Tooltip';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { InputGroup, InputGroupButton, InputGroupTextarea } from '@/components/ui/input-group';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  failed?: boolean;
  actions?: AssistantActionItem[];
  suggestedQuestions?: string[];
  citations?: ProjectAssistantCitation[];
  notMentioned?: boolean;
  stageLabel?: string;
  createdAt?: string;
}

interface PendingRetryState {
  userMessageId: string;
  message: string;
  history: AssistantHistoryItem[];
  route: string;
  tab: string;
  projectId: string | null;
  activeChapterId: string;
  activeChapterTitle: string;
  liveOutlineNodes: unknown[];
  liveChapterContent: string;
}

const MAX_HISTORY_TURNS = 8;

function sanitizeActions(raw?: AssistantActionItem[] | null): AssistantActionItem[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const valid: AssistantActionItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const safeRoute = normalizeAssistantActionRoute(item.route);
    const label = String(item.label || '').trim();
    if (!safeRoute || !label || seen.has(safeRoute)) continue;
    seen.add(safeRoute);
    valid.push({ label, route: safeRoute });
  }
  return valid;
}

function sanitizeSuggestedQuestions(raw?: string[] | null): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const valid: string[] = [];
  for (const entry of raw) {
    const q = String(entry || '').trim();
    if (!q || seen.has(q)) continue;
    seen.add(q);
    valid.push(q);
    if (valid.length >= 4) break;
  }
  return valid;
}

function sanitizeCitations(raw?: ProjectAssistantCitation[] | null): ProjectAssistantCitation[] {
  if (!Array.isArray(raw)) return [];
  const valid: ProjectAssistantCitation[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const quote = String(item.quote || '').trim();
    if (!quote) continue;
    valid.push({
      section_or_doc: item.section_or_doc ? String(item.section_or_doc).trim() : undefined,
      file_name: item.file_name ? String(item.file_name).trim() : undefined,
      doc_id: item.doc_id ? String(item.doc_id).trim() : undefined,
      page: typeof item.page === 'number' && Number.isFinite(item.page) ? item.page : null,
      line_start: typeof item.line_start === 'number' && Number.isFinite(item.line_start) ? item.line_start : null,
      quote,
      verified: Boolean(item.verified),
    });
  }
  return valid;
}

function renderInlineTokens(tokens: AssistantInlineToken[], keyPrefix: string) {
  return tokens.map((token, idx) => {
    const key = `${keyPrefix}-${idx}`;
    if (token.type === 'bold') {
      return <strong key={key}>{token.value}</strong>;
    }
    if (token.type === 'code') {
      return (
        <code key={key} className="rounded-xs border bg-muted px-1.5 py-0.5 font-mono text-2xs text-foreground">
          {token.value}
        </code>
      );
    }
    return <span key={key}>{token.value}</span>;
  });
}

function AssistantMessageContent({ content }: { content: string }) {
  const blocks = useMemo(() => parseAssistantBlocks(content), [content]);

  if (blocks.length === 0) {
    return <p>{content}</p>;
  }

  return (
    <div className="flex flex-col gap-1.5">
      {blocks.map((block, blockIdx) => {
        if (block.type === 'ul') {
          return (
            <ul key={`b-${blockIdx}`} className="flex list-disc flex-col gap-1 pl-5">
              {block.items.map((tokens, itemIdx) => (
                <li key={`li-${blockIdx}-${itemIdx}`}>
                  {renderInlineTokens(tokens, `ul-${blockIdx}-${itemIdx}`)}
                </li>
              ))}
            </ul>
          );
        }
        if (block.type === 'ol') {
          return (
            <ol key={`b-${blockIdx}`} className="flex list-decimal flex-col gap-1 pl-5">
              {block.items.map((tokens, itemIdx) => (
                <li key={`li-${blockIdx}-${itemIdx}`}>
                  {renderInlineTokens(tokens, `ol-${blockIdx}-${itemIdx}`)}
                </li>
              ))}
            </ol>
          );
        }
        return (
          <p key={`b-${blockIdx}`}>
            {block.lines.map((lineTokens, lineIdx) => (
              <span key={`ln-${blockIdx}-${lineIdx}`}>
                {lineIdx > 0 && <br />}
                {renderInlineTokens(lineTokens, `p-${blockIdx}-${lineIdx}`)}
              </span>
            ))}
          </p>
        );
      })}
    </div>
  );
}

export default function FloatingAssistant() {
  const location = useLocation();
  const navigate = useNavigate();
  const { isMobile } = useResponsive();
  // 键盘快捷键提示只对有实体键盘的设备有意义；触屏设备上只给短提示，避免占位文字折行
  const canHover = useCanHover();

  const currentProjectId = useAppStore((s) => s.currentProjectId);
  const projects = useAppStore((s) => s.projects);
  const liveContext = useAssistantContextStore();

  const currentProject = useMemo(
    () => (currentProjectId ? projects.find((p) => p.id === currentProjectId) || null : null),
    [projects, currentProjectId],
  );
  const currentProjectName = currentProject?.name || '';

  const isProjectMode = Boolean(currentProjectId && isProjectAssistantRoute(location.pathname));

  const isLiveCtxMatchingProject = Boolean(
    currentProjectId && liveContext.projectId && liveContext.projectId === currentProjectId,
  );
  const effectiveStage = isLiveCtxMatchingProject ? liveContext.stage : 'other';
  const effectiveHasInterpretResult = isLiveCtxMatchingProject
    ? liveContext.hasInterpretResult
    : Boolean(currentProject?.workflow?.interpret_completed);
  const effectiveActiveChapterId = isLiveCtxMatchingProject ? liveContext.activeChapterId : '';
  const effectiveActiveChapterTitle = isLiveCtxMatchingProject ? liveContext.activeChapterTitle : '';
  const effectiveLiveOutlineNodes = isLiveCtxMatchingProject ? liveContext.liveOutlineNodes : [];
  const effectiveLiveChapterContent = isLiveCtxMatchingProject ? liveContext.liveChapterContent : '';

  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [docked, setDocked] = useState<boolean>(() => readFloatingAdvisorDocked());
  const effectiveDocked = isMobile ? true : docked;

  // 项目级跨阶段对话与系统通用帮助对话分桶保存，切换页面时不互相覆盖
  const [generalMessages, setGeneralMessages] = useState<ChatMessage[]>([]);
  const [projectMessages, setProjectMessages] = useState<ChatMessage[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [clearingHistory, setClearingHistory] = useState(false);

  const [inputValue, setInputValue] = useState('');
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [pendingRetry, setPendingRetry] = useState<PendingRetryState | null>(null);

  const messages = isProjectMode ? projectMessages : generalMessages;

  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const requestSeqRef = useRef(0);
  const historySeqRef = useRef(0);
  const loadedHistoryProjectIdRef = useRef<string>('');
  const msgCounterRef = useRef(0);
  const messagesRef = useRef<ChatMessage[]>(messages);
  messagesRef.current = messages;

  const pageContext = useMemo(
    () => getAssistantPageContext(location.pathname, location.search),
    [location.pathname, location.search],
  );

  const projectStageBadge = useMemo(
    () =>
      isProjectMode
        ? getProjectStageBadge(location.pathname, {
            stage: effectiveStage,
            tab: pageContext.tab,
            activeChapterTitle: effectiveActiveChapterTitle,
          })
        : null,
    [isProjectMode, location.pathname, effectiveStage, pageContext.tab, effectiveActiveChapterTitle],
  );

  const starterQuestions = useMemo(
    () =>
      isProjectMode
        ? getProjectStageStarterQuestions(location.pathname, {
            stage: effectiveStage,
            tab: pageContext.tab,
            activeChapterTitle: effectiveActiveChapterTitle,
          })
        : getRouteStarterQuestions(location.pathname, location.search),
    [
      isProjectMode,
      location.pathname,
      location.search,
      effectiveStage,
      pageContext.tab,
      effectiveActiveChapterTitle,
    ],
  );

  const showInterpretUnreadyNotice = Boolean(
    isProjectMode && pageContext.route === '/interpret' && !effectiveHasInterpretResult,
  );

  const nextMessageId = useCallback((prefix: string) => {
    msgCounterRef.current += 1;
    return `${prefix}-${Date.now()}-${msgCounterRef.current}`;
  }, []);

  // 切换当前项目时重置项目级问答消息与进行中请求，防止跨项目串话
  useEffect(() => {
    historySeqRef.current += 1;
    loadedHistoryProjectIdRef.current = '';
    setProjectMessages([]);
    setHistoryLoading(false);
    setClearingHistory(false);
    if (isProjectMode) {
      requestSeqRef.current += 1;
      setLoading(false);
      setErrorMsg(null);
      setPendingRetry(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentProjectId]);

  // 项目模式下打开助手或切换项目时自动拉取该项目已保存的问答历史
  useEffect(() => {
    if (!isProjectMode || !currentProjectId || !open) return;
    if (loadedHistoryProjectIdRef.current === currentProjectId) return;

    const targetProjectId = currentProjectId;
    const seq = ++historySeqRef.current;
    setHistoryLoading(true);
    companyApi.getProjectAssistantHistory(targetProjectId)
      .then((res) => {
        if (historySeqRef.current !== seq) return;
        loadedHistoryProjectIdRef.current = targetProjectId;
        const rawItems = Array.isArray(res.data?.items) ? res.data.items : [];
        const hydrated: ChatMessage[] = [];
        rawItems.forEach((turn, idx) => {
          const q = String(turn?.question || '').trim();
          const a = String(turn?.answer || '').trim();
          const turnKey = String(turn?.id || idx);
          if (q) {
            hydrated.push({
              id: `hist-u-${turnKey}`,
              role: 'user',
              content: q,
              createdAt: turn?.created_at ? String(turn.created_at) : undefined,
            });
          }
          if (a) {
            hydrated.push({
              id: `hist-a-${turnKey}`,
              role: 'assistant',
              content: a,
              citations: sanitizeCitations(turn?.citations),
              notMentioned: Boolean(turn?.not_mentioned),
              stageLabel: turn?.stage_label ? String(turn.stage_label) : undefined,
              createdAt: turn?.created_at ? String(turn.created_at) : undefined,
            });
          }
        });
        setProjectMessages((prev) => (prev.length > 0 ? prev : hydrated));
      })
      .catch(() => {
        // 静默容错，不影响直接发起提问
      })
      .finally(() => {
        if (historySeqRef.current === seq) {
          setHistoryLoading(false);
        }
      });
  }, [isProjectMode, currentProjectId, open]);

  // 监听全局事件（兼容新事件 OPEN_GLOBAL_ASSISTANT_EVENT 与旧事件 OPEN_PLACEMENT_ADVISOR_EVENT）
  useEffect(() => {
    const handleOpenEvent = (event: Event) => {
      const customEvent = event as CustomEvent<OpenGlobalAssistantDetail | undefined>;
      const prefill = String(customEvent?.detail?.prefill ?? customEvent?.detail?.query ?? '').trim();
      setMounted(true);
      setOpen(true);
      if (prefill) {
        setInputValue(prefill);
      }
    };
    window.addEventListener(OPEN_GLOBAL_ASSISTANT_EVENT, handleOpenEvent);
    window.addEventListener(OPEN_PLACEMENT_ADVISOR_EVENT, handleOpenEvent);
    return () => {
      window.removeEventListener(OPEN_GLOBAL_ASSISTANT_EVENT, handleOpenEvent);
      window.removeEventListener(OPEN_PLACEMENT_ADVISOR_EVENT, handleOpenEvent);
    };
  }, []);

  // 支持 URL 参数 ?assistant=1、?advisor=1 及兼容旧链接 /knowledge?tab=advisor
  useEffect(() => {
    const trigger = parseAdvisorUrlTrigger(location.pathname, location.search);
    if (!trigger.shouldOpen) return;
    setMounted(true);
    setOpen(true);
    if (trigger.cleanedSearch !== null) {
      navigate(
        {
          pathname: location.pathname,
          search: trigger.cleanedSearch,
          hash: location.hash,
        },
        { replace: true },
      );
    }
  }, [location.pathname, location.search, location.hash, navigate]);

  // 打开抽屉时自动聚焦输入框
  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => {
      textareaRef.current?.focus();
    }, 40);
    return () => {
      window.clearTimeout(timer);
    };
  }, [open]);

  // 输入框内容变化时平滑调整高度
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 96)}px`;
  }, [inputValue, open]);

  // 新消息或加载状态更新时自动滚到底部
  useEffect(() => {
    if (!open) return;
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages, loading, errorMsg, open]);

  const executeChatRequest = useCallback(
    async (payload: PendingRetryState) => {
      const seq = requestSeqRef.current + 1;
      requestSeqRef.current = seq;
      const useProjectEndpoint = Boolean(payload.projectId);
      const setTargetMessages = useProjectEndpoint ? setProjectMessages : setGeneralMessages;

      setLoading(true);
      setErrorMsg(null);
      setPendingRetry(payload);
      setTargetMessages((prev) =>
        prev.map((m) => (m.id === payload.userMessageId && m.failed ? { ...m, failed: false } : m)),
      );

      try {
        if (useProjectEndpoint && payload.projectId) {
          const res = await companyApi.projectAssistantChat(payload.projectId, {
            message: payload.message,
            history: payload.history,
            current_route: payload.route,
            current_tab: payload.tab,
            active_chapter_id: payload.activeChapterId,
            active_chapter_title: payload.activeChapterTitle,
            current_outline: payload.liveOutlineNodes.length > 0 ? payload.liveOutlineNodes : null,
            current_chapter_content: payload.liveChapterContent,
            save_history: true,
          });
          if (requestSeqRef.current !== seq) return;

          const data = res.data;
          const replyText =
            String(data?.reply || '').trim() || '抱歉，暂时没有生成有效答复，请换个方式再问一次。';
          const actions = sanitizeActions(data?.actions);
          const suggestedQuestions = sanitizeSuggestedQuestions(data?.suggested_questions);
          const citations = sanitizeCitations(data?.citations);

          loadedHistoryProjectIdRef.current = payload.projectId;
          setTargetMessages((prev) => [
            ...prev,
            {
              id: nextMessageId('assistant'),
              role: 'assistant',
              content: replyText,
              actions,
              suggestedQuestions,
              citations,
              notMentioned: Boolean(data?.not_mentioned),
              stageLabel: data?.stage_label ? String(data.stage_label) : undefined,
            },
          ]);
          setPendingRetry(null);
        } else {
          const res = await companyApi.assistantChat({
            message: payload.message,
            history: payload.history,
            current_route: payload.route,
            current_tab: payload.tab,
            use_llm: true,
          });
          if (requestSeqRef.current !== seq) return;

          const data = res.data;
          const replyText =
            String(data?.reply || '').trim() || '抱歉，暂时没有生成有效答复，请换个方式再问一次。';
          const actions = sanitizeActions(data?.actions);
          const suggestedQuestions = sanitizeSuggestedQuestions(data?.suggested_questions);

          setTargetMessages((prev) => [
            ...prev,
            {
              id: nextMessageId('assistant'),
              role: 'assistant',
              content: replyText,
              actions,
              suggestedQuestions,
            },
          ]);
          setPendingRetry(null);
        }
      } catch (err: unknown) {
        if (requestSeqRef.current !== seq) return;
        setTargetMessages((prev) =>
          prev.map((m) => (m.id === payload.userMessageId ? { ...m, failed: true } : m)),
        );
        setErrorMsg(getApiErrorMessage(err, 'AI 助手暂时无法响应，请稍后重试'));
      } finally {
        if (requestSeqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    [nextMessageId],
  );

  const sendMessage = useCallback(
    (rawText: string) => {
      const trimmed = rawText.trim();
      if (!trimmed || loading) return;

      const historySnapshot = buildCleanAssistantHistory(messagesRef.current, MAX_HISTORY_TURNS);

      const userMsg: ChatMessage = {
        id: nextMessageId('user'),
        role: 'user',
        content: trimmed,
      };

      const targetProjectId = isProjectMode && currentProjectId ? currentProjectId : null;
      const setTargetMessages = targetProjectId ? setProjectMessages : setGeneralMessages;
      const effectiveTab =
        pageContext.route === '/generate'
          ? effectiveStage === 'content'
            ? 'generate'
            : effectiveStage === 'outline'
              ? 'outline'
              : pageContext.tab
          : pageContext.tab;

      setTargetMessages((prev) => [...prev, userMsg]);
      setInputValue('');

      void executeChatRequest({
        userMessageId: userMsg.id,
        message: trimmed,
        history: historySnapshot,
        route: pageContext.route,
        tab: effectiveTab,
        projectId: targetProjectId,
        activeChapterId: targetProjectId ? effectiveActiveChapterId : '',
        activeChapterTitle: targetProjectId ? effectiveActiveChapterTitle : '',
        liveOutlineNodes: targetProjectId ? effectiveLiveOutlineNodes : [],
        liveChapterContent: targetProjectId ? effectiveLiveChapterContent : '',
      });
    },
    [
      loading,
      nextMessageId,
      isProjectMode,
      currentProjectId,
      pageContext.route,
      pageContext.tab,
      effectiveStage,
      effectiveActiveChapterId,
      effectiveActiveChapterTitle,
      effectiveLiveOutlineNodes,
      effectiveLiveChapterContent,
      executeChatRequest,
    ],
  );

  const handleRetry = useCallback(() => {
    if (!pendingRetry || loading) return;
    void executeChatRequest(pendingRetry);
  }, [pendingRetry, loading, executeChatRequest]);

  const handleClearChat = useCallback(async () => {
    requestSeqRef.current += 1;
    setErrorMsg(null);
    setPendingRetry(null);
    setLoading(false);

    if (isProjectMode && currentProjectId) {
      const targetProjectId = currentProjectId;
      setProjectMessages([]);
      setClearingHistory(true);
      try {
        await companyApi.clearProjectAssistantHistory(targetProjectId);
        loadedHistoryProjectIdRef.current = targetProjectId;
      } catch (err: unknown) {
        setErrorMsg(getApiErrorMessage(err, '清空项目问答记录失败，请稍后重试'));
      } finally {
        setClearingHistory(false);
      }
    } else {
      setGeneralMessages([]);
    }
    textareaRef.current?.focus();
  }, [isProjectMode, currentProjectId]);

  const handleToggleOpen = useCallback(() => {
    setMounted(true);
    setOpen((prev) => !prev);
  }, []);

  const handleDockToEdge = useCallback(() => {
    setOpen(false);
    setDocked(true);
    writeFloatingAdvisorDocked(true);
  }, []);

  const handleExpandFromEdge = useCallback(() => {
    setMounted(true);
    setOpen(true);
  }, []);

  const handleToggleDockFromHeader = useCallback(() => {
    setDocked((prev) => {
      const next = !prev;
      writeFloatingAdvisorDocked(next);
      if (next) {
        setOpen(false);
      }
      return next;
    });
  }, []);

  const handleActionNavigate = useCallback(
    (rawRoute: string) => {
      const safeRoute = normalizeAssistantActionRoute(rawRoute);
      if (!safeRoute) return;
      setOpen(false);
      navigate(safeRoute);
    },
    [navigate],
  );

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter' || e.shiftKey) return;
    // 严格保护中文输入法组合态，避免选词回车误发送
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    sendMessage(inputValue);
  };

  const latestAssistantId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].role === 'assistant') {
        return messages[i].id;
      }
    }
    return null;
  }, [messages]);

  return (
    <>
      {mounted && (
        <aside
          id="floating-assistant-panel"
          role="dialog"
          aria-modal="false"
          aria-label="AI 助手"
          hidden={!open}
          className={cn(
            'fixed z-floating flex flex-col overflow-hidden rounded-lg border border-input bg-card shadow-xl',
            // 每次显示（hidden 取消）都会重播进场动画
            'animate-in fade-in-0 zoom-in-[0.985] slide-in-from-bottom-[10px] duration-180 ease-[cubic-bezier(0.2,0,0,1)]',
            // 手机端：左右各留 10px 的浮动面板，底部让出安全区；高度用 dvh，不支持时退回 vh
            'max-md:inset-x-2.5 max-md:bottom-[calc(0.625rem+env(safe-area-inset-bottom,0px))]',
            'max-md:h-[min(620px,calc(100dvh-76px))] max-md:max-h-[calc(100dvh-76px)]',
            'max-md:not-supports-[height:100dvh]:h-[min(620px,calc(100vh-76px))] max-md:not-supports-[height:100dvh]:max-h-[calc(100vh-76px)]',
            'md:w-[min(460px,calc(100vw-2rem))]',
            // 桌面端：贴边模式下面板贴近右下角；悬浮模式下让出底部的悬浮入口
            effectiveDocked
              ? 'md:right-5 md:bottom-5 md:h-[min(660px,calc(100vh-var(--header-height)-48px))] md:max-h-[min(700px,calc(100vh-var(--header-height)-44px))]'
              : 'md:right-6 md:bottom-17 md:h-[min(640px,calc(100vh-var(--header-height)-96px))] md:max-h-[min(680px,calc(100vh-var(--header-height)-92px))]',
          )}
          onKeyDown={(e) => {
            // 仅在焦点位于助手内时响应 Esc，并阻止冒泡，避免连带关闭页面上的弹窗或抽屉。
            // 已被上层浮层（提示气泡、弹窗等）处理过的 Esc 与输入法组合态下的 Esc 不关闭助手
            if (e.key !== 'Escape') return;
            e.stopPropagation();
            if (e.defaultPrevented || e.nativeEvent.isComposing) return;
            setOpen(false);
          }}
        >
          <header className="flex shrink-0 flex-col gap-1.5 border-b bg-card py-2.5 pr-3 pl-3.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <span
                  className="inline-flex size-6.5 shrink-0 items-center justify-center rounded-md border border-primary-border bg-primary-soft text-primary"
                  aria-hidden="true"
                >
                  <Sparkles className="size-3.5" />
                </span>
                <span className="shrink-0 text-base font-bold whitespace-nowrap text-foreground">AI 助手</span>
              </div>

              <div className="inline-flex shrink-0 items-center gap-0.5">
                {(messages.length > 0 || errorMsg) && (
                  <Tooltip content={isProjectMode ? '清空当前项目问答记录' : '清空当前对话记录'} placement="bottom">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={clearingHistory}
                      onClick={() => void handleClearChat()}
                      aria-label="清空对话"
                      className="h-7 md:px-2"
                    >
                      {clearingHistory ? <Spinner aria-hidden="true" className="size-3" /> : <Trash2 />}
                      <span>清空</span>
                    </Button>
                  </Tooltip>
                )}
                {!isMobile && (
                  <Tooltip
                    content={docked ? '恢复右下角悬浮按钮' : '贴边收起悬浮入口，避免遮挡底部操作栏'}
                    placement="bottom"
                  >
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      type="button"
                      onClick={handleToggleDockFromHeader}
                      aria-label={docked ? '恢复右下角悬浮按钮' : '贴边收起悬浮入口'}
                      className="size-7"
                    >
                      {docked ? <PanelRightOpen /> : <PanelRightClose />}
                    </Button>
                  </Tooltip>
                )}
                <Tooltip content="关闭 (Esc)" placement="bottom">
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    type="button"
                    onClick={() => setOpen(false)}
                    aria-label="关闭 AI 助手"
                    className="size-7"
                  >
                    <X />
                  </Button>
                </Tooltip>
              </div>
            </div>

            {isProjectMode && projectStageBadge && (
              <div className="flex min-w-0 items-center gap-1.5">
                <Badge
                  variant="primary"
                  size="sm"
                  className="max-w-full min-w-0 font-medium"
                  title={`当前项目：${currentProjectName || '当前项目'} · ${projectStageBadge.label}`}
                >
                  <span className="truncate">
                    当前项目：{currentProjectName || '当前项目'} · {projectStageBadge.label}
                  </span>
                </Badge>
              </div>
            )}
          </header>

          <div className="min-h-0 flex-1 overflow-y-auto bg-muted/50 px-3.5 pt-3.5 pb-3" role="log" aria-live="polite">
            {showInterpretUnreadyNotice && (
              <Alert variant="warning" size="sm" className="mb-3">
                <Info />
                <AlertDescription className="text-xs leading-relaxed">
                  当前项目尚未完成全量 AI 解读，建议先点击「开始全量 AI 解读」以解锁基于评分细则与招标原文的精准标书问答。
                </AlertDescription>
              </Alert>
            )}

            {historyLoading && messages.length === 0 ? (
              <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
                <Spinner aria-hidden="true" className="size-4" />
                <span>正在加载当前项目问答记录...</span>
              </div>
            ) : messages.length === 0 ? (
              <div className="flex flex-col gap-3.5 px-0.5 pt-1.5 pb-1">
                <div className="flex flex-col gap-2">
                  <div className="pl-0.5 text-2xs font-semibold text-muted-foreground">
                    {isProjectMode ? '当前阶段快捷追问（基于本项目招标原文）' : '当前页面常见提问'}
                  </div>
                  <div className="flex flex-col gap-1.5">
                    {starterQuestions.map((question) => (
                      <Button
                        key={question}
                        type="button"
                        variant="chip"
                        disabled={loading}
                        onClick={() => sendMessage(question)}
                        className={cn(
                          'group/starter h-auto w-full justify-between gap-2 rounded-lg px-3 py-2.5 text-left text-xs leading-snug font-normal whitespace-normal',
                          'hover:not-disabled:border-primary-border hover:not-disabled:bg-primary-soft hover:not-disabled:text-primary-strong',
                        )}
                      >
                        <span>{question}</span>
                        <ArrowRight className="size-3.5 shrink-0 text-muted-foreground/70 transition-[color,transform] group-enabled/starter:group-hover/starter:translate-x-0.5 group-enabled/starter:group-hover/starter:text-primary" />
                      </Button>
                    ))}
                  </div>
                </div>
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                {messages.map((msg) => {
                  const isUser = msg.role === 'user';
                  const isLatestAssistant = !isUser && msg.id === latestAssistantId;
                  const citations = !isUser && Array.isArray(msg.citations) ? msg.citations : [];
                  const verifiedCount = citations.filter((c) => c.verified).length;
                  return (
                    <div
                      key={msg.id}
                      className={cn(
                        'flex flex-col gap-2',
                        isUser ? 'max-w-[92%] items-end self-end' : 'max-w-[96%] items-start self-start',
                      )}
                    >
                      <div
                        className={cn(
                          'rounded-lg px-3 py-2.5 text-sm leading-relaxed break-words',
                          isUser
                            ? msg.failed
                              ? 'rounded-br-xs border border-destructive-border bg-destructive/10 text-foreground'
                              : 'rounded-br-xs bg-primary text-primary-foreground shadow-sm shadow-primary/20'
                            : 'rounded-bl-xs border bg-card text-body shadow-xs',
                        )}
                      >
                        {!isUser && (msg.stageLabel || msg.notMentioned) && (
                          <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
                            {msg.stageLabel && (
                              <Badge variant="neutral" size="sm" className="text-2xs">
                                {msg.stageLabel}
                              </Badge>
                            )}
                            {msg.notMentioned && (
                              <Badge variant="warning" size="sm" className="text-2xs">
                                招标文件未提及
                              </Badge>
                            )}
                          </div>
                        )}
                        {isUser ? (
                          <div className="whitespace-pre-wrap">{msg.content}</div>
                        ) : (
                          <AssistantMessageContent content={msg.content} />
                        )}
                      </div>

                      {isUser && msg.failed && (
                        <span className="inline-flex items-center gap-1 pr-0.5 text-2xs text-destructive">
                          <AlertCircle className="size-3" />
                          <span>发送失败（不会带入后续对话上下文）</span>
                        </span>
                      )}

                      {!isUser && citations.length > 0 && (
                        <Collapsible className="w-full rounded-md border bg-card/85 px-2.5 py-1.5 shadow-2xs">
                          <CollapsibleTrigger asChild>
                            <Button
                              type="button"
                              variant="ghost"
                              className="h-auto min-h-7 w-full justify-between gap-2 px-1 py-0.5 text-xs font-medium text-foreground hover:not-disabled:bg-muted [&[data-state=open]>span>svg:first-child]:rotate-90"
                            >
                              <span className="inline-flex min-w-0 items-center gap-1.5">
                                <ChevronRight className="size-3.5 shrink-0 transition-transform" />
                                <Quote className="size-3.5 shrink-0 text-muted-foreground" />
                                <span className="truncate">
                                  招标原文引用片段（{citations.length} 处）
                                </span>
                              </span>
                              <Badge
                                variant={verifiedCount === citations.length ? 'success' : 'warning'}
                                size="sm"
                                className="shrink-0 tabular-nums"
                              >
                                原文核验 {verifiedCount}/{citations.length}
                              </Badge>
                            </Button>
                          </CollapsibleTrigger>
                          <CollapsibleContent>
                            <div className="mt-2 space-y-2 border-t pt-2">
                              {citations.map((cit, cIdx) => (
                                <div
                                  key={`${msg.id}-cit-${cIdx}`}
                                  className="space-y-1 rounded-md border bg-muted/35 px-2.5 py-2 text-xs"
                                >
                                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                                    <span className="font-medium text-foreground">
                                      {formatCitationLocation(cit)}
                                    </span>
                                    {cit.verified ? (
                                      <Badge variant="success" size="sm">
                                        <CheckCircle2 className="size-3" />
                                        <span>原文已核验</span>
                                      </Badge>
                                    ) : (
                                      <Badge variant="warning" size="sm">
                                        <AlertTriangle className="size-3" />
                                        <span>未完全匹配原文</span>
                                      </Badge>
                                    )}
                                  </div>
                                  <blockquote className="m-0 border-l-2 border-primary/40 pl-2.5 text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground">
                                    {cit.quote}
                                  </blockquote>
                                </div>
                              ))}
                            </div>
                          </CollapsibleContent>
                        </Collapsible>
                      )}

                      {!isUser && msg.actions && msg.actions.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {msg.actions.map((action) => (
                            <Button
                              key={`${msg.id}-${action.route}`}
                              type="button"
                              variant="soft"
                              onClick={() => handleActionNavigate(action.route)}
                              className={cn(
                                'h-auto gap-1.5 rounded-full px-2.5 py-1.5 text-xs leading-tight font-semibold whitespace-normal text-primary-strong max-md:min-h-9 pointer-coarse:min-h-9',
                                'hover:not-disabled:border-primary hover:not-disabled:bg-primary hover:not-disabled:text-primary-foreground hover:not-disabled:shadow-xs',
                              )}
                            >
                              <span>{action.label}</span>
                              <ArrowRight className="size-3" />
                            </Button>
                          ))}
                        </div>
                      )}

                      {isLatestAssistant &&
                        !loading &&
                        msg.suggestedQuestions &&
                        msg.suggestedQuestions.length > 0 && (
                          <div className="mt-0.5 flex w-full flex-col gap-1.5">
                            <span className="pl-0.5 text-2xs font-medium text-muted-foreground">继续追问</span>
                            <div className="flex flex-wrap gap-1.5">
                              {msg.suggestedQuestions.map((q) => (
                                <Button
                                  key={`${msg.id}-q-${q}`}
                                  type="button"
                                  variant="chip"
                                  onClick={() => sendMessage(q)}
                                  className={cn(
                                    'h-auto rounded-full px-2.5 py-1 text-left text-2xs leading-snug font-normal whitespace-normal text-muted-foreground max-md:min-h-9 pointer-coarse:min-h-9',
                                    'hover:not-disabled:border-primary-border hover:not-disabled:bg-primary-soft hover:not-disabled:text-primary-strong',
                                  )}
                                >
                                  {q}
                                </Button>
                              ))}
                            </div>
                          </div>
                        )}
                    </div>
                  );
                })}

                {loading && (
                  <div className="flex max-w-[96%] flex-col items-start gap-2 self-start">
                    <div className="inline-flex items-center gap-2 rounded-lg rounded-bl-xs border bg-card px-3 py-2.5 text-xs text-muted-foreground shadow-xs">
                      <Spinner aria-hidden="true" className="size-3.5" />
                      <span>
                        {isProjectMode
                          ? '正在检索招标原文并结合当前阶段对标分析...'
                          : '正在思考中...'}
                      </span>
                    </div>
                  </div>
                )}

                {errorMsg && (
                  <Alert variant="danger" size="sm">
                    <AlertCircle />
                    <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                      <span>{errorMsg}</span>
                      {pendingRetry && (
                        <Button type="button" variant="secondary" size="sm" onClick={handleRetry} disabled={loading}>
                          <RotateCcw />
                          <span>重试</span>
                        </Button>
                      )}
                    </AlertDescription>
                  </Alert>
                )}
              </div>
            )}
            <div ref={messagesEndRef} />
          </div>

          <div className="shrink-0 border-t bg-card px-3 pt-2.5 pb-3">
            <InputGroup
              className={cn(
                'items-end gap-1.5 rounded-lg bg-muted/50 py-1.5 pr-1.5 pl-3 shadow-none',
                'has-[[data-slot=input-group-control]:focus-visible]:bg-card has-[[data-slot=input-group-control]:disabled]:bg-muted/50',
              )}
            >
              <InputGroupTextarea
                ref={textareaRef}
                value={inputValue}
                onChange={(e) => {
                  setInputValue(e.target.value);
                  if (errorMsg) setErrorMsg(null);
                }}
                onKeyDown={handleInputKeyDown}
                placeholder={
                  isProjectMode
                    ? canHover
                      ? '针对招标原文或当前阶段内容提问，Enter 发送 · Shift+Enter 换行'
                      : '向项目 AI 助手提问...'
                    : canHover
                      ? '输入问题，Enter 发送 · Shift+Enter 换行'
                      : '输入问题...'
                }
                rows={1}
                disabled={loading}
                aria-label="向 AI 助手提问"
                className="max-h-24 min-h-5.5 px-0 py-1 leading-normal"
              />
              {/* 发送按钮 32px，手机端用透明外扩把点击区域补到 36px（不挤占输入框宽度） */}
              <Tooltip content="发送 (Enter)">
                <InputGroupButton
                  variant="primary"
                  size="icon-sm"
                  onClick={() => sendMessage(inputValue)}
                  disabled={loading || !inputValue.trim()}
                  aria-label="发送消息"
                  className="relative rounded-md after:absolute after:-inset-0.5 md:pointer-fine:after:hidden disabled:border-input disabled:bg-input disabled:opacity-65"
                >
                  {loading ? <Spinner aria-hidden="true" className="size-4" /> : <Send className="size-4" />}
                </InputGroupButton>
              </Tooltip>
            </InputGroup>
          </div>
        </aside>
      )}

      {effectiveDocked ? (
        !open && (
          // 贴边标签：手机端加宽到 36px 保证点击区域，并抬高到底部操作栏之上
          <div className="fixed right-0 bottom-6 z-floating max-md:bottom-[calc(4.75rem+env(safe-area-inset-bottom,0px))]">
            <Tooltip content="点击展开 AI 助手" placement="left">
              <Button
                type="button"
                variant="ghost"
                onClick={handleExpandFromEdge}
                aria-expanded={false}
                aria-controls="floating-assistant-panel"
                aria-label="展开 AI 助手"
                className={cn(
                  'h-auto min-h-14.5 w-9 flex-col gap-1.5 rounded-none rounded-l-lg border border-r-0 border-input bg-card px-1 py-2 text-primary shadow-md md:min-h-17 md:w-7.5 md:py-2.5',
                  'transition-[width,background-color,border-color,color,box-shadow] focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-ring',
                  'hover:not-disabled:w-9 hover:not-disabled:border-primary-border hover:not-disabled:bg-primary-soft hover:not-disabled:text-primary-strong hover:not-disabled:shadow-lg hover:not-disabled:shadow-primary/20',
                )}
              >
                <ChevronLeft className="size-3" />
                <Sparkles className="size-4" />
              </Button>
            </Tooltip>
          </div>
        )
      ) : (
        <div
          className={cn(
            'fixed right-6 bottom-5 z-floating inline-flex items-stretch overflow-hidden rounded-full border',
            'transition-[background-color,border-color,color,box-shadow,transform] hover:-translate-y-px',
            open
              ? 'border-input bg-card text-foreground shadow-md hover:border-muted-foreground/70 hover:shadow-lg'
              : 'border-primary-strong bg-primary text-primary-foreground shadow-lg shadow-primary/25 hover:shadow-primary/35',
          )}
        >
          <Tooltip content={open ? '收起 AI 助手' : '打开 AI 助手'}>
            <Button
              type="button"
              variant="ghost"
              onClick={handleToggleOpen}
              aria-expanded={open}
              aria-controls="floating-assistant-panel"
              className={cn(
                'h-9.5 gap-2 rounded-none border-0 pr-3 pl-4 text-sm leading-none font-semibold text-inherit',
                'focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-ring',
                open
                  ? 'hover:not-disabled:bg-muted/50 hover:not-disabled:text-inherit'
                  : 'hover:not-disabled:bg-foreground/8 hover:not-disabled:text-inherit',
              )}
            >
              {open ? <X className="size-4" /> : <Sparkles className="size-4" />}
              <span>{open ? '收起助手' : 'AI 助手'}</span>
            </Button>
          </Tooltip>
          <Tooltip content="贴边收起至右侧，避免遮挡底部操作按钮">
            <Button
              type="button"
              variant="ghost"
              onClick={handleDockToEdge}
              aria-label="贴边收起悬浮入口"
              className={cn(
                'h-9.5 w-7.5 rounded-none border-0 border-l p-0 pr-0.5',
                'focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-ring',
                open
                  ? 'border-l-border text-muted-foreground hover:not-disabled:bg-muted hover:not-disabled:text-foreground'
                  : 'border-l-primary-foreground/25 text-inherit hover:not-disabled:bg-foreground/15 hover:not-disabled:text-inherit',
              )}
            >
              <ChevronRight className="size-3.5" />
            </Button>
          </Tooltip>
        </div>
      )}
    </>
  );
}
