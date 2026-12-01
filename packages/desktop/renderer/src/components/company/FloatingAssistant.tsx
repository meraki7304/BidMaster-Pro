import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  AlertCircle,
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  Loader2,
  PanelRightClose,
  PanelRightOpen,
  RotateCcw,
  Send,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import {
  companyApi,
  getApiErrorMessage,
  getAssistantPageContext,
  getRouteStarterQuestions,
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
} from '../../services/companyApi';
import { useResponsive } from '../../hooks/useResponsive';

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  actions?: AssistantActionItem[];
  suggestedQuestions?: string[];
}

interface PendingRetryState {
  message: string;
  history: AssistantHistoryItem[];
  route: string;
  tab: string;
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

function renderInlineTokens(tokens: AssistantInlineToken[], keyPrefix: string) {
  return tokens.map((token, idx) => {
    const key = `${keyPrefix}-${idx}`;
    if (token.type === 'bold') {
      return <strong key={key}>{token.value}</strong>;
    }
    if (token.type === 'code') {
      return (
        <code key={key} className="bm-assistant-inline-code">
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
    return <p className="bm-assistant-p">{content}</p>;
  }

  return (
    <div className="bm-assistant-rich">
      {blocks.map((block, blockIdx) => {
        if (block.type === 'ul') {
          return (
            <ul key={`b-${blockIdx}`} className="bm-assistant-list">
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
            <ol key={`b-${blockIdx}`} className="bm-assistant-list bm-assistant-list-ordered">
              {block.items.map((tokens, itemIdx) => (
                <li key={`li-${blockIdx}-${itemIdx}`}>
                  {renderInlineTokens(tokens, `ol-${blockIdx}-${itemIdx}`)}
                </li>
              ))}
            </ol>
          );
        }
        return (
          <p key={`b-${blockIdx}`} className="bm-assistant-p">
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

  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [docked, setDocked] = useState<boolean>(() => readFloatingAdvisorDocked());
  const effectiveDocked = isMobile ? true : docked;
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [inputValue, setInputValue] = useState('');
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [pendingRetry, setPendingRetry] = useState<PendingRetryState | null>(null);

  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const requestSeqRef = useRef(0);
  const msgCounterRef = useRef(0);
  const messagesRef = useRef<ChatMessage[]>(messages);
  messagesRef.current = messages;

  const pageContext = useMemo(
    () => getAssistantPageContext(location.pathname, location.search),
    [location.pathname, location.search],
  );

  const starterQuestions = useMemo(
    () => getRouteStarterQuestions(location.pathname, location.search),
    [location.pathname, location.search],
  );

  const nextMessageId = useCallback((prefix: string) => {
    msgCounterRef.current += 1;
    return `${prefix}-${Date.now()}-${msgCounterRef.current}`;
  }, []);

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

  // 展开状态下按 Esc 快捷关闭
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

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
      setLoading(true);
      setErrorMsg(null);
      setPendingRetry(payload);

      try {
        const res = await companyApi.assistantChat({
          message: payload.message,
          history: payload.history,
          current_route: payload.route,
          current_tab: payload.tab,
          use_llm: true,
        });
        if (requestSeqRef.current !== seq) return;

        const data = res.data;
        const replyText = String(data?.reply || '').trim() || '抱歉，暂时没有生成有效答复，请换个方式再问一次。';
        const actions = sanitizeActions(data?.actions);
        const suggestedQuestions = sanitizeSuggestedQuestions(data?.suggested_questions);

        setMessages((prev) => [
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
      } catch (err: unknown) {
        if (requestSeqRef.current !== seq) return;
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

      const historySnapshot: AssistantHistoryItem[] = messagesRef.current
        .slice(-MAX_HISTORY_TURNS)
        .map((m) => ({ role: m.role, content: m.content }));

      const userMsg: ChatMessage = {
        id: nextMessageId('user'),
        role: 'user',
        content: trimmed,
      };

      setMessages((prev) => [...prev, userMsg]);
      setInputValue('');

      void executeChatRequest({
        message: trimmed,
        history: historySnapshot,
        route: pageContext.route,
        tab: pageContext.tab,
      });
    },
    [loading, nextMessageId, executeChatRequest, pageContext.route, pageContext.tab],
  );

  const handleRetry = useCallback(() => {
    if (!pendingRetry || loading) return;
    void executeChatRequest(pendingRetry);
  }, [pendingRetry, loading, executeChatRequest]);

  const handleClearChat = useCallback(() => {
    requestSeqRef.current += 1;
    setMessages([]);
    setErrorMsg(null);
    setPendingRetry(null);
    setLoading(false);
    textareaRef.current?.focus();
  }, []);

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
          id="bm-floating-assistant-panel"
          role="dialog"
          aria-modal="false"
          aria-label="BidMaster AI 助手"
          hidden={!open}
          className={`bm-advisor-drawer bm-assistant-drawer${effectiveDocked ? ' is-docked-mode' : ''}`}
        >
          <header className="bm-advisor-drawer-header bm-assistant-header">
            <div className="bm-assistant-header-title">
              <span className="bm-assistant-brand-icon" aria-hidden="true">
                <Sparkles size={14} />
              </span>
              <span className="bm-assistant-title-text">AI 助手</span>
              <span className="bm-assistant-context-pill" title={`当前：${pageContext.label}`}>
                当前：{pageContext.label}
              </span>
            </div>

            <div className="bm-assistant-header-actions">
              {(messages.length > 0 || errorMsg) && (
                <button
                  type="button"
                  onClick={handleClearChat}
                  aria-label="清空对话"
                  title="清空当前对话记录"
                  className="bm-btn bm-btn-ghost bm-btn-sm bm-assistant-clear-btn"
                >
                  <Trash2 size={13} />
                  <span>清空</span>
                </button>
              )}
              {!isMobile && (
                <button
                  type="button"
                  onClick={handleToggleDockFromHeader}
                  aria-label={docked ? '恢复右下角悬浮按钮' : '贴边收起悬浮入口'}
                  title={docked ? '恢复右下角悬浮按钮' : '贴边收起悬浮入口，避免遮挡底部操作栏'}
                  className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                  style={{ width: '28px', height: '28px' }}
                >
                  {docked ? <PanelRightOpen size={14} /> : <PanelRightClose size={14} />}
                </button>
              )}
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label="关闭 AI 助手"
                title="关闭 (Esc)"
                className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                style={{ width: '28px', height: '28px' }}
              >
                <X size={15} />
              </button>
            </div>
          </header>

          <div className="bm-assistant-messages" role="log" aria-live="polite">
            {messages.length === 0 ? (
              <div className="bm-assistant-welcome">
                <div className="bm-assistant-welcome-head">
                  <span className="bm-assistant-welcome-icon" aria-hidden="true">
                    <Sparkles size={16} />
                  </span>
                  <p className="bm-assistant-welcome-intro">
                    你好，我是 BidMaster AI 助手，随时解答功能操作、资料归类与投标流程问题。
                  </p>
                </div>

                <div className="bm-assistant-starter-section">
                  <div className="bm-assistant-starter-label">当前页面常见提问</div>
                  <div className="bm-assistant-starter-list">
                    {starterQuestions.map((question) => (
                      <button
                        key={question}
                        type="button"
                        disabled={loading}
                        onClick={() => sendMessage(question)}
                        className="bm-assistant-starter-chip"
                      >
                        <span>{question}</span>
                        <ArrowRight size={13} className="bm-assistant-starter-arrow" />
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            ) : (
              <div className="bm-assistant-thread">
                {messages.map((msg) => {
                  const isUser = msg.role === 'user';
                  const isLatestAssistant = !isUser && msg.id === latestAssistantId;
                  return (
                    <div
                      key={msg.id}
                      className={`bm-assistant-turn ${isUser ? 'is-user' : 'is-assistant'}`}
                    >
                      <div className={`bm-assistant-bubble ${isUser ? 'is-user' : 'is-assistant'}`}>
                        {isUser ? (
                          <div className="bm-assistant-user-text">{msg.content}</div>
                        ) : (
                          <AssistantMessageContent content={msg.content} />
                        )}
                      </div>

                      {!isUser && msg.actions && msg.actions.length > 0 && (
                        <div className="bm-assistant-actions">
                          {msg.actions.map((action) => (
                            <button
                              key={`${msg.id}-${action.route}`}
                              type="button"
                              onClick={() => handleActionNavigate(action.route)}
                              className="bm-assistant-action-pill"
                            >
                              <span>{action.label}</span>
                              <ArrowRight size={12} />
                            </button>
                          ))}
                        </div>
                      )}

                      {isLatestAssistant &&
                        !loading &&
                        msg.suggestedQuestions &&
                        msg.suggestedQuestions.length > 0 && (
                          <div className="bm-assistant-followups">
                            <span className="bm-assistant-followups-label">继续追问</span>
                            <div className="bm-assistant-followups-list">
                              {msg.suggestedQuestions.map((q) => (
                                <button
                                  key={`${msg.id}-q-${q}`}
                                  type="button"
                                  onClick={() => sendMessage(q)}
                                  className="bm-assistant-followup-chip"
                                >
                                  {q}
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                    </div>
                  );
                })}

                {loading && (
                  <div className="bm-assistant-turn is-assistant">
                    <div className="bm-assistant-bubble is-assistant bm-assistant-typing">
                      <Loader2 size={13} className="animate-spin" />
                      <span>正在思考中...</span>
                    </div>
                  </div>
                )}

                {errorMsg && (
                  <div className="bm-callout bm-callout-danger bm-assistant-error">
                    <AlertCircle size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
                    <div className="bm-assistant-error-body">
                      <span>{errorMsg}</span>
                      {pendingRetry && (
                        <button
                          type="button"
                          onClick={handleRetry}
                          disabled={loading}
                          className="bm-btn bm-btn-secondary bm-btn-sm bm-assistant-retry-btn"
                        >
                          <RotateCcw size={12} />
                          <span>重试</span>
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}
            <div ref={messagesEndRef} />
          </div>

          <div className="bm-assistant-composer">
            <div className="bm-assistant-input-shell">
              <textarea
                ref={textareaRef}
                value={inputValue}
                onChange={(e) => {
                  setInputValue(e.target.value);
                  if (errorMsg) setErrorMsg(null);
                }}
                onKeyDown={handleInputKeyDown}
                placeholder="输入问题，Enter 发送 · Shift+Enter 换行"
                rows={1}
                disabled={loading}
                aria-label="向 AI 助手提问"
                className="bm-assistant-textarea"
              />
              <button
                type="button"
                onClick={() => sendMessage(inputValue)}
                disabled={loading || !inputValue.trim()}
                aria-label="发送消息"
                title="发送 (Enter)"
                className="bm-assistant-send-btn"
              >
                {loading ? <Loader2 size={15} className="animate-spin" /> : <Send size={15} />}
              </button>
            </div>
          </div>
        </aside>
      )}

      {effectiveDocked ? (
        !open && (
          <button
            type="button"
            onClick={handleExpandFromEdge}
            aria-expanded={false}
            aria-controls="bm-floating-assistant-panel"
            aria-label="展开 AI 助手"
            title="点击展开 AI 助手"
            className="bm-advisor-dock-tab"
          >
            <ChevronLeft size={12} />
            <Sparkles size={15} />
          </button>
        )
      ) : (
        <div className={`bm-advisor-fab-group${open ? ' is-open' : ''}`}>
          <button
            type="button"
            onClick={handleToggleOpen}
            aria-expanded={open}
            aria-controls="bm-floating-assistant-panel"
            title={open ? '收起 AI 助手 (Esc)' : '打开 BidMaster AI 助手，随时咨询操作与流程问题'}
            className="bm-advisor-fab-main"
          >
            {open ? <X size={15} /> : <Sparkles size={15} />}
            <span>{open ? '收起助手' : 'AI 助手'}</span>
          </button>
          <button
            type="button"
            onClick={handleDockToEdge}
            aria-label="贴边收起悬浮入口"
            title="贴边收起至右侧，避免遮挡底部操作按钮"
            className="bm-advisor-fab-dock-btn"
          >
            <ChevronRight size={14} />
          </button>
        </div>
      )}
    </>
  );
}
