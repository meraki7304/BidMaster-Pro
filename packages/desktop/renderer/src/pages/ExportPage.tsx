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
  ShieldAlert,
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
  Building2,
  Sparkles,
  EyeOff,
  Lock,
  Upload,
} from 'lucide-react';
import {
  generateApi,
  formatApi,
  checkApi,
  projectApi,
  tasksApi,
  projectCompanyApi,
  getApiErrorMessage,
  getDefaultWatermarkText,
  applyProfileToCover,
  buildKnowledgeJumpRoute,
  isSensitivePlaceholderKey,
  isExpiredCertGateBlocking,
  CERT_SLOT_LABELS,
  type BackgroundTaskResponse,
  type ChapterInfo,
  type BidCoverConfig,
  type CompanyProfileSummary,
  type ExportReadinessReport,
} from '../services/api';
import { useAppStore } from '../stores/appStore';
import { useTaskStore } from '../stores/taskStore';
import { useResponsive } from '../hooks/useResponsive';
import { hasPermission } from '../utils/permissions';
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
  const { isMobile } = useResponsive();
  const { currentProjectId, projects, user, authRequired, setCurrentProject, refreshProjects } = useAppStore();
  const canManageTemplates = hasPermission(user, 'format.template', authRequired);
  const canWriteCompany = hasPermission(user, 'company.write', authRequired);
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

  // 企业档案绑定、动态证照水印与导出前核验门禁
  const [companyProfiles, setCompanyProfiles] = useState<CompanyProfileSummary[]>([]);
  const [profilesLoading, setProfilesLoading] = useState(false);
  const [selectedProfileId, setSelectedProfileId] = useState<string>('');
  const [enableWatermark, setEnableWatermark] = useState<boolean>(true);
  const [watermarkText, setWatermarkText] = useState<string>('');
  const [bindingDirty, setBindingDirty] = useState<boolean>(false);
  const [bindingLoaded, setBindingLoaded] = useState<boolean>(false);
  const [bindingSaving, setBindingSaving] = useState<boolean>(false);
  const [bindingMsg, setBindingMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [coverTemplateLoaded, setCoverTemplateLoaded] = useState<boolean>(false);

  const [exportReadiness, setExportReadiness] = useState<ExportReadinessReport | null>(null);
  const [readinessLoading, setReadinessLoading] = useState<boolean>(false);
  const [readinessError, setReadinessError] = useState<string>('');
  const [allowExpiredCerts, setAllowExpiredCerts] = useState<boolean>(false);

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
  const readinessSeqRef = useRef(0);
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
      setCoverTemplateLoaded(false);
      return;
    }
    setCoverLoading(true);
    setCoverTemplateLoaded(false);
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
        setCoverTemplateLoaded(true);
      }
    }
  }, []);

  const loadCompanyBinding = useCallback(async (projectId: string, seq: number) => {
    const projName = useAppStore.getState().projects.find((p) => p.id === projectId)?.name || '';
    const defaultWmText = getDefaultWatermarkText(projName);
    setProfilesLoading(true);
    if (!projectId) {
      try {
        const profRes = await projectCompanyApi.listProfiles();
        if (projectSeqRef.current !== seq) return;
        setCompanyProfiles(Array.isArray(profRes.data?.profiles) ? profRes.data.profiles : []);
      } catch {
        // 忽略无企业档案服务或权限异常
      } finally {
        if (projectSeqRef.current === seq) {
          setProfilesLoading(false);
          setBindingLoaded(false);
        }
      }
      return;
    }

    setBindingLoaded(false);
    try {
      const [profilesSettled, bindingSettled] = await Promise.allSettled([
        projectCompanyApi.listProfiles(),
        projectCompanyApi.getProjectBinding(projectId),
      ]);
      if (projectSeqRef.current !== seq) return;

      const profiles: CompanyProfileSummary[] =
        profilesSettled.status === 'fulfilled' && Array.isArray(profilesSettled.value.data?.profiles)
          ? profilesSettled.value.data.profiles
          : [];
      const defaultProfileId =
        profilesSettled.status === 'fulfilled'
          ? profilesSettled.value.data?.default_profile_id ||
            profiles.find((p) => p.is_default)?.id ||
            ''
          : '';
      setCompanyProfiles(profiles);

      const binding =
        bindingSettled.status === 'fulfilled' ? bindingSettled.value.data : undefined;

      let resolvedProfileId = '';
      if (typeof binding?.company_profile_id === 'string' && binding.company_profile_id.trim()) {
        resolvedProfileId = binding.company_profile_id.trim();
      } else if (
        typeof binding?.effective_profile_id === 'string' &&
        binding.effective_profile_id.trim()
      ) {
        resolvedProfileId = binding.effective_profile_id.trim();
      } else if (binding?.company_profile_id === '') {
        resolvedProfileId = '';
      } else if (defaultProfileId) {
        resolvedProfileId = defaultProfileId;
      }

      if (resolvedProfileId && profiles.length > 0 && !profiles.some((p) => p.id === resolvedProfileId)) {
        resolvedProfileId = defaultProfileId && profiles.some((p) => p.id === defaultProfileId) ? defaultProfileId : '';
      }

      const wm = binding?.export_watermark;
      const resolvedWmEnabled = typeof wm?.enabled === 'boolean' ? wm.enabled : true;
      const resolvedWmText = typeof wm?.text === 'string' && wm.text.trim() ? wm.text : defaultWmText;

      setSelectedProfileId(resolvedProfileId);
      setEnableWatermark(resolvedWmEnabled);
      setWatermarkText(resolvedWmText);
      setBindingDirty(false);
    } catch {
      if (projectSeqRef.current !== seq) return;
      setEnableWatermark(true);
      setWatermarkText(defaultWmText);
      setBindingDirty(false);
    } finally {
      if (projectSeqRef.current === seq) {
        setProfilesLoading(false);
        setBindingLoaded(true);
      }
    }
  }, []);

  const loadExportReadiness = useCallback(
    async (projectId: string, templateName: string, profileId: string) => {
      if (!projectId) {
        setExportReadiness(null);
        setReadinessError('');
        setReadinessLoading(false);
        return;
      }
      const reqSeq = projectSeqRef.current;
      const checkSeq = ++readinessSeqRef.current;
      setReadinessLoading(true);
      setReadinessError('');
      try {
        const res = await projectCompanyApi.checkProjectExportReadiness(projectId, {
          template: templateName,
          ...(profileId ? { company_profile_id: profileId } : {}),
        });
        if (!isSameProjectContext(projectId, reqSeq) || readinessSeqRef.current !== checkSeq) return;
        setExportReadiness(res.data || null);
      } catch (e) {
        if (!isSameProjectContext(projectId, reqSeq) || readinessSeqRef.current !== checkSeq) return;
        setExportReadiness(null);
        setReadinessError(getApiErrorMessage(e, '导出前企业资料与证照核验失败'));
      } finally {
        if (isSameProjectContext(projectId, reqSeq) && readinessSeqRef.current === checkSeq) {
          setReadinessLoading(false);
        }
      }
    },
    [isSameProjectContext],
  );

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
    readinessSeqRef.current += 1;
    formatPollTokenRef.current += 1;
    exportPollTokenRef.current += 1;
    const snap = selectedProjectId
      ? useTaskStore.getState().getPageSnapshot<ExportProjectSnapshot>(getExportSnapshotKey(selectedProjectId))
      : undefined;
    const projName = useAppStore.getState().projects.find((p) => p.id === selectedProjectId)?.name || '';
    setChapters([]);
    setChaptersLoaded(false);
    setChaptersError('');
    setCoverConfig({ ...DEFAULT_COVER_CONFIG });
    setCoverDirty(false);
    setCoverSaving(Boolean(snap?.coverSaving));
    setCoverMsg(snap?.coverMsg ?? null);
    setCoverTemplateLoaded(false);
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
    setSelectedProfileId('');
    setEnableWatermark(true);
    setWatermarkText(getDefaultWatermarkText(projName));
    setBindingDirty(false);
    setBindingLoaded(false);
    setBindingSaving(false);
    setBindingMsg(null);
    setExportReadiness(null);
    setReadinessLoading(false);
    setReadinessError('');
    setAllowExpiredCerts(false);
    void loadChapters(selectedProjectId, seq);
    void loadCoverAndTemplate(selectedProjectId, seq);
    void loadCompanyBinding(selectedProjectId, seq);
    void loadSelfcheckGate(selectedProjectId, seq);
    void restoreProjectExportTasks(selectedProjectId, seq);
  }, [
    selectedProjectId,
    loadChapters,
    loadCoverAndTemplate,
    loadCompanyBinding,
    loadSelfcheckGate,
    restoreProjectExportTasks,
  ]);

  const readyChapterCount = chapters.filter(isChapterGenerated).length;

  // 当项目、章节、模板与企业档案绑定就绪后，自动运行导出前企业资料与暗标合规核验
  useEffect(() => {
    if (!selectedProjectId || !bindingLoaded || !coverTemplateLoaded || !chaptersLoaded) {
      return;
    }
    if (readyChapterCount === 0) {
      setExportReadiness(null);
      setReadinessError('');
      setReadinessLoading(false);
      return;
    }
    void loadExportReadiness(selectedProjectId, exportTemplate, selectedProfileId);
  }, [
    selectedProjectId,
    bindingLoaded,
    coverTemplateLoaded,
    chaptersLoaded,
    readyChapterCount,
    exportTemplate,
    selectedProfileId,
    loadExportReadiness,
  ]);

  const selectedProjectName = projects.find((p) => p.id === selectedProjectId)?.name || '';

  useEffect(() => {
    if (!selectedProjectName || bindingDirty) return;
    if (watermarkText === getDefaultWatermarkText('')) {
      setWatermarkText(getDefaultWatermarkText(selectedProjectName));
    }
  }, [selectedProjectName, bindingDirty, watermarkText]);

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

  const persistProjectBinding = useCallback(
    async (
      reqProjectId: string,
      reqSeq: number,
      nextProfileId: string,
      nextWmEnabled: boolean,
      nextWmText: string,
      successNote?: string,
    ): Promise<boolean> => {
      if (!reqProjectId) return true;
      const projName = useAppStore.getState().projects.find((p) => p.id === reqProjectId)?.name || '';
      const resolvedText = nextWmText.trim() || getDefaultWatermarkText(projName);
      setBindingSaving(true);
      setBindingMsg(null);
      try {
        await projectCompanyApi.saveProjectBinding(reqProjectId, {
          company_profile_id: nextProfileId || '',
          export_watermark: {
            enabled: nextWmEnabled,
            text: resolvedText,
          },
        });
        if (!isSameProjectContext(reqProjectId, reqSeq)) return false;
        setWatermarkText(resolvedText);
        setBindingDirty(false);
        if (successNote) {
          setBindingMsg({ type: 'success', text: successNote });
        }
        return true;
      } catch (e) {
        if (!isSameProjectContext(reqProjectId, reqSeq)) return false;
        setBindingMsg({
          type: 'error',
          text: getApiErrorMessage(e, '保存企业档案与水印配置失败'),
        });
        return false;
      } finally {
        if (isSameProjectContext(reqProjectId, reqSeq)) {
          setBindingSaving(false);
        }
      }
    },
    [isSameProjectContext],
  );

  const saveBindingIfDirty = async (reqProjectId: string, reqSeq: number): Promise<boolean> => {
    if (!bindingDirty) return true;
    return persistProjectBinding(
      reqProjectId,
      reqSeq,
      selectedProfileId,
      enableWatermark,
      watermarkText,
    );
  };

  const handleSelectCompanyProfile = async (nextProfileId: string) => {
    if (!selectedProjectId) return;
    const reqSeq = projectSeqRef.current;
    const reqProjectId = selectedProjectId;
    setSelectedProfileId(nextProfileId);
    setAllowExpiredCerts(false);
    const prof = companyProfiles.find((p) => p.id === nextProfileId);
    const defaultProf = companyProfiles.find((p) => p.is_default) || null;
    await persistProjectBinding(
      reqProjectId,
      reqSeq,
      nextProfileId,
      enableWatermark,
      watermarkText,
      prof
        ? `已绑定投标主体「${prof.name}」`
        : defaultProf
          ? `已切换为跟随默认企业档案「${defaultProf.name}」`
          : '已清除显式企业档案绑定',
    );
  };

  const handleToggleWatermark = async (nextEnabled: boolean) => {
    if (!selectedProjectId) return;
    const reqSeq = projectSeqRef.current;
    const reqProjectId = selectedProjectId;
    setEnableWatermark(nextEnabled);
    await persistProjectBinding(
      reqProjectId,
      reqSeq,
      selectedProfileId,
      nextEnabled,
      watermarkText,
      nextEnabled
        ? '已开启证照原件防盗用动态水印（仅作用于导出副本）'
        : '已关闭证照动态水印（将直接嵌入原件清晰图）',
    );
  };

  const handleSaveWatermarkText = async (overrideText?: string) => {
    if (!selectedProjectId) return;
    const reqSeq = projectSeqRef.current;
    const reqProjectId = selectedProjectId;
    const targetText = overrideText ?? watermarkText;
    await persistProjectBinding(
      reqProjectId,
      reqSeq,
      selectedProfileId,
      enableWatermark,
      targetText,
      '证照动态水印文案已保存',
    );
  };

  const handleApplyProfileToCover = async () => {
    if (!selectedProjectId) return;
    const profile =
      companyProfiles.find((p) => p.id === selectedProfileId) ||
      companyProfiles.find((p) => p.is_default) ||
      null;
    if (!profile) return;
    const reqSeq = projectSeqRef.current;
    const reqProjectId = selectedProjectId;
    const nextCover = applyProfileToCover(coverConfig, profile);
    setCoverConfig(nextCover);
    setCoverDirty(false);
    setCoverSaving(true);
    setCoverMsg(null);
    setBindingMsg(null);
    patchProjectSnapshot(reqProjectId, { coverSaving: true, coverMsg: null });
    try {
      const res = await formatApi.saveProjectCover(reqProjectId, nextCover);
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
      const okMsg = {
        type: 'success' as const,
        text: `已一键将「${profile.name}」的投标人名称、法定代表人及授权代表回填并保存至封面配置。`,
      };
      patchProjectSnapshot(reqProjectId, { coverSaving: false, coverMsg: okMsg });
      setCoverMsg(okMsg);
      setBindingMsg(okMsg);
    } catch (e) {
      const errMsg = { type: 'error' as const, text: getApiErrorMessage(e, '一键回填并保存封面失败') };
      patchProjectSnapshot(reqProjectId, { coverSaving: false, coverMsg: errMsg });
      if (isSameProjectContext(reqProjectId, reqSeq)) {
        setCoverDirty(true);
        setCoverMsg(errMsg);
        setBindingMsg(errMsg);
      }
    } finally {
      patchProjectSnapshot(reqProjectId, { coverSaving: false });
      if (isSameProjectContext(reqProjectId, reqSeq)) {
        setCoverSaving(false);
      }
    }
  };

  const handleSelectExportTemplate = async (nextTpl: string) => {
    const reqSeq = projectSeqRef.current;
    const reqProjectId = selectedProjectId;
    setExportTemplate(nextTpl);
    setAllowExpiredCerts(false);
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
    const isDarkBidExport = reqTemplate === '技术标暗标';
    const projName = useAppStore.getState().projects.find((p) => p.id === reqProjectId)?.name || '';
    const resolvedWatermarkText = watermarkText.trim() || getDefaultWatermarkText(projName);
    const exportAssemblyOptions = {
      company_profile_id: !isDarkBidExport && selectedProfileId ? selectedProfileId : undefined,
      enable_watermark: !isDarkBidExport ? enableWatermark : false,
      watermark_text: !isDarkBidExport && enableWatermark ? resolvedWatermarkText : undefined,
      allow_expired_certs: allowExpiredCerts,
    };

    setExportMsg(null);
    patchProjectSnapshot(reqProjectId, { exportMsg: null, exportTaskProgress: null });
    const savedOk = await saveCoverIfDirty(reqProjectId, reqSeq);
    if (!savedOk || !isSameProjectContext(reqProjectId, reqSeq)) return;
    const bindingSavedOk = await saveBindingIfDirty(reqProjectId, reqSeq);
    if (!bindingSavedOk || !isSameProjectContext(reqProjectId, reqSeq)) return;
    patchProjectSnapshot(reqProjectId, { exportingType: kind, exportMsg: null });
    setExportingType(kind);

    // 优先走后端异步导出任务接口（实时进度条 + 后台完成后保留下载入口）
    try {
      const startRes = await generateApi.startExportTask(reqProjectId, exportType, reqTemplate, {
        copy_type: copyType,
        include_pdf: true,
        ...exportAssemblyOptions,
      });
      const taskId = startRes.data?.task_id;
      if (taskId) {
        useTaskStore.getState().notifyTaskStarted({
          task_id: taskId,
          task_type: 'project_export',
          status: (startRes.data.status as BackgroundTaskResponse['status']) || 'running',
          progress: 0.12,
          progress_message: '正在读取封面、企业档案与目录配置...',
          project_id: reqProjectId,
          meta: { export_type: exportType, template: reqTemplate },
        });
        const initProg: ExportTaskProgressState = {
          taskId,
          progress: 0.12,
          message: '正在读取封面、企业档案与目录配置...',
          elapsedSeconds: 0,
          exportType,
        };
        await pollProjectExportTask(reqProjectId, reqSeq, taskId, kind, true, initProg);
        return;
      }
    } catch (asyncErr) {
      const status = (asyncErr as { response?: { status?: number } })?.response?.status;
      if (status !== 404 && status !== 405 && status !== 501) {
        const errText = getApiErrorMessage(asyncErr, '启动导出任务失败');
        const errMsg = { type: 'error' as const, text: errText };
        patchProjectSnapshot(reqProjectId, {
          exportingType: null,
          exportTaskProgress: null,
          exportMsg: errMsg,
        });
        if (isSameProjectContext(reqProjectId, reqSeq)) {
          setExportMsg(errMsg);
          setExportingType(null);
          setExportTaskProgress(null);
          if (errText.includes('过期') || status === 400) {
            void loadExportReadiness(reqProjectId, reqTemplate, selectedProfileId);
          }
        }
        return;
      }
    }

    // 仅当旧版服务端未提供 /export-task 时回退同步 Blob 下载
    try {
      const res = kind === 'pdf'
        ? await generateApi.exportPdf(reqProjectId, reqTemplate, copyType, exportAssemblyOptions)
        : kind === 'zip'
          ? await generateApi.exportPackage(reqProjectId, reqTemplate, true, copyType, exportAssemblyOptions)
          : await generateApi.exportDocx(reqProjectId, reqTemplate, copyType, exportAssemblyOptions);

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
  const defaultCompanyProfile = companyProfiles.find((p) => p.is_default) || null;
  const selectedProfile =
    companyProfiles.find((p) => p.id === selectedProfileId) || defaultCompanyProfile;
  const isDarkBidSelected =
    exportTemplate === '技术标暗标' ||
    Boolean(exportReadiness?.is_dark_bid) ||
    Boolean(exportReadiness?.dark_bid_guard?.active);
  const defaultWatermarkForCurrentProject = getDefaultWatermarkText(currentProject?.name);
  const needsRiskConfirm = selfcheckGate.loaded && selfcheckGate.canSubmit === false;
  const expiredCertBlocked = isExpiredCertGateBlocking(exportReadiness, allowExpiredCerts);
  const exportDisabled =
    !!exportingType ||
    coverSaving ||
    bindingSaving ||
    !selectedProjectId ||
    chaptersLoading ||
    coverLoading ||
    !chaptersLoaded ||
    Boolean(chaptersError) ||
    generatedCount === 0 ||
    (needsRiskConfirm && !ackRiskBeforeExport) ||
    expiredCertBlocked;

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
      <section aria-label="章节完成度核对" className="bm-card bm-card-pad" style={{ minWidth: 0, maxWidth: '100%' }}>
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
              <div style={{ display: 'flex', alignItems: 'center', gap: '16px', flexWrap: 'wrap', fontSize: '13px', fontVariantNumeric: 'tabular-nums', flex: '1 1 240px', minWidth: 0 }}>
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
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    onClick={() => handleExportProjectFile('docx')}
                    disabled={exportDisabled}
                    className="bm-btn bm-btn-primary bm-btn-sm"
                    title={
                      expiredCertBlocked
                        ? '正文引用了已过期证照，请先在下方确认或更新后再导出'
                        : needsRiskConfirm && !ackRiskBeforeExport
                          ? '废标自查存在待确认风险，请先在下方勾选确认后再导出'
                          : `按当前样式「${exportTemplate}」快速导出 Word 正式标书`
                    }
                  >
                    {exportingType === 'docx' ? (
                      <Loader2 size={13} className="animate-spin" />
                    ) : (
                      <Download size={13} />
                    )}
                    <span>{exportingType === 'docx' ? '导出 Word 中...' : '快捷导出 Word'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleExportProjectFile('pdf')}
                    disabled={exportDisabled}
                    className="bm-btn bm-btn-soft bm-btn-sm"
                    title={
                      expiredCertBlocked
                        ? '正文引用了已过期证照，请先在下方确认或更新后再导出'
                        : needsRiskConfirm && !ackRiskBeforeExport
                          ? '废标自查存在待确认风险，请先在下方勾选确认后再导出'
                          : `按当前样式「${exportTemplate}」快速导出 PDF 定稿`
                    }
                  >
                    {exportingType === 'pdf' ? (
                      <Loader2 size={13} className="animate-spin" />
                    ) : (
                      <FileText size={13} />
                    )}
                    <span>{exportingType === 'pdf' ? '导出 PDF 中...' : '导出 PDF'}</span>
                  </button>
                  {(expiredCertBlocked || (needsRiskConfirm && !ackRiskBeforeExport)) && (
                    <button
                      type="button"
                      onClick={() => {
                        document.getElementById('export-delivery-section')?.scrollIntoView({ behavior: 'smooth' });
                      }}
                      className="bm-badge bm-badge-warning"
                      style={{ cursor: 'pointer', border: 'none' }}
                    >
                      <AlertTriangle size={11} />
                      <span>待下方确认风险项</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setShowChapterDetails((prev) => !prev)}
                    className="bm-btn bm-btn-secondary bm-btn-sm"
                    style={{ height: '28px', padding: '0 10px', fontSize: '12px' }}
                  >
                    {showChapterDetails ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    <span>{showChapterDetails ? '收起章节明细' : `展开章节明细 (${totalChapters}章)`}</span>
                  </button>
                </div>
              )}
            </div>

            {readyExportDownload && readyExportDownload.projectId === selectedProjectId && !exportingType && (
              <div
                className="bm-callout bm-callout-success"
                style={{
                  marginBottom: '12px',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: '10px',
                  padding: '8px 12px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: '1 1 240px', minWidth: 0 }}>
                  <CheckCircle2 size={15} style={{ flexShrink: 0 }} />
                  <span style={{ overflowWrap: 'anywhere' }}>
                    《{readyExportDownload.filename}》已生成就绪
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
                >
                  <Download size={13} />
                  <span>{downloadingReadyFile ? '正在下载...' : '立即下载'}</span>
                </button>
              </div>
            )}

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
                <div
                  className="bm-table-wrap"
                  style={{
                    maxHeight: '280px',
                    overflowY: 'auto',
                    overflowX: 'auto',
                    maxWidth: '100%',
                    WebkitOverflowScrolling: 'touch',
                  }}
                >
                  <table className="bm-table" style={isMobile ? { minWidth: '500px' } : undefined}>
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

      {/* Section A1.5: 企业档案绑定与证照防盗用水印 */}
      {selectedProjectId && (
        <section aria-label="企业档案绑定与证照防盗用水印" className="bm-card bm-card-pad">
          <div className="bm-head" style={{ marginBottom: '12px' }}>
            <div className="bm-head-row">
              <div className="bm-head-title">
                <h3 className="bm-section-title">
                  <Building2 size={16} color="var(--color-primary)" />
                  <span>二、企业档案与防盗用水印</span>
                </h3>
              </div>
              <div className="bm-head-actions">
                <button
                  type="button"
                  onClick={() => void loadCompanyBinding(selectedProjectId, projectSeqRef.current)}
                  disabled={profilesLoading}
                  className="bm-btn bm-btn-ghost bm-btn-sm"
                >
                  <RefreshCw size={12} />
                  <span>{profilesLoading ? '刷新中...' : '刷新档案'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => navigate(buildKnowledgeJumpRoute('profile'))}
                  className="bm-btn bm-btn-secondary bm-btn-sm"
                >
                  <Building2 size={12} />
                  <span>{canWriteCompany ? '维护企业档案' : '查看企业档案'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => navigate(buildKnowledgeJumpRoute('assets'))}
                  className="bm-btn bm-btn-secondary bm-btn-sm"
                >
                  <Upload size={12} />
                  <span>{canWriteCompany ? '去上传证照' : '查看证照库'}</span>
                </button>
              </div>
            </div>
            <div className="bm-head-meta">
              {exportTemplate === '技术标暗标' ? (
                <span className="bm-badge bm-badge-warning">
                  <EyeOff size={12} />
                  <span>暗标模式自动屏蔽企业信息与证照</span>
                </span>
              ) : selectedProfile ? (
                <span className="bm-badge bm-badge-success" title={`已绑定：${selectedProfile.name}`}>
                  <span className="bm-badge-text">
                    已绑定：{selectedProfile.name}
                    {typeof selectedProfile.asset_count === 'number' ? ` · ${selectedProfile.asset_count} 份证照` : ''}
                  </span>
                </span>
              ) : (
                <span className="bm-badge bm-badge-neutral">未绑定企业档案</span>
              )}
              {bindingDirty && exportTemplate !== '技术标暗标' && (
                <span className="bm-badge bm-badge-warning">水印未保存</span>
              )}
            </div>
          </div>

          {exportTemplate === '技术标暗标' ? (
            <div className="bm-callout bm-callout-warning" style={{ padding: '10px 12px' }}>
              <EyeOff size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
              <span>
                已选用「技术标暗标」：导出时将强制屏蔽全部企业信息自动填充项与证照扫描件（0 张证照嵌入），并自动关闭封面与水印，避免盲评阶段因泄露投标人信息导致废标。
              </span>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              {/* 企业主体档案选择 + 一键回填封面 */}
              <div
                style={{
                  padding: '12px 14px',
                  borderRadius: '10px',
                  background: 'var(--color-surface-subtle)',
                  border: '1px solid var(--color-border)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '12px',
                  flexWrap: 'wrap',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '10px',
                    flex: isMobile ? '1 1 100%' : '1 1 320px',
                    flexWrap: 'wrap',
                    minWidth: 0,
                  }}
                >
                  <label
                    htmlFor="export-company-profile-select"
                    style={{ fontSize: '12.5px', fontWeight: 600, color: 'var(--color-text)', whiteSpace: 'nowrap' }}
                  >
                    投标主体档案
                  </label>
                  {companyProfiles.length > 0 ? (
                    <select
                      id="export-company-profile-select"
                      value={selectedProfileId}
                      disabled={profilesLoading || bindingSaving}
                      onChange={(e) => void handleSelectCompanyProfile(e.target.value)}
                      className="bm-select bm-input-sm"
                      style={
                        isMobile
                          ? { width: '100%', minWidth: 0, maxWidth: '100%', flex: '1 1 100%' }
                          : { minWidth: '240px', maxWidth: '380px', flex: '1 1 240px' }
                      }
                    >
                      <option value="">
                        {defaultCompanyProfile
                          ? `跟随默认企业档案（${defaultCompanyProfile.name}）`
                          : '未指定企业档案'}
                      </option>
                      {companyProfiles.map((prof) => {
                        const metaParts: string[] = [];
                        if (prof.is_default) metaParts.push('默认');
                        if (typeof prof.asset_count === 'number') metaParts.push(`${prof.asset_count}份证照`);
                        if (prof.expired_asset_count && prof.expired_asset_count > 0) {
                          metaParts.push(`${prof.expired_asset_count}份过期`);
                        }
                        const suffix = metaParts.length > 0 ? `（${metaParts.join(' · ')}）` : '';
                        return (
                          <option key={prof.id} value={prof.id}>
                            {prof.name}{suffix}
                          </option>
                        );
                      })}
                    </select>
                  ) : (
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', fontSize: '12.5px', color: 'var(--color-text-secondary)' }}>
                      <span>
                        {canWriteCompany
                          ? '尚未创建企业档案，创建后可自动填充企业信息与证照原件。'
                          : '当前尚未配置企业档案，请联系管理员在「知识库」中完成配置。'}
                      </span>
                      {canWriteCompany && (
                        <button
                          type="button"
                          onClick={() => navigate(buildKnowledgeJumpRoute('profile'))}
                          className="bm-btn bm-btn-primary bm-btn-sm"
                        >
                          <span>前往创建企业档案</span>
                          <ArrowRight size={12} />
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {selectedProfile && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0, flexWrap: 'wrap' }}>
                    <Tooltip
                      title="一键回填并保存投标封面"
                      content={`将「${selectedProfile.name}」的投标人名称、法定代表人、授权代表自动写入封面配置并保存`}
                    >
                      <button
                        type="button"
                        onClick={() => void handleApplyProfileToCover()}
                        disabled={coverSaving || coverLoading}
                        className="bm-btn bm-btn-primary bm-btn-sm"
                      >
                        <Sparkles size={13} />
                        <span>{coverSaving ? '回填中...' : '一键回填封面'}</span>
                      </button>
                    </Tooltip>
                    <button
                      type="button"
                      onClick={() => navigate(buildKnowledgeJumpRoute('assets'))}
                      className="bm-btn bm-btn-secondary bm-btn-sm"
                    >
                      <span>查看证照库</span>
                    </button>
                  </div>
                )}
              </div>

              {/* 证照原件动态防盗用水印配置 */}
              <div
                style={{
                  padding: '12px 14px',
                  borderRadius: '10px',
                  background: 'var(--color-surface-subtle)',
                  border: '1px solid var(--color-border)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '10px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' }}>
                  <label
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      flexWrap: 'wrap',
                      gap: '8px',
                      fontSize: '13px',
                      fontWeight: 600,
                      color: 'var(--color-text)',
                      cursor: 'pointer',
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={enableWatermark}
                      disabled={bindingSaving}
                      onChange={(e) => void handleToggleWatermark(e.target.checked)}
                      style={{ accentColor: 'var(--color-primary)', width: '15px', height: '15px' }}
                    />
                    <Stamp size={14} color="var(--color-primary)" />
                    <span>证照原件动态防盗用水印</span>
                    <span className={`bm-badge ${enableWatermark ? 'bm-badge-primary' : 'bm-badge-neutral'}`}>
                      {enableWatermark ? '已开启' : '已关闭'}
                    </span>
                  </label>
                  <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                    仅导出时在临时副本的证照扫描件上叠加半透明斜向水印，绝不修改证照库原图
                  </span>
                </div>

                {enableWatermark && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <input
                      type="text"
                      aria-label="证照动态水印文案"
                      value={watermarkText}
                      onChange={(e) => {
                        setWatermarkText(e.target.value);
                        setBindingDirty(true);
                      }}
                      placeholder={defaultWatermarkForCurrentProject}
                      className="bm-input bm-input-sm"
                      style={{ flex: isMobile ? '1 1 100%' : '1 1 300px', minWidth: 0 }}
                    />
                    {watermarkText.trim() !== defaultWatermarkForCurrentProject && (
                      <button
                        type="button"
                        disabled={bindingSaving}
                        onClick={() => {
                          setWatermarkText(defaultWatermarkForCurrentProject);
                          void handleSaveWatermarkText(defaultWatermarkForCurrentProject);
                        }}
                        className="bm-btn bm-btn-ghost bm-btn-sm"
                      >
                        恢复默认文案
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={bindingSaving || !bindingDirty}
                      onClick={() => void handleSaveWatermarkText()}
                      className={`bm-btn bm-btn-sm ${bindingDirty ? 'bm-btn-primary' : 'bm-btn-secondary'}`}
                    >
                      <Save size={12} />
                      <span>{bindingSaving ? '保存中...' : '保存水印文案'}</span>
                    </button>
                  </div>
                )}
              </div>

              {bindingMsg && (
                <div
                  className={`bm-callout ${bindingMsg.type === 'success' ? 'bm-callout-success' : 'bm-callout-danger'}`}
                  style={{ padding: '8px 12px' }}
                >
                  {bindingMsg.type === 'success' ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}
                  <span>{bindingMsg.text}</span>
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {/* Section A2: 投标封面信息配置（默认折叠为单行摘要，暗标模式自动隐藏表单） */}
      {selectedProjectId && (
        <section aria-label="投标封面信息配置" className="bm-card bm-card-pad">
          <div className="bm-head" style={{ marginBottom: showCoverForm && exportTemplate !== '技术标暗标' ? '12px' : 0 }}>
            <div className="bm-head-row">
              <div className="bm-head-title">
                <h3 className="bm-section-title">
                  <Stamp size={16} color="var(--color-primary)" />
                  <span>三、投标封面信息配置</span>
                </h3>
              </div>
              {exportTemplate !== '技术标暗标' && (
                <div className="bm-head-actions">
                  {showCoverForm && selectedProfile && (
                    <button
                      type="button"
                      onClick={() => void handleApplyProfileToCover()}
                      disabled={coverSaving || coverLoading}
                      className="bm-btn bm-btn-soft bm-btn-sm"
                    >
                      <Sparkles size={12} />
                      <span>从企业档案填充</span>
                    </button>
                  )}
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
            <div className="bm-head-meta">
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
              gridTemplateColumns: isMobile
                ? 'minmax(0, 1fr)'
                : 'repeat(auto-fill, minmax(min(100%, 220px), 1fr))',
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
      <section
        id="export-delivery-section"
        aria-label="版式模板选择与导出操作"
        className="bm-card bm-card-pad"
        style={{ minWidth: 0, maxWidth: '100%' }}
      >
        <div className="bm-card-header" style={{ marginBottom: '8px' }}>
          <h3 className="bm-section-title">
            <Download size={16} color="var(--color-primary)" />
            <span>四、选择排版样式与导出</span>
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
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', flex: '1 1 240px', minWidth: 0 }}>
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
                    <span>
                      {canManageTemplates
                        ? '管理 / 修改样式模板'
                        : '查看样式参数'}
                    </span>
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
                    gridTemplateColumns: isMobile
                      ? 'minmax(0, 1fr)'
                      : 'repeat(auto-fill, minmax(min(100%, 250px), 1fr))',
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
                  <span>
                    {canManageTemplates
                      ? '需要调整字体、字号、行距、页边距或新建企业专属样式模板？可点击上方「管理 / 修改样式模板」前往统一维护。'
                      : '想查看各样式模板的字体、字号、行距与页边距规范？可点击上方「查看样式参数」预览（新增或修改请联系管理员）。'}
                  </span>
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
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', fontWeight: 600, color: 'var(--color-primary-hover)', flex: '1 1 240px', minWidth: 0 }}>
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
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 600, fontSize: '13.5px', flex: '1 1 240px', minWidth: 0 }}>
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
              <div
                className="bm-table-wrap"
                style={{
                  maxHeight: '220px',
                  overflowY: 'auto',
                  overflowX: 'auto',
                  maxWidth: '100%',
                  WebkitOverflowScrolling: 'touch',
                }}
              >
                <table className="bm-table" style={isMobile ? { minWidth: '520px' } : undefined}>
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

        {/* 导出前企业资料、证照有效期与暗标合规核验卡 */}
        {selectedProjectId && generatedCount > 0 && (() => {
          const r = exportReadiness;
          const darkBidGuard = r?.dark_bid_guard;
          const literalLeaks = Array.isArray(darkBidGuard?.literal_leaks) ? darkBidGuard.literal_leaks : [];
          const missingFields = Array.isArray(r?.missing_profile_fields) ? r.missing_profile_fields : [];
          const missingCerts = Array.isArray(r?.missing_certificates) ? r.missing_certificates : [];
          const expiredCerts = Array.isArray(r?.expired_certificates) ? r.expired_certificates : [];
          const expiringSoonCerts = Array.isArray(r?.expiring_soon_certificates)
            ? r.expiring_soon_certificates
            : [];
          const refPlaceholders = Array.isArray(r?.referenced_placeholders) ? r.referenced_placeholders : [];
          const refCertSlots = Array.isArray(r?.referenced_cert_slots) ? r.referenced_cert_slots : [];
          const hasBlockingExpired = Boolean(r && !r.is_dark_bid && r.has_blocking_expired_certs);

          const statusBadge = readinessLoading
            ? { cls: 'bm-badge-primary', text: '正在核验...' }
            : isDarkBidSelected
              ? literalLeaks.length > 0
                ? { cls: 'bm-badge-danger', text: `检测到 ${literalLeaks.length} 处暗标泄密风险` }
                : { cls: 'bm-badge-warning', text: '暗标防护已生效' }
              : hasBlockingExpired
                ? { cls: 'bm-badge-danger', text: '证照已过期 · 正式导出已拦截' }
                : missingFields.length > 0 || missingCerts.length > 0 || expiredCerts.length > 0
                  ? { cls: 'bm-badge-warning', text: '存在待补资料或证照提醒' }
                  : expiringSoonCerts.length > 0
                    ? { cls: 'bm-badge-warning', text: `${expiringSoonCerts.length} 份证照即将到期` }
                    : r
                      ? { cls: 'bm-badge-success', text: '企业资料与证照已就绪' }
                      : { cls: 'bm-badge-neutral', text: '待核验' };

          return (
            <div
              aria-label="导出前企业资料与证照核验"
              style={{
                marginBottom: '14px',
                padding: '14px 16px',
                borderRadius: '10px',
                border:
                  hasBlockingExpired || (isDarkBidSelected && literalLeaks.length > 0)
                    ? '1px solid var(--color-danger-border)'
                    : missingFields.length > 0 || missingCerts.length > 0 || isDarkBidSelected
                      ? '1px solid var(--color-warning-border)'
                      : '1px solid var(--color-border)',
                background:
                  hasBlockingExpired || (isDarkBidSelected && literalLeaks.length > 0)
                    ? '#fffafa'
                    : 'var(--color-surface-subtle)',
                display: 'flex',
                flexDirection: 'column',
                gap: '10px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  {hasBlockingExpired || (isDarkBidSelected && literalLeaks.length > 0) ? (
                    <ShieldAlert size={16} color="var(--color-danger)" />
                  ) : isDarkBidSelected ? (
                    <EyeOff size={16} color="var(--color-warning)" />
                  ) : (
                    <ShieldCheck size={16} color={r?.can_export_cleanly ? 'var(--color-success)' : 'var(--color-primary)'} />
                  )}
                  <span style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--color-text)' }}>
                    导出前企业资料与证照核验
                  </span>
                  <span className={`bm-badge ${statusBadge.cls}`}>{statusBadge.text}</span>
                </div>
                <button
                  type="button"
                  disabled={readinessLoading}
                  onClick={() => void loadExportReadiness(selectedProjectId, exportTemplate, selectedProfileId)}
                  className="bm-btn bm-btn-secondary bm-btn-sm"
                  style={{ height: '26px', padding: '0 10px', fontSize: '12px' }}
                >
                  {readinessLoading ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
                  <span>{readinessLoading ? '核验中...' : '重新核验'}</span>
                </button>
              </div>

              {readinessError && (
                <div className="bm-callout bm-callout-danger" style={{ padding: '8px 12px' }}>
                  <AlertTriangle size={14} style={{ flexShrink: 0 }} />
                  <span>{readinessError}</span>
                </div>
              )}

              {/* 暗标防护与泄密扫描 */}
              {isDarkBidSelected && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  <div className="bm-callout bm-callout-warning" style={{ padding: '9px 12px' }}>
                    <EyeOff size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
                    <div style={{ fontSize: '12.5px', lineHeight: 1.55 }}>
                      <strong>技术标暗标防护已开启：</strong>
                      导出时自动省略封面、页眉页脚与文档作者，并拦截全部企业信息自动填充项与证照原件贴图（保证 0 张证照嵌入）。
                      {darkBidGuard && (darkBidGuard.blocked_placeholder_count > 0 || darkBidGuard.blocked_cert_count > 0) && (
                        <span>
                          {' '}本次正文共检测到 <strong>{darkBidGuard.blocked_placeholder_count}</strong> 处企业信息填充项、
                          <strong>{darkBidGuard.blocked_cert_count}</strong> 处证照贴图位，导出时将自动脱敏/剥离。
                        </span>
                      )}
                    </div>
                  </div>

                  {literalLeaks.length > 0 && (
                    <div
                      className="bm-callout bm-callout-danger"
                      style={{ flexDirection: 'column', gap: '8px', padding: '10px 12px' }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', width: '100%' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 600, flex: '1 1 240px', minWidth: 0 }}>
                          <ShieldAlert size={15} />
                          <span>暗标泄密预警：正文中直接写出了企业明文信息，盲评阶段可能直接废标！</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => navigate('/generate?tab=generate')}
                          className="bm-btn bm-btn-secondary bm-btn-sm"
                        >
                          <PenTool size={12} />
                          <span>前往投标生成脱敏修改</span>
                        </button>
                      </div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12.5px' }}>
                        {literalLeaks.slice(0, 8).map((leak, idx) => (
                          <div key={`${leak.chapter_title}-${leak.field_label}-${idx}`}>
                            · 章节「<strong>{leak.chapter_title}</strong>」疑似泄露 <strong>{leak.field_label}</strong>（出现 {leak.hit_count} 次）
                          </div>
                        ))}
                        {literalLeaks.length > 8 && (
                          <div style={{ color: 'var(--color-text-secondary)' }}>
                            另有 {literalLeaks.length - 8} 处疑似明文泄密，请前往章节正文全面排查。
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* 非暗标模式：过期证照阻断门禁 + 临期提醒 + 缺失字段 + 缺失证照 */}
              {r && !isDarkBidSelected && (
                <>
                  {/* 1. 已过期证照（带强制拦截与显式草稿放行开关） */}
                  {expiredCerts.length > 0 && (
                    <div
                      className="bm-callout bm-callout-danger"
                      style={{ flexDirection: 'column', gap: '10px', padding: '10px 12px' }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', width: '100%' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 600, flex: '1 1 240px', minWidth: 0 }}>
                          <ShieldAlert size={15} />
                          <span>
                            {hasBlockingExpired
                              ? `导出已拦截：标书正文引用了 ${expiredCerts.filter((c) => c.referenced).length} 份已过期证照`
                              : `企业档案中存在 ${expiredCerts.length} 份已过期证照（当前正文未引用）`}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => navigate(buildKnowledgeJumpRoute('assets'))}
                          className="bm-btn bm-btn-secondary bm-btn-sm"
                        >
                          <span>{canWriteCompany ? '前往证照库管理' : '查看证照库'}</span>
                          <ArrowRight size={12} />
                        </button>
                      </div>

                      <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', width: '100%' }}>
                        {expiredCerts.map((cert) => {
                          const slotLabel = CERT_SLOT_LABELS[cert.slot_key]?.label || cert.slot_key;
                          return (
                            <div
                              key={cert.asset_id || `${cert.slot_key}-${cert.title}`}
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: '8px',
                                flexWrap: 'wrap',
                                padding: '6px 10px',
                                borderRadius: '7px',
                                background: 'rgba(255, 255, 255, 0.78)',
                                border: '1px solid var(--color-danger-border)',
                                fontSize: '12.5px',
                              }}
                            >
                              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', flex: '1 1 240px', minWidth: 0 }}>
                                <span className={`bm-badge ${cert.referenced ? 'bm-badge-danger' : 'bm-badge-neutral'}`}>
                                  {cert.referenced ? '正文已引用' : '未引用'}
                                </span>
                                <strong>{cert.title || slotLabel}</strong>
                                <span style={{ color: 'var(--color-text-secondary)' }}>
                                  （到期日：{cert.expires_at}，已过期 {cert.days_overdue} 天）
                                </span>
                                {cert.chapters && cert.chapters.length > 0 && (
                                  <span style={{ color: 'var(--color-text-secondary)', fontSize: '12px' }}>
                                    引用章节：{cert.chapters.slice(0, 3).join('、')}
                                    {cert.chapters.length > 3 ? ` 等 ${cert.chapters.length} 章` : ''}
                                  </span>
                                )}
                              </div>
                              {canWriteCompany ? (
                                <button
                                  type="button"
                                  onClick={() => navigate(buildKnowledgeJumpRoute('assets', cert.slot_key))}
                                  className="bm-btn bm-btn-secondary bm-btn-sm"
                                  style={{ height: '24px', padding: '0 8px', fontSize: '11.5px', flexShrink: 0 }}
                                >
                                  <Upload size={11} />
                                  <span>立即更新证照</span>
                                </button>
                              ) : (
                                <span style={{ fontSize: '11.5px', color: 'var(--color-danger)', flexShrink: 0 }}>
                                  请联系管理员更新
                                </span>
                              )}
                            </div>
                          );
                        })}
                      </div>

                      {hasBlockingExpired && (
                        <label
                          style={{
                            display: 'inline-flex',
                            alignItems: isMobile ? 'flex-start' : 'center',
                            gap: '8px',
                            fontSize: '12.5px',
                            fontWeight: 600,
                            cursor: 'pointer',
                            paddingTop: '4px',
                            borderTop: '1px dashed var(--color-danger-border)',
                            width: '100%',
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={allowExpiredCerts}
                            onChange={(e) => setAllowExpiredCerts(e.target.checked)}
                            style={{
                              accentColor: 'var(--color-danger)',
                              width: '15px',
                              height: '15px',
                              flexShrink: 0,
                              marginTop: isMobile ? '2px' : 0,
                            }}
                          />
                          <span>
                            我已知悉上述引用的证照已过期，仍允许本次导出内部审阅草稿（正式投递前必须更换有效证照）
                          </span>
                        </label>
                      )}
                    </div>
                  )}

                  {/* 2. 即将到期证照提醒 */}
                  {expiringSoonCerts.length > 0 && (
                    <div
                      className="bm-callout bm-callout-warning"
                      style={{ flexDirection: 'column', gap: '6px', padding: '9px 12px' }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 600 }}>
                        <Clock size={14} />
                        <span>证照临期提醒：{expiringSoonCerts.length} 份证照即将到期（请核对投标有效期要求）</span>
                      </div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '5px', width: '100%' }}>
                        {expiringSoonCerts.map((cert) => {
                          const slotLabel = CERT_SLOT_LABELS[cert.slot_key]?.label || cert.slot_key;
                          return (
                            <div
                              key={cert.asset_id || `${cert.slot_key}-${cert.title}`}
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: '8px',
                                flexWrap: 'wrap',
                                fontSize: '12.5px',
                              }}
                            >
                              <span style={{ flex: '1 1 240px', minWidth: 0 }}>
                                · <strong>{cert.title || slotLabel}</strong>
                                {cert.referenced ? '（正文已引用）' : ''}：将于 {cert.expires_at} 到期（剩余 {cert.days_remaining} 天）
                              </span>
                              {canWriteCompany ? (
                                <button
                                  type="button"
                                  onClick={() => navigate(buildKnowledgeJumpRoute('assets', cert.slot_key))}
                                  className="bm-btn bm-btn-ghost bm-btn-sm"
                                  style={{ height: '24px', padding: '0 8px', fontSize: '11.5px', color: 'var(--color-warning-hover)' }}
                                >
                                  <span>提前更新</span>
                                  <ArrowRight size={11} />
                                </button>
                              ) : (
                                <span style={{ fontSize: '11.5px', color: 'var(--color-warning-hover)', flexShrink: 0 }}>
                                  可提醒管理员提前更新
                                </span>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* 3. 缺失的企业档案字段 */}
                  {missingFields.length > 0 && (
                    <div
                      style={{
                        padding: '10px 12px',
                        borderRadius: '8px',
                        background: 'var(--color-warning-light)',
                        border: '1px solid var(--color-warning-border)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '6px',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12.5px', fontWeight: 600, color: 'var(--color-warning-hover)', flex: '1 1 240px', minWidth: 0 }}>
                          <AlertTriangle size={14} />
                          <span>
                            缺少 {missingFields.length} 项企业档案字段（导出时将保留为【待补】标记
                            {canWriteCompany ? '' : '，如需补全请联系管理员'}）
                          </span>
                        </div>
                        {canWriteCompany ? (
                          <button
                            type="button"
                            onClick={() =>
                              navigate(
                                buildKnowledgeJumpRoute(
                                  missingFields.some((f) => isSensitivePlaceholderKey(f.placeholder))
                                    ? 'profile_sensitive'
                                    : 'profile',
                                ),
                              )
                            }
                            className="bm-btn bm-btn-secondary bm-btn-sm"
                            style={{ height: '24px', padding: '0 8px', fontSize: '11.5px' }}
                          >
                            <span>去补充企业档案</span>
                            <ArrowRight size={11} />
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => navigate(buildKnowledgeJumpRoute('profile'))}
                            className="bm-btn bm-btn-secondary bm-btn-sm"
                            style={{ height: '24px', padding: '0 8px', fontSize: '11.5px' }}
                          >
                            <span>查看企业档案</span>
                            <ArrowRight size={11} />
                          </button>
                        )}
                      </div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                        {missingFields.map((field) => {
                          const sensitive = isSensitivePlaceholderKey(field.placeholder);
                          return (
                            <button
                              key={field.placeholder}
                              type="button"
                              onClick={() =>
                                navigate(buildKnowledgeJumpRoute(sensitive ? 'profile_sensitive' : 'profile'))
                              }
                              title={`${canWriteCompany ? '点击前往补充' : '查看企业档案（如需补充请联系管理员）：'}「${field.label}」${field.chapters?.length ? `（引用章节：${field.chapters.join('、')}）` : ''}`}
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                flexWrap: 'wrap',
                                maxWidth: '100%',
                                gap: '4px',
                                padding: '3px 8px',
                                borderRadius: '6px',
                                border: sensitive ? '1px solid #ddd6fe' : '1px solid var(--color-warning-border)',
                                background: '#ffffff',
                                fontSize: '12px',
                                color: sensitive ? '#6d28d9' : 'var(--color-text-body)',
                                cursor: 'pointer',
                                textAlign: 'left',
                              }}
                            >
                              {sensitive && <Lock size={11} />}
                              <span style={{ fontWeight: 500 }}>{field.label}</span>
                              {field.chapters && field.chapters.length > 0 && (
                                <span style={{ fontSize: '11px', color: 'var(--color-text-muted)' }}>
                                  ({field.chapters.length}章)
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* 4. 缺失的证照原件项 */}
                  {missingCerts.length > 0 && (
                    <div
                      style={{
                        padding: '10px 12px',
                        borderRadius: '8px',
                        background: 'var(--color-warning-light)',
                        border: '1px solid var(--color-warning-border)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '6px',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12.5px', fontWeight: 600, color: 'var(--color-warning-hover)', flex: '1 1 240px', minWidth: 0 }}>
                          <AlertTriangle size={14} />
                          <span>
                            {canWriteCompany
                              ? `缺少 ${missingCerts.length} 项正文引用的证照原件（点击即可直达对应证照项上传）`
                              : `缺少 ${missingCerts.length} 项正文引用的证照原件（请联系管理员在证照库中补充上传）`}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => navigate(buildKnowledgeJumpRoute('assets'))}
                          className="bm-btn bm-btn-secondary bm-btn-sm"
                          style={{ height: '24px', padding: '0 8px', fontSize: '11.5px' }}
                        >
                          <span>{canWriteCompany ? '打开资质证照库' : '查看资质证照库'}</span>
                          <ArrowRight size={11} />
                        </button>
                      </div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                        {missingCerts.map((cert) => (
                          <div
                            key={cert.slot_key}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: '8px',
                              flexWrap: 'wrap',
                              padding: '5px 9px',
                              borderRadius: '6px',
                              background: '#ffffff',
                              border: '1px solid var(--color-warning-border)',
                              fontSize: '12.5px',
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', flex: '1 1 240px', minWidth: 0 }}>
                              <span style={{ fontWeight: 600, color: 'var(--color-text)' }}>
                                {cert.label || CERT_SLOT_LABELS[cert.slot_key]?.label || cert.slot_key}
                              </span>
                              {cert.chapters && cert.chapters.length > 0 && (
                                <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                                  引用章节：{cert.chapters.slice(0, 3).join('、')}
                                  {cert.chapters.length > 3 ? ` 等 ${cert.chapters.length} 章` : ''}
                                </span>
                              )}
                            </div>
                            {canWriteCompany ? (
                              <button
                                type="button"
                                onClick={() => navigate(buildKnowledgeJumpRoute('assets', cert.slot_key))}
                                className="bm-btn bm-btn-soft bm-btn-sm"
                                style={{ height: '24px', padding: '0 9px', fontSize: '11.5px', flexShrink: 0 }}
                              >
                                <Upload size={11} />
                                <span>去上传</span>
                              </button>
                            ) : (
                              <span style={{ fontSize: '11.5px', color: 'var(--color-warning-hover)', flexShrink: 0 }}>
                                请联系管理员补充
                              </span>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* 5. 全部就绪状态摘要 */}
                  {missingFields.length === 0 &&
                    missingCerts.length === 0 &&
                    expiredCerts.length === 0 && (
                      <div
                        style={{
                          fontSize: '12.5px',
                          color: 'var(--color-text-secondary)',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '8px',
                          flexWrap: 'wrap',
                        }}
                      >
                        <span>
                          {r.profile_id ? (
                            <>
                              当前企业主体：<strong>{r.profile_name || selectedProfile?.name || '已绑定'}</strong>
                              {refPlaceholders.length > 0 || refCertSlots.length > 0 ? (
                                <>
                                  {' '}· 已核验正文引用的 <strong>{refPlaceholders.length}</strong> 项企业字段与{' '}
                                  <strong>{refCertSlots.length}</strong> 项证照原件，导出时将自动填充与贴图
                                  {enableWatermark ? '（含防盗用水印）' : ''}。
                                </>
                              ) : (
                                <> · 正文暂未引用企业信息项或证照贴图位，封面与基础版式已就绪。</>
                              )}
                            </>
                          ) : (
                            <>当前未绑定企业档案，正文未检测到待填充的企业信息项或证照贴图位。</>
                          )}
                        </span>
                      </div>
                    )}
                </>
              )}
            </div>
          );
        })()}

        {/* 投递门禁风险提示 */}
        {needsRiskConfirm && (
          <div
            className="bm-callout bm-callout-warning"
            style={{ marginBottom: '14px', flexDirection: 'column', gap: '8px' }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px', width: '100%' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 600, flex: '1 1 240px', minWidth: 0 }}>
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
            <label
              style={{
                display: 'inline-flex',
                alignItems: isMobile ? 'flex-start' : 'center',
                gap: '8px',
                fontSize: '12.5px',
                fontWeight: 500,
                cursor: 'pointer',
              }}
            >
              <input
                type="checkbox"
                checked={ackRiskBeforeExport}
                onChange={(e) => setAckRiskBeforeExport(e.target.checked)}
                style={{
                  accentColor: 'var(--color-warning)',
                  flexShrink: 0,
                  marginTop: isMobile ? '2px' : 0,
                }}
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
            gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : 'repeat(3, minmax(0, 1fr))',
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
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px', marginBottom: '4px' }}>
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
              style={{ width: '100%', minHeight: isMobile ? '44px' : undefined }}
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
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px', marginBottom: '4px' }}>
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
              style={{ width: '100%', minHeight: isMobile ? '44px' : undefined }}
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
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px', marginBottom: '4px' }}>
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
              style={{ width: '100%', minHeight: isMobile ? '44px' : undefined }}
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
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', fontWeight: 600, color: 'var(--color-primary-hover)', flex: '1 1 240px', minWidth: 0 }}>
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
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: isMobile ? '1 1 100%' : '1 1 240px', minWidth: 0 }}>
              <CheckCircle2 size={16} style={{ flexShrink: 0 }} />
              <span style={{ overflowWrap: 'anywhere' }}>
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
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12.5px', color: 'var(--color-text-secondary)', flex: '1 1 240px', minWidth: 0 }}>
            <ShieldCheck size={15} color="var(--color-warning)" style={{ flexShrink: 0 }} />
            <span>交标前建议体检：核查强制参数响应、废标红线与跨章一致性（若自查存在高风险项，导出前需人工确认）</span>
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
