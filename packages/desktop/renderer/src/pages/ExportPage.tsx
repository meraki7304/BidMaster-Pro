import { useState, useEffect, useCallback, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Download,
  FileText,
  Archive,
  CheckCircle2,
  Clock,
  AlertTriangle,
  PenTool,
  ShieldCheck,
  Settings,
  ArrowRight,
  RefreshCw,
  BookOpen,
  Save,
  FileCheck2,
  Stamp,
  Loader2,
  X,
  ChevronDown,
  ChevronRight,
} from 'lucide-react';
import {
  generateApi,
  formatApi,
  checkApi,
  projectApi,
  tasksApi,
  getApiErrorMessage,
  type BackgroundTaskResponse,
  type ChapterInfo,
  type BidCoverConfig,
} from '../services/api';
import { useAppStore } from '../stores/appStore';
import { useTaskStore } from '../stores/taskStore';
import { getProjectWorkflowState } from '../utils/workflow';
import StepHeader from '../components/common/StepHeader';
import PageHelpGuide from '../components/common/PageHelpGuide';
import Tooltip from '../components/common/Tooltip';

const DEFAULT_TEMPLATE_NAME = '通用标准标书';
const BUILTIN_TEMPLATE_NAMES = ['通用标准标书', '政府采购标书', '工程建设标书', '技术标暗标', '信息化现代标书'];

const DEFAULT_COVER_CONFIG: BidCoverConfig = {
  bidder_name: '',
  legal_rep: '',
  authorized_rep: '',
  project_code: '',
  lot_no: '',
  bid_date: '',
  copy_type: '正本',
};

interface FormatCheckResultState {
  template: string;
  compliance_rate: number;
  total_issues: number;
  font_issues: number;
  size_issues: number;
  indent_issues: number;
  margin_issues: number;
  issues: Array<{ type: string; expected: string; actual: string; text_preview?: string; detail?: string }>;
}

interface ExportTaskProgressState {
  taskId: string;
  progress: number;
  message: string;
  elapsedSeconds: number;
  exportType?: 'docx' | 'pdf' | 'package';
}

interface ReadyExportDownloadState {
  taskId: string;
  projectId: string;
  exportType: 'docx' | 'pdf' | 'package';
  filename: string;
  fromBackground?: boolean;
}

interface ExportProjectSnapshot {
  formatChecking?: boolean;
  formatCheckProgress?: ExportTaskProgressState | null;
  formatCheckError?: string;
  formatCheckResult?: FormatCheckResultState | null;
  exportingType?: 'docx' | 'pdf' | 'zip' | null;
  exportTaskProgress?: ExportTaskProgressState | null;
  readyExportDownload?: ReadyExportDownloadState | null;
  exportMsg?: { type: 'success' | 'error'; text: string } | null;
  coverSaving?: boolean;
  coverMsg?: { type: 'success' | 'error'; text: string } | null;
  markingCompleted?: boolean;
}

function mapExportTypeToKind(raw: unknown): 'docx' | 'pdf' | 'zip' {
  const v = String(raw || '').toLowerCase();
  if (v === 'pdf') return 'pdf';
  if (v === 'package' || v === 'zip') return 'zip';
  return 'docx';
}

function mapKindToExportType(kind: 'docx' | 'pdf' | 'zip'): 'docx' | 'pdf' | 'package' {
  if (kind === 'zip') return 'package';
  return kind;
}

function parseFormatCheckResultPayload(
  raw: Record<string, unknown>,
  fallbackTemplate: string,
): FormatCheckResultState {
  const d = (raw.data && typeof raw.data === 'object' ? raw.data : raw) as Record<string, unknown>;
  return {
    template: String(raw.template || fallbackTemplate || DEFAULT_TEMPLATE_NAME),
    compliance_rate: Number(d.compliance_rate ?? 0),
    total_issues: Number(d.total_issues ?? 0),
    font_issues: Number(d.font_issues ?? 0),
    size_issues: Number(d.size_issues ?? 0),
    indent_issues: Number(d.indent_issues ?? 0),
    margin_issues: Number(d.margin_issues ?? 0),
    issues: Array.isArray(d.issues)
      ? (d.issues as Array<{ type: string; expected: string; actual: string; text_preview?: string; detail?: string }>)
      : [],
  };
}

function getExportSnapshotKey(projectId: string): string {
  return projectId ? `export:${projectId}` : '';
}

function isChapterPartial(ch: ChapterInfo): boolean {
  return ch.status === 'partial';
}

function isChapterGenerated(ch: ChapterInfo): boolean {
  if (ch.status === 'partial') return false;
  return ch.status === 'generated' || ch.status === 'done' || (ch.word_count || 0) > 0;
}

interface TemplateCardOption {
  value: string;
  title: string;
  tag: string;
  desc: string;
}

