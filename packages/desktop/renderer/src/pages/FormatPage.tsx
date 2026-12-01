import { useState, useRef, useEffect, useCallback } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  FileText,
  Upload,
  CheckCircle,
  AlertTriangle,
  Download,
  Settings,
  Eye,
  Wand2,
  Palette,
  ArrowRight,
  GitCompareArrows,
  Lock,
  Loader2,
  X,
} from 'lucide-react';
import { formatApi, tasksApi, getApiErrorMessage, type BackgroundTaskResponse } from '../services/api';
import { useAppStore } from '../stores/appStore';
import { useTaskStore } from '../stores/taskStore';
import { hasPermission } from '../utils/permissions';
import { getProjectWorkflowState } from '../utils/workflow';
import PageHelpGuide from '../components/common/PageHelpGuide';
import Tooltip from '../components/common/Tooltip';
import { useResponsive } from '../hooks/useResponsive';
import {
  DEFAULT_TEMPLATE_NAME,
  FALLBACK_TEMPLATES,
  type StyleTemplateItem,
} from '../components/settings/StyleTemplateSettingsPanel';

type FormatMode = 'format' | 'pdf' | 'check' | 'diff' | 'beautify';
type FormatSubMode = 'format' | 'pdf' | 'beautify';
type PageTab = 'format' | 'check' | 'diff' | 'revision';

const FORMAT_SNAPSHOT_KEY = 'format:workspace';

interface FormatTaskProgress {
  taskId: string;
  tool: FormatMode | 'revision';
  progress: number;
  message: string;
  elapsedSeconds: number;
  filename?: string;
}

interface FormatWorkspaceSnapshot {
  pageTab?: PageTab;
  formatSubMode?: FormatSubMode;
  mode?: FormatMode;
  template?: string;
  appliedTemplate?: string;
  fileName?: string;
  fileSize?: number;
  loading?: boolean;
  taskProgress?: FormatTaskProgress | null;
  error?: string;
  checkResult?: Record<string, unknown> | null;
  diffResult?: Record<string, unknown> | null;
  formatResult?: Record<string, unknown> | null;
  pdfResult?: Record<string, unknown> | null;
  beautifyResult?: Record<string, unknown> | null;
  revOrigFileName?: string;
  revOrigFileSize?: number;
  revNewFileName?: string;
  revNewFileSize?: number;
  revAuthor?: string;
  revLoading?: boolean;
  revTaskProgress?: FormatTaskProgress | null;
  revError?: string;
  revResult?: Record<string, unknown> | null;
}

function unwrapFormatBody(body: unknown): Record<string, unknown> {
  const b = body as Record<string, unknown>;
  if (b && typeof b === 'object' && b.data && typeof b.data === 'object') {
    return b.data as Record<string, unknown>;
  }
  return b || {};
}

function normalizeFormatTool(raw: unknown): FormatMode {
  const v = String(raw || '').toLowerCase();
  if (v === 'pdf' || v === 'check' || v === 'diff' || v === 'beautify') return v;
  return 'format';
}

// 模块级 File 对象引用缓存（跨 Tab 切换时保留浏览器内存中的 File 引用，避免重新选文件）
const cachedFormatFiles: {
  file: File | null;
  revOrigFile: File | null;
  revNewFile: File | null;
} = {
  file: null,
  revOrigFile: null,
  revNewFile: null,
};

let formatExecSeq = 0;
let formatRevSeq = 0;

interface FormatIssue {
  type: string;
  expected: string;
  actual: string;
  text_preview?: string;
  label?: string;
  detail?: string;
}

interface FormatDiff {
  location: string;
  property: string;
  expected: string;
  actual: string;
  label: string;
}

function parseInitialTab(rawTab: string | null | undefined): PageTab {
  if (rawTab === 'check' || rawTab === 'diff' || rawTab === 'revision') return rawTab;
  return 'format';
}

