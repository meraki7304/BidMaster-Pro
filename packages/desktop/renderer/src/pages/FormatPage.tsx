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
  ChevronRight,
  GitCompareArrows,
  Lock,
  X,
} from 'lucide-react';
import { formatApi, tasksApi, getApiErrorMessage, type BackgroundTaskResponse } from '../services/api';
import { useAppStore } from '../stores/appStore';
import { useTaskStore } from '../stores/taskStore';
import { hasPermission } from '../utils/permissions';
import { getProjectWorkflowState } from '../utils/workflow';
import PageHelpGuide from '../components/common/PageHelpGuide';
import Tooltip from '../components/common/Tooltip';
import {
  DEFAULT_TEMPLATE_NAME,
  FALLBACK_TEMPLATES,
  type StyleTemplateItem,
} from '../components/settings/StyleTemplateSettingsPanel';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Spinner } from '@/components/ui/spinner';
import { Input } from '@/components/ui/input';
import { Alert, AlertAction, AlertDescription, AlertHeader, AlertTitle } from '@/components/ui/alert';
import { Card } from '@/components/ui/card';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Field, FieldLabel } from '@/components/ui/field';
import { Progress } from '@/components/ui/progress';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import KpiCard from '@/components/common/KpiCard';
import PageContainer from '@/components/common/PageContainer';
import PageHeader from '@/components/common/PageHeader';
import SectionHeader from '@/components/common/SectionHeader';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import type { Tone } from '@/lib/tone';
import { cn } from '@/lib/utils';

type FormatMode = 'format' | 'pdf' | 'check' | 'diff' | 'beautify';
type FormatSubMode = 'format' | 'pdf' | 'beautify';
type PageTab = 'format' | 'check' | 'diff' | 'revision';

const FORMAT_SNAPSHOT_KEY = 'format:workspace';
// 修订作者留空时的默认值（摘要、placeholder 与实际提交保持一致）
const DEFAULT_REVISION_AUTHOR = '审阅人';

interface FormatTaskProgress {
  taskId: string;
  tool: FormatMode | 'revision';
  progress: number;
  message: string;
  elapsedSeconds: number;
  filename?: string;
}

interface BusyWordTaskSummary {
  task_id: string;
  task_type?: string;
  operation?: string;
  tool?: string;
  filename?: string;
  template?: string;
  status?: string;
  progress?: number;
  progress_message?: string;
  elapsed_seconds?: number;
}

interface WordTaskBusyState {
  message: string;
  maxConcurrent: number;
  activeTasks: BusyWordTaskSummary[];
}

const WORD_TOOL_LABELS: Record<string, string> = {
  format: '一键排版',
  check: '格式检查',
  diff: '前后对比',
  beautify: '深度精细美化',
  pdf: '排版转 PDF',
  revision: '双版本修订对比',
};

function getWordToolLabel(raw?: string): string {
  const key = String(raw || '').toLowerCase();
  return WORD_TOOL_LABELS[key] || '文档处理';
}

function doesToolMatchTab(tool: FormatMode | 'revision', tab: PageTab): boolean {
  if (tab === 'check') return tool === 'check';
  if (tab === 'diff') return tool === 'diff';
  if (tab === 'revision') return tool === 'revision';
  return tool === 'format' || tool === 'pdf' || tool === 'beautify';
}