export default function ExportPage() {
  const navigate = useNavigate();
  const { currentProjectId, projects, setCurrentProject, refreshProjects } = useAppStore();
  const selectedProjectId = currentProjectId || '';

  const [chapters, setChapters] = useState<ChapterInfo[]>([]);
  const [chaptersLoading, setChaptersLoading] = useState(false);
  const [chaptersError, setChaptersError] = useState('');
  const [chaptersLoaded, setChaptersLoaded] = useState(false);
  const [showChapterDetails, setShowChapterDetails] = useState(false);

  const [templates, setTemplates] = useState<Array<{ name: string; description: string }>>([]);
  const [templatesLoading, setTemplatesLoading] = useState(false);
  const [exportTemplate, setExportTemplate] = useState<string>(DEFAULT_TEMPLATE_NAME);
  const [templateSyncMsg, setTemplateSyncMsg] = useState<string>('');
  const [exportingType, setExportingType] = useState<'docx' | 'pdf' | 'zip' | null>(null);
  const [markingCompleted, setMarkingCompleted] = useState(false);
  const [exportMsg, setExportMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // 投标封面信息配置
  const [coverConfig, setCoverConfig] = useState<BidCoverConfig>({ ...DEFAULT_COVER_CONFIG });
  const [coverDirty, setCoverDirty] = useState(false);
  const [coverLoading, setCoverLoading] = useState(false);
  const [coverSaving, setCoverSaving] = useState(false);
  const [coverMsg, setCoverMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // 投递门禁（读取项目自查状态）
  const [selfcheckGate, setSelfcheckGate] = useState<{
    loaded: boolean;
    canSubmit: boolean | null;
    blockingReasons: string[];
    manualConfirmRequired: number;
  }>({ loaded: false, canSubmit: null, blockingReasons: [], manualConfirmRequired: 0 });
  const [ackRiskBeforeExport, setAckRiskBeforeExport] = useState(false);

  // 一键版式合规预检与异步导出进度
  const [formatChecking, setFormatChecking] = useState(false);
  const [formatCheckProgress, setFormatCheckProgress] = useState<ExportTaskProgressState | null>(null);
  const [formatCheckError, setFormatCheckError] = useState('');
  const [formatCheckResult, setFormatCheckResult] = useState<FormatCheckResultState | null>(null);
  const [exportTaskProgress, setExportTaskProgress] = useState<ExportTaskProgressState | null>(null);
  const [readyExportDownload, setReadyExportDownload] = useState<ReadyExportDownloadState | null>(null);
  const [downloadingReadyFile, setDownloadingReadyFile] = useState(false);
  const [showCoverForm, setShowCoverForm] = useState(false);
  const [showTemplateGrid, setShowTemplateGrid] = useState(false);

  // 项目切换竞态令牌（防止快速切换项目或卸载重挂时旧异步响应覆盖新项目状态）
  const projectSeqRef = useRef(0);
  const formatPollTokenRef = useRef(0);
  const exportPollTokenRef = useRef(0);
  const selectedProjectIdRef = useRef(selectedProjectId);
  selectedProjectIdRef.current = selectedProjectId;
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      formatPollTokenRef.current += 1;
      exportPollTokenRef.current += 1;
    };
  }, []);

  const exportSnapshotKey = getExportSnapshotKey(selectedProjectId);
  const exportSnapshot = useTaskStore((s) =>
    exportSnapshotKey ? (s.pageSnapshots[exportSnapshotKey] as ExportProjectSnapshot | undefined) : undefined,
  );

  const isSameProjectContext = useCallback((reqProjectId: string, reqSeq: number) => {
    return (
      mountedRef.current &&
      projectSeqRef.current === reqSeq &&
      selectedProjectIdRef.current === reqProjectId
    );
  }, []);

  const patchProjectSnapshot = useCallback((projectId: string, patch: Partial<ExportProjectSnapshot>) => {
    const key = getExportSnapshotKey(projectId);
    if (!key) return;
    useTaskStore.getState().setPageSnapshot(key, patch);
  }, []);

  const loadTemplates = useCallback(async () => {
    setTemplatesLoading(true);
    try {
      const res = await formatApi.listTemplates();
      if (mountedRef.current) {
        setTemplates(res.data.templates || []);
      }
    } catch (e) {
      console.error('加载模板列表失败', e);
    } finally {
      if (mountedRef.current) {
        setTemplatesLoading(false);
      }
    }
  }, []);

  const loadCoverAndTemplate = useCallback(async (projectId: string, seq: number) => {
    if (!projectId) {
      setCoverConfig({ ...DEFAULT_COVER_CONFIG });
      setCoverDirty(false);
      setCoverMsg(null);
      return;
    }
    setCoverLoading(true);
    try {
      const res = await formatApi.getProjectCover(projectId);
      if (projectSeqRef.current !== seq) return;
      if (res.data?.cover) {
        setCoverConfig({
          bidder_name: res.data.cover.bidder_name || '',
          legal_rep: res.data.cover.legal_rep || '',
          authorized_rep: res.data.cover.authorized_rep || '',
          project_code: res.data.cover.project_code || '',
          lot_no: res.data.cover.lot_no || '',
          bid_date: res.data.cover.bid_date || '',
          copy_type: res.data.cover.copy_type || '正本',
        });
      } else {
        setCoverConfig({ ...DEFAULT_COVER_CONFIG });
      }
      setCoverDirty(false);
      if (res.data?.export_template) {
        setExportTemplate(res.data.export_template);
      }
    } catch (e) {
      if (projectSeqRef.current !== seq) return;
      console.error('加载封面配置失败', e);
    } finally {
      if (projectSeqRef.current === seq) {
        setCoverLoading(false);
      }
    }
  }, []);

  // 只读拉取历史检查报告中最新的 selfcheck 报告（严禁在页面加载时 POST /selfcheck 刷报告表）
  const loadSelfcheckGate = useCallback(async (projectId: string, seq: number) => {
    if (!projectId) {
      setSelfcheckGate({ loaded: false, canSubmit: null, blockingReasons: [], manualConfirmRequired: 0 });
      setAckRiskBeforeExport(false);
      return;
    }
    try {
      const res = await checkApi.listReports(projectId);
      if (projectSeqRef.current !== seq) return;
      const reportList = Array.isArray(res.data?.reports) ? res.data.reports : [];
      const latestSelfcheck = reportList.find(
        (r) => String(r.type || '').toLowerCase() === 'selfcheck',
      );
      if (!latestSelfcheck || !latestSelfcheck.summary || typeof latestSelfcheck.summary !== 'object') {
        setSelfcheckGate({ loaded: false, canSubmit: null, blockingReasons: [], manualConfirmRequired: 0 });
        setAckRiskBeforeExport(false);
        return;
      }
      const payload = latestSelfcheck.summary;
      const hasFailedNum = typeof payload.failed === 'number' && Number.isFinite(payload.failed);
      const hasPendingNum = typeof payload.pending === 'number' && Number.isFinite(payload.pending);
      const failedCount = hasFailedNum ? Number(payload.failed) : 0;
      const pendingCountNum = hasPendingNum ? Number(payload.pending) : 0;

      let canSubmit: boolean | null = null;
      if (typeof payload.can_submit === 'boolean') {
        canSubmit = payload.can_submit;
      } else if (hasFailedNum || hasPendingNum) {
        canSubmit = failedCount === 0 && pendingCountNum === 0;
      }

      const blockingReasons = Array.isArray(payload.blocking_reasons)
        ? payload.blocking_reasons.map((x) => String(x)).filter(Boolean)
        : [];
      if (canSubmit === false && blockingReasons.length === 0) {
        const issueParts: string[] = [];
        if (failedCount > 0) issueParts.push(`${failedCount} 项未通过`);
        if (pendingCountNum > 0) issueParts.push(`${pendingCountNum} 项待核查`);
        if (issueParts.length > 0) {
          blockingReasons.push(`存在 ${issueParts.join('、')}，请前往「标书合规审查」逐项处理`);
        } else {
          blockingReasons.push('废标自查未全部通过，请前往「标书合规审查」核查处理');
        }
      }

      let manualConfirmRequired = 0;
      if (Array.isArray(payload.manual_confirm_required)) {
        manualConfirmRequired = payload.manual_confirm_required.length;
      } else if (
        typeof payload.manual_confirm_required === 'number' &&
        Number.isFinite(payload.manual_confirm_required)
      ) {
        manualConfirmRequired = Math.max(0, Math.floor(payload.manual_confirm_required));
      } else if (typeof payload.manual === 'number' && Number.isFinite(payload.manual)) {
        manualConfirmRequired = Math.max(0, Math.floor(payload.manual));
      }

      setSelfcheckGate({
        loaded: canSubmit !== null,
        canSubmit,
        blockingReasons,
        manualConfirmRequired,
      });
      setAckRiskBeforeExport(false);
    } catch {
      if (projectSeqRef.current !== seq) return;
      setSelfcheckGate({ loaded: false, canSubmit: null, blockingReasons: [], manualConfirmRequired: 0 });
    }
  }, []);

  const loadChapters = useCallback(async (projectId: string, seq?: number) => {
    const activeSeq = seq ?? projectSeqRef.current;
    if (!projectId) {
      setChapters([]);
      setChaptersLoaded(false);
      setChaptersError('');
      return;
    }
    setChaptersLoading(true);
    setChaptersError('');
    try {
      const res = await generateApi.listChapters(projectId);
      if (projectSeqRef.current !== activeSeq) return;
      const list = Array.isArray(res.data?.chapters) ? res.data.chapters : [];
      const sorted = [...list].sort((a, b) => a.sort_order - b.sort_order);
      setChapters(sorted);
      setChaptersLoaded(true);
      if (sorted.filter(isChapterGenerated).length === 0) {
        void refreshProjects().catch(() => undefined);
      }
    } catch (e) {
      if (projectSeqRef.current !== activeSeq) return;
      setChapters([]);
      setChaptersLoaded(false);
      setChaptersError(getApiErrorMessage(e, '加载项目章节失败'));
    } finally {
      if (projectSeqRef.current === activeSeq) {
        setChaptersLoading(false);
      }
    }
  }, [refreshProjects]);

  useEffect(() => {
    void loadTemplates();
  }, [loadTemplates]);

  const downloadExportTaskFile = useCallback(
    async (
      reqProjectId: string,
      taskId: string,
      filename: string,
      exportType: 'docx' | 'pdf' | 'package',
    ) => {
      setDownloadingReadyFile(true);
      try {
        const res = await generateApi.downloadExportTask(reqProjectId, taskId);
        const mimeType =
          exportType === 'pdf'
            ? 'application/pdf'
            : exportType === 'package'
              ? 'application/zip'
              : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
        const blob = new Blob([res.data as unknown as BlobPart], { type: mimeType });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename || `投标文件.${exportType === 'pdf' ? 'pdf' : exportType === 'package' ? 'zip' : 'docx'}`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 3000);
        const okMsg = {
          type: 'success' as const,
          text: `《${a.download}》已开始下载（${(blob.size / 1024).toFixed(0)} KB）`,
        };
        patchProjectSnapshot(reqProjectId, { exportMsg: okMsg });
        if (mountedRef.current && selectedProjectIdRef.current === reqProjectId) {
          setExportMsg(okMsg);
        }
      } catch (e) {
        const errMsg = { type: 'error' as const, text: getApiErrorMessage(e, '下载导出文件失败，文件可能已过期，请重新导出') };
        patchProjectSnapshot(reqProjectId, { exportMsg: errMsg });
        if (mountedRef.current && selectedProjectIdRef.current === reqProjectId) {
          setExportMsg(errMsg);
        }
      } finally {
        if (mountedRef.current) {
          setDownloadingReadyFile(false);
        }
      }
    },
    [patchProjectSnapshot],
  );

  const pollProjectFormatCheckTask = useCallback(
    async (
      reqProjectId: string,
      reqSeq: number,
      taskId: string,
      fallbackTemplate: string,
      initial?: ExportTaskProgressState,
    ) => {
      const token = ++formatPollTokenRef.current;
      if (initial) {
        patchProjectSnapshot(reqProjectId, {
          formatChecking: true,
          formatCheckProgress: initial,
          formatCheckError: '',
        });
        if (isSameProjectContext(reqProjectId, reqSeq)) {
          setFormatChecking(true);
          setFormatCheckProgress(initial);
          setFormatCheckError('');
        }
      }
      let firstLoop = Boolean(initial);
      while (mountedRef.current && formatPollTokenRef.current === token && projectSeqRef.current === reqSeq) {
        if (!firstLoop) {
          await new Promise((r) => window.setTimeout(r, 800));
        }
        firstLoop = false;
        if (!mountedRef.current || formatPollTokenRef.current !== token || projectSeqRef.current !== reqSeq) return;
        try {
          const res = await tasksApi.get(taskId);
          if (!mountedRef.current || formatPollTokenRef.current !== token || projectSeqRef.current !== reqSeq) return;
          const task = res.data;
          if (task.status === 'pending' || task.status === 'running') {
            const nextProg: ExportTaskProgressState = {
              taskId,
              progress: typeof task.progress === 'number' ? task.progress : 0.15,
              message: task.progress_message || '正在执行版式合规预检...',
              elapsedSeconds: typeof task.elapsed_seconds === 'number' ? task.elapsed_seconds : 0,
            };
            patchProjectSnapshot(reqProjectId, { formatChecking: true, formatCheckProgress: nextProg });
            setFormatChecking(true);
            setFormatCheckProgress(nextProg);
            continue;
          }
          useTaskStore.getState().markTaskConsumed(taskId);
          if (task.status === 'completed') {
            const body = (task.result && typeof task.result === 'object' ? task.result : {}) as Record<string, unknown>;
            if (body.success === false) {
              const errText = String(body.error || '版式合规预检失败');
              patchProjectSnapshot(reqProjectId, {
                formatChecking: false,
                formatCheckProgress: null,
                formatCheckError: errText,
                formatCheckResult: null,
              });
              setFormatChecking(false);
              setFormatCheckProgress(null);
              setFormatCheckError(errText);
              return;
            }
            const nextResult = parseFormatCheckResultPayload(body, fallbackTemplate);
            patchProjectSnapshot(reqProjectId, {
              formatChecking: false,
              formatCheckProgress: null,
              formatCheckError: '',
              formatCheckResult: nextResult,
            });
            setFormatChecking(false);
            setFormatCheckProgress(null);
            setFormatCheckError('');
            setFormatCheckResult(nextResult);
            return;
          }
          if (task.status === 'cancelled') {
            patchProjectSnapshot(reqProjectId, { formatChecking: false, formatCheckProgress: null });
            setFormatChecking(false);
            setFormatCheckProgress(null);
            return;
          }
          const errText = task.error || '版式合规预检失败';
          patchProjectSnapshot(reqProjectId, {
            formatChecking: false,
            formatCheckProgress: null,
            formatCheckError: errText,
          });
          setFormatChecking(false);
          setFormatCheckProgress(null);
          setFormatCheckError(errText);
          return;
        } catch (e) {
          const status = (e as { response?: { status?: number } })?.response?.status;
          if (status === 404) {
            patchProjectSnapshot(reqProjectId, { formatChecking: false, formatCheckProgress: null });
            setFormatChecking(false);
            setFormatCheckProgress(null);
            return;
          }
        }
      }
    },
    [isSameProjectContext, patchProjectSnapshot],
  );

  const pollProjectExportTask = useCallback(
    async (
      reqProjectId: string,
      reqSeq: number,
      taskId: string,
      kind: 'docx' | 'pdf' | 'zip',
      autoDownloadOnFinish: boolean,
      initial?: ExportTaskProgressState,
    ) => {
      const token = ++exportPollTokenRef.current;
      const exportType = mapKindToExportType(kind);
      if (initial) {
        patchProjectSnapshot(reqProjectId, {
          exportingType: kind,
          exportTaskProgress: initial,
        });
        if (isSameProjectContext(reqProjectId, reqSeq)) {
          setExportingType(kind);
          setExportTaskProgress(initial);
        }
      }
      let firstLoop = Boolean(initial);
      while (mountedRef.current && exportPollTokenRef.current === token && projectSeqRef.current === reqSeq) {
        if (!firstLoop) {
          await new Promise((r) => window.setTimeout(r, 800));
        }
        firstLoop = false;
        if (!mountedRef.current || exportPollTokenRef.current !== token || projectSeqRef.current !== reqSeq) return;
        try {
          const res = await tasksApi.get(taskId);
          if (!mountedRef.current || exportPollTokenRef.current !== token || projectSeqRef.current !== reqSeq) return;
          const task = res.data;
          const resolvedKind = mapExportTypeToKind(task.meta?.export_type || exportType);
          const resolvedExportType = mapKindToExportType(resolvedKind);
          if (task.status === 'pending' || task.status === 'running') {
            const nextProg: ExportTaskProgressState = {
              taskId,
              progress: typeof task.progress === 'number' ? task.progress : 0.15,
              message: task.progress_message || '正在组装并生成标书交付文件...',
              elapsedSeconds: typeof task.elapsed_seconds === 'number' ? task.elapsed_seconds : 0,
              exportType: resolvedExportType,
            };
            patchProjectSnapshot(reqProjectId, { exportingType: resolvedKind, exportTaskProgress: nextProg });
            setExportingType(resolvedKind);
            setExportTaskProgress(nextProg);
            continue;
          }
          useTaskStore.getState().markTaskConsumed(taskId);
          if (task.status === 'completed') {
            const body = (task.result && typeof task.result === 'object' ? task.result : {}) as Record<string, unknown>;
            if (body.success === false) {
              const errMsg = { type: 'error' as const, text: String(body.error || '导出失败') };
              patchProjectSnapshot(reqProjectId, {
                exportingType: null,
                exportTaskProgress: null,
                exportMsg: errMsg,
              });
              setExportingType(null);
              setExportTaskProgress(null);
              setExportMsg(errMsg);
              return;
            }
            const proj = useAppStore.getState().projects.find((p) => p.id === reqProjectId);
            const fallbackExt = resolvedExportType === 'pdf' ? 'pdf' : resolvedExportType === 'package' ? 'zip' : 'docx';
            const filename = String(body.filename || `${proj?.name || '投标文件'}.${fallbackExt}`);
            const readyInfo: ReadyExportDownloadState = {
              taskId,
              projectId: reqProjectId,
              exportType: resolvedExportType,
              filename,
              fromBackground: !autoDownloadOnFinish,
            };
            const okMsg = {
              type: 'success' as const,
              text: autoDownloadOnFinish
                ? `《${filename}》已就绪，正在下载...`
                : `上次导出的《${filename}》已在后台生成，点击下方按钮下载。`,
            };
            patchProjectSnapshot(reqProjectId, {
              exportingType: null,
              exportTaskProgress: null,
              readyExportDownload: readyInfo,
              exportMsg: okMsg,
            });
            setExportingType(null);
            setExportTaskProgress(null);
            setReadyExportDownload(readyInfo);
            setExportMsg(okMsg);
            void useAppStore.getState().refreshProjects().catch(() => undefined);
            if (autoDownloadOnFinish && isSameProjectContext(reqProjectId, reqSeq)) {
              void downloadExportTaskFile(reqProjectId, taskId, filename, resolvedExportType);
            }
            return;
          }
          if (task.status === 'cancelled') {
            patchProjectSnapshot(reqProjectId, { exportingType: null, exportTaskProgress: null });
            setExportingType(null);
            setExportTaskProgress(null);
            return;
          }
          const errMsg = { type: 'error' as const, text: task.error || '导出任务执行失败' };
          patchProjectSnapshot(reqProjectId, {
            exportingType: null,
            exportTaskProgress: null,
            exportMsg: errMsg,
          });
          setExportingType(null);
          setExportTaskProgress(null);
          setExportMsg(errMsg);
          return;
        } catch (e) {
          const status = (e as { response?: { status?: number } })?.response?.status;
          if (status === 404) {
            patchProjectSnapshot(reqProjectId, { exportingType: null, exportTaskProgress: null });
            setExportingType(null);
            setExportTaskProgress(null);
            return;
          }
        }
      }
    },
    [downloadExportTaskFile, isSameProjectContext, patchProjectSnapshot],
  );

  const handleCancelExportPageTask = useCallback(
    async (taskId: string, kind: 'format_check' | 'export') => {
      if (kind === 'format_check') {
        formatPollTokenRef.current += 1;
      } else {
        exportPollTokenRef.current += 1;
      }
      try {
        await tasksApi.cancel(taskId);
      } catch {
        // 忽略已终态任务
      }
      useTaskStore.getState().markTaskConsumed(taskId);
      const pid = selectedProjectIdRef.current;
      if (kind === 'format_check') {
        setFormatChecking(false);
        setFormatCheckProgress(null);
        if (pid) patchProjectSnapshot(pid, { formatChecking: false, formatCheckProgress: null });
      } else {
        setExportingType(null);
        setExportTaskProgress(null);
        if (pid) patchProjectSnapshot(pid, { exportingType: null, exportTaskProgress: null });
      }
    },
    [patchProjectSnapshot],
  );

  const restoreProjectExportTasks = useCallback(
    async (projectId: string, seq: number) => {
      if (!projectId) return;
      try {
        const res = await tasksApi.list({
          project_id: projectId,
          task_types: ['project_format_check', 'project_export'],
        });
        if (!isSameProjectContext(projectId, seq)) return;
        const activeTasks = Array.isArray(res.data?.active_tasks) ? res.data.active_tasks : [];
        const latestByType = res.data?.latest_by_type || {};

        // 1. 恢复或消费版式合规预检任务
        const activeCheck = activeTasks.find((t) => t.task_type === 'project_format_check');
        if (activeCheck?.task_id) {
          const tpl = String(activeCheck.meta?.template || DEFAULT_TEMPLATE_NAME);
          const initProg: ExportTaskProgressState = {
            taskId: activeCheck.task_id,
            progress: typeof activeCheck.progress === 'number' ? activeCheck.progress : 0.15,
            message: activeCheck.progress_message || '正在后台执行版式合规预检...',
            elapsedSeconds: typeof activeCheck.elapsed_seconds === 'number' ? activeCheck.elapsed_seconds : 0,
          };
          void pollProjectFormatCheckTask(projectId, seq, activeCheck.task_id, tpl, initProg);
        } else {
          const latestCheck = latestByType.project_format_check;
          if (latestCheck?.task_id && !useTaskStore.getState().isTaskConsumed(latestCheck.task_id)) {
            useTaskStore.getState().markTaskConsumed(latestCheck.task_id);
            const tpl = String(latestCheck.meta?.template || DEFAULT_TEMPLATE_NAME);
            if (latestCheck.status === 'completed') {
              try {
                const full = await tasksApi.get(latestCheck.task_id);
                if (!isSameProjectContext(projectId, seq)) return;
                const body = (full.data?.result && typeof full.data.result === 'object'
                  ? full.data.result
                  : {}) as Record<string, unknown>;
                if (body.success === false) {
                  const errText = String(body.error || '版式合规预检失败');
                  patchProjectSnapshot(projectId, {
                    formatChecking: false,
                    formatCheckProgress: null,
                    formatCheckError: errText,
                  });
                  setFormatChecking(false);
                  setFormatCheckProgress(null);
                  setFormatCheckError(errText);
                } else {
                  const parsed = parseFormatCheckResultPayload(body, tpl);
                  patchProjectSnapshot(projectId, {
                    formatChecking: false,
                    formatCheckProgress: null,
                    formatCheckError: '',
                    formatCheckResult: parsed,
                  });
                  setFormatChecking(false);
                  setFormatCheckProgress(null);
                  setFormatCheckError('');
                  setFormatCheckResult(parsed);
                }
              } catch {
                // 忽略
              }
            } else if (latestCheck.status === 'failed' && latestCheck.error) {
              patchProjectSnapshot(projectId, {
                formatChecking: false,
                formatCheckProgress: null,
                formatCheckError: latestCheck.error,
              });
              setFormatChecking(false);
              setFormatCheckProgress(null);
              setFormatCheckError(latestCheck.error);
            } else {
              patchProjectSnapshot(projectId, { formatChecking: false, formatCheckProgress: null });
              setFormatChecking(false);
              setFormatCheckProgress(null);
            }
          } else {
            const snap = useTaskStore
              .getState()
              .getPageSnapshot<ExportProjectSnapshot>(getExportSnapshotKey(projectId));
            if (snap?.formatChecking || snap?.formatCheckProgress) {
              patchProjectSnapshot(projectId, { formatChecking: false, formatCheckProgress: null });
              setFormatChecking(false);
              setFormatCheckProgress(null);
            }
          }
        }

        // 2. 恢复或展示后台已完成的导出任务
        const activeExport = activeTasks.find((t) => t.task_type === 'project_export');
        if (activeExport?.task_id) {
          const kind = mapExportTypeToKind(activeExport.meta?.export_type);
          const initProg: ExportTaskProgressState = {
            taskId: activeExport.task_id,
            progress: typeof activeExport.progress === 'number' ? activeExport.progress : 0.15,
            message: activeExport.progress_message || '正在后台导出标书交付文件...',
            elapsedSeconds: typeof activeExport.elapsed_seconds === 'number' ? activeExport.elapsed_seconds : 0,
            exportType: mapKindToExportType(kind),
          };
          void pollProjectExportTask(projectId, seq, activeExport.task_id, kind, true, initProg);
        } else {
          const latestExport = latestByType.project_export;
          if (latestExport?.task_id) {
            if (latestExport.status === 'completed' && latestExport.success) {
              try {
                const full = await tasksApi.get(latestExport.task_id);
                if (!isSameProjectContext(projectId, seq)) return;
                const body = (full.data?.result && typeof full.data.result === 'object'
                  ? full.data.result
                  : {}) as Record<string, unknown>;
                const exportType = mapKindToExportType(mapExportTypeToKind(body.export_type || latestExport.meta?.export_type));
                const proj = useAppStore.getState().projects.find((p) => p.id === projectId);
                const ext = exportType === 'pdf' ? 'pdf' : exportType === 'package' ? 'zip' : 'docx';
                const filename = String(body.filename || `${proj?.name || '投标文件'}.${ext}`);
                const wasUnconsumed = !useTaskStore.getState().isTaskConsumed(latestExport.task_id);
                useTaskStore.getState().markTaskConsumed(latestExport.task_id);
                const readyInfo: ReadyExportDownloadState = {
                  taskId: latestExport.task_id,
                  projectId,
                  exportType,
                  filename,
                  fromBackground: wasUnconsumed,
                };
                patchProjectSnapshot(projectId, {
                  exportingType: null,
                  exportTaskProgress: null,
                  readyExportDownload: readyInfo,
                });
                setExportingType(null);
                setExportTaskProgress(null);
                setReadyExportDownload(readyInfo);
                if (wasUnconsumed) {
                  void useAppStore.getState().refreshProjects().catch(() => undefined);
                }
              } catch {
                // 忽略
              }
            } else if (
              latestExport.status === 'failed' &&
              latestExport.error &&
              !useTaskStore.getState().isTaskConsumed(latestExport.task_id)
            ) {
              useTaskStore.getState().markTaskConsumed(latestExport.task_id);
              const errMsg = { type: 'error' as const, text: latestExport.error };
              patchProjectSnapshot(projectId, {
                exportingType: null,
                exportTaskProgress: null,
                exportMsg: errMsg,
              });
              setExportingType(null);
              setExportTaskProgress(null);
              setExportMsg(errMsg);
            } else {
              patchProjectSnapshot(projectId, { exportingType: null, exportTaskProgress: null });
              setExportingType(null);
              setExportTaskProgress(null);
            }
          } else {
            const snap = useTaskStore
              .getState()
              .getPageSnapshot<ExportProjectSnapshot>(getExportSnapshotKey(projectId));
            if (snap?.exportingType || snap?.exportTaskProgress) {
              patchProjectSnapshot(projectId, { exportingType: null, exportTaskProgress: null });
              setExportingType(null);
              setExportTaskProgress(null);
            }
          }
        }
      } catch {
        // 忽略任务探测失败
      }
    },
    [isSameProjectContext, patchProjectSnapshot, pollProjectExportTask, pollProjectFormatCheckTask],
  );

  useEffect(() => {
    const seq = ++projectSeqRef.current;
    formatPollTokenRef.current += 1;
    exportPollTokenRef.current += 1;
    const snap = selectedProjectId
      ? useTaskStore.getState().getPageSnapshot<ExportProjectSnapshot>(getExportSnapshotKey(selectedProjectId))
      : undefined;
    setChapters([]);
    setChaptersLoaded(false);
    setChaptersError('');
    setCoverConfig({ ...DEFAULT_COVER_CONFIG });
    setCoverDirty(false);
    setCoverSaving(Boolean(snap?.coverSaving));
    setCoverMsg(snap?.coverMsg ?? null);
    setExportTemplate(DEFAULT_TEMPLATE_NAME);
    setExportingType(snap?.exportingType ?? null);
    setExportTaskProgress(snap?.exportTaskProgress ?? null);
    setReadyExportDownload(snap?.readyExportDownload ?? null);
    setExportMsg(snap?.exportMsg ?? null);
    setMarkingCompleted(Boolean(snap?.markingCompleted));
    setTemplateSyncMsg('');
    setFormatChecking(Boolean(snap?.formatChecking));
    setFormatCheckProgress(snap?.formatCheckProgress ?? null);
    setFormatCheckResult(snap?.formatCheckResult ?? null);
    setFormatCheckError(snap?.formatCheckError || '');
    setSelfcheckGate({ loaded: false, canSubmit: null, blockingReasons: [], manualConfirmRequired: 0 });
    setAckRiskBeforeExport(false);
    void loadChapters(selectedProjectId, seq);
    void loadCoverAndTemplate(selectedProjectId, seq);
    void loadSelfcheckGate(selectedProjectId, seq);
    void restoreProjectExportTasks(selectedProjectId, seq);
  }, [selectedProjectId, loadChapters, loadCoverAndTemplate, loadSelfcheckGate, restoreProjectExportTasks]);

  // 后台进行中的导出/版式预检/封面保存在切 Tab 重挂后完成时，实时同步最新快照到界面
  useEffect(() => {
    if (!selectedProjectId || !exportSnapshot) return;
    if ('formatChecking' in exportSnapshot) {
      setFormatChecking(Boolean(exportSnapshot.formatChecking));
    }
    if ('formatCheckProgress' in exportSnapshot) {
      setFormatCheckProgress(exportSnapshot.formatCheckProgress ?? null);
    }
    if ('formatCheckError' in exportSnapshot) {
      setFormatCheckError(exportSnapshot.formatCheckError || '');
    }
    if ('formatCheckResult' in exportSnapshot) {
      setFormatCheckResult(exportSnapshot.formatCheckResult ?? null);
    }
    if ('exportingType' in exportSnapshot) {
      setExportingType(exportSnapshot.exportingType ?? null);
    }
    if ('exportTaskProgress' in exportSnapshot) {
      setExportTaskProgress(exportSnapshot.exportTaskProgress ?? null);
    }
    if ('readyExportDownload' in exportSnapshot) {
      setReadyExportDownload(exportSnapshot.readyExportDownload ?? null);
    }
    if ('exportMsg' in exportSnapshot) {
      setExportMsg(exportSnapshot.exportMsg ?? null);
    }
    if ('coverSaving' in exportSnapshot) {
      setCoverSaving(Boolean(exportSnapshot.coverSaving));
    }
    if ('coverMsg' in exportSnapshot) {
      setCoverMsg(exportSnapshot.coverMsg ?? null);
    }
    if ('markingCompleted' in exportSnapshot) {
      setMarkingCompleted(Boolean(exportSnapshot.markingCompleted));
    }
  }, [selectedProjectId, exportSnapshot]);

  const updateCoverField = <K extends keyof BidCoverConfig>(key: K, value: BidCoverConfig[K]) => {
    setCoverConfig((prev) => ({ ...prev, [key]: value }));
    setCoverDirty(true);
  };

  const saveCoverIfDirty = async (reqProjectId: string, reqSeq: number): Promise<boolean> => {
    if (!coverDirty) return true;
    const payload = { ...coverConfig };
    patchProjectSnapshot(reqProjectId, { coverSaving: true, coverMsg: null });
    if (isSameProjectContext(reqProjectId, reqSeq)) {
      setCoverSaving(true);
      setCoverMsg(null);
    }
    try {
      const res = await formatApi.saveProjectCover(reqProjectId, payload);
      patchProjectSnapshot(reqProjectId, { coverSaving: false });
      if (!isSameProjectContext(reqProjectId, reqSeq)) return false;
      if (res.data?.cover) {
        setCoverConfig({
          bidder_name: res.data.cover.bidder_name || '',
          legal_rep: res.data.cover.legal_rep || '',
          authorized_rep: res.data.cover.authorized_rep || '',
          project_code: res.data.cover.project_code || '',
          lot_no: res.data.cover.lot_no || '',
          bid_date: res.data.cover.bid_date || '',
          copy_type: res.data.cover.copy_type || '正本',
        });
      }
      setCoverDirty(false);
      return true;
    } catch (e) {
      const msg = getApiErrorMessage(e, '自动保存封面配置失败，已中止操作');
      const errCoverMsg = { type: 'error' as const, text: msg };
      const errExportMsg = { type: 'error' as const, text: `封面配置未保存：${msg}` };
      patchProjectSnapshot(reqProjectId, {
        coverSaving: false,
        coverMsg: errCoverMsg,
        exportMsg: errExportMsg,
      });
      if (isSameProjectContext(reqProjectId, reqSeq)) {
        setCoverMsg(errCoverMsg);
        setExportMsg(errExportMsg);
      }
      return false;
    } finally {
      patchProjectSnapshot(reqProjectId, { coverSaving: false });
      if (isSameProjectContext(reqProjectId, reqSeq)) {
        setCoverSaving(false);
      }
    }
  };

  const handleSaveCover = async () => {
    if (!selectedProjectId) return;
    const reqSeq = projectSeqRef.current;
    const reqProjectId = selectedProjectId;
    const payload = { ...coverConfig };
    patchProjectSnapshot(reqProjectId, { coverSaving: true, coverMsg: null });
    setCoverSaving(true);
    setCoverMsg(null);
    try {
      const res = await formatApi.saveProjectCover(reqProjectId, payload);
      const okMsg = {
        type: 'success' as const,
        text: '投标封面配置已保存，导出 Word / PDF / ZIP 时将自动套用三节正式封面。',
      };
      patchProjectSnapshot(reqProjectId, { coverSaving: false, coverMsg: okMsg });
      if (!isSameProjectContext(reqProjectId, reqSeq)) return;
      if (res.data?.cover) {
        setCoverConfig({
          bidder_name: res.data.cover.bidder_name || '',
          legal_rep: res.data.cover.legal_rep || '',
          authorized_rep: res.data.cover.authorized_rep || '',
          project_code: res.data.cover.project_code || '',
          lot_no: res.data.cover.lot_no || '',
          bid_date: res.data.cover.bid_date || '',
          copy_type: res.data.cover.copy_type || '正本',
        });
      }
      setCoverDirty(false);
      setCoverMsg(okMsg);
    } catch (e) {
      const errMsg = { type: 'error' as const, text: getApiErrorMessage(e, '保存封面配置失败') };
      patchProjectSnapshot(reqProjectId, { coverSaving: false, coverMsg: errMsg });
      if (isSameProjectContext(reqProjectId, reqSeq)) {
        setCoverMsg(errMsg);
      }
    } finally {
      patchProjectSnapshot(reqProjectId, { coverSaving: false });
      if (isSameProjectContext(reqProjectId, reqSeq)) {
        setCoverSaving(false);
      }
    }
  };

  const handleOpenTemplateSettings = (targetTemplate?: string) => {
    const tpl = (targetTemplate ?? exportTemplate)?.trim();
    if (tpl && tpl !== 'none') {
      navigate(`/settings?tab=templates&template=${encodeURIComponent(tpl)}`);
    } else {
      navigate('/settings?tab=templates');
    }
  };

  const handleSelectExportTemplate = async (nextTpl: string) => {
    const reqSeq = projectSeqRef.current;
    const reqProjectId = selectedProjectId;
    setExportTemplate(nextTpl);
    setExportMsg(null);
    setTemplateSyncMsg('');
    if (reqProjectId) {
      patchProjectSnapshot(reqProjectId, { exportMsg: null });
    }
    if (!reqProjectId) return;
    try {
      await formatApi.saveProjectExportTemplate(reqProjectId, nextTpl);
      if (!isSameProjectContext(reqProjectId, reqSeq)) return;
      setTemplateSyncMsg(`已保存至项目默认模板：${nextTpl === 'none' ? '不排版（原始内容）' : nextTpl}`);
    } catch {
      // 模板同步失败不阻断前端选择
    }
  };

  const handleProjectFormatCheck = async () => {
    if (!selectedProjectId) return;
    const reqSeq = projectSeqRef.current;
    const reqProjectId = selectedProjectId;
    const reqTemplate = exportTemplate;
    const reqCopyType = coverConfig.copy_type || '正本';
    setFormatCheckError('');
    setFormatCheckResult(null);
    patchProjectSnapshot(reqProjectId, {
      formatCheckError: '',
      formatCheckResult: null,
      formatCheckProgress: null,
    });
    const savedOk = await saveCoverIfDirty(reqProjectId, reqSeq);
    if (!savedOk || !isSameProjectContext(reqProjectId, reqSeq)) return;
    patchProjectSnapshot(reqProjectId, {
      formatChecking: true,
      formatCheckError: '',
      formatCheckResult: null,
    });
    setFormatChecking(true);
    try {
      const res = await formatApi.checkProjectFormat(
        reqProjectId,
        {
          template: reqTemplate,
          copy_type: reqCopyType,
        },
        { asyncMode: true },
      );
      if (res.data?.task_id) {
        const taskId = res.data.task_id;
        useTaskStore.getState().notifyTaskStarted({
          task_id: taskId,
          task_type: 'project_format_check',
          status: (res.data.status as BackgroundTaskResponse['status']) || 'running',
          progress: 0.12,
          progress_message: '正在汇总项目章节与封面配置...',
          project_id: reqProjectId,
          meta: { template: reqTemplate },
        });
        const initProg: ExportTaskProgressState = {
          taskId,
          progress: 0.12,
          message: '正在汇总项目章节与封面配置...',
          elapsedSeconds: 0,
        };
        await pollProjectFormatCheckTask(reqProjectId, reqSeq, taskId, reqTemplate, initProg);
        return;
      }

      if (res.data?.success === false) {
        const errText = res.data.error || '版式合规预检失败';
        patchProjectSnapshot(reqProjectId, {
          formatChecking: false,
          formatCheckProgress: null,
          formatCheckError: errText,
          formatCheckResult: null,
        });
        if (isSameProjectContext(reqProjectId, reqSeq)) {
          setFormatCheckError(errText);
          setFormatChecking(false);
        }
        return;
      }
      const nextResult = parseFormatCheckResultPayload(
        (res.data || {}) as Record<string, unknown>,
        reqTemplate,
      );
      patchProjectSnapshot(reqProjectId, {
        formatChecking: false,
        formatCheckProgress: null,
        formatCheckError: '',
        formatCheckResult: nextResult,
      });
      if (isSameProjectContext(reqProjectId, reqSeq)) {
        setFormatCheckResult(nextResult);
        setFormatChecking(false);
      }
    } catch (e) {
      const errText = getApiErrorMessage(e, '版式合规预检失败');
      patchProjectSnapshot(reqProjectId, {
        formatChecking: false,
        formatCheckProgress: null,
        formatCheckError: errText,
      });
      if (isSameProjectContext(reqProjectId, reqSeq)) {
        setFormatCheckError(errText);
        setFormatChecking(false);
        setFormatCheckProgress(null);
      }
    }
  };

  const handleExportProjectFile = async (kind: 'docx' | 'pdf' | 'zip') => {
    if (!selectedProjectId) return;
    const reqSeq = projectSeqRef.current;
    const reqProjectId = selectedProjectId;
    const reqTemplate = exportTemplate;
    const copyType = coverConfig.copy_type || '正本';
    const exportType = mapKindToExportType(kind);
    setExportMsg(null);
    patchProjectSnapshot(reqProjectId, { exportMsg: null, exportTaskProgress: null });
    const savedOk = await saveCoverIfDirty(reqProjectId, reqSeq);
    if (!savedOk || !isSameProjectContext(reqProjectId, reqSeq)) return;
    patchProjectSnapshot(reqProjectId, { exportingType: kind, exportMsg: null });
    setExportingType(kind);

    // 优先走后端异步导出任务接口（实时进度条 + 后台完成后保留下载入口）
    try {
      const startRes = await generateApi.startExportTask(reqProjectId, exportType, reqTemplate, {
        copy_type: copyType,
        include_pdf: true,
      });
      const taskId = startRes.data?.task_id;
      if (taskId) {
        useTaskStore.getState().notifyTaskStarted({
          task_id: taskId,
          task_type: 'project_export',
          status: (startRes.data.status as BackgroundTaskResponse['status']) || 'running',
          progress: 0.12,
          progress_message: '正在读取封面与目录配置...',
          project_id: reqProjectId,
          meta: { export_type: exportType, template: reqTemplate },
        });
        const initProg: ExportTaskProgressState = {
          taskId,
          progress: 0.12,
          message: '正在读取封面与目录配置...',
          elapsedSeconds: 0,
          exportType,
        };
        await pollProjectExportTask(reqProjectId, reqSeq, taskId, kind, true, initProg);
        return;
      }
    } catch (asyncErr) {
      const status = (asyncErr as { response?: { status?: number } })?.response?.status;
      if (status !== 404 && status !== 405 && status !== 501) {
        const errMsg = { type: 'error' as const, text: getApiErrorMessage(asyncErr, '启动导出任务失败') };
        patchProjectSnapshot(reqProjectId, {
          exportingType: null,
          exportTaskProgress: null,
          exportMsg: errMsg,
        });
        if (isSameProjectContext(reqProjectId, reqSeq)) {
          setExportMsg(errMsg);
          setExportingType(null);
          setExportTaskProgress(null);
        }
        return;
      }
    }

    // 仅当旧版服务端未提供 /export-task 时回退同步 Blob 下载
    try {
      const res = kind === 'pdf'
        ? await generateApi.exportPdf(reqProjectId, reqTemplate, copyType)
        : kind === 'zip'
          ? await generateApi.exportPackage(reqProjectId, reqTemplate, true, copyType)
          : await generateApi.exportDocx(reqProjectId, reqTemplate, copyType);

      const mimeType = kind === 'pdf'
        ? 'application/pdf'
        : kind === 'zip'
          ? 'application/zip'
          : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
      const ext = kind === 'pdf' ? 'pdf' : kind === 'zip' ? 'zip' : 'docx';

      const blob = new Blob([res.data as unknown as BlobPart], { type: mimeType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const proj = useAppStore.getState().projects.find((p) => p.id === reqProjectId);
      a.href = url;
      a.download = `${proj?.name || '投标文件'}_${copyType}.${ext}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 3000);

      const stats = String(res.headers?.['x-generated-chapters'] || '');
      const [done, total] = stats.split('/');
      const kindLabel = kind === 'pdf' ? 'PDF' : kind === 'zip' ? 'ZIP 压缩包（含 Word + PDF）' : 'Word';
      let text = done && total
        ? `${kindLabel}（${copyType}）导出成功：已包含 ${done}/${total} 章${done !== total ? '（未生成正文的章节未包含）' : ''}`
        : `${kindLabel}（${copyType}）导出成功`;
      const pdfPages = res.headers?.['x-pdf-pages'];
      const pdfBookmarks = res.headers?.['x-pdf-bookmarks'];
      const bundleFiles = res.headers?.['x-bundle-files'];
      if (kind === 'pdf' && pdfPages) {
        text += `，共 ${pdfPages} 页${pdfBookmarks ? ` / ${pdfBookmarks} 个书签` : ''}`;
      }
      if (kind === 'zip' && bundleFiles) {
        text += `，内含 ${bundleFiles} 个交付文件`;
      }
      text += `，文件 ${(blob.size / 1024).toFixed(0)} KB，已保存到默认下载目录`;
      const rawWarning = res.headers?.['x-format-warning'];
      if (rawWarning) {
        try { text += `。注意：${decodeURIComponent(String(rawWarning))}`; } catch { /* 忽略解码失败 */ }
      }
      const successMsg = { type: 'success' as const, text };
      patchProjectSnapshot(reqProjectId, { exportingType: null, exportMsg: successMsg });
      if (isSameProjectContext(reqProjectId, reqSeq)) {
        setExportMsg(successMsg);
      }
      try {
        await useAppStore.getState().refreshProjects();
      } catch {
        // 忽略项目状态刷新异常，不影响已完成导出提示
      }
    } catch (e: unknown) {
      let msg = '';
      const err = e as { response?: { status?: number; data?: unknown } };
      if (err?.response?.data instanceof Blob) {
        try {
          const text = await err.response.data.text();
          try {
            const parsed = JSON.parse(text) as { detail?: string };
            msg = parsed.detail || text.slice(0, 200);
          } catch {
            msg = text.slice(0, 200) || `导出失败 (HTTP ${err.response?.status ?? '未知'})`;
          }
        } catch {
          msg = `导出失败 (HTTP ${err.response?.status ?? '未知'})`;
        }
      } else {
        msg = getApiErrorMessage(e, '导出失败');
      }
      const errMsg = { type: 'error' as const, text: msg };
      patchProjectSnapshot(reqProjectId, { exportingType: null, exportMsg: errMsg });
      if (isSameProjectContext(reqProjectId, reqSeq)) {
        setExportMsg(errMsg);
      }
    } finally {
      patchProjectSnapshot(reqProjectId, { exportingType: null });
      if (isSameProjectContext(reqProjectId, reqSeq)) {
        setExportingType(null);
      }
    }
  };

  const handleMarkProjectCompleted = async () => {
    if (!selectedProjectId || markingCompleted) return;
    const reqSeq = projectSeqRef.current;
    const reqProjectId = selectedProjectId;
    patchProjectSnapshot(reqProjectId, { markingCompleted: true, exportMsg: null });
    setMarkingCompleted(true);
    setExportMsg(null);
    try {
      await projectApi.updateStatus(reqProjectId, 'completed');
      const okMsg = { type: 'success' as const, text: '项目已标记为「已完成」，三步投标流程已闭环。' };
      patchProjectSnapshot(reqProjectId, { markingCompleted: false, exportMsg: okMsg });
      try {
        await useAppStore.getState().refreshProjects();
      } catch {
        // 忽略项目状态刷新异常
      }
      if (isSameProjectContext(reqProjectId, reqSeq)) {
        setExportMsg(okMsg);
      }
    } catch (e) {
      const errMsg = { type: 'error' as const, text: getApiErrorMessage(e, '标记项目完成失败') };
      patchProjectSnapshot(reqProjectId, { markingCompleted: false, exportMsg: errMsg });
      if (isSameProjectContext(reqProjectId, reqSeq)) {
        setExportMsg(errMsg);
      }
    } finally {
      patchProjectSnapshot(reqProjectId, { markingCompleted: false });
      if (isSameProjectContext(reqProjectId, reqSeq)) {
        setMarkingCompleted(false);
      }
    }
  };

  const totalChapters = chapters.length;
  const partialChapters = chapters.filter(isChapterPartial);
  const partialCount = partialChapters.length;
  const generatedChapters = chapters.filter(isChapterGenerated);
  const generatedCount = generatedChapters.length;
  const pendingCount = totalChapters - generatedCount;
  const totalWords = generatedChapters.reduce((sum, ch) => sum + (ch.word_count || 0), 0);
  const completionPct = totalChapters > 0 ? Math.round((generatedCount / totalChapters) * 100) : 0;

  const currentProject = projects.find((p) => p.id === selectedProjectId) || null;
  const currentWorkflow = getProjectWorkflowState(currentProject);
  const isProjectCompleted =
    currentProject?.status === 'completed' || currentProject?.status === 'archived';
  const canMarkCompleted =
    Boolean(selectedProjectId && currentProject) &&
    currentWorkflow.getStep(3).unlocked &&
    !isProjectCompleted;

  const customTemplates = templates.filter(t => !BUILTIN_TEMPLATE_NAMES.includes(t.name));
  const needsRiskConfirm = selfcheckGate.loaded && selfcheckGate.canSubmit === false;
  const exportDisabled =
    !!exportingType ||
    coverSaving ||
    !selectedProjectId ||
    chaptersLoading ||
    coverLoading ||
    !chaptersLoaded ||
    Boolean(chaptersError) ||
    generatedCount === 0 ||
    (needsRiskConfirm && !ackRiskBeforeExport);

  const templateOptions: TemplateCardOption[] = [
    {
      value: '通用标准标书',
      title: '通用标准标书',
      tag: '推荐',
      desc: '仿宋小四正文+黑体标题+五号表格，通用商务与技术标规范',
    },
    {
      value: '政府采购标书',
      title: '政府采购标书',
      tag: '政采',
      desc: 'GB/T 9704公文版心+黑楷仿宋分级+五号页码表格，政采与公文规范',
    },
    {
      value: '工程建设标书',
      title: '工程建设标书',
      tag: '工程',
      desc: '宋体紧凑正文(23磅)+黑体标题+五号宽表小五页码，施工组织与工程规范',
    },
    {
      value: '技术标暗标',
      title: '技术标暗标',
      tag: '盲评防废标',
      desc: '全篇黑体+宋体+固定28磅+无页码+自动脱敏去封面去页眉，盲评防废标专用',
    },
    {
      value: '信息化现代标书',
      title: '信息化现代标书',
      tag: '电子标',
      desc: '全套微软雅黑+Arial+11pt正文22磅行距+10pt紧凑表，软件/算力电子标规范',
    },
    ...customTemplates.map((t) => ({
      value: t.name,
      title: t.name,
      tag: '自定义',
      desc: t.description && !t.description.startsWith('自定义模板:')
        ? t.description
        : '自定义排版样式模板',
    })),
    {
      value: 'none',
      title: '不排版（原始内容）',
      tag: '原样组装',
      desc: '保留原始章节结构直接合并，便于本地自由二次精调',
    },
  ];

  return (
    <div className="bm-page">
      <div style={{ marginBottom: '-16px' }}>
        <StepHeader
          step={3}
          title="标书导出"
          subtitle="核对章节进度，套用模板导出 Word / PDF / 压缩包"
          color="#0f766e"
        />
      </div>

      <PageHelpGuide moduleKey="export" />

      {/* Section A: 章节完成度核对 */}
      <section aria-label="章节完成度核对" className="bm-card bm-card-pad">
        <div className="bm-card-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <h3 className="bm-section-title">
              <BookOpen size={16} color="var(--color-primary)" />
              <span>一、章节完成度核对</span>
            </h3>
            {selectedProjectId && totalChapters > 0 && (
              <span className={`bm-badge ${completionPct === 100 ? 'bm-badge-success' : 'bm-badge-primary'}`}>
                完成度 {completionPct}%
              </span>
            )}
          </div>

          <div className="bm-filter-bar">
            {selectedProjectId && (
              <button
                type="button"
                onClick={() => void loadChapters(selectedProjectId)}
                disabled={chaptersLoading}
                className="bm-btn bm-btn-secondary bm-btn-sm"
              >
                <RefreshCw size={13} />
                <span>{chaptersLoading ? '刷新中...' : '刷新章节状态'}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => navigate('/generate?tab=generate')}
              className="bm-btn bm-btn-secondary bm-btn-sm"
            >
              <PenTool size={13} />
              <span>返回投标生成</span>
            </button>
          </div>
        </div>

        {!selectedProjectId ? (
          <div
            className="bm-empty"
            style={{
              background: 'var(--color-surface-subtle)',
              borderRadius: '10px',
              border: '1px dashed var(--color-border-strong)',
            }}
          >
            <BookOpen size={28} color="var(--color-text-muted)" style={{ marginBottom: '10px' }} />
            <div style={{ fontSize: '13.5px', fontWeight: 500, color: 'var(--color-text-body)', marginBottom: '4px' }}>
              尚未选择投标项目
            </div>
            <div style={{ fontSize: '13px', color: 'var(--color-text-secondary)' }}>
              请在顶部选择需要导出的投标项目
            </div>
          </div>
        ) : chaptersLoading ? (
          <div className="bm-empty" style={{ padding: '28px 20px' }}>
            <div style={{ fontSize: '13px', color: 'var(--color-text-secondary)' }}>
              正在加载项目章节完成情况...
            </div>
          </div>
        ) : chaptersError ? (
          <div className="bm-callout bm-callout-danger">
            <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
            <span>{chaptersError}</span>
          </div>
        ) : (
          <>
            {/* 单行紧凑章节进度摘要条（替代 3 张大型 KPI 卡片） */}
            <div
              style={{
                padding: '12px 16px',
                borderRadius: '10px',
                background: 'var(--color-surface-subtle)',
                border: '1px solid var(--color-border)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: '12px',
                marginBottom: '12px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '16px', flexWrap: 'wrap', fontSize: '13px', fontVariantNumeric: 'tabular-nums' }}>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                  <CheckCircle2
                    size={15}
                    color={completionPct === 100 ? 'var(--color-success)' : 'var(--color-primary)'}
                  />
                  <span>
                    已生成 <strong style={{ color: 'var(--color-text)' }}>{generatedCount}</strong> / {totalChapters} 章
                  </span>
                  <div
                    style={{
                      width: '80px',
                      height: '6px',
                      background: 'var(--color-surface-muted)',
                      borderRadius: '999px',
                      overflow: 'hidden',
                    }}
                  >
                    <div
                      style={{
                        width: `${completionPct}%`,
                        height: '100%',
                        borderRadius: '999px',
                        background: completionPct === 100 ? 'var(--color-success)' : 'var(--color-primary)',
                        transition: 'width 0.25s ease',
                      }}
                    />
                  </div>
                </div>
                <span style={{ color: 'var(--color-text-secondary)' }}>
                  累计正文 <strong style={{ color: 'var(--color-text)' }}>{totalWords.toLocaleString()}</strong> 字
                </span>
                <span
                  style={{
                    color: pendingCount > 0 ? 'var(--color-warning-hover)' : 'var(--color-success)',
                    fontWeight: 600,
                  }}
                >
                  {pendingCount > 0 ? `待完成 ${pendingCount} 章` : '全部章节已就绪'}
                </span>
              </div>
              {generatedCount > 0 && (
                <button
                  type="button"
                  onClick={() => setShowChapterDetails((prev) => !prev)}
                  className="bm-btn bm-btn-secondary bm-btn-sm"
                  style={{ height: '28px', padding: '0 10px', fontSize: '12px' }}
                >
                  {showChapterDetails ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  <span>{showChapterDetails ? '收起章节明细' : `展开章节明细 (${totalChapters}章)`}</span>
                </button>
              )}
            </div>

            {generatedCount === 0 ? (
              <div
                className="bm-callout bm-callout-warning"
                style={{ alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '14px' }}
              >
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', flex: '1 1 280px' }}>
                  <AlertTriangle size={17} style={{ flexShrink: 0, marginTop: '2px' }} />
                  <div>
                    <div style={{ fontSize: '13.5px', fontWeight: 600, marginBottom: '2px' }}>
                      {totalChapters === 0 ? '当前项目尚未创建大纲或章节' : '当前项目尚未生成任何章节正文'}
                    </div>
                    <div style={{ fontSize: '12.5px', lineHeight: 1.55 }}>
                      请先前往「投标生成」生成至少 1 个章节正文后再导出。
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => navigate('/generate?tab=generate')}
                  className="bm-btn bm-btn-primary bm-btn-sm"
                  style={{ flexShrink: 0 }}
                >
                  <span>前往投标生成</span>
                  <ArrowRight size={13} />
                </button>
              </div>
            ) : (
              <>
                {pendingCount > 0 && (
                  <div
                    className="bm-callout bm-callout-warning"
                    style={{
                      marginBottom: showChapterDetails ? '12px' : 0,
                      alignItems: 'center',
                      padding: '8px 12px',
                    }}
                  >
                    <AlertTriangle size={14} style={{ flexShrink: 0 }} />
                    <span>
                      还有 {pendingCount} 章待生成，当前导出仅包含已生成的 {generatedCount} 章（点击右上角「展开章节明细」可逐章核对）。
                    </span>
                  </div>
                )}

                {showChapterDetails && (
                <div className="bm-table-wrap" style={{ maxHeight: '280px', overflowY: 'auto' }}>
                  <table className="bm-table">
                    <thead>
                      <tr>
                        <th style={{ width: '68px' }}>序号</th>
                        <th>章节标题</th>
                        <th style={{ width: '120px', textAlign: 'right' }}>正文字数</th>
                        <th style={{ width: '112px', textAlign: 'right' }}>完成状态</th>
                      </tr>
                    </thead>
                    <tbody>
                      {chapters.map((ch, idx) => {
                        const done = isChapterGenerated(ch);
                        const partial = isChapterPartial(ch);
                        return (
                          <tr key={ch.id}>
                            <td style={{ fontVariantNumeric: 'tabular-nums', color: 'var(--color-text-secondary)', fontWeight: 600 }}>
                              {String(idx + 1).padStart(2, '0')}
                            </td>
                            <td style={{ fontWeight: done || partial ? 500 : 400, color: done || partial ? 'var(--color-text)' : 'var(--color-text-secondary)' }}>
                              {ch.title}
                            </td>
                            <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', color: done || partial ? 'var(--color-text-body)' : 'var(--color-text-muted)' }}>
                              {done || (partial && (ch.word_count || 0) > 0) ? `${(ch.word_count || 0).toLocaleString()} 字` : '-'}
                            </td>
                            <td style={{ textAlign: 'right' }}>
                              {done ? (
                                <span className="bm-badge bm-badge-success">
                                  <CheckCircle2 size={12} />
                                  已生成
                                </span>
                              ) : partial ? (
                                <span className="bm-badge bm-badge-warning">
                                  <AlertTriangle size={12} />
                                  草稿（未完成）
                                </span>
                              ) : (
                                <span className="bm-badge bm-badge-neutral">
                                  <Clock size={12} />
                                  待生成
                                </span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                )}
              </>
            )}
          </>
        )}
      </section>

      {/* Section A2: 投标封面信息配置（默认折叠为单行摘要，暗标模式自动隐藏表单） */}
      {selectedProjectId && (
        <section aria-label="投标封面信息配置" className="bm-card bm-card-pad">
          <div className="bm-card-header" style={{ marginBottom: showCoverForm && exportTemplate !== '技术标暗标' ? '12px' : 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', minWidth: 0 }}>
              <h3 className="bm-section-title">
                <Stamp size={16} color="var(--color-primary)" />
                <span>二、投标封面信息配置</span>
              </h3>
              {exportTemplate === '技术标暗标' ? (
                <span className="bm-badge bm-badge-warning">暗标模式自动省略封面与作者信息</span>
              ) : (
                <span className="bm-section-meta" style={{ fontSize: '12px' }}>
                  投标人：{coverConfig.bidder_name || '未填写'} · 版本：{coverConfig.copy_type || '正本'}
                  {coverConfig.project_code ? ` · 编号：${coverConfig.project_code}` : ''}
                </span>
              )}
              {coverDirty && exportTemplate !== '技术标暗标' && (
                <span className="bm-badge bm-badge-warning">未保存</span>
              )}
            </div>
            {exportTemplate !== '技术标暗标' && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
                {showCoverForm && (
                  <button
                    type="button"
                    onClick={() => void handleSaveCover()}
                    disabled={coverSaving || coverLoading}
                    className="bm-btn bm-btn-primary bm-btn-sm"
                  >
                    <Save size={13} />
                    <span>{coverSaving ? '保存中...' : '保存封面配置'}</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setShowCoverForm((prev) => !prev)}
                  className="bm-btn bm-btn-secondary bm-btn-sm"
                >
                  {showCoverForm ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  <span>{showCoverForm ? '收起封面表单' : '展开填写 / 修改封面'}</span>
                </button>
              </div>
            )}
          </div>

          {exportTemplate === '技术标暗标' ? (
            <div className="bm-callout bm-callout-warning" style={{ marginTop: '10px', padding: '8px 12px' }}>
              <AlertTriangle size={14} style={{ flexShrink: 0 }} />
              <span>
                已选用「技术标暗标」：导出将自动省略封面、页眉页脚、页码及文档作者信息，无需填写封面。
              </span>
            </div>
          ) : showCoverForm ? (
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))',
              gap: '12px 16px',
            }}
          >
            <div>
              <label className="bm-label">投标人名称（盖单位章）</label>
              <input
                type="text"
                value={coverConfig.bidder_name || ''}
                onChange={(e) => updateCoverField('bidder_name', e.target.value)}
                placeholder="如：某某信息技术有限公司"
                className="bm-input bm-input-sm"
              />
            </div>
            <div>
              <label className="bm-label">法定代表人</label>
              <input
                type="text"
                value={coverConfig.legal_rep || ''}
                onChange={(e) => updateCoverField('legal_rep', e.target.value)}
                placeholder="如：张三"
                className="bm-input bm-input-sm"
              />
            </div>
            <div>
              <label className="bm-label">授权代表（可选）</label>
              <input
                type="text"
                value={coverConfig.authorized_rep || ''}
                onChange={(e) => updateCoverField('authorized_rep', e.target.value)}
                placeholder="委托代理人姓名"
                className="bm-input bm-input-sm"
              />
            </div>
            <div>
              <label className="bm-label">项目编号</label>
              <input
                type="text"
                value={coverConfig.project_code || ''}
                onChange={(e) => updateCoverField('project_code', e.target.value)}
                placeholder="自动回填招标解读或手动填写"
                className="bm-input bm-input-sm"
              />
            </div>
            <div>
              <label className="bm-label">标段 / 包号</label>
              <input
                type="text"
                value={coverConfig.lot_no || ''}
                onChange={(e) => updateCoverField('lot_no', e.target.value)}
                placeholder="如：第 01 包 / 一标段"
                className="bm-input bm-input-sm"
              />
            </div>
            <div>
              <label className="bm-label">投标日期</label>
              <input
                type="text"
                value={coverConfig.bid_date || ''}
                onChange={(e) => updateCoverField('bid_date', e.target.value)}
                placeholder="如：2026年11月29日"
                className="bm-input bm-input-sm"
              />
            </div>
            <div>
              <label className="bm-label">标书版本</label>
              <div className="bm-segmented" style={{ width: '100%' }}>
                {(['正本', '副本'] as const).map((ct) => (
                  <Tooltip
                    key={ct}
                    wrapperStyle={{ flex: 1 }}
                    title={ct}
                    content={
                      ct === '正本'
                        ? '封面右上角标注「正本」，用于加盖鲜章'
                        : '封面右上角标注「副本」，用于分发审阅'
                    }
                  >
                    <button
                      type="button"
                      onClick={() => updateCoverField('copy_type', ct)}
                      className={`bm-segmented-item${(coverConfig.copy_type || '正本') === ct ? ' is-active' : ''}`}
                      style={{ width: '100%', height: '30px', fontSize: '12.5px' }}
                    >
                      {ct}
                    </button>
                  </Tooltip>
                ))}
              </div>
            </div>
          </div>
          ) : null}

          {coverMsg && (
            <div
              className={`bm-callout ${coverMsg.type === 'success' ? 'bm-callout-success' : 'bm-callout-danger'}`}
              style={{ marginTop: '12px' }}
            >
              {coverMsg.type === 'success' ? <CheckCircle2 size={15} /> : <AlertTriangle size={15} />}
              <span>{coverMsg.text}</span>
            </div>
          )}
        </section>
      )}

      {/* Section B: 版式模板选择与导出操作 */}
      <section aria-label="版式模板选择与导出操作" className="bm-card bm-card-pad">
        <div className="bm-card-header" style={{ marginBottom: '8px' }}>
          <h3 className="bm-section-title">
            <Download size={16} color="var(--color-primary)" />
            <span>三、选择排版样式与导出</span>
          </h3>
          <div className="bm-filter-bar">
            {isProjectCompleted && (
              <span className="bm-badge bm-badge-success">
                <CheckCircle2 size={12} />
                <span>项目已完成</span>
              </span>
            )}
            {canMarkCompleted && (
              <Tooltip
                title="标记项目已完成"
                content="将项目在工作台归入「已完成」状态"
              >
                <button
                  type="button"
                  onClick={() => void handleMarkProjectCompleted()}
                  disabled={markingCompleted}
                  className="bm-btn bm-btn-soft bm-btn-sm"
                >
                  <CheckCircle2 size={13} />
                  <span>{markingCompleted ? '标记中...' : '标记为已完成'}</span>
                </button>
              </Tooltip>
            )}
            {selectedProjectId && generatedCount > 0 && (
              <Tooltip
                title="一键版式合规预检"
                content="检查封面、页边距、字号与暗标脱敏是否合规"
              >
                <button
                  type="button"
                  onClick={() => void handleProjectFormatCheck()}
                  disabled={formatChecking}
                  className="bm-btn bm-btn-soft bm-btn-sm"
                >
                  <FileCheck2 size={13} />
                  <span>{formatChecking ? '版式预检中...' : '一键版式合规预检'}</span>
                </button>
              </Tooltip>
            )}
            <Tooltip
              title="管理 / 修改样式模板"
              content="前往「平台设置 → 样式模板」查看、修改当前模板参数或新建自定义样式模板"
            >
              <button
                type="button"
                onClick={() => handleOpenTemplateSettings()}
                className="bm-btn bm-btn-soft bm-btn-sm"
              >
                <Settings size={13} />
                <span>管理 / 修改样式模板</span>
                <ArrowRight size={12} />
              </button>
            </Tooltip>
          </div>
        </div>

        {/* 版式模板紧凑摘要条（默认收起多卡片网格，让首屏直接呈现导出按钮） */}
        {(() => {
          const activeOpt =
            templateOptions.find((o) => o.value === exportTemplate) || templateOptions[0];
          return (
            <div style={{ marginBottom: '16px' }}>
              <div
                style={{
                  padding: '10px 14px',
                  borderRadius: '9px',
                  background: 'var(--color-surface-subtle)',
                  border: '1px solid var(--color-border)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '10px',
                  flexWrap: 'wrap',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', minWidth: 0 }}>
                  <span style={{ fontSize: '12.5px', color: 'var(--color-text-secondary)' }}>当前排版样式：</span>
                  <strong style={{ fontSize: '13.5px', color: 'var(--color-primary)' }}>
                    {activeOpt?.title || exportTemplate}
                  </strong>
                  {activeOpt?.tag && (
                    <span className="bm-badge bm-badge-primary" style={{ height: '20px', fontSize: '11px' }}>
                      {activeOpt.tag}
                    </span>
                  )}
                  {activeOpt?.desc && (
                    <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                      {activeOpt.desc}
                    </span>
                  )}
                  {templateSyncMsg && (
                    <span style={{ fontSize: '12px', color: 'var(--color-success)' }}>{templateSyncMsg}</span>
                  )}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', flexShrink: 0 }}>
                  <button
                    type="button"
                    onClick={() => void loadTemplates()}
                    disabled={templatesLoading}
                    title="刷新样式模板列表"
                    className="bm-btn bm-btn-ghost bm-btn-sm"
                    style={{ padding: '0 8px' }}
                  >
                    <RefreshCw size={12} />
                    <span>{templatesLoading ? '刷新中...' : '刷新模板'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleOpenTemplateSettings()}
                    className="bm-btn bm-btn-secondary bm-btn-sm"
                    style={{ color: 'var(--color-primary)', borderColor: 'var(--color-primary-border)' }}
                  >
                    <Settings size={12} />
                    <span>{exportTemplate !== 'none' ? '修改此样式' : '管理样式模板'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowTemplateGrid((prev) => !prev)}
                    className="bm-btn bm-btn-secondary bm-btn-sm"
                  >
                    {showTemplateGrid ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    <span>
                      {showTemplateGrid ? '收起模板列表' : `更换排版样式 (${templateOptions.length}款)`}
                    </span>
                  </button>
                </div>
              </div>

              {showTemplateGrid && (
                <>
                <div
                  role="radiogroup"
                  aria-label="排版样式模板"
                  style={{
                    marginTop: '10px',
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fill, minmax(250px, 1fr))',
                    gap: '10px',
                  }}
                >
                  {templateOptions.map((opt) => {
                    const isSelected = exportTemplate === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="radio"
                        aria-checked={isSelected}
                        onClick={() => {
                          void handleSelectExportTemplate(opt.value);
                          setShowTemplateGrid(false);
                        }}
                        style={{
                          width: '100%',
                          height: '100%',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '6px',
                          padding: '12px 14px',
                          borderRadius: '10px',
                          border: isSelected ? '1.5px solid var(--color-primary)' : '1px solid var(--color-border)',
                          background: isSelected ? '#f8fbff' : 'var(--color-surface)',
                          boxShadow: isSelected ? '0 0 0 3px rgba(37, 99, 235, 0.10)' : 'var(--shadow-xs)',
                          cursor: 'pointer',
                          textAlign: 'left',
                          transition: 'all var(--transition-fast)',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', width: '100%' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                            <span
                              aria-hidden="true"
                              style={{
                                width: '15px',
                                height: '15px',
                                borderRadius: '50%',
                                border: isSelected ? '4.5px solid var(--color-primary)' : '1.5px solid var(--color-border-strong)',
                                background: 'var(--color-surface)',
                                flexShrink: 0,
                                transition: 'all var(--transition-fast)',
                              }}
                            />
                            <span
                              style={{
                                fontSize: '13.5px',
                                fontWeight: 600,
                                color: isSelected ? 'var(--color-primary)' : 'var(--color-text)',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              {opt.title}
                            </span>
                          </div>
                          <span className={`bm-badge ${isSelected ? 'bm-badge-primary' : 'bm-badge-neutral'}`} style={{ height: '20px', fontSize: '11.5px' }}>
                            {opt.tag}
                          </span>
                        </div>
                        <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', lineHeight: 1.5, paddingLeft: '23px' }}>
                          {opt.desc}
                        </div>
                      </button>
                    );
                  })}
                </div>
                <div
                  style={{
                    marginTop: '10px',
                    padding: '9px 12px',
                    borderRadius: '8px',
                    background: 'var(--color-primary-light)',
                    border: '1px solid var(--color-primary-border)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '10px',
                    flexWrap: 'wrap',
                    fontSize: '12px',
                    color: 'var(--color-text-body)',
                  }}
                >
                  <span>需要调整字体、字号、行距、页边距或新建企业专属样式模板？模板统一在「平台设置 → 样式模板」管理。</span>
                  <button
                    type="button"
                    onClick={() => handleOpenTemplateSettings()}
                    className="bm-btn bm-btn-soft bm-btn-sm"
                    style={{ background: 'var(--color-surface)' }}
                  >
                    <Settings size={12} />
                    <span>前往管理 / 修改样式模板</span>
                    <ArrowRight size={12} />
                  </button>
                </div>
                </>
              )}
            </div>
          );
        })()}

        {/* 版式合规预检进度与结果（紧跟预检按钮下方、导出按钮上方展示，避免落在页底被忽略） */}
        {formatChecking && (() => {
          const pct = Math.min(100, Math.max(8, Math.round((formatCheckProgress?.progress ?? 0.2) * 100)));
          return (
            <div
              style={{
                marginBottom: '14px',
                padding: '14px 16px',
                borderRadius: '10px',
                border: '1px solid var(--color-primary-border)',
                background: '#f8fbff',
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', fontWeight: 600, color: 'var(--color-primary-hover)' }}>
                  <Loader2 size={15} style={{ animation: 'spin 1s linear infinite' }} />
                  <span>{formatCheckProgress?.message || '正在执行一键版式合规预检...'}</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span className="bm-badge bm-badge-primary" style={{ fontVariantNumeric: 'tabular-nums' }}>
                    {pct}%
                  </span>
                  {typeof formatCheckProgress?.elapsedSeconds === 'number' && formatCheckProgress.elapsedSeconds > 0 && (
                    <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
                      已耗时 {formatCheckProgress.elapsedSeconds.toFixed(1)}s
                    </span>
                  )}
                  {formatCheckProgress?.taskId && (
                    <button
                      type="button"
                      onClick={() => void handleCancelExportPageTask(formatCheckProgress.taskId, 'format_check')}
                      className="bm-btn bm-btn-secondary bm-btn-sm"
                      style={{ height: '24px', padding: '0 8px' }}
                    >
                      <X size={12} />
                      <span>取消预检</span>
                    </button>
                  )}
                </div>
              </div>
              <div
                role="progressbar"
                aria-valuenow={pct}
                aria-valuemin={0}
                aria-valuemax={100}
                style={{ width: '100%', height: '7px', borderRadius: '999px', background: 'var(--color-surface-muted)', overflow: 'hidden' }}
              >
                <div style={{ width: `${pct}%`, height: '100%', borderRadius: '999px', background: 'var(--color-primary)', transition: 'width 240ms ease' }} />
              </div>
            </div>
          );
        })()}

        {formatCheckError && (
          <div className="bm-callout bm-callout-danger" style={{ marginBottom: '14px' }}>
            <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
            <span>{formatCheckError}</span>
          </div>
        )}

        {formatCheckResult && (
          <div
            style={{
              marginBottom: '16px',
              padding: '14px 16px',
              borderRadius: '10px',
              border: '1px solid var(--color-border)',
              background: 'var(--color-surface-subtle)',
              display: 'flex',
              flexDirection: 'column',
              gap: '12px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 600, fontSize: '13.5px' }}>
                <FileCheck2 size={15} color="var(--color-primary)" />
                <span>版式合规预检结果（模板：{formatCheckResult.template}）</span>
              </div>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                <span className={`bm-badge ${formatCheckResult.compliance_rate >= 95 ? 'bm-badge-success' : 'bm-badge-warning'}`}>
                  合规率 {formatCheckResult.compliance_rate}% · 问题 {formatCheckResult.total_issues} 处
                </span>
                <button
                  type="button"
                  onClick={() => setFormatCheckResult(null)}
                  className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                  title="收起预检结果"
                >
                  <X size={13} />
                </button>
              </div>
            </div>
            <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', fontSize: '12.5px', color: 'var(--color-text-secondary)' }}>
              <span>字体偏差：<strong>{formatCheckResult.font_issues}</strong></span>
              <span>字号偏差：<strong>{formatCheckResult.size_issues}</strong></span>
              <span>缩进缺失：<strong>{formatCheckResult.indent_issues}</strong></span>
              <span>边距偏差：<strong>{formatCheckResult.margin_issues}</strong></span>
            </div>
            {formatCheckResult.issues.length > 0 && (
              <div className="bm-table-wrap" style={{ maxHeight: '220px', overflowY: 'auto' }}>
                <table className="bm-table">
                  <thead>
                    <tr>
                      <th style={{ width: '90px' }}>类型</th>
                      <th style={{ width: '120px' }}>期望值</th>
                      <th style={{ width: '120px' }}>实际值</th>
                      <th>位置预览</th>
                    </tr>
                  </thead>
                  <tbody>
                    {formatCheckResult.issues.slice(0, 30).map((iss, idx) => {
                      const issueTypeMap: Record<string, string> = {
                        font: '字体偏差',
                        font_name: '字体偏差',
                        font_size: '字号偏差',
                        size: '字号偏差',
                        indent: '首行缩进',
                        first_line_indent: '首行缩进',
                        line_spacing: '行距偏差',
                        spacing: '段间距偏差',
                        margin: '页边距偏差',
                        page_margin: '页边距偏差',
                        heading: '标题样式',
                        table: '表格格式',
                        header_footer: '页眉页脚',
                        page_number: '页码格式',
                      };
                      const typeLabel = issueTypeMap[String(iss.type || '').toLowerCase()] || iss.type;
                      return (
                        <tr key={idx}>
                          <td><span className="bm-badge bm-badge-warning">{typeLabel}</span></td>
                          <td>{iss.expected}</td>
                          <td style={{ color: 'var(--color-danger)' }}>{iss.actual}</td>
                          <td>{iss.text_preview || iss.detail || '-'}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {/* 投递门禁风险提示 */}
        {needsRiskConfirm && (
          <div
            className="bm-callout bm-callout-warning"
            style={{ marginBottom: '14px', flexDirection: 'column', gap: '8px' }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px', width: '100%' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 600 }}>
                <AlertTriangle size={16} />
                <span>投递门禁提醒：当前项目废标自查尚未全部通过，直接投递存在废标风险</span>
              </div>
              <button
                type="button"
                onClick={() => {
                  if (selectedProjectId) setCurrentProject(selectedProjectId);
                  navigate(`/check?mode=project&projectId=${encodeURIComponent(selectedProjectId)}&checkType=selfcheck`);
                }}
                className="bm-btn bm-btn-secondary bm-btn-sm"
              >
                <span>前往合规审查处理</span>
                <ArrowRight size={12} />
              </button>
            </div>
            {selfcheckGate.blockingReasons.length > 0 && (
              <div style={{ fontSize: '12.5px', lineHeight: 1.55 }}>
                阻断原因：{selfcheckGate.blockingReasons.slice(0, 4).join('；')}
                {selfcheckGate.blockingReasons.length > 4 ? ` 等 ${selfcheckGate.blockingReasons.length} 项` : ''}
              </div>
            )}
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', fontSize: '12.5px', fontWeight: 500, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={ackRiskBeforeExport}
                onChange={(e) => setAckRiskBeforeExport(e.target.checked)}
                style={{ accentColor: 'var(--color-warning)' }}
              />
              <span>我已知悉上述自查风险，仍需先导出当前版本用于内部审阅或线下完善</span>
            </label>
          </div>
        )}

        {selfcheckGate.loaded && selfcheckGate.canSubmit === true && (
          <div className="bm-callout bm-callout-success" style={{ marginBottom: '14px', alignItems: 'center' }}>
            <CheckCircle2 size={15} />
            <span>
              投递自查已就绪（全部自动检查通过）
              {selfcheckGate.manualConfirmRequired > 0
                ? `，另有 ${selfcheckGate.manualConfirmRequired} 项线下盖章/密封项请在投递前人工核对`
                : ''}
              。
            </span>
          </div>
        )}

        {partialCount > 0 && (
          <div
            className="bm-callout bm-callout-warning"
            style={{
              marginBottom: '14px',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: '10px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', flex: '1 1 260px' }}>
              <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
              <span>
                当前存在 <strong>{partialCount}</strong> 个半途保存的草稿章节（
                {partialChapters
                  .slice(0, 3)
                  .map((c) => `「${c.title}」`)
                  .join('、')}
                {partialCount > 3 ? '等' : ''}
                ），内容可能不完整，建议先返回「投标生成」补全后再正式交付。
              </span>
            </div>
            <button
              type="button"
              onClick={() => navigate('/generate?tab=generate')}
              className="bm-btn bm-btn-secondary bm-btn-sm"
              style={{ flexShrink: 0 }}
            >
              <PenTool size={12} />
              <span>前往补全草稿</span>
            </button>
          </div>
        )}

        {/* 导出操作区：明确单一主次层级 */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
            gap: '12px',
          }}
        >
          {/* 核心主导出：Word (.docx) */}
          <div
            style={{
              padding: '14px 16px',
              borderRadius: '10px',
              border: '1px solid var(--color-primary-border)',
              background: '#f8fbff',
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between',
              gap: '12px',
            }}
          >
            <div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', marginBottom: '4px' }}>
                <span style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)' }}>Word 正式标书</span>
                <span className="bm-badge bm-badge-primary">主交付格式</span>
              </div>
              <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', lineHeight: 1.5 }}>
                可编辑 .docx，便于签章与微调
              </div>
            </div>
            <button
              type="button"
              onClick={() => handleExportProjectFile('docx')}
              disabled={exportDisabled}
              className="bm-btn bm-btn-primary bm-btn-lg"
              style={{ width: '100%' }}
            >
              <Download size={16} />
              <span>{exportingType === 'docx' ? '导出 Word 中...' : '导出 Word (.docx)'}</span>
            </button>
          </div>

          {/* 次级导出：PDF */}
          <div
            style={{
              padding: '14px 16px',
              borderRadius: '10px',
              border: '1px solid var(--color-border)',
              background: 'var(--color-surface)',
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between',
              gap: '12px',
            }}
          >
            <div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', marginBottom: '4px' }}>
                <span style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)' }}>定稿 PDF 文档</span>
                <span className="bm-badge bm-badge-neutral">带大纲书签</span>
              </div>
              <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', lineHeight: 1.5 }}>
                锁定版心与字体，适合平台直传
              </div>
            </div>
            <button
              type="button"
              onClick={() => handleExportProjectFile('pdf')}
              disabled={exportDisabled}
              className="bm-btn bm-btn-soft bm-btn-lg"
              style={{ width: '100%' }}
            >
              <FileText size={16} />
              <span>{exportingType === 'pdf' ? '导出 PDF 中...' : '导出 PDF (.pdf)'}</span>
            </button>
          </div>

          {/* 次级导出：ZIP 归档 */}
          <div
            style={{
              padding: '14px 16px',
              borderRadius: '10px',
              border: '1px solid var(--color-border)',
              background: 'var(--color-surface)',
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between',
              gap: '12px',
            }}
          >
            <div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', marginBottom: '4px' }}>
                <span style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)' }}>归档压缩包</span>
                <span className="bm-badge bm-badge-neutral">Word + PDF</span>
              </div>
              <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', lineHeight: 1.5 }}>
                含双格式交付件，便于审阅归档
              </div>
            </div>
            <button
              type="button"
              onClick={() => handleExportProjectFile('zip')}
              disabled={exportDisabled}
              className="bm-btn bm-btn-secondary bm-btn-lg"
              style={{ width: '100%' }}
            >
              <Archive size={16} />
              <span>{exportingType === 'zip' ? '打包导出中...' : '打包下载 ZIP'}</span>
            </button>
          </div>
        </div>

        {/* 导出进度条 */}
        {exportingType && (() => {
          const pct = Math.min(100, Math.max(8, Math.round((exportTaskProgress?.progress ?? 0.15) * 100)));
          return (
            <div
              style={{
                marginTop: '14px',
                padding: '14px 16px',
                borderRadius: '10px',
                border: '1px solid var(--color-primary-border)',
                background: '#f8fbff',
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', fontWeight: 600, color: 'var(--color-primary-hover)' }}>
                  <Loader2 size={15} style={{ animation: 'spin 1s linear infinite' }} />
                  <span>{exportTaskProgress?.message || '正在组装并生成标书交付文件...'}</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span className="bm-badge bm-badge-primary" style={{ fontVariantNumeric: 'tabular-nums' }}>
                    {pct}%
                  </span>
                  {typeof exportTaskProgress?.elapsedSeconds === 'number' && exportTaskProgress.elapsedSeconds > 0 && (
                    <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
                      已耗时 {exportTaskProgress.elapsedSeconds.toFixed(1)}s
                    </span>
                  )}
                  {exportTaskProgress?.taskId && (
                    <button
                      type="button"
                      onClick={() => void handleCancelExportPageTask(exportTaskProgress.taskId, 'export')}
                      className="bm-btn bm-btn-secondary bm-btn-sm"
                      style={{ height: '24px', padding: '0 8px' }}
                    >
                      <X size={12} />
                      <span>取消导出</span>
                    </button>
                  )}
                </div>
              </div>
              <div
                role="progressbar"
                aria-valuenow={pct}
                aria-valuemin={0}
                aria-valuemax={100}
                style={{ width: '100%', height: '7px', borderRadius: '999px', background: 'var(--color-surface-muted)', overflow: 'hidden' }}
              >
                <div style={{ width: `${pct}%`, height: '100%', borderRadius: '999px', background: 'var(--color-primary)', transition: 'width 240ms ease' }} />
              </div>
            </div>
          );
        })()}

        {/* 后台或本次已就绪文件下载入口 */}
        {readyExportDownload && readyExportDownload.projectId === selectedProjectId && !exportingType && (
          <div
            className="bm-callout bm-callout-success"
            style={{
              marginTop: '14px',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: '10px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: '1 1 240px' }}>
              <CheckCircle2 size={16} style={{ flexShrink: 0 }} />
              <span>
                {readyExportDownload.fromBackground
                  ? `上次导出的《${readyExportDownload.filename}》已在后台生成完成`
                  : `《${readyExportDownload.filename}》导出已就绪`}
              </span>
            </div>
            <button
              type="button"
              disabled={downloadingReadyFile}
              onClick={() =>
                void downloadExportTaskFile(
                  readyExportDownload.projectId,
                  readyExportDownload.taskId,
                  readyExportDownload.filename,
                  readyExportDownload.exportType,
                )
              }
              className="bm-btn bm-btn-primary bm-btn-sm"
              style={{ flexShrink: 0 }}
            >
              <Download size={13} />
              <span>
                {downloadingReadyFile
                  ? '正在下载...'
                  : readyExportDownload.fromBackground
                    ? '点击立即下载'
                    : '再次下载文件'}
              </span>
            </button>
          </div>
        )}

        {exportMsg && (
          <div
            className={`bm-callout ${exportMsg.type === 'success' ? 'bm-callout-success' : 'bm-callout-danger'}`}
            style={{ marginTop: '14px' }}
          >
            {exportMsg.type === 'success' ? (
              <CheckCircle2 size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
            ) : (
              <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
            )}
            <span>{exportMsg.text}</span>
          </div>
        )}

        {/* 交标前合规体检轻量底栏（并入导出卡片内，避免额外独立卡片） */}
        <div
          style={{
            marginTop: '16px',
            paddingTop: '12px',
            borderTop: '1px dashed var(--color-border)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12.5px', color: 'var(--color-text-secondary)' }}>
            <ShieldCheck size={15} color="var(--color-warning)" style={{ flexShrink: 0 }} />
            <span>交标前可选体检：核查强制参数响应、废标红线与跨章一致性（不阻塞直接导出）</span>
          </div>
          <button
            type="button"
            onClick={() => {
              if (selectedProjectId) {
                setCurrentProject(selectedProjectId);
                navigate(`/check?mode=project&projectId=${encodeURIComponent(selectedProjectId)}`);
              } else {
                navigate('/check?mode=project');
              }
            }}
            className="bm-btn bm-btn-ghost bm-btn-sm"
            style={{ color: 'var(--color-primary)', flexShrink: 0 }}
          >
            <span>审查本项目标书</span>
            <ArrowRight size={13} />
          </button>
        </div>
      </section>
    </div>
  );
}