export default function FormatPage() {
  const { isMobile, isCompact } = useResponsive();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const currentProjectId = useAppStore((s) => s.currentProjectId);
  const projects = useAppStore((s) => s.projects);
  const user = useAppStore((s) => s.user);
  const authRequired = useAppStore((s) => s.authRequired);
  const canManageTemplates = hasPermission(user, 'format.template', authRequired);
  const currentProject = projects.find((p) => p.id === currentProjectId) || null;
  const exportStepAccess = getProjectWorkflowState(currentProject).getStep(3);

  const initialSnapshot = useTaskStore
    .getState()
    .getPageSnapshot<FormatWorkspaceSnapshot>(FORMAT_SNAPSHOT_KEY);
  const rawUrlTab = searchParams.get('tab');
  const initialTab = rawUrlTab
    ? parseInitialTab(rawUrlTab)
    : parseInitialTab(initialSnapshot?.pageTab);
  const initialSubMode: FormatSubMode = initialSnapshot?.formatSubMode ?? 'format';
  const [pageTab, setPageTab] = useState<PageTab>(initialTab);
  const [formatSubMode, setFormatSubMode] = useState<FormatSubMode>(initialSubMode);
  const [file, setFile] = useState<File | null>(() => cachedFormatFiles.file);
  const [template, setTemplate] = useState<string>(initialSnapshot?.template || DEFAULT_TEMPLATE_NAME);
  const [appliedTemplate, setAppliedTemplate] = useState<string>(
    initialSnapshot?.appliedTemplate || initialSnapshot?.template || DEFAULT_TEMPLATE_NAME,
  );
  const [mode, setMode] = useState<FormatMode>(
    initialTab === 'check' ? 'check' : initialTab === 'diff' ? 'diff' : initialSubMode,
  );
  const [loading, setLoading] = useState<boolean>(Boolean(initialSnapshot?.loading));
  const [downloadingKey, setDownloadingKey] = useState<string | null>(null);
  const [isDraggingMain, setIsDraggingMain] = useState(false);
  const [isDraggingOrig, setIsDraggingOrig] = useState(false);
  const [isDraggingNew, setIsDraggingNew] = useState(false);
  const [error, setError] = useState<string>(initialSnapshot?.error || '');
  const [checkResult, setCheckResult] = useState<Record<string, unknown> | null>(
    initialSnapshot?.checkResult ?? null,
  );
  const [diffResult, setDiffResult] = useState<Record<string, unknown> | null>(
    initialSnapshot?.diffResult ?? null,
  );
  const [formatResult, setFormatResult] = useState<Record<string, unknown> | null>(
    initialSnapshot?.formatResult ?? null,
  );
  const [pdfResult, setPdfResult] = useState<Record<string, unknown> | null>(
    initialSnapshot?.pdfResult ?? null,
  );
  const [beautifyResult, setBeautifyResult] = useState<Record<string, unknown> | null>(
    initialSnapshot?.beautifyResult ?? null,
  );
  const [templates, setTemplates] = useState<StyleTemplateItem[]>(FALLBACK_TEMPLATES);
  const [leftPanelCollapsed, setLeftPanelCollapsed] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // 双版本标书修订对比（Track Changes）
  const [revOrigFile, setRevOrigFile] = useState<File | null>(() => cachedFormatFiles.revOrigFile);
  const [revNewFile, setRevNewFile] = useState<File | null>(() => cachedFormatFiles.revNewFile);
  const [revAuthor, setRevAuthor] = useState<string>(initialSnapshot?.revAuthor || '审阅人');
  const [revLoading, setRevLoading] = useState<boolean>(Boolean(initialSnapshot?.revLoading));
  const [revError, setRevError] = useState<string>(initialSnapshot?.revError || '');
  const [revResult, setRevResult] = useState<Record<string, unknown> | null>(
    initialSnapshot?.revResult ?? null,
  );
  const [taskProgress, setTaskProgress] = useState<FormatTaskProgress | null>(
    initialSnapshot?.taskProgress ?? null,
  );
  const [revTaskProgress, setRevTaskProgress] = useState<FormatTaskProgress | null>(
    initialSnapshot?.revTaskProgress ?? null,
  );
  const revOrigInputRef = useRef<HTMLInputElement>(null);
  const revNewInputRef = useRef<HTMLInputElement>(null);
  const docPollTokenRef = useRef(0);
  const revPollTokenRef = useRef(0);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      docPollTokenRef.current += 1;
      revPollTokenRef.current += 1;
    };
  }, []);

  const workspaceSnapshot = useTaskStore(
    (s) => s.pageSnapshots[FORMAT_SNAPSHOT_KEY] as FormatWorkspaceSnapshot | undefined,
  );

  const patchWorkspaceSnapshot = useCallback((patch: Partial<FormatWorkspaceSnapshot>) => {
    useTaskStore.getState().setPageSnapshot(FORMAT_SNAPSHOT_KEY, patch);
  }, []);

  // 当卸载期间后台排版/转 PDF/修订对比完成时，自动同步最新结果到重新挂载的界面
  useEffect(() => {
    if (!workspaceSnapshot) return;
    if ('loading' in workspaceSnapshot) setLoading(Boolean(workspaceSnapshot.loading));
    if ('taskProgress' in workspaceSnapshot) setTaskProgress(workspaceSnapshot.taskProgress ?? null);
    if ('error' in workspaceSnapshot) setError(workspaceSnapshot.error || '');
    if ('appliedTemplate' in workspaceSnapshot && workspaceSnapshot.appliedTemplate) {
      setAppliedTemplate(workspaceSnapshot.appliedTemplate);
    }
    if ('checkResult' in workspaceSnapshot) setCheckResult(workspaceSnapshot.checkResult ?? null);
    if ('diffResult' in workspaceSnapshot) setDiffResult(workspaceSnapshot.diffResult ?? null);
    if ('formatResult' in workspaceSnapshot) setFormatResult(workspaceSnapshot.formatResult ?? null);
    if ('pdfResult' in workspaceSnapshot) setPdfResult(workspaceSnapshot.pdfResult ?? null);
    if ('beautifyResult' in workspaceSnapshot) setBeautifyResult(workspaceSnapshot.beautifyResult ?? null);
    if ('revLoading' in workspaceSnapshot) setRevLoading(Boolean(workspaceSnapshot.revLoading));
    if ('revTaskProgress' in workspaceSnapshot) setRevTaskProgress(workspaceSnapshot.revTaskProgress ?? null);
    if ('revError' in workspaceSnapshot) setRevError(workspaceSnapshot.revError || '');
    if ('revResult' in workspaceSnapshot) setRevResult(workspaceSnapshot.revResult ?? null);
  }, [workspaceSnapshot]);

  const applyDocFormatCompleted = useCallback(
    (tool: FormatMode, rawResult: unknown) => {
      const body = (rawResult && typeof rawResult === 'object' ? rawResult : {}) as Record<string, unknown>;
      if (body.success === false) {
        const errText = String(body.error || '文档处理失败');
        patchWorkspaceSnapshot({ loading: false, taskProgress: null, error: errText });
        if (mountedRef.current) {
          setLoading(false);
          setTaskProgress(null);
          setError(errText);
        }
        return;
      }
      const payload = unwrapFormatBody(body);
      const activeTpl =
        payload && typeof payload === 'object' && typeof (payload as Record<string, unknown>).active_template === 'string'
          ? String((payload as Record<string, unknown>).active_template).trim()
          : payload && typeof payload === 'object' && typeof (payload as Record<string, unknown>).template === 'string'
            ? String((payload as Record<string, unknown>).template).trim()
            : '';
      const resolvedAppliedTpl =
        activeTpl ||
        useTaskStore.getState().getPageSnapshot<FormatWorkspaceSnapshot>(FORMAT_SNAPSHOT_KEY)?.appliedTemplate ||
        template;
      const patch: Partial<FormatWorkspaceSnapshot> = {
        loading: false,
        taskProgress: null,
        error: '',
        ...(activeTpl && (tool === 'check' || tool === 'diff') ? { template: activeTpl } : {}),
        ...(resolvedAppliedTpl ? { appliedTemplate: resolvedAppliedTpl } : {}),
        checkResult: tool === 'check' ? payload : null,
        diffResult: tool === 'diff' ? payload : null,
        formatResult: tool === 'format' ? payload : null,
        pdfResult: tool === 'pdf' ? payload : null,
        beautifyResult: tool === 'beautify' ? payload : null,
      };
      patchWorkspaceSnapshot(patch);
      if (mountedRef.current) {
        setLoading(false);
        setTaskProgress(null);
        setError('');
        if (activeTpl && (tool === 'check' || tool === 'diff')) {
          setTemplate(activeTpl);
        }
        if (resolvedAppliedTpl) {
          setAppliedTemplate(resolvedAppliedTpl);
        }
        setCheckResult(tool === 'check' ? payload : null);
        setDiffResult(tool === 'diff' ? payload : null);
        setFormatResult(tool === 'format' ? payload : null);
        setPdfResult(tool === 'pdf' ? payload : null);
        setBeautifyResult(tool === 'beautify' ? payload : null);
      }
    },
    [patchWorkspaceSnapshot, template],
  );

  const pollDocFormatTask = useCallback(
    async (taskId: string, tool: FormatMode, initial?: FormatTaskProgress) => {
      const token = ++docPollTokenRef.current;
      if (initial) {
        setLoading(true);
        setTaskProgress(initial);
        patchWorkspaceSnapshot({ loading: true, taskProgress: initial, error: '' });
      }
      let firstLoop = Boolean(initial);
      let consecutiveErrors = 0;
      while (mountedRef.current && docPollTokenRef.current === token) {
        if (!firstLoop) {
          await new Promise((r) => window.setTimeout(r, 800));
        }
        firstLoop = false;
        if (!mountedRef.current || docPollTokenRef.current !== token) return;
        try {
          const res = await tasksApi.get(taskId);
          consecutiveErrors = 0;
          if (!mountedRef.current || docPollTokenRef.current !== token) return;
          const task = res.data;
          const resolvedTool = normalizeFormatTool(task.meta?.tool || tool);
          if (task.status === 'pending' || task.status === 'running') {
            const nextProg: FormatTaskProgress = {
              taskId,
              tool: resolvedTool,
              progress: typeof task.progress === 'number' ? task.progress : 0.1,
              message: task.progress_message || '正在处理文档...',
              elapsedSeconds: typeof task.elapsed_seconds === 'number' ? task.elapsed_seconds : 0,
              filename: typeof task.meta?.filename === 'string' ? task.meta.filename : initial?.filename,
            };
            setLoading(true);
            setTaskProgress(nextProg);
            patchWorkspaceSnapshot({ loading: true, taskProgress: nextProg });
            continue;
          }
          useTaskStore.getState().markTaskConsumed(taskId);
          if (task.status === 'completed') {
            applyDocFormatCompleted(resolvedTool, task.result);
            return;
          }
          if (task.status === 'cancelled') {
            patchWorkspaceSnapshot({ loading: false, taskProgress: null });
            setLoading(false);
            setTaskProgress(null);
            return;
          }
          const errMsg = task.error || '文档处理失败';
          patchWorkspaceSnapshot({ loading: false, taskProgress: null, error: errMsg });
          setLoading(false);
          setTaskProgress(null);
          setError(errMsg);
          return;
        } catch (e) {
          const status = (e as { response?: { status?: number } })?.response?.status;
          if (status === 401 || status === 403 || status === 404) {
            const errMsg =
              status === 404
                ? '文档处理任务已过期或不存在，请重新执行'
                : '登录状态已失效或暂无权限查看该任务，请重新登录后重试';
            patchWorkspaceSnapshot({ loading: false, taskProgress: null, error: errMsg });
            if (mountedRef.current) {
              setLoading(false);
              setTaskProgress(null);
              setError(errMsg);
            }
            return;
          }
          consecutiveErrors += 1;
          if (consecutiveErrors >= 5) {
            const errMsg = getApiErrorMessage(e, '无法获取文档处理进度，请检查网络或服务状态后重试');
            patchWorkspaceSnapshot({ loading: false, taskProgress: null, error: errMsg });
            if (mountedRef.current) {
              setLoading(false);
              setTaskProgress(null);
              setError(errMsg);
            }
            return;
          }
        }
      }
    },
    [applyDocFormatCompleted, patchWorkspaceSnapshot],
  );

  const pollRevisionTask = useCallback(
    async (taskId: string, initial?: FormatTaskProgress) => {
      const token = ++revPollTokenRef.current;
      if (initial) {
        setRevLoading(true);
        setRevTaskProgress(initial);
        patchWorkspaceSnapshot({ revLoading: true, revTaskProgress: initial, revError: '' });
      }
      let firstLoop = Boolean(initial);
      let consecutiveErrors = 0;
      while (mountedRef.current && revPollTokenRef.current === token) {
        if (!firstLoop) {
          await new Promise((r) => window.setTimeout(r, 800));
        }
        firstLoop = false;
        if (!mountedRef.current || revPollTokenRef.current !== token) return;
        try {
          const res = await tasksApi.get(taskId);
          consecutiveErrors = 0;
          if (!mountedRef.current || revPollTokenRef.current !== token) return;
          const task = res.data;
          if (task.status === 'pending' || task.status === 'running') {
            const nextProg: FormatTaskProgress = {
              taskId,
              tool: 'revision',
              progress: typeof task.progress === 'number' ? task.progress : 0.1,
              message: task.progress_message || '正在生成修订痕迹文档...',
              elapsedSeconds: typeof task.elapsed_seconds === 'number' ? task.elapsed_seconds : 0,
              filename: typeof task.meta?.filename === 'string' ? task.meta.filename : initial?.filename,
            };
            setRevLoading(true);
            setRevTaskProgress(nextProg);
            patchWorkspaceSnapshot({ revLoading: true, revTaskProgress: nextProg });
            continue;
          }
          useTaskStore.getState().markTaskConsumed(taskId);
          if (task.status === 'completed') {
            const body = (task.result && typeof task.result === 'object' ? task.result : {}) as Record<string, unknown>;
            if (body.success === false) {
              const errMsg = String(body.error || '生成修订对比文档失败');
              patchWorkspaceSnapshot({ revLoading: false, revTaskProgress: null, revError: errMsg, revResult: null });
              setRevLoading(false);
              setRevTaskProgress(null);
              setRevError(errMsg);
              setRevResult(null);
            } else {
              const payload = unwrapFormatBody(body);
              patchWorkspaceSnapshot({ revLoading: false, revTaskProgress: null, revError: '', revResult: payload });
              setRevLoading(false);
              setRevTaskProgress(null);
              setRevError('');
              setRevResult(payload);
            }
            return;
          }
          if (task.status === 'cancelled') {
            patchWorkspaceSnapshot({ revLoading: false, revTaskProgress: null });
            setRevLoading(false);
            setRevTaskProgress(null);
            return;
          }
          const errMsg = task.error || '生成修订对比文档失败';
          patchWorkspaceSnapshot({ revLoading: false, revTaskProgress: null, revError: errMsg });
          setRevLoading(false);
          setRevTaskProgress(null);
          setRevError(errMsg);
          return;
        } catch (e) {
          const status = (e as { response?: { status?: number } })?.response?.status;
          if (status === 401 || status === 403 || status === 404) {
            const errMsg =
              status === 404
                ? '修订对比任务已过期或不存在，请重新生成'
                : '登录状态已失效或暂无权限查看该任务，请重新登录后重试';
            patchWorkspaceSnapshot({ revLoading: false, revTaskProgress: null, revError: errMsg });
            if (mountedRef.current) {
              setRevLoading(false);
              setRevTaskProgress(null);
              setRevError(errMsg);
            }
            return;
          }
          consecutiveErrors += 1;
          if (consecutiveErrors >= 5) {
            const errMsg = getApiErrorMessage(e, '无法获取修订对比进度，请检查网络或服务状态后重试');
            patchWorkspaceSnapshot({ revLoading: false, revTaskProgress: null, revError: errMsg });
            if (mountedRef.current) {
              setRevLoading(false);
              setRevTaskProgress(null);
              setRevError(errMsg);
            }
            return;
          }
        }
      }
    },
    [patchWorkspaceSnapshot],
  );

  const handleCancelFormatTask = useCallback(
    async (taskId: string, isRevision: boolean) => {
      if (isRevision) {
        revPollTokenRef.current += 1;
      } else {
        docPollTokenRef.current += 1;
      }
      try {
        await tasksApi.cancel(taskId);
      } catch {
        // 忽略已终态任务取消异常
      }
      useTaskStore.getState().markTaskConsumed(taskId);
      if (isRevision) {
        setRevLoading(false);
        setRevTaskProgress(null);
        patchWorkspaceSnapshot({ revLoading: false, revTaskProgress: null });
      } else {
        setLoading(false);
        setTaskProgress(null);
        patchWorkspaceSnapshot({ loading: false, taskProgress: null });
      }
    },
    [patchWorkspaceSnapshot],
  );

  // 挂载时自动恢复后台进行中或刚完成的 doc_format / doc_revision 任务
  useEffect(() => {
    let active = true;
    const restoreTasks = async () => {
      try {
        const res = await tasksApi.list({
          task_types: ['doc_format', 'doc_revision'],
          projectless_only: true,
        });
        if (!active || !mountedRef.current) return;
        const activeTasks = Array.isArray(res.data?.active_tasks) ? res.data.active_tasks : [];
        const latestByType = res.data?.latest_by_type || {};

        const activeDoc = activeTasks.find((t) => t.task_type === 'doc_format');
        if (activeDoc?.task_id) {
          const tool = normalizeFormatTool(activeDoc.meta?.tool);
          const initProg: FormatTaskProgress = {
            taskId: activeDoc.task_id,
            tool,
            progress: typeof activeDoc.progress === 'number' ? activeDoc.progress : 0.1,
            message: activeDoc.progress_message || '正在后台处理文档...',
            elapsedSeconds: typeof activeDoc.elapsed_seconds === 'number' ? activeDoc.elapsed_seconds : 0,
            filename: typeof activeDoc.meta?.filename === 'string' ? activeDoc.meta.filename : undefined,
          };
          void pollDocFormatTask(activeDoc.task_id, tool, initProg);
        } else {
          const latestDoc = latestByType.doc_format;
          if (latestDoc?.task_id && !useTaskStore.getState().isTaskConsumed(latestDoc.task_id)) {
            useTaskStore.getState().markTaskConsumed(latestDoc.task_id);
            const tool = normalizeFormatTool(latestDoc.meta?.tool);
            if (latestDoc.status === 'completed') {
              try {
                const full = await tasksApi.get(latestDoc.task_id);
                if (active && mountedRef.current) {
                  applyDocFormatCompleted(tool, full.data?.result);
                }
              } catch {
                // 忽略
              }
            } else if (latestDoc.status === 'failed' && latestDoc.error) {
              patchWorkspaceSnapshot({ loading: false, taskProgress: null, error: latestDoc.error });
              setLoading(false);
              setTaskProgress(null);
              setError(latestDoc.error);
            } else {
              patchWorkspaceSnapshot({ loading: false, taskProgress: null });
              setLoading(false);
              setTaskProgress(null);
            }
          } else {
            const snap = useTaskStore.getState().getPageSnapshot<FormatWorkspaceSnapshot>(FORMAT_SNAPSHOT_KEY);
            if (snap?.loading || snap?.taskProgress) {
              patchWorkspaceSnapshot({ loading: false, taskProgress: null });
              setLoading(false);
              setTaskProgress(null);
            }
          }
        }

        const activeRev = activeTasks.find((t) => t.task_type === 'doc_revision');
        if (activeRev?.task_id) {
          const initProg: FormatTaskProgress = {
            taskId: activeRev.task_id,
            tool: 'revision',
            progress: typeof activeRev.progress === 'number' ? activeRev.progress : 0.1,
            message: activeRev.progress_message || '正在后台生成修订痕迹文档...',
            elapsedSeconds: typeof activeRev.elapsed_seconds === 'number' ? activeRev.elapsed_seconds : 0,
            filename: typeof activeRev.meta?.filename === 'string' ? activeRev.meta.filename : undefined,
          };
          void pollRevisionTask(activeRev.task_id, initProg);
        } else {
          const latestRev = latestByType.doc_revision;
          if (latestRev?.task_id && !useTaskStore.getState().isTaskConsumed(latestRev.task_id)) {
            useTaskStore.getState().markTaskConsumed(latestRev.task_id);
            if (latestRev.status === 'completed') {
              try {
                const full = await tasksApi.get(latestRev.task_id);
                if (active && mountedRef.current) {
                  const body = (full.data?.result && typeof full.data.result === 'object'
                    ? full.data.result
                    : {}) as Record<string, unknown>;
                  if (body.success === false) {
                    const errMsg = String(body.error || '生成修订对比文档失败');
                    patchWorkspaceSnapshot({ revLoading: false, revTaskProgress: null, revError: errMsg });
                    setRevLoading(false);
                    setRevTaskProgress(null);
                    setRevError(errMsg);
                  } else {
                    const payload = unwrapFormatBody(body);
                    patchWorkspaceSnapshot({ revLoading: false, revTaskProgress: null, revError: '', revResult: payload });
                    setRevLoading(false);
                    setRevTaskProgress(null);
                    setRevError('');
                    setRevResult(payload);
                  }
                }
              } catch {
                // 忽略
              }
            } else if (latestRev.status === 'failed' && latestRev.error) {
              patchWorkspaceSnapshot({ revLoading: false, revTaskProgress: null, revError: latestRev.error });
              setRevLoading(false);
              setRevTaskProgress(null);
              setRevError(latestRev.error);
            } else {
              patchWorkspaceSnapshot({ revLoading: false, revTaskProgress: null });
              setRevLoading(false);
              setRevTaskProgress(null);
            }
          } else {
            const snap = useTaskStore.getState().getPageSnapshot<FormatWorkspaceSnapshot>(FORMAT_SNAPSHOT_KEY);
            if (snap?.revLoading || snap?.revTaskProgress) {
              patchWorkspaceSnapshot({ revLoading: false, revTaskProgress: null });
              setRevLoading(false);
              setRevTaskProgress(null);
            }
          }
        }
      } catch {
        // 忽略任务探测失败
      }
    };
    void restoreTasks();
    return () => {
      active = false;
    };
  }, [applyDocFormatCompleted, patchWorkspaceSnapshot, pollDocFormatTask, pollRevisionTask]);

  useEffect(() => {
    const urlTab = searchParams.get('tab');
    if (urlTab === 'config') {
      const targetTpl = searchParams.get('template')?.trim();
      navigate(
        targetTpl
          ? `/settings?tab=templates&template=${encodeURIComponent(targetTpl)}`
          : '/settings?tab=templates',
        { replace: true },
      );
      return;
    }
    if (urlTab === 'format' || urlTab === 'check' || urlTab === 'diff' || urlTab === 'revision') {
      setPageTab(urlTab);
      if (urlTab === 'check') setMode('check');
      else if (urlTab === 'diff') setMode('diff');
      else if (urlTab === 'format') setMode(formatSubMode);
    }
  }, [searchParams, formatSubMode, navigate]);

  const handleSelectTab = (nextTab: PageTab) => {
    const nextMode: FormatMode =
      nextTab === 'check' ? 'check' : nextTab === 'diff' ? 'diff' : nextTab === 'format' ? formatSubMode : mode;
    setPageTab(nextTab);
    setError('');
    setMode(nextMode);
    patchWorkspaceSnapshot({ pageTab: nextTab, mode: nextMode, error: '' });

    const nextParams = new URLSearchParams(searchParams);
    nextParams.set('tab', nextTab);
    setSearchParams(nextParams, { replace: true });
  };

  const handleSelectSubMode = (sub: FormatSubMode) => {
    setFormatSubMode(sub);
    setMode(sub);
    setError('');
    patchWorkspaceSnapshot({ formatSubMode: sub, mode: sub, error: '' });
  };

  const loadTemplates = useCallback(async () => {
    try {
      const res = await formatApi.listTemplates();
      const rawList = Array.isArray(res.data?.templates) ? (res.data.templates as StyleTemplateItem[]) : [];
      const nextList = rawList.length > 0 ? rawList : FALLBACK_TEMPLATES;
      if (mountedRef.current) {
        setTemplates(nextList);
        setTemplate((prev) => (nextList.some((t) => t.name === prev) ? prev : DEFAULT_TEMPLATE_NAME));
      }
    } catch (e) {
      console.error('加载模板列表失败', e);
    }
  }, []);

  useEffect(() => {
    void loadTemplates();
  }, [loadTemplates]);

  const acceptMainDocxFile = (selected: File | null | undefined) => {
    if (!selected) return;
    if (!selected.name.toLowerCase().endsWith('.docx')) {
      const msg = '仅支持 .docx 格式的 Word 文件；若是 .doc 或 .wps 文件，请先在 Word / WPS 中「另存为 .docx」后再上传';
      setError(msg);
      patchWorkspaceSnapshot({ error: msg });
      return;
    }
    // 重选文件时递增请求序号并重置 loading，防止旧文件在途请求返回后覆写新文件结果
    formatExecSeq += 1;
    cachedFormatFiles.file = selected;
    setFile(selected);
    setLoading(false);
    setError('');
    setCheckResult(null);
    setDiffResult(null);
    setFormatResult(null);
    setPdfResult(null);
    setBeautifyResult(null);
    patchWorkspaceSnapshot({
      fileName: selected.name,
      fileSize: selected.size,
      loading: false,
      error: '',
      checkResult: null,
      diffResult: null,
      formatResult: null,
      pdfResult: null,
      beautifyResult: null,
    });
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    try {
      acceptMainDocxFile(e.target.files?.[0]);
    } finally {
      e.target.value = '';
    }
  };

  const acceptRevisionFile = (selected: File | null | undefined, slot: 'orig' | 'new') => {
    if (!selected) return;
    if (!selected.name.toLowerCase().endsWith('.docx')) {
      const prefix = slot === 'orig' ? '原版标书' : '修改版标书';
      const msg = `${prefix}仅支持 .docx 格式的 Word 文件；若是 .doc 或 .wps 文件，请先另存为 .docx 后再上传`;
      setRevError(msg);
      patchWorkspaceSnapshot({ revError: msg });
      return;
    }
    formatRevSeq += 1;
    if (slot === 'orig') {
      cachedFormatFiles.revOrigFile = selected;
      setRevOrigFile(selected);
    } else {
      cachedFormatFiles.revNewFile = selected;
      setRevNewFile(selected);
    }
    setRevLoading(false);
    setRevError('');
    setRevResult(null);
    patchWorkspaceSnapshot({
      ...(slot === 'orig'
        ? { revOrigFileName: selected.name, revOrigFileSize: selected.size }
        : { revNewFileName: selected.name, revNewFileSize: selected.size }),
      revLoading: false,
      revError: '',
      revResult: null,
    });
  };

  const handleSafeDownload = async (
    downloadKey: string,
    outputPath: string,
    fileName: string,
    mimeType: string,
    onErr: (msg: string) => void,
  ) => {
    if (downloadingKey) return;
    setDownloadingKey(downloadKey);
    try {
      const res = await formatApi.downloadFile(outputPath);
      const blob = new Blob([res.data as unknown as BlobPart], { type: mimeType });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = fileName;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 3000);
    } catch (err: unknown) {
      onErr(getApiErrorMessage(err, '下载失败：文件可能已过期，请重新生成后再下载'));
    } finally {
      if (mountedRef.current) {
        setDownloadingKey(null);
      }
    }
  };

  const handleExecute = async (overrideMode?: FormatMode) => {
    if (!file) {
      setError('请先上传 .docx 文件');
      patchWorkspaceSnapshot({ error: '请先上传 .docx 文件' });
      return;
    }
    const seq = ++formatExecSeq;
    const targetMode = overrideMode ?? mode;
    const targetTemplate = template;
    const targetFile = file;

    setAppliedTemplate(targetTemplate);
    setLoading(true);
    setError('');
    setCheckResult(null);
    setDiffResult(null);
    setFormatResult(null);
    setPdfResult(null);
    setBeautifyResult(null);
    patchWorkspaceSnapshot({
      loading: true,
      mode: targetMode,
      template: targetTemplate,
      appliedTemplate: targetTemplate,
      fileName: targetFile.name,
      fileSize: targetFile.size,
      taskProgress: null,
      error: '',
      checkResult: null,
      diffResult: null,
      formatResult: null,
      pdfResult: null,
      beautifyResult: null,
    });

    try {
      const res =
        targetMode === 'check'
          ? await formatApi.checkFormat(targetFile, targetTemplate, { asyncMode: true })
          : targetMode === 'diff'
            ? await formatApi.diffFormat(targetFile, targetTemplate, { asyncMode: true })
            : targetMode === 'beautify'
              ? await formatApi.beautify(targetFile, { asyncMode: true })
              : targetMode === 'pdf'
                ? await formatApi.exportPdf(targetFile, targetTemplate, { asyncMode: true })
                : await formatApi.format(targetFile, targetTemplate, 'format', { asyncMode: true });

      if (formatExecSeq !== seq) return;
      const body = (res.data || {}) as Record<string, unknown>;
      if (typeof body.task_id === 'string' && body.task_id) {
        const taskId = body.task_id;
        useTaskStore.getState().notifyTaskStarted({
          task_id: taskId,
          task_type: 'doc_format',
          status: (body.status as BackgroundTaskResponse['status']) || 'running',
          progress: 0.08,
          progress_message: '正在提交文档处理任务...',
          project_id: null,
          meta: { tool: targetMode, filename: targetFile.name },
        });
        const initProg: FormatTaskProgress = {
          taskId,
          tool: targetMode,
          progress: 0.08,
          message: '正在初始化文档处理任务...',
          elapsedSeconds: 0,
          filename: targetFile.name,
        };
        await pollDocFormatTask(taskId, targetMode, initProg);
        return;
      }

      // 兼容旧后端同步响应
      applyDocFormatCompleted(targetMode, body);
    } catch (e: unknown) {
      if (formatExecSeq !== seq) return;
      const errMsg = getApiErrorMessage(e, '操作失败');
      patchWorkspaceSnapshot({ loading: false, taskProgress: null, error: errMsg });
      if (mountedRef.current) {
        setError(errMsg);
        setLoading(false);
        setTaskProgress(null);
      }
    }
  };

  const formatSubOptions: Array<{ key: FormatSubMode; label: string; icon: React.ReactNode; desc: string }> = [
    { key: 'format', label: '一键排版 (.docx)', icon: <Wand2 size={14} />, desc: '按选定样式模板自动重排 Word' },
    { key: 'pdf', label: '排版转 PDF', icon: <FileText size={14} />, desc: '应用模板并输出带目录书签的 PDF' },
    { key: 'beautify', label: '深度精细美化', icon: <Palette size={14} />, desc: '清理重复编号、精修多级小标题与段落缩进' },
  ];

  const getExecuteLabel = (): string => {
    if (loading) return '处理中...';
    if (mode === 'check') return '开始格式检查';
    if (mode === 'diff') return '执行前后对比';
    if (mode === 'pdf') return '排版并导出 PDF';
    if (mode === 'beautify') return '执行深度精细美化';
    return '开始一键排版';
  };

  const handleOneClickFormatFix = () => {
    setPageTab('format');
    setFormatSubMode('format');
    setMode('format');
    const nextParams = new URLSearchParams(searchParams);
    nextParams.set('tab', 'format');
    setSearchParams(nextParams, { replace: true });
    if (file) {
      void handleExecute('format');
    } else {
      setError('请先重新选择 .docx 文件后再执行一键排版');
    }
  };

  const renderCheckResult = () => {
    if (!checkResult) return null;
    const data = checkResult as Record<string, unknown>;
    const issues = (data.issues || []) as FormatIssue[];
    const complianceRate = (data.compliance_rate as number) || 0;
    const fontIssues = (data.font_issues as number) || 0;
    const sizeIssues = (data.size_issues as number) || 0;
    const marginIssues = (data.margin_issues as number) || 0;

    const rateAccent = complianceRate >= 90
      ? 'bm-kpi-accent-success'
      : complianceRate >= 60
        ? 'bm-kpi-accent-warning'
        : 'bm-kpi-accent-danger';
    const rateColor = complianceRate >= 90
      ? 'var(--color-success)'
      : complianceRate >= 60
        ? 'var(--color-warning)'
        : 'var(--color-danger)';

    const getIssueTypeMeta = (type: string): { label: string; cls: string } => {
      if (type === 'font_mismatch') return { label: '字体', cls: 'bm-badge-danger' };
      if (type === 'size_mismatch') return { label: '字号', cls: 'bm-badge-warning' };
      if (type === 'indent_missing') return { label: '缩进', cls: 'bm-badge-primary' };
      if (type === 'bold_mismatch') return { label: '加粗', cls: 'bm-badge-neutral' };
      return { label: '边距', cls: 'bm-badge-primary' };
    };

    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
        <div className="bm-kpi-grid">
          <div className={`bm-kpi-card ${rateAccent}`}>
            <span className="bm-kpi-label">合规率</span>
            <div className="bm-kpi-value" style={{ color: rateColor }}>{complianceRate}%</div>
            <span className="bm-kpi-meta">模板符合程度</span>
          </div>
          <div className={`bm-kpi-card ${fontIssues > 0 ? 'bm-kpi-accent-danger' : 'bm-kpi-accent-neutral'}`}>
            <span className="bm-kpi-label">字体问题</span>
            <div className="bm-kpi-value" style={{ color: fontIssues > 0 ? 'var(--color-danger)' : 'var(--color-text)' }}>
              {fontIssues}
            </div>
            <span className="bm-kpi-meta">{fontIssues > 0 ? '需统一字体族' : '全部符合'}</span>
          </div>
          <div className={`bm-kpi-card ${sizeIssues > 0 ? 'bm-kpi-accent-warning' : 'bm-kpi-accent-neutral'}`}>
            <span className="bm-kpi-label">字号问题</span>
            <div className="bm-kpi-value" style={{ color: sizeIssues > 0 ? 'var(--color-warning)' : 'var(--color-text)' }}>
              {sizeIssues}
            </div>
            <span className="bm-kpi-meta">{sizeIssues > 0 ? '字号存在偏差' : '全部符合'}</span>
          </div>
          <div className={`bm-kpi-card ${marginIssues > 0 ? 'bm-kpi-accent-primary' : 'bm-kpi-accent-neutral'}`}>
            <span className="bm-kpi-label">边距问题</span>
            <div className="bm-kpi-value" style={{ color: marginIssues > 0 ? 'var(--color-primary)' : 'var(--color-text)' }}>
              {marginIssues}
            </div>
            <span className="bm-kpi-meta">{marginIssues > 0 ? '版心需校准' : '全部符合'}</span>
          </div>
        </div>

        {issues.length > 0 ? (
          <div>
            <div className="bm-card-header" style={{ marginBottom: '10px', flexWrap: 'wrap', gap: '8px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <h4 className="bm-section-title" style={{ fontSize: '14px' }}>问题详情</h4>
                <span className="bm-section-meta">
                  共 {issues.length} 处{issues.length > 50 ? '（展示前 50 处）' : ''}
                </span>
              </div>
              <button
                type="button"
                disabled={loading || !file}
                onClick={handleOneClickFormatFix}
                title={file ? `使用「${template}」模板自动修复上述格式偏差` : '请先重新选择文件'}
                className="bm-btn bm-btn-primary bm-btn-sm"
              >
                <Wand2 size={13} />
                <span>一键按「{template}」自动排版</span>
              </button>
            </div>
            <div
              className="bm-table-wrap"
              style={{
                maxHeight: '360px',
                overflowY: 'auto',
                overflowX: 'auto',
                maxWidth: '100%',
                WebkitOverflowScrolling: 'touch',
              }}
            >
              <table className="bm-table">
                <thead>
                  <tr>
                    <th style={{ width: '82px' }}>类型</th>
                    <th style={{ width: '130px' }}>期望值</th>
                    <th style={{ width: '130px' }}>实际值</th>
                    <th>文本位置与预览</th>
                  </tr>
                </thead>
                <tbody>
                  {issues.slice(0, 50).map((issue, idx) => {
                    const meta = getIssueTypeMeta(issue.type);
                    return (
                      <tr key={idx}>
                        <td>
                          <span className={`bm-badge ${meta.cls}`}>{meta.label}</span>
                        </td>
                        <td style={{ color: 'var(--color-text)', fontWeight: 500 }}>{issue.expected}</td>
                        <td style={{ color: 'var(--color-danger)', fontWeight: 500 }}>{issue.actual}</td>
                        <td style={{ color: 'var(--color-text-secondary)', maxWidth: '240px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {issue.text_preview || issue.detail || '-'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        ) : (
          <div className="bm-callout bm-callout-success">
            <CheckCircle size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
            <span>未检出格式不合规问题，当前文档符合所选排版样式模板规范。</span>
          </div>
        )}
      </div>
    );
  };

  const renderDiffResult = () => {
    if (!diffResult) return null;
    const data = diffResult as Record<string, unknown>;
    const diffs = (data.diffs || []) as FormatDiff[];
    const diffCount = (data.diff_count as number) || 0;
    const autoFixable = (data.auto_fixable as number) || 0;

    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', minWidth: 0, maxWidth: '100%' }}>
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: isMobile ? '1fr' : 'repeat(2, minmax(0, 1fr))',
            gap: '12px',
          }}
        >
          <div className={`bm-kpi-card ${diffCount > 0 ? 'bm-kpi-accent-danger' : 'bm-kpi-accent-success'}`}>
            <span className="bm-kpi-label">检出格式差异</span>
            <div className="bm-kpi-value" style={{ color: diffCount > 0 ? 'var(--color-danger)' : 'var(--color-success)' }}>
              {diffCount}{' '}
              <span style={{ fontSize: '13px', fontWeight: 500, color: 'var(--color-text-secondary)' }}>处</span>
            </div>
            <span className="bm-kpi-meta">与目标模板标准逐项比对结果</span>
          </div>
          <div className={`bm-kpi-card ${autoFixable > 0 ? 'bm-kpi-accent-success' : 'bm-kpi-accent-neutral'}`}>
            <span className="bm-kpi-label">支持一键自动修正</span>
            <div className="bm-kpi-value" style={{ color: autoFixable > 0 ? 'var(--color-success)' : 'var(--color-text)' }}>
              {autoFixable}{' '}
              <span style={{ fontSize: '13px', fontWeight: 500, color: 'var(--color-text-secondary)' }}>处</span>
            </div>
            <span className="bm-kpi-meta">可切回「一键排版」自动对齐</span>
          </div>
        </div>

        {diffs.length > 0 ? (
          <div>
            <div className="bm-card-header" style={{ marginBottom: '10px', flexWrap: 'wrap', gap: '8px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <h4 className="bm-section-title" style={{ fontSize: '14px' }}>差异明细对照</h4>
                <span className="bm-section-meta">
                  共 {diffs.length} 处{diffs.length > 100 ? '（展示前 100 处）' : ''}
                </span>
              </div>
              <button
                type="button"
                disabled={loading || !file}
                onClick={handleOneClickFormatFix}
                title={file ? `使用「${template}」模板自动对齐上述格式差异` : '请先重新选择文件'}
                className="bm-btn bm-btn-primary bm-btn-sm"
              >
                <Wand2 size={13} />
                <span>一键按「{template}」自动排版</span>
              </button>
            </div>
            <div
              className="bm-table-wrap"
              style={{
                maxHeight: '400px',
                overflowY: 'auto',
                overflowX: 'auto',
                maxWidth: '100%',
                WebkitOverflowScrolling: 'touch',
              }}
            >
              <table className="bm-table">
                <thead>
                  <tr>
                    <th>定位位置</th>
                    <th style={{ width: '110px' }}>样式属性</th>
                    <th style={{ width: '140px' }}>模板期望</th>
                    <th style={{ width: '140px' }}>文档实际</th>
                  </tr>
                </thead>
                <tbody>
                  {diffs.slice(0, 100).map((diff, idx) => (
                    <tr key={idx}>
                      <td style={{ color: 'var(--color-text-body)', maxWidth: '220px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {diff.location}
                      </td>
                      <td>
                        <span className="bm-badge bm-badge-neutral">{diff.property}</span>
                      </td>
                      <td style={{ color: 'var(--color-success)', fontWeight: 500 }}>{diff.expected}</td>
                      <td style={{ color: 'var(--color-danger)', fontWeight: 500 }}>{diff.actual}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : (
          <div className="bm-callout bm-callout-success">
            <CheckCircle size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
            <span>文档与目标模板完全一致，未发现需要调整的格式差异。</span>
          </div>
        )}
      </div>
    );
  };

  const renderFormatResult = () => {
    if (!formatResult) return null;
    const data = formatResult as Record<string, unknown>;
    const stats = (data.stats as Record<string, unknown>) || {};

    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
        <div className="bm-callout bm-callout-success" style={{ alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 600, flex: '1 1 240px', minWidth: 0 }}>
            <CheckCircle size={17} />
            <span>一键排版已完成，已应用模板「{String(data.active_template || data.template || appliedTemplate || template)}」规范</span>
          </div>
          {data.output_path ? (
            <button
              type="button"
              disabled={downloadingKey === 'format'}
              onClick={() =>
                void handleSafeDownload(
                  'format',
                  data.output_path as string,
                  (data.file_name as string) || 'formatted.docx',
                  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                  setError,
                )
              }
              className="bm-btn bm-btn-primary bm-btn-sm"
            >
              {downloadingKey === 'format' ? (
                <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
              ) : (
                <Download size={14} />
              )}
              <span>{downloadingKey === 'format' ? '下载中...' : '下载排版后文件'}</span>
            </button>
          ) : null}
        </div>

        <div className="bm-kpi-grid">
          <div className="bm-kpi-card bm-kpi-accent-primary">
            <span className="bm-kpi-label">处理段落</span>
            <div className="bm-kpi-value">{(stats.paragraphs as number) || 0}</div>
            <span className="bm-kpi-meta">总扫描段落数</span>
          </div>
          <div className="bm-kpi-card bm-kpi-accent-success">
            <span className="bm-kpi-label">标题格式化</span>
            <div className="bm-kpi-value">{(stats.headings as number) || 0}</div>
            <span className="bm-kpi-meta">大纲与层级对齐</span>
          </div>
          <div className="bm-kpi-card bm-kpi-accent-neutral">
            <span className="bm-kpi-label">正文格式化</span>
            <div className="bm-kpi-value">{(stats.body as number) || 0}</div>
            <span className="bm-kpi-meta">字体行距与缩进</span>
          </div>
          <div className="bm-kpi-card bm-kpi-accent-neutral">
            <span className="bm-kpi-label">表格格式化</span>
            <div className="bm-kpi-value">{(stats.tables as number) || 0}</div>
            <span className="bm-kpi-meta">表头与统一边框</span>
          </div>
        </div>
      </div>
    );
  };

  const renderPdfResult = () => {
    if (!pdfResult) return null;
    const data = pdfResult as Record<string, unknown>;

    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
        <div className="bm-callout bm-callout-success" style={{ alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 600 }}>
            <CheckCircle size={17} />
            <span>排版转 PDF 已完成</span>
          </div>
          {data.output_path ? (
            <button
              type="button"
              disabled={downloadingKey === 'pdf'}
              onClick={() =>
                void handleSafeDownload(
                  'pdf',
                  data.output_path as string,
                  (data.file_name as string) || 'formatted.pdf',
                  'application/pdf',
                  setError,
                )
              }
              className="bm-btn bm-btn-primary bm-btn-sm"
            >
              {downloadingKey === 'pdf' ? (
                <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
              ) : (
                <Download size={14} />
              )}
              <span>{downloadingKey === 'pdf' ? '下载中...' : '下载 PDF 文件'}</span>
            </button>
          ) : null}
        </div>

        <div className="bm-kpi-grid bm-kpi-grid-3">
          <div className="bm-kpi-card bm-kpi-accent-primary">
            <span className="bm-kpi-label">总页数</span>
            <div className="bm-kpi-value">{Number(data.page_count || 0)}</div>
            <span className="bm-kpi-meta">导出成稿页数</span>
          </div>
          <div className="bm-kpi-card bm-kpi-accent-success">
            <span className="bm-kpi-label">目录书签</span>
            <div className="bm-kpi-value">{Number(data.bookmark_count || 0)}</div>
            <span className="bm-kpi-meta">已嵌入 PDF 大纲</span>
          </div>
          <div className="bm-kpi-card bm-kpi-accent-neutral">
            <span className="bm-kpi-label">转换方式</span>
            <div className="bm-kpi-value" style={{ fontSize: '18px' }}>
              {(() => {
                const rawMethod = String(data.method || 'auto').toLowerCase();
                if (rawMethod === 'auto') return '自动转换';
                if (rawMethod.includes('libreoffice') || rawMethod.includes('soffice')) return 'LibreOffice 引擎';
                if (rawMethod.includes('wps')) return 'WPS 引擎';
                if (rawMethod.includes('word') || rawMethod.includes('com')) return 'Microsoft Word 引擎';
                if (rawMethod.includes('reportlab') || rawMethod.includes('weasyprint')) return '内置排版引擎';
                return String(data.method);
              })()}
            </div>
            <span className="bm-kpi-meta">标准排版转 PDF</span>
          </div>
        </div>
      </div>
    );
  };

  const renderBeautifyResult = () => {
    if (!beautifyResult) return null;
    const data = beautifyResult as Record<string, unknown>;
    const report = (data.report as Record<string, unknown>) || {};

    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
        <div className="bm-callout bm-callout-success" style={{ alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 600 }}>
            <Palette size={17} />
            <span>深度精细美化已完成</span>
          </div>
          {data.output_path ? (
            <button
              type="button"
              disabled={downloadingKey === 'beautify'}
              onClick={() =>
                void handleSafeDownload(
                  'beautify',
                  data.output_path as string,
                  (data.file_name as string) || 'beautified.docx',
                  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                  setError,
                )
              }
              className="bm-btn bm-btn-primary bm-btn-sm"
            >
              {downloadingKey === 'beautify' ? (
                <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
              ) : (
                <Download size={14} />
              )}
              <span>{downloadingKey === 'beautify' ? '下载中...' : '下载美化后文件'}</span>
            </button>
          ) : null}
        </div>

        <div className="bm-kpi-grid bm-kpi-grid-3">
          <div className="bm-kpi-card bm-kpi-accent-primary">
            <span className="bm-kpi-label">四级标题美化</span>
            <div className="bm-kpi-value">{(report.h4_applied as number) || 0}</div>
          </div>
          <div className="bm-kpi-card bm-kpi-accent-primary">
            <span className="bm-kpi-label">五级标题美化</span>
            <div className="bm-kpi-value">{(report.h5_applied as number) || 0}</div>
          </div>
          <div className="bm-kpi-card bm-kpi-accent-neutral">
            <span className="bm-kpi-label">重复前缀清理</span>
            <div className="bm-kpi-value">{(report.dup_stripped as number) || 0}</div>
          </div>
          <div className="bm-kpi-card bm-kpi-accent-neutral">
            <span className="bm-kpi-label">正文缩进应用</span>
            <div className="bm-kpi-value">{(report.body_indent as number) || 0}</div>
          </div>
          <div className="bm-kpi-card bm-kpi-accent-success">
            <span className="bm-kpi-label">编号优化</span>
            <div className="bm-kpi-value">{((report.num_optimizations as unknown[]) || []).length}</div>
          </div>
          <div className="bm-kpi-card bm-kpi-accent-success">
            <span className="bm-kpi-label">样式优化</span>
            <div className="bm-kpi-value">{((report.style_optimizations as unknown[]) || []).length}</div>
          </div>
        </div>
      </div>
    );
  };

  const renderDocumentWorkspace = () => {
    const hasAnyResult = Boolean(
      (pageTab === 'check' && checkResult) ||
      (pageTab === 'diff' && diffResult) ||
      (pageTab === 'format' && (formatResult || pdfResult || beautifyResult))
    );

    const workspaceTitle =
      pageTab === 'check'
        ? '格式合规检查结果'
        : pageTab === 'diff'
          ? '排版前后差异对照'
          : '处理与导出结果';

    const emptyHint =
      pageTab === 'check'
        ? '上传 .docx 文档后点击「开始格式检查」'
        : pageTab === 'diff'
          ? '上传 .docx 文档后点击「执行前后对比」'
          : '上传 .docx 文档并选择输出方式后点击执行';

    const isLeftCollapsed = leftPanelCollapsed && hasAnyResult;

    return (
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: isLeftCollapsed || isCompact ? 'minmax(0, 1fr)' : 'minmax(300px, 380px) minmax(0, 1fr)',
          gap: isMobile ? '14px' : '18px',
          alignItems: 'start',
        }}
      >
        {/* Left Control Card（生成结果后可一键收起，右侧表格全宽展示） */}
        {!isLeftCollapsed && (
        <section className="bm-card bm-card-pad" style={{ display: 'flex', flexDirection: 'column', gap: '14px', minWidth: 0 }}>
          <div className="bm-card-header" style={{ marginBottom: 0 }}>
            <h3 className="bm-section-title">
              <Upload size={16} color="var(--color-primary)" />
              <span>文档上传与参数</span>
            </h3>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
              {file && <span className="bm-badge bm-badge-success">已就绪</span>}
              {hasAnyResult && (
                <button
                  type="button"
                  onClick={() => setLeftPanelCollapsed(true)}
                  className="bm-btn bm-btn-ghost bm-btn-sm"
                  style={{ height: '24px', padding: '0 6px', fontSize: '11.5px' }}
                >
                  收起
                </button>
              )}
            </div>
          </div>

          <div
            onClick={() => {
              if (!loading) fileInputRef.current?.click();
            }}
            onDragOver={(e) => {
              e.preventDefault();
              e.stopPropagation();
              if (!loading) setIsDraggingMain(true);
            }}
            onDragLeave={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setIsDraggingMain(false);
            }}
            onDrop={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setIsDraggingMain(false);
              if (!loading && e.dataTransfer.files?.[0]) {
                acceptMainDocxFile(e.dataTransfer.files[0]);
              }
            }}
            style={{
              border: isDraggingMain
                ? '1.5px dashed var(--color-primary)'
                : file
                  ? '1.5px solid var(--color-success-border)'
                  : '1.5px dashed var(--color-border-strong)',
              borderRadius: '10px',
              padding: '22px 16px',
              textAlign: 'center',
              cursor: loading ? 'not-allowed' : 'pointer',
              opacity: loading ? 0.72 : 1,
              transition: 'all var(--transition-fast)',
              background: isDraggingMain
                ? 'var(--color-primary-light)'
                : file
                  ? '#f7fdf9'
                  : 'var(--color-surface-subtle)',
            }}
          >
            <Upload
              size={24}
              color={isDraggingMain ? 'var(--color-primary)' : file ? 'var(--color-success)' : 'var(--color-text-muted)'}
              style={{ margin: '0 auto 8px' }}
            />
            <div style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--color-text)', wordBreak: 'break-all' }}>
              {file ? file.name : '点击或拖入 .docx Word 文件'}
            </div>
            <div
              style={{
                fontSize: '12px',
                color: file ? 'var(--color-success)' : 'var(--color-text-secondary)',
                marginTop: '4px',
              }}
            >
              {file ? `${(file.size / 1024).toFixed(1)} KB（点击或拖入替换）` : '支持拖拽上传，仅限 .docx 格式'}
            </div>
          </div>
          <input ref={fileInputRef} type="file" accept=".docx" disabled={loading} onChange={handleFileChange} style={{ display: 'none' }} />

          {pageTab === 'format' && formatSubMode === 'beautify' ? (
            <div
              style={{
                padding: '10px 12px',
                borderRadius: '8px',
                background: 'var(--color-surface-subtle)',
                border: '1px solid var(--color-border)',
                fontSize: '12px',
                color: 'var(--color-text-secondary)',
                lineHeight: 1.55,
              }}
            >
              <strong style={{ color: 'var(--color-text)' }}>自动精细美化模式：</strong>
              无需选择样式模板，将自动清理标题双重编号、优化四/五级小标题层级与正文首行缩进（不修改原文件）。
            </div>
          ) : (
            <div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px', marginBottom: '6px' }}>
                <label className="bm-label" style={{ marginBottom: 0 }}>目标样式模板</label>
                <Tooltip
                  title={canManageTemplates ? '前往平台设置管理样式模板' : '查看样式模板参数'}
                  content={
                    canManageTemplates
                      ? '在「平台设置 → 样式模板」中查看、修改或新增全站共用排版样式模板'
                      : '在「平台设置 → 样式模板」中查看各样式模板的字体、字号与页边距参数'
                  }
                >
                  <button
                    type="button"
                    onClick={() =>
                      navigate(
                        template
                          ? `/settings?tab=templates&template=${encodeURIComponent(template)}`
                          : '/settings?tab=templates',
                      )
                    }
                    className="bm-btn bm-btn-ghost bm-btn-sm"
                    style={{ height: '24px', padding: '0 6px', color: 'var(--color-primary)' }}
                  >
                    <Settings size={12} />
                    <span>{canManageTemplates ? '编辑 / 管理模板' : '查看样式参数'}</span>
                    <ArrowRight size={11} />
                  </button>
                </Tooltip>
              </div>
              <select
                value={template}
                onChange={(e) => {
                  setTemplate(e.target.value);
                  patchWorkspaceSnapshot({ template: e.target.value });
                }}
                className="bm-select"
              >
                {(templates.length > 0 ? templates : FALLBACK_TEMPLATES).map(t => (
                  <option key={t.name} value={t.name}>
                    {t.description ? `${t.name}（${t.description}）` : t.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          {pageTab === 'format' && (() => {
            const activeSubOpt = formatSubOptions.find((o) => o.key === formatSubMode) || formatSubOptions[0];
            return (
              <div>
                <span className="bm-label" style={{ marginBottom: '6px' }}>输出与处理方式</span>
                <div
                  className={isMobile ? 'bm-segmented bm-scroll-tabs' : 'bm-segmented'}
                  style={{ width: '100%', maxWidth: '100%' }}
                >
                  {formatSubOptions.map((opt) => {
                    const selected = formatSubMode === opt.key;
                    return (
                      <button
                        key={opt.key}
                        type="button"
                        onClick={() => handleSelectSubMode(opt.key)}
                        className={`bm-segmented-item${selected ? ' is-active' : ''}`}
                        style={{ flex: isMobile ? '1 0 auto' : 1, fontSize: '12px', padding: '0 6px' }}
                      >
                        {opt.icon}
                        <span>{opt.label}</span>
                      </button>
                    );
                  })}
                </div>
                {activeSubOpt && (
                  <div style={{ fontSize: '11.5px', color: 'var(--color-text-secondary)', marginTop: '6px', lineHeight: 1.45 }}>
                    {activeSubOpt.desc}
                  </div>
                )}
              </div>
            );
          })()}

          <button
            type="button"
            onClick={() => void handleExecute()}
            disabled={loading || !file}
            className="bm-btn bm-btn-primary bm-btn-lg"
            style={{ width: '100%' }}
          >
            {pageTab === 'check' ? <CheckCircle size={15} /> : pageTab === 'diff' ? <Eye size={15} /> : <Wand2 size={15} />}
            <span>{getExecuteLabel()}</span>
          </button>
        </section>
        )}

        {/* Right Results Card */}
        <section className="bm-card bm-card-pad" style={{ minHeight: isMobile ? '220px' : '360px', minWidth: 0, maxWidth: '100%' }}>
          <div className="bm-card-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              {isLeftCollapsed && (
                <button
                  type="button"
                  onClick={() => setLeftPanelCollapsed(false)}
                  className="bm-btn bm-btn-secondary bm-btn-sm"
                >
                  <Upload size={12} />
                  <span>展开上传与参数</span>
                </button>
              )}
              <h3 className="bm-section-title">
                <FileText size={16} color="var(--color-primary)" />
                <span>{workspaceTitle}</span>
              </h3>
            </div>
            {file && (
              <span
                className="bm-section-meta"
                style={{ maxWidth: isMobile ? '100%' : '260px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
              >
                当前文件：{file.name}
              </span>
            )}
          </div>

          {error && (
            <div className="bm-callout bm-callout-danger" style={{ marginBottom: '16px' }}>
              <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
              <span>{error}</span>
            </div>
          )}

          {loading && (() => {
            const pct = Math.min(100, Math.max(5, Math.round((taskProgress?.progress ?? 0.1) * 100)));
            return (
              <div
                style={{
                  padding: '16px',
                  borderRadius: '10px',
                  border: '1px solid var(--color-primary-border)',
                  background: '#f8fbff',
                  marginBottom: '16px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '10px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 600, fontSize: '13.5px', color: 'var(--color-primary-hover)', flex: '1 1 240px', minWidth: 0 }}>
                    <Loader2 size={15} style={{ animation: 'spin 1s linear infinite' }} />
                    <span>{taskProgress?.message || '正在后台处理文档，请稍候...'}</span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <span className="bm-badge bm-badge-primary" style={{ fontVariantNumeric: 'tabular-nums' }}>
                      {pct}%
                    </span>
                    {typeof taskProgress?.elapsedSeconds === 'number' && taskProgress.elapsedSeconds > 0 && (
                      <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
                        已耗时 {taskProgress.elapsedSeconds.toFixed(1)}s
                      </span>
                    )}
                    {taskProgress?.taskId && (
                      <button
                        type="button"
                        onClick={() => void handleCancelFormatTask(taskProgress.taskId, false)}
                        className="bm-btn bm-btn-secondary bm-btn-sm"
                        style={{ height: '24px', padding: '0 8px' }}
                      >
                        <X size={12} />
                        <span>取消</span>
                      </button>
                    )}
                  </div>
                </div>
                <div
                  role="progressbar"
                  aria-valuenow={pct}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  style={{
                    width: '100%',
                    height: '7px',
                    borderRadius: '999px',
                    background: 'var(--color-surface-muted)',
                    overflow: 'hidden',
                  }}
                >
                  <div
                    style={{
                      width: `${pct}%`,
                      height: '100%',
                      borderRadius: '999px',
                      background: 'var(--color-primary)',
                      transition: 'width 240ms ease',
                    }}
                  />
                </div>
                <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                  后台处理中，切换页面不中断。
                </div>
              </div>
            );
          })()}

          {!hasAnyResult && !error && !loading && (
            <div className="bm-empty" style={{ padding: '56px 24px' }}>
              <FileText size={38} color="var(--color-border-strong)" style={{ marginBottom: '12px' }} />
              <div style={{ fontSize: '14px', fontWeight: 500, color: 'var(--color-text-body)', marginBottom: '6px' }}>
                等待执行操作
              </div>
              <div style={{ fontSize: '13px', color: 'var(--color-text-secondary)', maxWidth: '380px', lineHeight: 1.6 }}>
                {emptyHint}
              </div>
            </div>
          )}

          {pageTab === 'check' && renderCheckResult()}
          {pageTab === 'diff' && renderDiffResult()}
          {pageTab === 'format' && (
            <>
              {renderFormatResult()}
              {renderPdfResult()}
              {renderBeautifyResult()}
            </>
          )}
        </section>
      </div>
    );
  };

  const handleCompareRevisions = async () => {
    if (!revOrigFile || !revNewFile) {
      setRevError('请同时上传原版与修改版两个 .docx 文件');
      patchWorkspaceSnapshot({ revError: '请同时上传原版与修改版两个 .docx 文件' });
      return;
    }
    const seq = ++formatRevSeq;
    const orig = revOrigFile;
    const revised = revNewFile;
    const author = revAuthor.trim() || 'BidMaster-Pro';
    setRevLoading(true);
    setRevError('');
    setRevResult(null);
    patchWorkspaceSnapshot({
      revLoading: true,
      revTaskProgress: null,
      revError: '',
      revResult: null,
      revOrigFileName: orig.name,
      revOrigFileSize: orig.size,
      revNewFileName: revised.name,
      revNewFileSize: revised.size,
      revAuthor: author,
    });
    try {
      const res = await formatApi.compareRevisions(orig, revised, author, { asyncMode: true });
      if (formatRevSeq !== seq) return;
      const body = (res.data || {}) as Record<string, unknown>;
      if (typeof body.task_id === 'string' && body.task_id) {
        const taskId = body.task_id;
        useTaskStore.getState().notifyTaskStarted({
          task_id: taskId,
          task_type: 'doc_revision',
          status: (body.status as BackgroundTaskResponse['status']) || 'running',
          progress: 0.08,
          progress_message: '正在提交双版本修订对比任务...',
          project_id: null,
          meta: { tool: 'revision', filename: `${orig.name} vs ${revised.name}` },
        });
        const initProg: FormatTaskProgress = {
          taskId,
          tool: 'revision',
          progress: 0.08,
          message: '正在加载原版与修改版 Word 文档...',
          elapsedSeconds: 0,
          filename: `${orig.name} vs ${revised.name}`,
        };
        await pollRevisionTask(taskId, initProg);
        return;
      }

      if (body.success === false) {
        const errMsg = String(body.error || '生成修订对比文档失败');
        patchWorkspaceSnapshot({ revLoading: false, revTaskProgress: null, revError: errMsg, revResult: null });
        if (mountedRef.current) {
          setRevError(errMsg);
          setRevLoading(false);
        }
      } else {
        const payload = unwrapFormatBody(body);
        patchWorkspaceSnapshot({ revLoading: false, revTaskProgress: null, revError: '', revResult: payload });
        if (mountedRef.current) {
          setRevResult(payload);
          setRevLoading(false);
        }
      }
    } catch (e: unknown) {
      if (formatRevSeq !== seq) return;
      const errMsg = getApiErrorMessage(e, '生成修订对比文档失败');
      patchWorkspaceSnapshot({ revLoading: false, revTaskProgress: null, revError: errMsg });
      if (mountedRef.current) {
        setRevError(errMsg);
        setRevLoading(false);
        setRevTaskProgress(null);
      }
    }
  };

  const renderRevisionTab = () => (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: isCompact ? 'minmax(0, 1fr)' : 'minmax(320px, 430px) minmax(0, 1fr)',
        gap: isMobile ? '14px' : '18px',
        alignItems: 'start',
      }}
    >
      <section className="bm-card bm-card-pad" style={{ display: 'flex', flexDirection: 'column', gap: '14px', minWidth: 0 }}>
        <div className="bm-card-header" style={{ marginBottom: 0 }}>
          <h3 className="bm-section-title">
            <GitCompareArrows size={16} color="var(--color-primary)" />
            <span>双版本标书修订对比</span>
          </h3>
        </div>

        <div>
          <label className="bm-label">原版标书（.docx）</label>
          <div
            onClick={() => {
              if (!revLoading) revOrigInputRef.current?.click();
            }}
            onDragOver={(e) => {
              e.preventDefault();
              e.stopPropagation();
              if (!revLoading) setIsDraggingOrig(true);
            }}
            onDragLeave={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setIsDraggingOrig(false);
            }}
            onDrop={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setIsDraggingOrig(false);
              if (!revLoading && e.dataTransfer.files?.[0]) {
                acceptRevisionFile(e.dataTransfer.files[0], 'orig');
              }
            }}
            style={{
              border: isDraggingOrig
                ? '1.5px dashed var(--color-primary)'
                : revOrigFile
                  ? '1.5px solid var(--color-success-border)'
                  : '1.5px dashed var(--color-border-strong)',
              borderRadius: '10px',
              padding: '16px 14px',
              textAlign: 'center',
              cursor: revLoading ? 'not-allowed' : 'pointer',
              opacity: revLoading ? 0.72 : 1,
              background: isDraggingOrig
                ? 'var(--color-primary-light)'
                : revOrigFile
                  ? '#f7fdf9'
                  : 'var(--color-surface-subtle)',
            }}
          >
            <div style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text)', wordBreak: 'break-all' }}>
              {revOrigFile ? revOrigFile.name : '点击或拖入原版 .docx'}
            </div>
            <div style={{ fontSize: '12px', color: revOrigFile ? 'var(--color-success)' : 'var(--color-text-secondary)', marginTop: '3px' }}>
              {revOrigFile ? `${(revOrigFile.size / 1024).toFixed(1)} KB` : '修改前的基准版本'}
            </div>
          </div>
          <input
            ref={revOrigInputRef}
            type="file"
            accept=".docx"
            disabled={revLoading}
            style={{ display: 'none' }}
            onChange={(e) => {
              try {
                acceptRevisionFile(e.target.files?.[0], 'orig');
              } finally {
                e.target.value = '';
              }
            }}
          />
        </div>

        <div>
          <label className="bm-label">修改版标书（.docx）</label>
          <div
            onClick={() => {
              if (!revLoading) revNewInputRef.current?.click();
            }}
            onDragOver={(e) => {
              e.preventDefault();
              e.stopPropagation();
              if (!revLoading) setIsDraggingNew(true);
            }}
            onDragLeave={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setIsDraggingNew(false);
            }}
            onDrop={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setIsDraggingNew(false);
              if (!revLoading && e.dataTransfer.files?.[0]) {
                acceptRevisionFile(e.dataTransfer.files[0], 'new');
              }
            }}
            style={{
              border: isDraggingNew
                ? '1.5px dashed var(--color-primary)'
                : revNewFile
                  ? '1.5px solid var(--color-success-border)'
                  : '1.5px dashed var(--color-border-strong)',
              borderRadius: '10px',
              padding: '16px 14px',
              textAlign: 'center',
              cursor: revLoading ? 'not-allowed' : 'pointer',
              opacity: revLoading ? 0.72 : 1,
              background: isDraggingNew
                ? 'var(--color-primary-light)'
                : revNewFile
                  ? '#f7fdf9'
                  : 'var(--color-surface-subtle)',
            }}
          >
            <div style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text)', wordBreak: 'break-all' }}>
              {revNewFile ? revNewFile.name : '点击或拖入修改版 .docx'}
            </div>
            <div style={{ fontSize: '12px', color: revNewFile ? 'var(--color-success)' : 'var(--color-text-secondary)', marginTop: '3px' }}>
              {revNewFile ? `${(revNewFile.size / 1024).toFixed(1)} KB` : '修订后的最新稿件'}
            </div>
          </div>
          <input
            ref={revNewInputRef}
            type="file"
            accept=".docx"
            disabled={revLoading}
            style={{ display: 'none' }}
            onChange={(e) => {
              try {
                acceptRevisionFile(e.target.files?.[0], 'new');
              } finally {
                e.target.value = '';
              }
            }}
          />
        </div>

        <details
          style={{
            padding: '8px 12px',
            borderRadius: '8px',
            background: 'var(--color-surface-subtle)',
            border: '1px solid var(--color-border)',
          }}
        >
          <summary
            style={{
              fontSize: '12px',
              fontWeight: 500,
              color: 'var(--color-text-secondary)',
              cursor: 'pointer',
              userSelect: 'none',
            }}
          >
            高级选项：自定义 Word 修订作者名（当前：{revAuthor || '审阅人'}）
          </summary>
          <div style={{ marginTop: '8px' }}>
            <input
              type="text"
              value={revAuthor}
              onChange={(e) => {
                setRevAuthor(e.target.value);
                patchWorkspaceSnapshot({ revAuthor: e.target.value });
              }}
              placeholder="BidMaster-Pro"
              className="bm-input bm-input-sm"
            />
          </div>
        </details>

        <button
          type="button"
          onClick={() => void handleCompareRevisions()}
          disabled={revLoading || !revOrigFile || !revNewFile}
          className="bm-btn bm-btn-primary bm-btn-lg"
          style={{ width: '100%' }}
        >
          <GitCompareArrows size={15} />
          <span>{revLoading ? '正在生成修订痕迹文档...' : '生成 Word 修订对比文档'}</span>
        </button>
      </section>

      <section className="bm-card bm-card-pad" style={{ minHeight: isMobile ? '220px' : '360px', minWidth: 0, maxWidth: '100%' }}>
        <div className="bm-card-header">
          <h3 className="bm-section-title">
            <FileText size={16} color="var(--color-primary)" />
            <span>修订对比结果</span>
          </h3>
        </div>

        {revError && (
          <div className="bm-callout bm-callout-danger" style={{ marginBottom: '16px' }}>
            <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
            <span>{revError}</span>
          </div>
        )}

        {revLoading && (() => {
          const pct = Math.min(100, Math.max(5, Math.round((revTaskProgress?.progress ?? 0.1) * 100)));
          return (
            <div
              style={{
                padding: '16px',
                borderRadius: '10px',
                border: '1px solid var(--color-primary-border)',
                background: '#f8fbff',
                marginBottom: '16px',
                display: 'flex',
                flexDirection: 'column',
                gap: '10px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 600, fontSize: '13.5px', color: 'var(--color-primary-hover)', flex: '1 1 240px', minWidth: 0 }}>
                  <Loader2 size={15} style={{ animation: 'spin 1s linear infinite' }} />
                  <span>{revTaskProgress?.message || '正在后台生成修订对比文档，请稍候...'}</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span className="bm-badge bm-badge-primary" style={{ fontVariantNumeric: 'tabular-nums' }}>
                    {pct}%
                  </span>
                  {typeof revTaskProgress?.elapsedSeconds === 'number' && revTaskProgress.elapsedSeconds > 0 && (
                    <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
                      已耗时 {revTaskProgress.elapsedSeconds.toFixed(1)}s
                    </span>
                  )}
                  {revTaskProgress?.taskId && (
                    <button
                      type="button"
                      onClick={() => void handleCancelFormatTask(revTaskProgress.taskId, true)}
                      className="bm-btn bm-btn-secondary bm-btn-sm"
                      style={{ height: '24px', padding: '0 8px' }}
                    >
                      <X size={12} />
                      <span>取消</span>
                    </button>
                  )}
                </div>
              </div>
              <div
                role="progressbar"
                aria-valuenow={pct}
                aria-valuemin={0}
                aria-valuemax={100}
                style={{
                  width: '100%',
                  height: '7px',
                  borderRadius: '999px',
                  background: 'var(--color-surface-muted)',
                  overflow: 'hidden',
                }}
              >
                <div
                  style={{
                    width: `${pct}%`,
                    height: '100%',
                    borderRadius: '999px',
                    background: 'var(--color-primary)',
                    transition: 'width 240ms ease',
                  }}
                />
              </div>
              <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                后台对比中，切换页面不中断。
              </div>
            </div>
          );
        })()}

        {!revResult && !revError && !revLoading && (
          <div className="bm-empty" style={{ padding: '56px 24px' }}>
            <GitCompareArrows size={36} color="var(--color-border-strong)" style={{ marginBottom: '12px' }} />
            <div style={{ fontSize: '14px', fontWeight: 500, color: 'var(--color-text-body)', marginBottom: '6px' }}>
              等待上传双版本标书
            </div>
            <div style={{ fontSize: '13px', color: 'var(--color-text-secondary)', maxWidth: '380px', lineHeight: 1.6 }}>
              上传原版与修改版 .docx，生成带 Word 审阅修订痕迹的对比文档
            </div>
          </div>
        )}

        {revResult && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <div className="bm-callout bm-callout-success" style={{ alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 600, flex: '1 1 240px', minWidth: 0 }}>
                <CheckCircle size={17} />
                <span>修订对比文档已生成，可在 Microsoft Word / WPS「审阅」面板逐条接受或拒绝</span>
              </div>
              {revResult.output_path ? (
                <button
                  type="button"
                  disabled={downloadingKey === 'revision'}
                  onClick={() =>
                    void handleSafeDownload(
                      'revision',
                      String(revResult.output_path),
                      String(revResult.file_name || 'revision_compare.docx'),
                      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                      setRevError,
                    )
                  }
                  className="bm-btn bm-btn-primary bm-btn-sm"
                >
                  {downloadingKey === 'revision' ? (
                    <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
                  ) : (
                    <Download size={14} />
                  )}
                  <span>{downloadingKey === 'revision' ? '下载中...' : '下载修订痕迹文档 (.docx)'}</span>
                </button>
              ) : null}
            </div>

            <div className="bm-kpi-grid">
              <div className="bm-kpi-card bm-kpi-accent-success">
                <span className="bm-kpi-label">新增段落</span>
                <div className="bm-kpi-value" style={{ color: 'var(--color-success)' }}>
                  {Number(revResult.added_count || 0)}
                </div>
                <span className="bm-kpi-meta">Word 审阅标为新增</span>
              </div>
              <div className="bm-kpi-card bm-kpi-accent-danger">
                <span className="bm-kpi-label">删除段落</span>
                <div className="bm-kpi-value" style={{ color: 'var(--color-danger)' }}>
                  {Number(revResult.deleted_count || 0)}
                </div>
                <span className="bm-kpi-meta">Word 审阅标为删除</span>
              </div>
              <div className="bm-kpi-card bm-kpi-accent-warning">
                <span className="bm-kpi-label">修改段落</span>
                <div className="bm-kpi-value" style={{ color: 'var(--color-warning)' }}>
                  {Number(revResult.modified_count || 0)}
                </div>
                <span className="bm-kpi-meta">字符级增删对比</span>
              </div>
              <div className="bm-kpi-card bm-kpi-accent-primary">
                <span className="bm-kpi-label">总变更处</span>
                <div className="bm-kpi-value">{Number(revResult.total_changes || 0)}</div>
                <span className="bm-kpi-meta">
                  原 {Number(revResult.original_paragraphs || 0)} 段 → 新 {Number(revResult.revised_paragraphs || 0)} 段
                </span>
              </div>
            </div>
          </div>
        )}
      </section>
    </div>
  );

  const topTabs: Array<{ key: PageTab; label: string; tip: string; icon: React.ReactNode }> = [
    {
      key: 'format',
      label: '一键排版',
      tip: '按模板统一标题、正文、页眉与表格样式',
      icon: <Wand2 size={14} />,
    },
    {
      key: 'check',
      label: '格式检查',
      tip: '扫描页边距、字号与行距偏差（不修改原文件）',
      icon: <CheckCircle size={14} />,
    },
    {
      key: 'diff',
      label: '前后对比',
      tip: '预览按模板排版前后的属性差异明细',
      icon: <Eye size={14} />,
    },
    {
      key: 'revision',
      label: '双版本修订对比',
      tip: '对比两份 Word，生成带审阅修订标记的文档',
      icon: <GitCompareArrows size={14} />,
    },
  ];

  return (
    <div className="bm-page">
      {/* 统一独立工具页头 */}
      <div className="bm-page-header">
        <div className="bm-page-header-main">
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <h2 className="bm-page-title">Word 排版</h2>
            <span className="bm-badge bm-badge-neutral">独立工具</span>
          </div>
          <p className="bm-page-subtitle">
            外部 .docx 一键排版、格式检查、前后对比与双版本修订对比
          </p>
        </div>
        <div className="bm-page-header-actions" style={{ flexWrap: 'wrap' }}>
          <span
            className={`bm-badge ${currentProject ? 'bm-badge-primary' : 'bm-badge-neutral'}`}
            style={{ maxWidth: isMobile ? '100%' : '200px' }}
            title={currentProject ? `当前项目：${currentProject.name}` : '未选择项目'}
          >
            <span className="bm-badge-text">{currentProject ? `当前项目：${currentProject.name}` : '未选择项目'}</span>
          </span>
          <Tooltip
            title="去导出站内项目标书"
            content={
              exportStepAccess.unlocked
                ? '导出软件内生成的项目章节标书'
                : exportStepAccess.disabledReason
            }
          >
            <button
              type="button"
              disabled={!exportStepAccess.unlocked}
              onClick={() => {
                if (exportStepAccess.unlocked) navigate('/export');
              }}
              className="bm-btn bm-btn-secondary"
              style={{ cursor: exportStepAccess.unlocked ? 'pointer' : 'not-allowed' }}
            >
              <span>去导出站内项目标书</span>
              {exportStepAccess.unlocked ? <ArrowRight size={14} /> : <Lock size={13} />}
            </button>
          </Tooltip>
        </div>
      </div>

      {/* 顶部步骤指引 */}
      <PageHelpGuide id="format-help-guide" moduleKey="format" />

      <div className="bm-toolbar">
        <div className={isMobile ? 'bm-segmented bm-scroll-tabs' : 'bm-segmented'} role="tablist" aria-label="Word 排版功能切换">
          {topTabs.map(tab => (
            <Tooltip key={tab.key} title={tab.label} content={tab.tip}>
              <button
                type="button"
                role="tab"
                aria-selected={pageTab === tab.key}
                onClick={() => handleSelectTab(tab.key)}
                className={`bm-segmented-item${pageTab === tab.key ? ' is-active' : ''}`}
              >
                {tab.icon}
                <span>{tab.label}</span>
              </button>
            </Tooltip>
          ))}
        </div>
      </div>

      {pageTab === 'revision'
        ? renderRevisionTab()
        : renderDocumentWorkspace()}
    </div>
  );
}