function extractWordTaskBusyState(err: unknown): WordTaskBusyState | null {
  const resp = (err as { response?: { status?: number; data?: Record<string, unknown> } })?.response;
  if (!resp || resp.status !== 409 || !resp.data || typeof resp.data !== 'object') return null;
  if (resp.data.code !== 'WORD_TASK_BUSY') return null;
  const activeTasks = Array.isArray(resp.data.active_tasks)
    ? (resp.data.active_tasks as BusyWordTaskSummary[])
    : [];
  const message =
    typeof resp.data.detail === 'string' && resp.data.detail.trim()
      ? resp.data.detail.trim()
      : '当前已有其他 Word 处理任务正在执行，请等待完成或取消后再提交新任务';
  const maxConcurrent =
    typeof resp.data.max_concurrent === 'number' && resp.data.max_concurrent >= 1
      ? resp.data.max_concurrent
      : Math.max(activeTasks.length, 1);
  return { message, maxConcurrent, activeTasks };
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
  const initialTabRef = useRef<PageTab>(initialTab);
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
  const [busyState, setBusyState] = useState<WordTaskBusyState | null>(null);
  const [revBusyState, setRevBusyState] = useState<WordTaskBusyState | null>(null);
  const [cancellingTaskId, setCancellingTaskId] = useState<string | null>(null);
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
        setRevBusyState(null);
        patchWorkspaceSnapshot({ revLoading: false, revTaskProgress: null });
      } else {
        setLoading(false);
        setTaskProgress(null);
        setBusyState(null);
        patchWorkspaceSnapshot({ loading: false, taskProgress: null });
      }
    },
    [patchWorkspaceSnapshot],
  );

  const handleCancelBusyTask = useCallback(
    async (taskId: string) => {
      if (!taskId || cancellingTaskId) return;
      setCancellingTaskId(taskId);
      try {
        await tasksApi.cancel(taskId);
      } catch {
        // 忽略已终态任务取消异常
      } finally {
        useTaskStore.getState().markTaskConsumed(taskId);
        if (mountedRef.current) {
          setCancellingTaskId(null);
          if (taskProgress?.taskId === taskId) {
            docPollTokenRef.current += 1;
            setLoading(false);
            setTaskProgress(null);
            patchWorkspaceSnapshot({ loading: false, taskProgress: null });
          }
          if (revTaskProgress?.taskId === taskId) {
            revPollTokenRef.current += 1;
            setRevLoading(false);
            setRevTaskProgress(null);
            patchWorkspaceSnapshot({ revLoading: false, revTaskProgress: null });
          }
          setBusyState((prev) => {
            if (!prev) return null;
            const remaining = prev.activeTasks.filter((item) => item.task_id !== taskId);
            return remaining.length > 0 ? { ...prev, activeTasks: remaining } : null;
          });
          setRevBusyState((prev) => {
            if (!prev) return null;
            const remaining = prev.activeTasks.filter((item) => item.task_id !== taskId);
            return remaining.length > 0 ? { ...prev, activeTasks: remaining } : null;
          });
        }
      }
    },
    [cancellingTaskId, patchWorkspaceSnapshot, revTaskProgress?.taskId, taskProgress?.taskId],
  );

  const renderBusyAlert = (state: WordTaskBusyState | null) => {
    if (!state) return null;
    return (
      <Alert variant="warning" layout="stacked" role="alert">
        <AlertHeader>
          <AlertTitle>
            <AlertTriangle />
            <span>
              Word 处理任务繁忙（单用户并发上限 {state.maxConcurrent} 个）
            </span>
          </AlertTitle>
        </AlertHeader>
        <div className="text-xs leading-relaxed">{state.message}</div>
        {state.activeTasks.length > 0 && (
          <div className="flex flex-col gap-1.5 rounded-md border border-warning-border/60 bg-card/70 p-2.5 text-xs text-foreground">
            <div className="font-medium text-muted-foreground">当前正在执行的任务（互不串单，可等待完成或取消后重试）：</div>
            {state.activeTasks.map((item) => {
              const pct = Math.min(100, Math.max(5, Math.round((item.progress ?? 0.1) * 100)));
              const label = getWordToolLabel(item.operation || item.tool);
              return (
                <div
                  key={item.task_id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded border border-border/60 bg-background/80 px-2.5 py-1.5"
                >
                  <div className="flex min-w-0 flex-[1_1_180px] flex-wrap items-center gap-1.5">
                    <Badge variant="warning">{label}</Badge>
                    <span className="truncate font-medium" title={item.filename || item.task_id}>
                      {item.filename || '未命名文档'}
                    </span>
                    {item.template ? (
                      <span className="text-muted-foreground">· {item.template}</span>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-2">
                    <Badge variant="neutral" className="tabular-nums">
                      {pct}%
                    </Badge>
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      disabled={cancellingTaskId === item.task_id}
                      onClick={() => void handleCancelBusyTask(item.task_id)}
                      className="h-6 px-2 py-0"
                    >
                      <X />
                      <span>{cancellingTaskId === item.task_id ? '取消中...' : '取消'}</span>
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Alert>
    );
  };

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

        const activeDocTasks = activeTasks.filter((t) => t.task_type === 'doc_format');
        const activeDoc =
          activeDocTasks.find((t) => doesToolMatchTab(normalizeFormatTool(t.meta?.tool), initialTabRef.current)) ||
          activeDocTasks[0];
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
    setBusyState(null);
    setRevBusyState(null);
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
    setBusyState(null);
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
    // 重选文件时递增请求序号并脱离旧任务轮询，防止旧文件在途请求返回后覆写新文件结果
    formatExecSeq += 1;
    docPollTokenRef.current += 1;
    cachedFormatFiles.file = selected;
    setFile(selected);
    setLoading(false);
    setTaskProgress(null);
    setError('');
    setBusyState(null);
    setCheckResult(null);
    setDiffResult(null);
    setFormatResult(null);
    setPdfResult(null);
    setBeautifyResult(null);
    patchWorkspaceSnapshot({
      fileName: selected.name,
      fileSize: selected.size,
      loading: false,
      taskProgress: null,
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
    revPollTokenRef.current += 1;
    if (slot === 'orig') {
      cachedFormatFiles.revOrigFile = selected;
      setRevOrigFile(selected);
    } else {
      cachedFormatFiles.revNewFile = selected;
      setRevNewFile(selected);
    }
    setRevLoading(false);
    setRevTaskProgress(null);
    setRevError('');
    setRevBusyState(null);
    setRevResult(null);
    patchWorkspaceSnapshot({
      ...(slot === 'orig'
        ? { revOrigFileName: selected.name, revOrigFileSize: selected.size }
        : { revNewFileName: selected.name, revNewFileSize: selected.size }),
      revLoading: false,
      revTaskProgress: null,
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
    setBusyState(null);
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
        const reused = body.already_running === true;
        useTaskStore.getState().notifyTaskStarted({
          task_id: taskId,
          task_type: 'doc_format',
          status: (body.status as BackgroundTaskResponse['status']) || 'running',
          progress: 0.08,
          progress_message: reused
            ? '检测到相同文档与参数的任务正在处理中，已自动接续进度...'
            : '正在提交文档处理任务...',
          project_id: null,
          meta: { tool: targetMode, filename: targetFile.name },
        });
        const initProg: FormatTaskProgress = {
          taskId,
          tool: targetMode,
          progress: 0.08,
          message: reused
            ? '检测到相同文档与参数的任务正在处理中，已自动接续进度...'
            : '正在初始化文档处理任务...',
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
      const busy = extractWordTaskBusyState(e);
      if (busy) {
        patchWorkspaceSnapshot({ loading: false, taskProgress: null, error: '' });
        if (mountedRef.current) {
          setBusyState(busy);
          setError('');
          setLoading(false);
          setTaskProgress(null);
        }
        return;
      }
      const errMsg = getApiErrorMessage(e, '操作失败');
      patchWorkspaceSnapshot({ loading: false, taskProgress: null, error: errMsg });
      if (mountedRef.current) {
        setBusyState(null);
        setError(errMsg);
        setLoading(false);
        setTaskProgress(null);
      }
    }
  };

  const formatSubOptions: Array<{ key: FormatSubMode; label: string; icon: React.ReactNode; desc: string }> = [
    { key: 'format', label: '一键排版 (.docx)', icon: <Wand2 className="size-3.5" />, desc: '按选定样式模板自动重排 Word' },
    { key: 'pdf', label: '排版转 PDF', icon: <FileText className="size-3.5" />, desc: '应用模板并输出带目录书签的 PDF' },
    { key: 'beautify', label: '深度精细美化', icon: <Palette className="size-3.5" />, desc: '清理重复编号、精修多级小标题与段落缩进' },
  ];

  const isCurrentTabLoading = loading && (!taskProgress || doesToolMatchTab(taskProgress.tool, pageTab));

  const getExecuteLabel = (): string => {
    if (isCurrentTabLoading) return '处理中...';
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

    const rateTone: Tone = complianceRate >= 90
      ? 'success'
      : complianceRate >= 60
        ? 'warning'
        : 'danger';

    const getIssueTypeMeta = (type: string): { label: string; tone: Tone } => {
      if (type === 'font_mismatch') return { label: '字体', tone: 'danger' };
      if (type === 'size_mismatch') return { label: '字号', tone: 'warning' };
      if (type === 'indent_missing') return { label: '缩进', tone: 'primary' };
      if (type === 'bold_mismatch') return { label: '加粗', tone: 'neutral' };
      return { label: '边距', tone: 'primary' };
    };

    return (
      <div className="flex flex-col gap-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <KpiCard label="合规率" value={`${complianceRate}%`} tone={rateTone} valueTone={rateTone} />
          <KpiCard
            label="字体问题"
            value={fontIssues}
            meta={fontIssues > 0 ? '需统一字体族' : '全部符合'}
            tone={fontIssues > 0 ? 'danger' : 'neutral'}
            valueTone={fontIssues > 0 ? 'danger' : undefined}
          />
          <KpiCard
            label="字号问题"
            value={sizeIssues}
            meta={sizeIssues > 0 ? '字号存在偏差' : '全部符合'}
            tone={sizeIssues > 0 ? 'warning' : 'neutral'}
            valueTone={sizeIssues > 0 ? 'warning' : undefined}
          />
          <KpiCard
            label="边距问题"
            value={marginIssues}
            meta={marginIssues > 0 ? '版心需校准' : '全部符合'}
            tone={marginIssues > 0 ? 'primary' : 'neutral'}
            valueTone={marginIssues > 0 ? 'primary' : undefined}
          />
        </div>

        {issues.length > 0 ? (
          <div className="flex flex-col gap-2.5">
            <SectionHeader
              as="h4"
              title="问题详情"
              titleExtra={
                <span className="text-xs text-muted-foreground">
                  共 {issues.length} 处{issues.length > 50 ? '（展示前 50 处）' : ''}
                </span>
              }
              actions={
                <Tooltip content={file ? `使用「${template}」模板自动修复上述格式偏差` : '请先重新选择文件'}>
                  <Button
                    variant="primary"
                    size="sm"
                    type="button"
                    disabled={isCurrentTabLoading || !file}
                    onClick={handleOneClickFormatFix}
                  >
                    <Wand2 />
                    <span>一键按「{template}」自动排版</span>
                  </Button>
                </Tooltip>
              }
            />
            <Table stackOnMobile containerClassName="max-h-90 max-w-full overflow-y-auto overflow-x-auto">
              <TableHeader>
                <TableRow>
                  <TableHead className="w-20.5">类型</TableHead>
                  <TableHead className="w-32.5">期望值</TableHead>
                  <TableHead className="w-32.5">实际值</TableHead>
                  <TableHead>文本位置与预览</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {issues.slice(0, 50).map((issue, idx) => {
                  const meta = getIssueTypeMeta(issue.type);
                  return (
                    <TableRow key={idx}>
                      <TableCell>
                        <Badge variant={meta.tone}>{meta.label}</Badge>
                      </TableCell>
                      <TableCell className="font-medium text-foreground">{issue.expected}</TableCell>
                      <TableCell className="font-medium text-destructive">{issue.actual}</TableCell>
                      <TableCell
                          className="max-w-60 truncate text-muted-foreground"
                        title={issue.text_preview || issue.detail || undefined}
                      >
                        {issue.text_preview || issue.detail || '-'}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        ) : (
          <Alert variant="success">
            <CheckCircle />
            <AlertDescription>未检出格式不合规问题，当前文档符合所选样式模板规范。</AlertDescription>
          </Alert>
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
      <div className="flex min-w-0 max-w-full flex-col gap-4">
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <KpiCard
            label="检出格式差异"
            value={diffCount}
            unit="处"
            tone={diffCount > 0 ? 'danger' : 'success'}
            valueTone={diffCount > 0 ? 'danger' : 'success'}
          />
          <KpiCard
            label="支持一键自动修正"
            value={autoFixable}
            unit="处"
            tone={autoFixable > 0 ? 'success' : 'neutral'}
            valueTone={autoFixable > 0 ? 'success' : undefined}
          />
        </div>

        {diffs.length > 0 ? (
          <div className="flex flex-col gap-2.5">
            <SectionHeader
              as="h4"
              title="差异明细对照"
              titleExtra={
                <span className="text-xs text-muted-foreground">
                  共 {diffs.length} 处{diffs.length > 100 ? '（展示前 100 处）' : ''}
                </span>
              }
              actions={
                <Tooltip content={file ? `使用「${template}」模板自动对齐上述格式差异` : '请先重新选择文件'}>
                  <Button
                    variant="primary"
                    size="sm"
                    type="button"
                    disabled={isCurrentTabLoading || !file}
                    onClick={handleOneClickFormatFix}
                  >
                    <Wand2 />
                    <span>一键按「{template}」自动排版</span>
                  </Button>
                </Tooltip>
              }
            />
            <Table stackOnMobile containerClassName="max-h-100 max-w-full overflow-y-auto overflow-x-auto">
              <TableHeader>
                <TableRow>
                  <TableHead>定位位置</TableHead>
                  <TableHead className="w-27.5">样式属性</TableHead>
                  <TableHead className="w-35">模板期望</TableHead>
                  <TableHead className="w-35">文档实际</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {diffs.slice(0, 100).map((diff, idx) => (
                  <TableRow key={idx}>
                    <TableCell
                        className="max-w-55 truncate text-body"
                      title={diff.location || undefined}
                    >
                      {diff.location}
                    </TableCell>
                    <TableCell>
                      <Badge variant="neutral">{diff.property}</Badge>
                    </TableCell>
                    <TableCell className="font-medium text-success-strong">{diff.expected}</TableCell>
                    <TableCell className="font-medium text-destructive">{diff.actual}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        ) : (
          <Alert variant="success">
            <CheckCircle />
            <AlertDescription>文档与目标模板完全一致，未发现需要调整的格式差异。</AlertDescription>
          </Alert>
        )}
      </div>
    );
  };

  const renderFormatResult = () => {
    if (!formatResult) return null;
    const data = formatResult as Record<string, unknown>;
    const stats = (data.stats as Record<string, unknown>) || {};

    return (
      <div className="flex flex-col gap-4">
        <Alert variant="success">
          <CheckCircle />
          <AlertTitle>
            一键排版已完成，已应用模板「{String(data.active_template || data.template || appliedTemplate || template)}」规范
          </AlertTitle>
          {data.output_path ? (
            <AlertAction>
              <Button
                variant="primary"
                size="sm"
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
              >
                {downloadingKey === 'format' ? (
                  <Spinner className="size-3.5" aria-hidden="true" />
                ) : (
                  <Download />
                )}
                <span>{downloadingKey === 'format' ? '下载中...' : '下载排版后文件'}</span>
              </Button>
            </AlertAction>
          ) : null}
        </Alert>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <KpiCard label="处理段落" value={(stats.paragraphs as number) || 0} tone="primary" />
          <KpiCard label="标题格式化" value={(stats.headings as number) || 0} tone="success" />
          <KpiCard label="正文格式化" value={(stats.body as number) || 0} tone="neutral" />
          <KpiCard label="表格格式化" value={(stats.tables as number) || 0} tone="neutral" />
        </div>
      </div>
    );
  };

  const renderPdfResult = () => {
    if (!pdfResult) return null;
    const data = pdfResult as Record<string, unknown>;

    return (
      <div className="flex flex-col gap-4">
        <Alert variant="success">
          <CheckCircle />
          <AlertTitle>排版转 PDF 已完成</AlertTitle>
          {data.output_path ? (
            <AlertAction>
              <Button
                variant="primary"
                size="sm"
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
              >
                {downloadingKey === 'pdf' ? (
                  <Spinner className="size-3.5" aria-hidden="true" />
                ) : (
                  <Download />
                )}
                <span>{downloadingKey === 'pdf' ? '下载中...' : '下载 PDF 文件'}</span>
              </Button>
            </AlertAction>
          ) : null}
        </Alert>

        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <KpiCard label="总页数" value={Number(data.page_count || 0)} tone="primary" />
          <KpiCard label="目录书签" value={Number(data.bookmark_count || 0)} tone="success" />
        </div>
      </div>
    );
  };

  const renderBeautifyResult = () => {
    if (!beautifyResult) return null;
    const data = beautifyResult as Record<string, unknown>;
    const report = (data.report as Record<string, unknown>) || {};

    return (
      <div className="flex flex-col gap-4">
        <Alert variant="success">
          <Palette />
          <AlertTitle>深度精细美化已完成</AlertTitle>
          {data.output_path ? (
            <AlertAction>
              <Button
                variant="primary"
                size="sm"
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
              >
                {downloadingKey === 'beautify' ? (
                  <Spinner className="size-3.5" aria-hidden="true" />
                ) : (
                  <Download />
                )}
                <span>{downloadingKey === 'beautify' ? '下载中...' : '下载美化后文件'}</span>
              </Button>
            </AlertAction>
          ) : null}
        </Alert>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <KpiCard label="四级标题美化" value={(report.h4_applied as number) || 0} tone="primary" />
          <KpiCard label="五级标题美化" value={(report.h5_applied as number) || 0} tone="primary" />
          <KpiCard label="重复前缀清理" value={(report.dup_stripped as number) || 0} tone="neutral" />
          <KpiCard label="正文缩进应用" value={(report.body_indent as number) || 0} tone="neutral" />
          <KpiCard label="编号优化" value={((report.num_optimizations as unknown[]) || []).length} tone="success" />
          <KpiCard label="样式优化" value={((report.style_optimizations as unknown[]) || []).length} tone="success" />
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
        className={cn(
          'grid grid-cols-1 items-start gap-3.5 md:gap-5',
          !isLeftCollapsed && 'lg:grid-cols-[minmax(300px,380px)_minmax(0,1fr)]',
        )}
      >
        {/* Left Control Card（生成结果后可一键收起，右侧表格全宽展示） */}
        {!isLeftCollapsed && (
        <Card asChild className="min-w-0 gap-3.5 px-4 md:px-5"><section>
          <SectionHeader
            icon={<Upload />}
            title="文档上传与参数"
            actions={
              hasAnyResult && (
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  onClick={() => setLeftPanelCollapsed(true)}
                  className="h-6 px-1.5 py-0 text-2xs"
                >
                  收起
                </Button>
              )
            }
          />

          <div
            className={cn('rounded-lg px-4 py-6 text-center transition-all', isDraggingMain ? 'border-[1.5px] border-dashed border-primary bg-primary-soft' : file ? 'border-[1.5px] border-success-border bg-success-soft/50' : 'border-[1.5px] border-dashed border-input bg-muted/50', isCurrentTabLoading ? 'opacity-72 cursor-not-allowed' : 'opacity-100 cursor-pointer')}
            role="button"
            tabIndex={isCurrentTabLoading ? -1 : 0}
            aria-disabled={isCurrentTabLoading}
            aria-label={file ? `替换 Word 文件（当前：${file.name}）` : '选择 .docx Word 文件'}
            onClick={() => {
              if (!isCurrentTabLoading) fileInputRef.current?.click();
            }}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' && e.key !== ' ') return;
              e.preventDefault();
              if (!isCurrentTabLoading) fileInputRef.current?.click();
            }}
            onDragOver={(e) => {
              e.preventDefault();
              e.stopPropagation();
              if (!isCurrentTabLoading) setIsDraggingMain(true);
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
              if (!isCurrentTabLoading && e.dataTransfer.files?.[0]) {
                acceptMainDocxFile(e.dataTransfer.files[0]);
              }
            }}
          >
            <Upload
              className={cn(
                'mx-auto mt-0 mb-2 size-6',
                isDraggingMain ? 'text-primary' : file ? 'text-success' : 'text-muted-foreground/70',
              )}
            />
            <div className="text-sm font-semibold break-all text-foreground">
              {file ? file.name : '点击或拖入 .docx Word 文件'}
            </div>
            <div
              className={cn('mt-1 text-xs', file ? 'text-success-strong' : 'text-muted-foreground')}
            >
              {file ? `${(file.size / 1024).toFixed(1)} KB（点击或拖入替换）` : '支持拖拽上传，仅限 .docx 格式'}
            </div>
          </div>
          <input className="hidden" ref={fileInputRef} type="file" accept=".docx" disabled={isCurrentTabLoading} onChange={handleFileChange} />

          {pageTab === 'format' && formatSubMode === 'beautify' ? (
            <div className="text-xs text-muted-foreground">
              深度精细美化无需选择样式模板。
            </div>
          ) : (
            <Field>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <FieldLabel htmlFor="format-template-select">目标样式模板</FieldLabel>
                <Tooltip
                  title={canManageTemplates ? '前往平台设置管理样式模板' : '查看样式模板参数'}
                  content={
                    canManageTemplates
                      ? '在「平台设置 → 样式模板」中查看、修改或新增全站共用的样式模板'
                      : '在「平台设置 → 样式模板」中查看各样式模板的字体、字号与页边距参数'
                  }
                >
                  <Button
                    variant="ghost"
                    size="sm"
                    type="button"
                    onClick={() =>
                      navigate(
                        template
                          ? `/settings?tab=templates&template=${encodeURIComponent(template)}`
                          : '/settings?tab=templates',
                      )
                    }
                    className="h-6 px-1.5 py-0 text-primary hover:not-disabled:text-primary"
                  >
                    <Settings />
                    <span>{canManageTemplates ? '编辑 / 管理模板' : '查看样式参数'}</span>
                    <ArrowRight />
                  </Button>
                </Tooltip>
              </div>
              {(() => {
                const templateOptions = templates.length > 0 ? templates : FALLBACK_TEMPLATES;
                const selectedTemplate = templateOptions.find((t) => t.name === template);
                const selectedLabel = selectedTemplate?.description
                  ? `${selectedTemplate.name}（${selectedTemplate.description}）`
                  : template;
                return (
                  <Select
                    value={template}
                    onValueChange={(value) => {
                      setTemplate(value);
                      patchWorkspaceSnapshot({ template: value });
                    }}
                  >
                    <SelectTrigger id="format-template-select" title={selectedLabel} aria-label="目标样式模板">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {templateOptions.map(t => (
                        <SelectItem key={t.name} value={t.name}>
                          {t.description ? `${t.name}（${t.description}）` : t.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                );
              })()}
            </Field>
          )}

          {pageTab === 'format' && (() => {
            const activeSubOpt = formatSubOptions.find((o) => o.key === formatSubMode) || formatSubOptions[0];
            return (
              <div className="flex flex-col gap-1.5">
                <span id="format-output-mode-label" className="text-sm font-medium text-body">输出与处理方式</span>
                <ToggleGroup
                  type="single"
                  variant="segmented"
                  rovingFocus={false}
                  aria-labelledby="format-output-mode-label"
                  value={formatSubMode}
                  // 再次点击已选中项时 Radix 给出空值，仍按当前项处理（与原来一样清空错误提示）
                  onValueChange={(next) => handleSelectSubMode((next || formatSubMode) as FormatSubMode)}
                  className="w-full"
                >
                  {formatSubOptions.map((opt) => (
                    <ToggleGroupItem
                      key={opt.key}
                      value={opt.key}
                      className="flex-[1_0_auto] px-1.5 text-xs md:flex-1"
                    >
                      {opt.icon}
                      <span>{opt.label}</span>
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
                {activeSubOpt && (
                  <div className="text-2xs leading-normal text-muted-foreground">
                    {activeSubOpt.desc}
                  </div>
                )}
              </div>
            );
          })()}

          <Button
            variant="primary"
            size="lg"
            type="button"
            onClick={() => void handleExecute()}
            disabled={isCurrentTabLoading || !file}
            className="w-full"
          >
            {pageTab === 'check' ? <CheckCircle /> : pageTab === 'diff' ? <Eye /> : <Wand2 />}
            <span>{getExecuteLabel()}</span>
          </Button>
        </section></Card>
        )}

        {/* Right Results Card */}
        <Card asChild className="min-h-55 min-w-0 max-w-full px-4 md:min-h-90 md:px-5"><section>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              {isLeftCollapsed && (
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  onClick={() => setLeftPanelCollapsed(false)}
                >
                  <Upload />
                  <span>展开上传与参数</span>
                </Button>
              )}
              <h3 className="m-0 inline-flex items-center gap-2 text-base leading-snug font-semibold text-foreground">
                <FileText className="size-4 text-primary" />
                <span>{workspaceTitle}</span>
              </h3>
            </div>
            {file && isLeftCollapsed && (
              <span
                className="text-xs text-muted-foreground max-w-full truncate md:max-w-65"
                title={file.name}
              >
                当前文件：{file.name}
              </span>
            )}
          </div>

          {renderBusyAlert(busyState)}

          {error && (
            <Alert variant="danger">
              <AlertTriangle />
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          {loading && !isCurrentTabLoading && taskProgress && (() => {
            const pct = Math.min(100, Math.max(5, Math.round((taskProgress.progress ?? 0.1) * 100)));
            const toolLabel = getWordToolLabel(taskProgress.tool);
            return (
              <Alert variant="info">
                <Spinner className="size-4" aria-hidden="true" />
                <AlertDescription>
                  后台正在执行「{toolLabel}」{taskProgress.filename ? `（${taskProgress.filename}）` : ''} · {pct}%；
                  当前页签的新任务将独立隔离执行，不会串单。
                </AlertDescription>
                <AlertAction>
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    onClick={() => void handleCancelFormatTask(taskProgress.taskId, false)}
                    className="h-6 px-2 py-0"
                  >
                    <X />
                    <span>取消后台任务</span>
                  </Button>
                </AlertAction>
              </Alert>
            );
          })()}

          {isCurrentTabLoading && (() => {
            const pct = Math.min(100, Math.max(5, Math.round((taskProgress?.progress ?? 0.1) * 100)));
            const activeToolLabel = getWordToolLabel(taskProgress?.tool || mode);
            return (
              <div
                className="flex flex-col gap-2.5 rounded-lg border border-primary-border bg-primary-soft/50 p-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2.5">
                  <div className="flex min-w-0 flex-[1_1_240px] flex-wrap items-center gap-2 text-sm font-semibold text-primary-strong">
                    <Spinner className="size-4" aria-hidden="true" />
                    <Badge variant="primary">{activeToolLabel}</Badge>
                    <span>{taskProgress?.message || '正在后台处理文档，请稍候...'}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <Badge variant="primary" className="tabular-nums">
                      {pct}%
                    </Badge>
                    {typeof taskProgress?.elapsedSeconds === 'number' && taskProgress.elapsedSeconds > 0 && (
                      <span className="text-xs text-muted-foreground tabular-nums">
                        已耗时 {taskProgress.elapsedSeconds.toFixed(1)}s
                      </span>
                    )}
                    {taskProgress?.taskId && (
                      <Button
                        variant="secondary"
                        size="sm"
                        type="button"
                        onClick={() => void handleCancelFormatTask(taskProgress.taskId, false)}
                        className="h-6 px-2 py-0"
                      >
                        <X />
                        <span>取消</span>
                      </Button>
                    )}
                  </div>
                </div>
                <Progress value={pct} tone="primary" aria-label="文档处理进度" />
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span className="truncate" title={taskProgress?.filename || file?.name}>
                    {taskProgress?.filename ? `正在处理：${taskProgress.filename}` : '后台处理中，切换页面不中断。'}
                  </span>
                  <span>任务独立隔离，切换页签不中断。</span>
                </div>
              </div>
            );
          })()}

          {!hasAnyResult && !error && !busyState && !isCurrentTabLoading && (
            <Empty className="flex-none px-6 py-14">
              <EmptyHeader>
                <EmptyMedia className="mb-1.5">
                  <FileText className="size-9.5 text-muted-foreground/50" />
                </EmptyMedia>
                <EmptyTitle className="font-medium text-body">等待执行操作</EmptyTitle>
                <EmptyDescription className="max-w-95">{emptyHint}</EmptyDescription>
              </EmptyHeader>
            </Empty>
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
        </section></Card>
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
    const author = revAuthor.trim() || DEFAULT_REVISION_AUTHOR;
    setRevLoading(true);
    setRevError('');
    setRevBusyState(null);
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
        const reused = body.already_running === true;
        useTaskStore.getState().notifyTaskStarted({
          task_id: taskId,
          task_type: 'doc_revision',
          status: (body.status as BackgroundTaskResponse['status']) || 'running',
          progress: 0.08,
          progress_message: reused
            ? '检测到相同的双版本对比任务正在执行，已自动接续进度...'
            : '正在提交双版本修订对比任务...',
          project_id: null,
          meta: { tool: 'revision', filename: `${orig.name} vs ${revised.name}` },
        });
        const initProg: FormatTaskProgress = {
          taskId,
          tool: 'revision',
          progress: 0.08,
          message: reused
            ? '检测到相同的双版本对比任务正在执行，已自动接续进度...'
            : '正在加载原版与修改版 Word 文档...',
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
      const busy = extractWordTaskBusyState(e);
      if (busy) {
        patchWorkspaceSnapshot({ revLoading: false, revTaskProgress: null, revError: '' });
        if (mountedRef.current) {
          setRevBusyState(busy);
          setRevError('');
          setRevLoading(false);
          setRevTaskProgress(null);
        }
        return;
      }
      const errMsg = getApiErrorMessage(e, '生成修订对比文档失败');
      patchWorkspaceSnapshot({ revLoading: false, revTaskProgress: null, revError: errMsg });
      if (mountedRef.current) {
        setRevBusyState(null);
        setRevError(errMsg);
        setRevLoading(false);
        setRevTaskProgress(null);
      }
    }
  };

  const renderRevisionTab = () => (
    <div
      className="grid grid-cols-1 items-start gap-3.5 md:gap-5 lg:grid-cols-[minmax(320px,430px)_minmax(0,1fr)]"
    >
      <Card asChild className="min-w-0 gap-3.5 px-4 md:px-5"><section>
        <SectionHeader icon={<GitCompareArrows />} title="双版本标书修订对比" />

        <div>
          <label className="mb-1.5 block text-sm font-medium text-body">原版标书（.docx）</label>
          <div
            className={cn('rounded-lg px-3.5 py-4 text-center', isDraggingOrig ? 'border-[1.5px] border-dashed border-primary bg-primary-soft' : revOrigFile ? 'border-[1.5px] border-success-border bg-success-soft/50' : 'border-[1.5px] border-dashed border-input bg-muted/50', revLoading ? 'opacity-72 cursor-not-allowed' : 'opacity-100 cursor-pointer')}
            role="button"
            tabIndex={revLoading ? -1 : 0}
            aria-disabled={revLoading}
            aria-label={revOrigFile ? `替换原版标书（当前：${revOrigFile.name}）` : '选择原版标书 .docx 文件'}
            onClick={() => {
              if (!revLoading) revOrigInputRef.current?.click();
            }}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' && e.key !== ' ') return;
              e.preventDefault();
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
          >
            <div className="text-sm font-semibold break-all text-foreground">
              {revOrigFile ? revOrigFile.name : '点击或拖入原版 .docx'}
            </div>
            <div className={cn('mt-1 text-xs', revOrigFile ? 'text-success-strong' : 'text-muted-foreground')}>
              {revOrigFile ? `${(revOrigFile.size / 1024).toFixed(1)} KB` : '修改前的基准版本'}
            </div>
          </div>
          <input
            className="hidden"
            ref={revOrigInputRef}
            type="file"
            accept=".docx"
            disabled={revLoading}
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
          <label className="mb-1.5 block text-sm font-medium text-body">修改版标书（.docx）</label>
          <div
            className={cn('rounded-lg px-3.5 py-4 text-center', isDraggingNew ? 'border-[1.5px] border-dashed border-primary bg-primary-soft' : revNewFile ? 'border-[1.5px] border-success-border bg-success-soft/50' : 'border-[1.5px] border-dashed border-input bg-muted/50', revLoading ? 'opacity-72 cursor-not-allowed' : 'opacity-100 cursor-pointer')}
            role="button"
            tabIndex={revLoading ? -1 : 0}
            aria-disabled={revLoading}
            aria-label={revNewFile ? `替换修改版标书（当前：${revNewFile.name}）` : '选择修改版标书 .docx 文件'}
            onClick={() => {
              if (!revLoading) revNewInputRef.current?.click();
            }}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' && e.key !== ' ') return;
              e.preventDefault();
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
          >
            <div className="text-sm font-semibold break-all text-foreground">
              {revNewFile ? revNewFile.name : '点击或拖入修改版 .docx'}
            </div>
            <div className={cn('mt-1 text-xs', revNewFile ? 'text-success-strong' : 'text-muted-foreground')}>
              {revNewFile ? `${(revNewFile.size / 1024).toFixed(1)} KB` : '修订后的最新稿件'}
            </div>
          </div>
          <input
            className="hidden"
            ref={revNewInputRef}
            type="file"
            accept=".docx"
            disabled={revLoading}
            onChange={(e) => {
              try {
                acceptRevisionFile(e.target.files?.[0], 'new');
              } finally {
                e.target.value = '';
              }
            }}
          />
        </div>

        <Collapsible className="rounded-md border bg-muted/50 p-1">
          <CollapsibleTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-auto w-full justify-start min-h-7.5 py-1 text-left whitespace-normal px-2 [&[data-state=open]>svg]:rotate-90"
            >
              <ChevronRight className="transition-transform" />
              <span>高级选项：自定义 Word 修订作者名（当前：{revAuthor.trim() || DEFAULT_REVISION_AUTHOR}）</span>
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent className="px-2 pt-1 pb-1.5">
            <Input
              size="sm"
              type="text"
              aria-label="Word 修订作者名"
              value={revAuthor}
              onChange={(e) => {
                setRevAuthor(e.target.value);
                patchWorkspaceSnapshot({ revAuthor: e.target.value });
              }}
              placeholder={DEFAULT_REVISION_AUTHOR}
            />
          </CollapsibleContent>
        </Collapsible>

        <Button
          variant="primary"
          size="lg"
          type="button"
          onClick={() => void handleCompareRevisions()}
          disabled={revLoading || !revOrigFile || !revNewFile}
          className="w-full"
        >
          <GitCompareArrows />
          <span>{revLoading ? '正在生成修订痕迹文档...' : '生成 Word 修订对比文档'}</span>
        </Button>
      </section></Card>

      <Card asChild className="min-h-55 min-w-0 max-w-full px-4 md:min-h-90 md:px-5"><section>
        <SectionHeader icon={<FileText />} title="修订对比结果" />

        {renderBusyAlert(revBusyState)}

        {revError && (
          <Alert variant="danger">
            <AlertTriangle />
            <AlertDescription>{revError}</AlertDescription>
          </Alert>
        )}

        {revLoading && (() => {
          const pct = Math.min(100, Math.max(5, Math.round((revTaskProgress?.progress ?? 0.1) * 100)));
          return (
            <div
              className="flex flex-col gap-2.5 rounded-lg border border-primary-border bg-primary-soft/50 p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex min-w-0 flex-[1_1_240px] flex-wrap items-center gap-2 text-sm font-semibold text-primary-strong">
                  <Spinner className="size-4" aria-hidden="true" />
                  <Badge variant="primary">双版本修订对比</Badge>
                  <span>{revTaskProgress?.message || '正在后台生成修订对比文档，请稍候...'}</span>
                </div>
                <div className="flex items-center gap-2">
                  <Badge variant="primary" className="tabular-nums">
                    {pct}%
                  </Badge>
                  {typeof revTaskProgress?.elapsedSeconds === 'number' && revTaskProgress.elapsedSeconds > 0 && (
                    <span className="text-xs text-muted-foreground tabular-nums">
                      已耗时 {revTaskProgress.elapsedSeconds.toFixed(1)}s
                    </span>
                  )}
                  {revTaskProgress?.taskId && (
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      onClick={() => void handleCancelFormatTask(revTaskProgress.taskId, true)}
                      className="h-6 px-2 py-0"
                    >
                      <X />
                      <span>取消</span>
                    </Button>
                  )}
                </div>
              </div>
              <Progress value={pct} tone="primary" aria-label="修订对比进度" />
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                <span className="truncate" title={revTaskProgress?.filename}>
                  {revTaskProgress?.filename ? `正在对比：${revTaskProgress.filename}` : '后台对比中，切换页面不中断。'}
                </span>
                <span>任务独立隔离，切换页签不中断。</span>
              </div>
            </div>
          );
        })()}

        {!revResult && !revError && !revBusyState && !revLoading && (
          <Empty className="flex-none px-6 py-14">
            <EmptyHeader>
              <EmptyMedia className="mb-1.5">
                <GitCompareArrows className="size-9 text-muted-foreground/50" />
              </EmptyMedia>
              <EmptyTitle className="font-medium text-body">等待上传双版本标书</EmptyTitle>
              <EmptyDescription className="max-w-95">
                上传原版与修改版 .docx，生成带 Word 审阅修订痕迹的对比文档
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}

        {revResult && (
          <div className="flex flex-col gap-4">
            <Alert variant="success">
              <CheckCircle />
              <AlertTitle>修订对比文档已生成，可在 Microsoft Word / WPS「审阅」面板逐条接受或拒绝</AlertTitle>
              {revResult.output_path ? (
                <AlertAction>
                  <Button
                    variant="primary"
                    size="sm"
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
                  >
                    {downloadingKey === 'revision' ? (
                      <Spinner className="size-3.5" aria-hidden="true" />
                    ) : (
                      <Download />
                    )}
                    <span>{downloadingKey === 'revision' ? '下载中...' : '下载修订痕迹文档 (.docx)'}</span>
                  </Button>
                </AlertAction>
              ) : null}
            </Alert>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <KpiCard label="新增段落" value={Number(revResult.added_count || 0)} tone="success" valueTone="success" />
              <KpiCard label="删除段落" value={Number(revResult.deleted_count || 0)} tone="danger" valueTone="danger" />
              <KpiCard label="修改段落" value={Number(revResult.modified_count || 0)} tone="warning" valueTone="warning" />
              <KpiCard
                label="总变更处"
                value={Number(revResult.total_changes || 0)}
                meta={`原 ${Number(revResult.original_paragraphs || 0)} 段 → 新 ${Number(revResult.revised_paragraphs || 0)} 段`}
                tone="primary"
              />
            </div>
          </div>
        )}
      </section></Card>
    </div>
  );

  const topTabs: Array<{ key: PageTab; label: string; tip: string; icon: React.ReactNode }> = [
    {
      key: 'format',
      label: '一键排版',
      tip: '按模板统一标题、正文、页眉与表格样式',
      icon: <Wand2 className="size-3.5" />,
    },
    {
      key: 'check',
      label: '格式检查',
      tip: '扫描页边距、字号与行距偏差（不修改原文件）',
      icon: <CheckCircle className="size-3.5" />,
    },
    {
      key: 'diff',
      label: '前后对比',
      tip: '预览按模板排版前后的属性差异明细',
      icon: <Eye className="size-3.5" />,
    },
    {
      key: 'revision',
      label: '双版本修订对比',
      tip: '对比两份 Word，生成带审阅修订标记的文档',
      icon: <GitCompareArrows className="size-3.5" />,
    },
  ];

  return (
    <PageContainer>
      {/* 统一独立工具页头 */}
      <PageHeader
        title="Word 排版"
        description="处理外部 Word 文件"
        actions={
          <>
            <PageHelpGuide moduleKey="format" />
            <Tooltip
              title="去导出站内项目标书"
              content={
                exportStepAccess.unlocked
                  ? '导出软件内生成的项目章节标书'
                  : exportStepAccess.disabledReason
              }
            >
              <Button
                variant="secondary"
                type="button"
                disabled={!exportStepAccess.unlocked}
                onClick={() => {
                  if (exportStepAccess.unlocked) navigate('/export');
                }}
                className={cn(exportStepAccess.unlocked ? 'cursor-pointer' : 'cursor-not-allowed')}
              >
                <span>去导出站内项目标书</span>
                {exportStepAccess.unlocked ? <ArrowRight /> : <Lock />}
              </Button>
            </Tooltip>
          </>
        }
      />

      <div className="flex flex-wrap items-center justify-between gap-2.5 md:gap-3">
        <Tabs value={pageTab} onValueChange={(value) => handleSelectTab(value as PageTab)} className="max-w-full">
          <TabsList aria-label="Word 排版功能切换">
            {topTabs.map(tab => (
              <Tooltip key={tab.key} title={tab.label} content={tab.tip} wrapperClassName="shrink-0">
                <TabsTrigger value={tab.key}>
                  {tab.icon}
                  <span>{tab.label}</span>
                </TabsTrigger>
              </Tooltip>
            ))}
          </TabsList>
        </Tabs>
      </div>

      {pageTab === 'revision'
        ? renderRevisionTab()
        : renderDocumentWorkspace()}
    </PageContainer>
  );
}
