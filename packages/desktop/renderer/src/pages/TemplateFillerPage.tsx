import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import {
  AlertTriangle,
  ArrowRight,
  Building2,
  CheckCircle2,
  ChevronDown,
  Clock,
  Database,
  Download,
  FileCheck2,
  FileText,
  History,
  Lock,
  MapPin,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  ShieldCheck,
  Sparkles,
  Upload,
  Wand2,
  X,
} from 'lucide-react';
import api, {
  getApiErrorMessage,
  getBlobApiErrorMessage,
  knowledgeApi,
  templateFillerApi,
  type KnowledgeBaseItem,
  type TemplateFillResponse,
} from '@/services/api';
import { useTaskStore } from '@/stores/taskStore';
import {
  REFILL_INSTRUCTION_PRESETS,
  buildCurrentValuesForRefill,
  computeTemplateFillDirtyUpdates,
  extractIterativeVersionState,
  filterTemplateFillFields,
  formatVersionTimestamp,
  getCurrentVersionMeta,
  getSectionTypeLabel,
  getSourceBadgeMeta,
  getVersionSourceMeta,
  pruneSelectedFieldIds,
  reconcileEditedValuesAfterRefill,
  resolveVersionChangedLabels,
  selectVisibleFieldIds,
  shouldUseMultilineFieldInput,
  sortVersionsNewestFirst,
  toggleSelectedFieldId,
  type TemplateFillIterativeResponse,
  type TemplateFillStatusFilter,
  type TemplateFillVersion,
  type TemplateFillVersionsResponse,
} from '@/utils/templateFiller';
import { confirmDialog } from '@/components/common/ConfirmDialog';
import KpiCard from '@/components/common/KpiCard';
import PageContainer from '@/components/common/PageContainer';
import PageHeader from '@/components/common/PageHeader';
import PageHelpGuide from '@/components/common/PageHelpGuide';
import SectionHeader from '@/components/common/SectionHeader';
import Tooltip from '@/components/common/Tooltip';
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Field, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@/components/ui/input-group';
import { Label } from '@/components/ui/label';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetHeaderActions,
  SheetTitle,
} from '@/components/ui/sheet';
import { Spinner } from '@/components/ui/spinner';
import { TabsCount } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { cn, focusRing } from '@/lib/utils';

const TEMPLATE_FILLER_SNAPSHOT_KEY = 'template_filler:workspace';

interface TemplateFillerSnapshot {
  result?: TemplateFillIterativeResponse | null;
  editedValues?: Record<string, string>;
  versions?: TemplateFillVersion[];
  currentVersionId?: string;
  currentVersionNo?: number;
  selectedKbNames?: string[];
  kbSelectionTouched?: boolean;
  extraInstruction?: string;
  statusFilter?: TemplateFillStatusFilter;
  searchQuery?: string;
  leftPanelCollapsed?: boolean;
}

// 跨页签切换保留浏览器内存中的 File 对象，避免用户切页回来重新选文件
let cachedTemplateFile: File | null = null;

function triggerDocxBlobDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename || '模板_已填充.docx';
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 3000);
}

export default function TemplateFillerPage() {
  const navigate = useNavigate();
  const initialSnapshot = useTaskStore
    .getState()
    .getPageSnapshot<TemplateFillerSnapshot>(TEMPLATE_FILLER_SNAPSHOT_KEY);

  const [file, setFile] = useState<File | null>(() => cachedTemplateFile);
  const [isDragging, setIsDragging] = useState(false);

  const [knowledgeBases, setKnowledgeBases] = useState<KnowledgeBaseItem[]>([]);
  const [kbLoading, setKbLoading] = useState(false);
  const [kbError, setKbError] = useState('');
  const [selectedKbNames, setSelectedKbNames] = useState<string[]>(
    () => initialSnapshot?.selectedKbNames ?? [],
  );
  const kbSelectionTouchedRef = useRef<boolean>(Boolean(initialSnapshot?.kbSelectionTouched));

  const [extraInstruction, setExtraInstruction] = useState<string>(
    () => initialSnapshot?.extraInstruction ?? '',
  );
  const [analyzing, setAnalyzing] = useState(false);
  const [applying, setApplying] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState('');

  const [result, setResult] = useState<TemplateFillIterativeResponse | null>(
    () => initialSnapshot?.result ?? null,
  );
  const [editedValues, setEditedValues] = useState<Record<string, string>>(
    () => initialSnapshot?.editedValues ?? {},
  );
  const [versions, setVersions] = useState<TemplateFillVersion[]>(
    () => initialSnapshot?.versions ?? initialSnapshot?.result?.versions ?? [],
  );
  const [currentVersionId, setCurrentVersionId] = useState<string>(
    () => initialSnapshot?.currentVersionId ?? initialSnapshot?.result?.current_version_id ?? '',
  );
  const [currentVersionNo, setCurrentVersionNo] = useState<number>(
    () => initialSnapshot?.currentVersionNo ?? initialSnapshot?.result?.current_version_no ?? 1,
  );

  const [selectedFieldIds, setSelectedFieldIds] = useState<string[]>([]);
  const [batchInstruction, setBatchInstruction] = useState<string>('');
  const [inlineOptimizeFieldId, setInlineOptimizeFieldId] = useState<string>('');
  const [inlineInstruction, setInlineInstruction] = useState<string>('');
  const [refillingMode, setRefillingMode] = useState<'none' | 'single' | 'batch'>('none');
  const [refillingFieldIds, setRefillingFieldIds] = useState<string[]>([]);
  const [recentlyRefilledIds, setRecentlyRefilledIds] = useState<string[]>([]);

  const [historyOpen, setHistoryOpen] = useState<boolean>(false);
  const [historyLoading, setHistoryLoading] = useState<boolean>(false);
  const [historyError, setHistoryError] = useState<string>('');
  const [restoringVersionId, setRestoringVersionId] = useState<string>('');

  const [statusFilter, setStatusFilter] = useState<TemplateFillStatusFilter>(
    () => initialSnapshot?.statusFilter ?? 'all',
  );
  const [searchQuery, setSearchQuery] = useState<string>(
    () => initialSnapshot?.searchQuery ?? '',
  );
  const [leftPanelCollapsed, setLeftPanelCollapsed] = useState<boolean>(
    () => Boolean(initialSnapshot?.leftPanelCollapsed),
  );
  const [unfilledLocatorOpen, setUnfilledLocatorOpen] = useState<boolean>(true);
  const [pendingFocusTarget, setPendingFocusTarget] = useState<{ fieldId: string; seq: number } | null>(null);
  const [highlightedFieldId, setHighlightedFieldId] = useState<string>('');

  const fileInputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);
  const analyzeSeqRef = useRef(0);
  const highlightTimerRef = useRef<number | null>(null);
  const refilledHighlightTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
      if (refilledHighlightTimerRef.current !== null) {
        window.clearTimeout(refilledHighlightTimerRef.current);
      }
    };
  }, []);

  const patchSnapshot = useCallback((patch: Partial<TemplateFillerSnapshot>) => {
    useTaskStore.getState().setPageSnapshot(TEMPLATE_FILLER_SNAPSHOT_KEY, patch);
  }, []);

  const loadKnowledgeBases = useCallback(async () => {
    setKbLoading(true);
    setKbError('');
    try {
      const res = await knowledgeApi.list();
      if (!mountedRef.current) return;
      const list = Array.isArray(res.data?.knowledge_bases) ? res.data.knowledge_bases : [];
      setKnowledgeBases(list);
      const validNames = new Set(list.map((kb) => kb.name));
      if (!kbSelectionTouchedRef.current) {
        const allNames = list.map((kb) => kb.name);
        setSelectedKbNames(allNames);
        patchSnapshot({ selectedKbNames: allNames });
      } else {
        setSelectedKbNames((prev) => {
          const next = prev.filter((name) => validNames.has(name));
          patchSnapshot({ selectedKbNames: next });
          return next;
        });
      }
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setKbError(getApiErrorMessage(err, '加载知识库列表失败，仍可使用企业基础档案进行填充'));
    } finally {
      if (mountedRef.current) {
        setKbLoading(false);
      }
    }
  }, [patchSnapshot]);

  useEffect(() => {
    void loadKnowledgeBases();
  }, [loadKnowledgeBases]);

  const dirtyUpdates = useMemo(
    () => (result ? computeTemplateFillDirtyUpdates(result.fields, editedValues) : {}),
    [result, editedValues],
  );
  const dirtyCount = Object.keys(dirtyUpdates).length;
  const hasUnsavedEdits = dirtyCount > 0;

  const acceptDocxFile = async (selected: File | null | undefined) => {
    if (!selected) return;
    if (!selected.name.toLowerCase().endsWith('.docx')) {
      setError('仅支持 .docx 格式的 Word 模板；若是 .doc 或 .wps 文件，请先另存为 .docx 后再上传');
      return;
    }
    if (hasUnsavedEdits) {
      const ok = await confirmDialog({
        title: '替换 Word 模板？',
        description: `当前结果中还有 ${dirtyCount} 处本地修改尚未应用到文档。更换文件后若重新解析，未保存修改将被覆盖。`,
        confirmText: '确认替换文件',
        tone: 'danger',
      });
      if (!ok || !mountedRef.current) return;
    }
    analyzeSeqRef.current += 1;
    cachedTemplateFile = selected;
    setFile(selected);
    setError('');
  };

  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const selected = e.target.files?.[0];
    e.target.value = '';
    void acceptDocxFile(selected);
  };

  const handleToggleKb = (kbName: string, checked: boolean) => {
    kbSelectionTouchedRef.current = true;
    setSelectedKbNames((prev) => {
      const exists = prev.includes(kbName);
      const next = checked
        ? exists
          ? prev
          : [...prev, kbName]
        : prev.filter((n) => n !== kbName);
      patchSnapshot({ selectedKbNames: next, kbSelectionTouched: true });
      return next;
    });
  };

  const handleSelectAllKbs = () => {
    kbSelectionTouchedRef.current = true;
    const allNames = knowledgeBases.map((kb) => kb.name);
    setSelectedKbNames(allNames);
    patchSnapshot({ selectedKbNames: allNames, kbSelectionTouched: true });
  };

  const handleClearAllKbs = () => {
    kbSelectionTouchedRef.current = true;
    setSelectedKbNames([]);
    patchSnapshot({ selectedKbNames: [], kbSelectionTouched: true });
  };

  const syncVersionStateFromResponse = useCallback((data: TemplateFillIterativeResponse) => {
    const nextState = extractIterativeVersionState(data);
    setVersions(nextState.versions);
    setCurrentVersionId(nextState.currentVersionId);
    setCurrentVersionNo(nextState.currentVersionNo);
    return nextState;
  }, []);

  const flashRecentlyRefilledFields = useCallback((fieldIds: string[]) => {
    if (fieldIds.length === 0) return;
    setRecentlyRefilledIds(fieldIds);
    if (refilledHighlightTimerRef.current !== null) {
      window.clearTimeout(refilledHighlightTimerRef.current);
    }
    refilledHighlightTimerRef.current = window.setTimeout(() => {
      if (mountedRef.current) {
        setRecentlyRefilledIds([]);
      }
    }, 2600);
  }, []);

  const loadSessionVersions = useCallback(
    async (sessionId: string) => {
      setHistoryLoading(true);
      setHistoryError('');
      try {
        const res = await api.get<TemplateFillVersionsResponse>(
          `/template-filler/sessions/${encodeURIComponent(sessionId)}/versions`,
          { timeout: 30000 },
        );
        if (!mountedRef.current) return;
        const payload = res.data;
        const list = Array.isArray(payload?.versions) ? payload.versions : [];
        const meta = getCurrentVersionMeta(
          list,
          payload?.current_version_id,
          payload?.current_version_no,
        );
        setVersions(list);
        setCurrentVersionId(meta.versionId);
        setCurrentVersionNo(meta.versionNo);
        patchSnapshot({
          versions: list,
          currentVersionId: meta.versionId,
          currentVersionNo: meta.versionNo,
        });
      } catch (err: unknown) {
        if (!mountedRef.current) return;
        setHistoryError(getApiErrorMessage(err, '加载编辑历史失败，请稍后重试'));
      } finally {
        if (mountedRef.current) {
          setHistoryLoading(false);
        }
      }
    },
    [patchSnapshot],
  );

  const handleAnalyzeAndFill = async () => {
    if (!file) {
      setError('请先上传需要填充的 .docx Word 模板文件');
      return;
    }
    if (hasUnsavedEdits) {
      const ok = await confirmDialog({
        title: '重新解析并覆盖未同步修改？',
        description: `当前有 ${dirtyCount} 处本地修改尚未应用，重新解析模板将丢弃这些修改。`,
        confirmText: '放弃修改并重新填充',
        tone: 'danger',
      });
      if (!ok || !mountedRef.current) return;
    }
    const seq = ++analyzeSeqRef.current;
    setAnalyzing(true);
    setError('');
    try {
      const res = await templateFillerApi.analyzeAndFill(file, {
        ...(knowledgeBases.length > 0 ? { kbNames: selectedKbNames } : {}),
        ...(extraInstruction.trim() ? { extraInstruction: extraInstruction.trim() } : {}),
      });
      if (!mountedRef.current || analyzeSeqRef.current !== seq) return;
      const data = res.data as TemplateFillIterativeResponse;
      const verState = syncVersionStateFromResponse(data);
      setResult(data);
      setEditedValues({});
      setSelectedFieldIds([]);
      setBatchInstruction('');
      setInlineOptimizeFieldId('');
      setInlineInstruction('');
      setRecentlyRefilledIds([]);
      setStatusFilter('all');
      setSearchQuery('');
      setUnfilledLocatorOpen(true);
      patchSnapshot({
        result: data,
        editedValues: {},
        versions: verState.versions,
        currentVersionId: verState.currentVersionId,
        currentVersionNo: verState.currentVersionNo,
        statusFilter: 'all',
        searchQuery: '',
      });
      toast.success(
        `模板填充完成：共识别 ${data.summary.total_fields} 项，已自动补充 ${data.summary.filled_count} 项`,
      );
    } catch (err: unknown) {
      if (!mountedRef.current || analyzeSeqRef.current !== seq) return;
      const msg = getApiErrorMessage(err, '解析并填充 Word 模板失败，请稍后重试');
      setError(msg);
      toast.error(msg);
    } finally {
      if (mountedRef.current && analyzeSeqRef.current === seq) {
        setAnalyzing(false);
      }
    }
  };

  const filteredFields = useMemo(
    () =>
      result
        ? filterTemplateFillFields(result.fields, statusFilter, searchQuery, editedValues)
        : [],
    [result, statusFilter, searchQuery, editedValues],
  );

  const unfilledFields = useMemo(
    () => (result ? result.fields.filter((f) => f.status === 'unfilled') : []),
    [result],
  );

  const handleJumpToUnfilledField = useCallback(
    (fieldId: string) => {
      if (statusFilter === 'filled') {
        setStatusFilter('unfilled');
        patchSnapshot({ statusFilter: 'unfilled' });
      }
      if (searchQuery.trim() && !filteredFields.some((f) => f.field_id === fieldId)) {
        setSearchQuery('');
        patchSnapshot({ searchQuery: '' });
      }
      setPendingFocusTarget((prev) => ({ fieldId, seq: (prev?.seq ?? 0) + 1 }));
    },
    [filteredFields, patchSnapshot, searchQuery, statusFilter],
  );

  useEffect(() => {
    if (!pendingFocusTarget) return;
    const { fieldId } = pendingFocusTarget;
    const targetEl = document.getElementById(`tf-field-${fieldId}`);
    if (!targetEl) return;
    setPendingFocusTarget(null);
    targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    if (targetEl instanceof HTMLInputElement || targetEl instanceof HTMLTextAreaElement) {
      targetEl.focus({ preventScroll: true });
    } else {
      targetEl.focus();
    }
    setHighlightedFieldId(fieldId);
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = window.setTimeout(() => {
      if (mountedRef.current) {
        setHighlightedFieldId('');
      }
    }, 1800);
  }, [pendingFocusTarget, filteredFields]);

  const handleFieldValueChange = (fieldId: string, nextValue: string, baseValue: string) => {
    setEditedValues((prev) => {
      const next = { ...prev };
      if (nextValue === baseValue) {
        delete next[fieldId];
      } else {
        next[fieldId] = nextValue;
      }
      patchSnapshot({ editedValues: next });
      return next;
    });
  };

  const handleResetFieldEdit = (fieldId: string) => {
    setEditedValues((prev) => {
      if (!(fieldId in prev)) return prev;
      const next = { ...prev };
      delete next[fieldId];
      patchSnapshot({ editedValues: next });
      return next;
    });
  };

  const handleResetAllEdits = async () => {
    if (!hasUnsavedEdits) return;
    const ok = await confirmDialog({
      title: '还原全部未同步修改？',
      description: `将撤销当前尚未应用的 ${dirtyCount} 处本地编辑，恢复为上次已填充结果。`,
      confirmText: '确认还原',
      tone: 'danger',
    });
    if (!ok || !mountedRef.current) return;
    setEditedValues({});
    patchSnapshot({ editedValues: {} });
  };

  const syncEditsToServer = async (): Promise<TemplateFillIterativeResponse | null> => {
    if (!result) return null;
    if (!hasUnsavedEdits) return result;
    setApplying(true);
    setError('');
    try {
      const res = await templateFillerApi.applyEdits(result.session_id, dirtyUpdates);
      if (!mountedRef.current) return null;
      const updated = res.data as TemplateFillIterativeResponse;
      const verState = syncVersionStateFromResponse(updated);
      setResult(updated);
      setEditedValues({});
      patchSnapshot({
        result: updated,
        editedValues: {},
        versions: verState.versions,
        currentVersionId: verState.currentVersionId,
        currentVersionNo: verState.currentVersionNo,
      });
      return updated;
    } catch (err: unknown) {
      if (!mountedRef.current) return null;
      const msg = getApiErrorMessage(err, '应用修改失败，请重试');
      setError(msg);
      toast.error(msg);
      return null;
    } finally {
      if (mountedRef.current) {
        setApplying(false);
      }
    }
  };

  const handleApplyEdits = async () => {
    const updated = await syncEditsToServer();
    if (updated) {
      const roundNo = updated.current_version_no ?? currentVersionNo;
      toast.success(
        `已应用修改并更新文档（第 ${roundNo} 轮 · 已补充 ${updated.summary.filled_count}/${updated.summary.total_fields} 项）`,
      );
    }
  };

  const handleToggleSelectField = (fieldId: string, checked: boolean) => {
    setSelectedFieldIds((prev) => toggleSelectedFieldId(prev, fieldId, checked));
  };

  const handleToggleInlineOptimize = (fieldId: string) => {
    if (inlineOptimizeFieldId === fieldId) {
      setInlineOptimizeFieldId('');
      setInlineInstruction('');
    } else {
      setInlineOptimizeFieldId(fieldId);
      setInlineInstruction('');
    }
  };

  const handleRefillFields = async (
    targetFieldIds: string[],
    instructionText: string,
    mode: 'single' | 'batch',
  ) => {
    if (!result || targetFieldIds.length === 0 || refillingMode !== 'none') return;
    const uniqueTargets = Array.from(new Set(targetFieldIds));
    const currentValues = buildCurrentValuesForRefill(result.fields, editedValues);

    setRefillingMode(mode);
    setRefillingFieldIds(uniqueTargets);
    setError('');
    try {
      const res = await api.post<TemplateFillIterativeResponse>(
        '/template-filler/refill-fields',
        {
          session_id: result.session_id,
          field_ids: uniqueTargets,
          instruction: instructionText.trim(),
          ...(knowledgeBases.length > 0 ? { kb_names: selectedKbNames } : {}),
          ...(Object.keys(currentValues).length > 0 ? { current_values: currentValues } : {}),
        },
        { timeout: 180000 },
      );
      if (!mountedRef.current) return;
      const updated = res.data;
      const verState = syncVersionStateFromResponse(updated);
      const refilledIds = Array.isArray(updated.refilled_field_ids)
        ? updated.refilled_field_ids
        : [];
      const lockedCount =
        typeof updated.locked_field_count === 'number'
          ? updated.locked_field_count
          : Math.max(0, updated.fields.length - uniqueTargets.length);

      setResult(updated);
      setEditedValues((prev) => {
        const reconciled = reconcileEditedValuesAfterRefill(
          prev,
          updated.fields,
          refilledIds.length > 0 ? refilledIds : uniqueTargets,
        );
        patchSnapshot({
          result: updated,
          editedValues: reconciled,
          versions: verState.versions,
          currentVersionId: verState.currentVersionId,
          currentVersionNo: verState.currentVersionNo,
        });
        return reconciled;
      });
      setSelectedFieldIds((prev) =>
        mode === 'batch' ? [] : pruneSelectedFieldIds(prev, updated.fields),
      );
      if (mode === 'batch') {
        setBatchInstruction('');
      } else {
        setInlineOptimizeFieldId('');
        setInlineInstruction('');
      }
      if (refilledIds.length > 0) {
        flashRecentlyRefilledFields(refilledIds);
        toast.success(
          `AI 已定向优化 ${refilledIds.length} 项，其余 ${lockedCount} 项已锁定不变（已保存为第 ${verState.currentVersionNo} 轮）`,
        );
      } else {
        toast.info(
          `所选 ${uniqueTargets.length} 项在当前知识库与档案中暂无新增可优化依据，已保持原状且其余 ${lockedCount} 项锁定不变`,
        );
      }
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      const msg = getApiErrorMessage(err, 'AI 定向优化重填失败，请稍后重试');
      setError(msg);
      toast.error(msg);
    } finally {
      if (mountedRef.current) {
        setRefillingMode('none');
        setRefillingFieldIds([]);
      }
    }
  };

  const handleOpenHistoryDrawer = () => {
    if (!result) return;
    setHistoryOpen(true);
    void loadSessionVersions(result.session_id);
  };

  const handleRestoreVersion = async (ver: TemplateFillVersion) => {
    if (!result || restoringVersionId) return;
    const ok = await confirmDialog({
      title: `回退到第 ${ver.version_no} 轮？`,
      description: hasUnsavedEdits
        ? `系统会先将当前 ${dirtyCount} 处未保存修改自动存入历史版本保护，再将全部字段与 Word 文档恢复为第 ${ver.version_no} 轮（${ver.note || '历史快照'}）。`
        : `将把全部字段与可下载 Word 文档恢复为第 ${ver.version_no} 轮（${ver.note || '历史快照'}），当前轮记录仍会保留在编辑历史中可随时切回。`,
      confirmText: `确认回退至第 ${ver.version_no} 轮`,
    });
    if (!ok || !mountedRef.current) return;

    const currentValues = buildCurrentValuesForRefill(result.fields, editedValues);
    setRestoringVersionId(ver.version_id);
    setHistoryError('');
    setError('');
    try {
      const res = await api.post<TemplateFillIterativeResponse>(
        `/template-filler/sessions/${encodeURIComponent(result.session_id)}/versions/${encodeURIComponent(ver.version_id)}/restore`,
        Object.keys(currentValues).length > 0 ? { current_values: currentValues } : {},
        { timeout: 120000 },
      );
      if (!mountedRef.current) return;
      const restored = res.data;
      const verState = syncVersionStateFromResponse(restored);
      setResult(restored);
      setEditedValues({});
      setInlineOptimizeFieldId('');
      setInlineInstruction('');
      setSelectedFieldIds((prev) => pruneSelectedFieldIds(prev, restored.fields));
      patchSnapshot({
        result: restored,
        editedValues: {},
        versions: verState.versions,
        currentVersionId: verState.currentVersionId,
        currentVersionNo: verState.currentVersionNo,
      });
      toast.success(`已回退至第 ${verState.currentVersionNo} 轮，Word 文档已同步重生成可直接下载`);
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      const msg = getApiErrorMessage(err, '回退历史版本失败，请稍后重试');
      setHistoryError(msg);
      toast.error(msg);
    } finally {
      if (mountedRef.current) {
        setRestoringVersionId('');
      }
    }
  };

  const handleDownloadFilledDoc = async () => {
    if (!result || downloading || applying || refillingMode !== 'none' || Boolean(restoringVersionId)) {
      return;
    }
    let latestResult: TemplateFillResponse | null = result;
    if (hasUnsavedEdits) {
      latestResult = await syncEditsToServer();
      if (!latestResult) return;
    }
    setDownloading(true);
    setError('');
    try {
      const res = await templateFillerApi.download(latestResult.session_id);
      const blob = new Blob([res.data as unknown as BlobPart], {
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      });
      triggerDocxBlobDownload(blob, latestResult.output_filename);
      toast.success(`已开始下载《${latestResult.output_filename}》`);
    } catch (err: unknown) {
      const msg = await getBlobApiErrorMessage(err, '下载填充后的 Word 文档失败，会话可能已过期，请重新填充');
      if (mountedRef.current) {
        setError(msg);
        toast.error(msg);
      }
    } finally {
      if (mountedRef.current) {
        setDownloading(false);
      }
    }
  };

  const fillRate = useMemo(() => {
    if (!result || result.summary.total_fields <= 0) return 0;
    return Math.round((result.summary.filled_count / result.summary.total_fields) * 100);
  }, [result]);

  const sortedVersions = useMemo(() => sortVersionsNewestFirst(versions), [versions]);
  const selectedFieldSet = useMemo(() => new Set(selectedFieldIds), [selectedFieldIds]);
  const refillingFieldSet = useMemo(() => new Set(refillingFieldIds), [refillingFieldIds]);
  const recentlyRefilledSet = useMemo(() => new Set(recentlyRefilledIds), [recentlyRefilledIds]);
  const allFilteredSelected = useMemo(
    () =>
      filteredFields.length > 0 &&
      filteredFields.every((field) => selectedFieldSet.has(field.field_id)),
    [filteredFields, selectedFieldSet],
  );
  const lockedOtherCount = useMemo(
    () => (result ? Math.max(0, result.fields.length - selectedFieldIds.length) : 0),
    [result, selectedFieldIds.length],
  );

  const isLeftCollapsed = leftPanelCollapsed && Boolean(result);
  const busy =
    analyzing ||
    applying ||
    downloading ||
    refillingMode !== 'none' ||
    Boolean(restoringVersionId);

  return (
    <PageContainer>
      <PageHeader
        title="需求书填充"
        description="上传需求书、标准响应附件或资格审查表等 Word 模板，自动从企业档案与知识库提取真实数据对位填空，保留原表格与排版不变"
        actions={
          <>
            <PageHelpGuide moduleKey="template-filler" />
            <Button
              variant="secondary"
              type="button"
              onClick={() => navigate('/knowledge?tab=profile')}
            >
              <Building2 />
              <span>维护企业档案</span>
              <ArrowRight />
            </Button>
          </>
        }
      />

      <div
        className={cn(
          'grid grid-cols-1 items-start gap-3.5 md:gap-5',
          !isLeftCollapsed && 'lg:grid-cols-[minmax(320px,390px)_minmax(0,1fr)]',
        )}
      >
        {/* 左侧：上传模板 + 知识库范围 + 补充说明 */}
        {!isLeftCollapsed && (
          <Card asChild className="min-w-0 gap-4 px-4 md:px-5">
            <section aria-label="上传 Word 模板与检索范围配置">
              <SectionHeader
                icon={<Upload />}
                title="模板上传与数据源"
                actions={
                  result && (
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      onClick={() => {
                        setLeftPanelCollapsed(true);
                        patchSnapshot({ leftPanelCollapsed: true });
                      }}
                      className="h-6 px-1.5 py-0 text-2xs"
                    >
                      收起
                    </Button>
                  )
                }
              />

              {/* 拖拽上传区 */}
              <div className="flex flex-col gap-2">
                <div
                  className={cn(
                    'flex flex-col items-center gap-1.5 rounded-lg px-4 py-6 text-center transition-all',
                    focusRing,
                    isDragging
                      ? 'border-[1.5px] border-dashed border-primary bg-primary-soft'
                      : file
                        ? 'border-[1.5px] border-success-border bg-success-soft/50'
                        : 'border-[1.5px] border-dashed border-input bg-muted/50',
                    analyzing ? 'cursor-not-allowed opacity-72' : 'cursor-pointer opacity-100',
                  )}
                  role="button"
                  tabIndex={analyzing ? -1 : 0}
                  aria-disabled={analyzing}
                  aria-label={
                    file
                      ? `替换 Word 模板文件（当前：${file.name}）`
                      : '点击或拖拽上传 .docx Word 模板文件'
                  }
                  onClick={() => {
                    if (!analyzing) fileInputRef.current?.click();
                  }}
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter' && e.key !== ' ') return;
                    e.preventDefault();
                    if (!analyzing) fileInputRef.current?.click();
                  }}
                  onDragOver={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    if (!analyzing) setIsDragging(true);
                  }}
                  onDragLeave={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setIsDragging(false);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setIsDragging(false);
                    if (!analyzing && e.dataTransfer.files?.[0]) {
                      void acceptDocxFile(e.dataTransfer.files[0]);
                    }
                  }}
                >
                  <Upload
                    className={cn(
                      'size-6',
                      isDragging
                        ? 'text-primary'
                        : file
                          ? 'text-success'
                          : 'text-muted-foreground/70',
                    )}
                  />
                  <div className="text-sm font-semibold break-all text-foreground">
                    {file ? file.name : '点击或拖入 .docx Word 模板'}
                  </div>
                  <div
                    className={cn(
                      'text-xs leading-normal',
                      file ? 'text-success-strong' : 'text-muted-foreground',
                    )}
                  >
                    {file
                      ? `${(file.size / 1024).toFixed(1)} KB（点击或拖入可替换）`
                      : '支持需求书、标准响应附件、资格审查表等 .docx 模板'}
                  </div>
                </div>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".docx"
                  disabled={analyzing}
                  onChange={handleFileInputChange}
                  className="hidden"
                />
                <p className="text-2xs leading-relaxed text-muted-foreground">
                  智能遵循“有啥补充啥”原则：仅依据企业档案与所选知识库的真实数据对位填空，未查到依据的项保持留空不编造，100% 保留原表格边框、合并单元格与版式。
                </p>
              </div>

              {/* 数据源配置：企业档案（自动）+ 知识库多选 */}
              <div className="flex flex-col gap-2.5 rounded-lg border bg-muted/40 p-3">
                <div className="flex items-start gap-2 rounded-md border border-primary-border/60 bg-primary-soft/50 px-2.5 py-2 text-xs">
                  <ShieldCheck className="mt-0.5 size-4 shrink-0 text-primary" />
                  <div className="min-w-0 leading-relaxed">
                    <div className="font-semibold text-foreground">自动联动企业基础档案</div>
                    <div className="text-2xs text-muted-foreground">
                      统一社会信用代码、法人/授权代表、银行账号等优先本地确定性匹配，敏感信息绝不外发大模型。
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                    <Database className="size-3.5 text-primary" />
                    <span>关联知识库范围</span>
                    {knowledgeBases.length > 0 && (
                      <Badge variant="neutral" size="sm" className="tabular-nums">
                        已选 {selectedKbNames.length}/{knowledgeBases.length}
                      </Badge>
                    )}
                  </span>
                  <div className="flex items-center gap-1">
                    {knowledgeBases.length > 0 && (
                      <>
                        <Button
                          variant="ghost"
                          size="sm"
                          type="button"
                          disabled={analyzing || selectedKbNames.length === knowledgeBases.length}
                          onClick={handleSelectAllKbs}
                          className="h-6 px-1.5 py-0 text-2xs"
                        >
                          全选
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          type="button"
                          disabled={analyzing || selectedKbNames.length === 0}
                          onClick={handleClearAllKbs}
                          className="h-6 px-1.5 py-0 text-2xs"
                        >
                          清空
                        </Button>
                      </>
                    )}
                    <Tooltip content="刷新知识库列表">
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        type="button"
                        aria-label="刷新知识库列表"
                        disabled={kbLoading || analyzing}
                        onClick={() => void loadKnowledgeBases()}
                        className="size-6"
                      >
                        <RefreshCw className={cn(kbLoading && 'animate-spin')} />
                      </Button>
                    </Tooltip>
                  </div>
                </div>

                {kbError && (
                  <Alert variant="warning" role="alert" className="px-2.5 py-2">
                    <AlertTriangle />
                    <AlertDescription className="text-2xs">{kbError}</AlertDescription>
                  </Alert>
                )}

                {kbLoading && knowledgeBases.length === 0 ? (
                  <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
                    <Spinner aria-hidden="true" className="size-3.5" />
                    <span>正在加载知识库列表...</span>
                  </div>
                ) : knowledgeBases.length === 0 ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-dashed bg-card px-3 py-2.5 text-xs text-muted-foreground">
                    <span>暂无参考文档知识库，当前将仅使用企业档案填充。</span>
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      onClick={() => navigate('/knowledge?tab=kb')}
                      className="h-6 px-1.5 py-0 text-2xs text-primary hover:not-disabled:text-primary"
                    >
                      <span>去上传资料</span>
                      <ArrowRight />
                    </Button>
                  </div>
                ) : (
                  <div className="flex max-h-44 flex-col gap-1.5 overflow-y-auto pr-0.5">
                    {knowledgeBases.map((kb) => {
                      const checked = selectedKbNames.includes(kb.name);
                      const checkboxId = `tf-kb-${kb.id}`;
                      return (
                        <Label
                          key={kb.id}
                          htmlFor={checkboxId}
                          className={cn(
                            'flex cursor-pointer items-center justify-between gap-2 rounded-md border px-2.5 py-2 text-xs transition-colors',
                            checked
                              ? 'border-primary-border bg-card text-foreground'
                              : 'border-border bg-muted/30 text-muted-foreground hover:bg-card/70',
                          )}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <Checkbox
                              id={checkboxId}
                              checked={checked}
                              disabled={analyzing}
                              onCheckedChange={(val) => handleToggleKb(kb.name, val === true)}
                            />
                            <span className="truncate font-medium">{kb.name}</span>
                          </span>
                          <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                            {kb.doc_count} 份文档
                          </span>
                        </Label>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* 可选补充说明 */}
              <Field>
                <FieldLabel htmlFor="template-filler-extra-instruction">
                  补充填充说明（可选）
                </FieldLabel>
                <Textarea
                  id="template-filler-extra-instruction"
                  rows={3}
                  disabled={analyzing}
                  value={extraInstruction}
                  onChange={(e) => {
                    setExtraInstruction(e.target.value);
                    patchSnapshot({ extraInstruction: e.target.value });
                  }}
                  placeholder="例如：本次项目名称为「XX信息化升级项目」、质保期填写 3 年、优先匹配 2024 年以后的同类项目业绩..."
                />
              </Field>

              <Button
                variant="primary"
                size="lg"
                type="button"
                disabled={analyzing || !file}
                onClick={() => void handleAnalyzeAndFill()}
                className="w-full"
              >
                {analyzing ? <Spinner aria-hidden="true" /> : <Sparkles />}
                <span>{analyzing ? '正在解析模板并智能填充...' : '开始解析并智能填充'}</span>
              </Button>
            </section>
          </Card>
        )}

        {/* 右侧：填充汇总、字段审核与在线补填、下载交付 */}
        <Card asChild className="min-h-70 min-w-0 max-w-full gap-4 px-4 md:min-h-110 md:px-5">
          <section aria-label="填充结果与字段微调">
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                {isLeftCollapsed && (
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    onClick={() => {
                      setLeftPanelCollapsed(false);
                      patchSnapshot({ leftPanelCollapsed: false });
                    }}
                  >
                    <Upload />
                    <span>展开上传与配置</span>
                  </Button>
                )}
                <h3 className="m-0 inline-flex items-center gap-2 text-base leading-snug font-semibold text-foreground">
                  <FileCheck2 className="size-4 text-primary" />
                  <span>模板填充结果与字段微调</span>
                </h3>
                {result && (
                  <Badge variant="neutral" className="max-w-60">
                    <span className="truncate" title={result.original_filename}>
                      {result.original_filename}
                    </span>
                  </Badge>
                )}
                {hasUnsavedEdits && (
                  <Badge variant="warning" className="tabular-nums">
                    {dirtyCount} 项修改未同步
                  </Badge>
                )}
              </div>

              {result && (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    disabled={analyzing}
                    onClick={handleOpenHistoryDrawer}
                    aria-label={`查看编辑历史（当前第 ${currentVersionNo} 轮）`}
                  >
                    <History />
                    <span className="tabular-nums">
                      编辑历史（第 {currentVersionNo} 轮）
                    </span>
                  </Button>
                  {hasUnsavedEdits && (
                    <Tooltip content="撤销尚未应用的本地修改">
                      <Button
                        variant="ghost"
                        size="sm"
                        type="button"
                        disabled={busy}
                        onClick={() => void handleResetAllEdits()}
                      >
                        <RotateCcw />
                        <span>还原修改</span>
                      </Button>
                    </Tooltip>
                  )}
                  <Button
                    variant={hasUnsavedEdits ? 'soft' : 'secondary'}
                    size="sm"
                    type="button"
                    disabled={busy || !hasUnsavedEdits}
                    onClick={() => void handleApplyEdits()}
                    className={cn(hasUnsavedEdits && 'border-primary-border')}
                  >
                    {applying ? <Spinner aria-hidden="true" /> : <Save />}
                    <span>
                      {applying
                        ? '正在更新文档...'
                        : hasUnsavedEdits
                          ? `应用修改并更新文档 (${dirtyCount})`
                          : '应用修改并更新文档'}
                    </span>
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    type="button"
                    disabled={busy}
                    onClick={() => void handleDownloadFilledDoc()}
                  >
                    {downloading ? <Spinner aria-hidden="true" /> : <Download />}
                    <span>
                      {downloading
                        ? '正在准备下载...'
                        : hasUnsavedEdits
                          ? '同步并下载 Word 文档'
                          : '下载填充后的 Word 文档'}
                    </span>
                  </Button>
                </div>
              )}
            </div>

            {error && (
              <Alert variant="danger" role="alert">
                <AlertTriangle />
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}

            {analyzing && (
              <div
                role="status"
                className="flex flex-col items-center justify-center gap-3 rounded-lg border border-primary-border bg-primary-soft/40 px-6 py-12 text-center"
              >
                <Spinner aria-hidden="true" className="size-6 text-primary" />
                <div className="text-sm font-semibold text-primary-strong">
                  正在深度解析模板表格与填空槽位，并检索企业档案与知识库数据...
                </div>
                <div className="max-w-110 text-xs leading-relaxed text-muted-foreground">
                  识别内嵌键值表、参数响应表及段落横线占位后，将严格按真实资料对位回填并保留原始排版样式。
                </div>
              </div>
            )}

            {!analyzing && !result && (
              <Empty className="flex-none px-6 py-14">
                <EmptyHeader>
                  <EmptyMedia>
                    <FileText className="size-9.5 text-muted-foreground/50" />
                  </EmptyMedia>
                  <EmptyTitle className="font-medium text-body">
                    上传 Word 模板即可开始智能填空
                  </EmptyTitle>
                  <EmptyDescription className="max-w-110">
                    在左侧选择或拖入招标方提供的需求书、资格审查表、响应附件等 .docx 模板，系统将自动检索企业档案与知识库中已有数据完成填充，并支持逐项核对补填后无损导出。
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            )}

            {!analyzing && result && (
              <div className="flex flex-col gap-4">
                {/* 存在未保存修改的高亮提示条 */}
                {hasUnsavedEdits && (
                  <Alert variant="warning" role="status">
                    <AlertTriangle />
                    <AlertTitle>
                      检测到 {dirtyCount} 处本地修改尚未写回 Word 文档
                    </AlertTitle>
                    <AlertDescription className="text-xs">
                      可点击「应用修改并更新文档」立即重生成文档，或直接点击「同步并下载 Word 文档」自动保存最新修改后下载。
                    </AlertDescription>
                    <AlertAction>
                      <Button
                        variant="primary"
                        size="sm"
                        type="button"
                        disabled={busy}
                        onClick={() => void handleApplyEdits()}
                      >
                        <Save />
                        <span>立即应用</span>
                      </Button>
                    </AlertAction>
                  </Alert>
                )}

                {/* 3 项汇总统计 KPI */}
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <KpiCard
                    label="识别待填项"
                    value={result.summary.total_fields}
                    unit="项"
                    meta={`输出文件：${result.output_filename}`}
                    tone="primary"
                    onClick={() => {
                      setStatusFilter('all');
                      patchSnapshot({ statusFilter: 'all' });
                    }}
                    className={cn(statusFilter === 'all' && 'border-primary bg-primary-soft/40')}
                  />
                  <KpiCard
                    label="已自动补充"
                    value={result.summary.filled_count}
                    unit="项"
                    meta={`自动填充率 ${fillRate}%`}
                    tone="success"
                    valueTone="success"
                    onClick={() => {
                      setStatusFilter('filled');
                      patchSnapshot({ statusFilter: 'filled' });
                    }}
                    className={cn(statusFilter === 'filled' && 'border-success bg-success-soft/40')}
                  />
                  <KpiCard
                    label="待人工补充"
                    value={result.summary.unfilled_count}
                    unit="项"
                    meta={
                      result.summary.unfilled_count > 0
                        ? '资料库暂无依据，已保留空白防编造'
                        : '全部待填项均已补充完成'
                    }
                    tone={result.summary.unfilled_count > 0 ? 'warning' : 'neutral'}
                    valueTone={result.summary.unfilled_count > 0 ? 'warning' : undefined}
                    onClick={() => {
                      setStatusFilter('unfilled');
                      patchSnapshot({ statusFilter: 'unfilled' });
                    }}
                    className={cn(
                      statusFilter === 'unfilled' &&
                        (result.summary.unfilled_count > 0
                          ? 'border-warning bg-warning-soft/40'
                          : 'border-input bg-muted/50'),
                    )}
                  />
                </div>

                {/* 知识库未命中 · 待人工补充项定位汇总（可折叠，默认展开） */}
                {result.summary.unfilled_count > 0 && unfilledFields.length > 0 && (
                  <Collapsible
                    open={unfilledLocatorOpen}
                    onOpenChange={setUnfilledLocatorOpen}
                  >
                    <div
                      role="status"
                      aria-label="待人工补充位置清单"
                      className="flex flex-col gap-2.5 rounded-lg border border-warning-border bg-warning-soft/30 px-3.5 py-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                          <MapPin className="size-4 shrink-0 text-warning" />
                          <span className="text-sm font-semibold text-foreground">
                            待人工补充位置清单（共 {unfilledFields.length} 项知识库未命中）
                          </span>
                        </div>
                        <div className="flex shrink-0 flex-nowrap items-center gap-1.5">
                          <Button
                            variant="ghost"
                            size="sm"
                            type="button"
                            onClick={() => navigate('/knowledge?tab=kb')}
                            className="h-6 px-2 py-0 text-2xs text-primary hover:not-disabled:text-primary"
                          >
                            <Database />
                            <span>去知识库补充</span>
                            <ArrowRight />
                          </Button>
                          <CollapsibleTrigger asChild>
                            <Button
                              variant="ghost"
                              size="sm"
                              type="button"
                              className="h-6 px-2 py-0 text-2xs text-warning-strong hover:not-disabled:text-warning-strong [&[data-state=open]>svg]:rotate-180"
                            >
                              <ChevronDown className="transition-transform duration-200" />
                              <span>{unfilledLocatorOpen ? '收起' : '展开'}</span>
                            </Button>
                          </CollapsibleTrigger>
                        </div>
                      </div>
                      <p className="m-0 text-xs leading-relaxed text-muted-foreground">
                        以下槽位在企业档案与已选知识库中暂无匹配数据，已留空不编造；点击任意项即可自动定位到下方卡片并聚焦输入框人工补填。
                      </p>
                      <CollapsibleContent>
                        <div className="flex max-h-52 flex-wrap gap-1.5 overflow-y-auto pr-0.5">
                          {unfilledFields.map((field, idx) => {
                            const locallyFilled = Boolean((editedValues[field.field_id] ?? '').trim());
                            return (
                              <Button
                                key={field.field_id}
                                variant="chip"
                                size="sm"
                                type="button"
                                onClick={() => handleJumpToUnfilledField(field.field_id)}
                                className={cn(
                                  'h-auto min-h-7.5 max-w-full flex-wrap justify-start gap-1.5 px-2.5 py-1 text-left font-normal whitespace-normal',
                                  locallyFilled
                                    ? 'border-primary-border bg-primary-soft/40 text-primary-strong hover:not-disabled:border-primary'
                                    : 'border-warning-border bg-card text-body hover:not-disabled:border-warning hover:not-disabled:bg-warning-soft/50',
                                )}
                              >
                                <span
                                  className={cn(
                                    'text-2xs font-semibold tabular-nums',
                                    locallyFilled ? 'text-primary' : 'text-warning-strong',
                                  )}
                                >
                                  {String(idx + 1).padStart(2, '0')}
                                </span>
                                <span className="font-medium text-foreground">
                                  {field.label || field.field_id}
                                </span>
                                <span className="text-2xs text-muted-foreground">
                                  · {field.location}
                                </span>
                                {locallyFilled && <CheckCircle2 className="text-primary" />}
                              </Button>
                            );
                          })}
                        </div>
                      </CollapsibleContent>
                    </div>
                  </Collapsible>
                )}

                {/* 状态筛选分段控件 + 关键词搜索 */}
                <div className="flex flex-wrap items-center justify-between gap-2.5">
                  <ToggleGroup
                    type="single"
                    variant="segmented"
                    size="sm"
                    rovingFocus={false}
                    aria-label="按填充状态筛选"
                    value={statusFilter}
                    onValueChange={(next) => {
                      if (next) {
                        const val = next as TemplateFillStatusFilter;
                        setStatusFilter(val);
                        patchSnapshot({ statusFilter: val });
                      }
                    }}
                  >
                    <ToggleGroupItem value="all">
                      <span>全部</span>
                      <TabsCount>{result.summary.total_fields}</TabsCount>
                    </ToggleGroupItem>
                    <ToggleGroupItem value="filled">
                      <span>已补充</span>
                      <TabsCount>{result.summary.filled_count}</TabsCount>
                    </ToggleGroupItem>
                    <ToggleGroupItem value="unfilled">
                      <span>待补充</span>
                      <TabsCount>{result.summary.unfilled_count}</TabsCount>
                    </ToggleGroupItem>
                  </ToggleGroup>

                  <div className="w-full sm:w-68">
                    <InputGroup size="sm">
                      <InputGroupAddon align="inline-start">
                        <Search />
                      </InputGroupAddon>
                      <InputGroupInput
                        type="text"
                        aria-label="搜索待填字段"
                        placeholder="搜索字段名、位置、来源或值..."
                        value={searchQuery}
                        onChange={(e) => {
                          setSearchQuery(e.target.value);
                          patchSnapshot({ searchQuery: e.target.value });
                        }}
                      />
                      {searchQuery && (
                        <InputGroupAddon align="inline-end">
                          <InputGroupButton
                            size="icon-xs"
                            aria-label="清空搜索词"
                            onClick={() => {
                              setSearchQuery('');
                              patchSnapshot({ searchQuery: '' });
                            }}
                          >
                            <X />
                          </InputGroupButton>
                        </InputGroupAddon>
                      )}
                    </InputGroup>
                  </div>
                </div>

                {/* 批量勾选控制条 + AI 定向重填所选字段（锁定其余项） */}
                {result.fields.length > 0 && (
                  <div className="flex flex-col gap-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/35 px-3 py-2 text-xs">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button
                          variant="ghost"
                          size="sm"
                          type="button"
                          disabled={busy || filteredFields.length === 0}
                          onClick={() =>
                            setSelectedFieldIds((prev) =>
                              selectVisibleFieldIds(
                                prev,
                                filteredFields,
                                allFilteredSelected ? 'remove' : 'add',
                              ),
                            )
                          }
                          className="h-6 px-2 py-0 text-2xs"
                        >
                          {allFilteredSelected
                            ? `取消当前勾选 (${filteredFields.length})`
                            : `全选当前筛选 (${filteredFields.length})`}
                        </Button>
                        {unfilledFields.length > 0 && (
                          <Button
                            variant="ghost"
                            size="sm"
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              setSelectedFieldIds((prev) =>
                                selectVisibleFieldIds(prev, unfilledFields, 'replace'),
                              )
                            }
                            className="h-6 px-2 py-0 text-2xs text-warning-strong hover:not-disabled:text-warning-strong"
                          >
                            仅勾选待补充 ({unfilledFields.length})
                          </Button>
                        )}
                        {selectedFieldIds.length > 0 && (
                          <Button
                            variant="ghost"
                            size="sm"
                            type="button"
                            disabled={busy}
                            onClick={() => setSelectedFieldIds([])}
                            className="h-6 px-2 py-0 text-2xs text-muted-foreground"
                          >
                            清空已选
                          </Button>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
                        {selectedFieldIds.length > 0 ? (
                          <Badge variant="violet" size="sm" className="tabular-nums">
                            <Lock />
                            <span>
                              已选 {selectedFieldIds.length} 项待优化 · 其余 {lockedOtherCount} 项锁定不变
                            </span>
                          </Badge>
                        ) : (
                          <span>
                            勾选多个字段可批量执行 AI 定向重填，或点卡片右侧「AI 单项优化」逐项微调
                          </span>
                        )}
                      </div>
                    </div>

                    {selectedFieldIds.length > 0 && (
                      <div
                        role="region"
                        aria-label="批量 AI 定向重填所选字段"
                        className="flex flex-col gap-2.5 rounded-lg border border-primary-border bg-primary-soft/35 p-3"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs font-semibold text-foreground">
                            <Wand2 className="size-3.5 text-primary" />
                            <span>AI 定向重填所选字段（锁定其余项）</span>
                            <Badge variant="primary" size="sm" className="tabular-nums">
                              已选 {selectedFieldIds.length} 项
                            </Badge>
                            <Badge variant="neutral" size="sm" className="tabular-nums">
                              <Lock />
                              <span>锁定其余 {lockedOtherCount} 项</span>
                            </Badge>
                          </div>
                          {hasUnsavedEdits && (
                            <span className="text-2xs text-primary-strong">
                              执行前将自动同步并锁定当前 {dirtyCount} 处本地手改值
                            </span>
                          )}
                        </div>
                        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                          <Input
                            size="sm"
                            type="text"
                            aria-label="批量 AI 定向优化要求"
                            disabled={busy}
                            value={batchInstruction}
                            onChange={(e) => setBatchInstruction(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' && !busy) {
                                e.preventDefault();
                                void handleRefillFields(selectedFieldIds, batchInstruction, 'batch');
                              }
                            }}
                            placeholder="输入批量优化指令，例如：精简至80字以内、突出政企云安全资质、改为表格化要点表述..."
                            className="flex-1 bg-card"
                          />
                          <Button
                            variant="primary"
                            size="sm"
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              void handleRefillFields(selectedFieldIds, batchInstruction, 'batch')
                            }
                            className="shrink-0"
                          >
                            {refillingMode === 'batch' ? (
                              <Spinner aria-hidden="true" />
                            ) : (
                              <Sparkles />
                            )}
                            <span>
                              {refillingMode === 'batch'
                                ? '正在定向重填所选字段...'
                                : 'AI 定向重填所选字段（锁定其余项）'}
                            </span>
                          </Button>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-2xs text-muted-foreground">快捷要求：</span>
                          {REFILL_INSTRUCTION_PRESETS.map((preset) => (
                            <Button
                              key={preset}
                              variant="chip"
                              size="sm"
                              type="button"
                              disabled={busy}
                              onClick={() =>
                                setBatchInstruction((prev) =>
                                  prev.trim() ? `${prev.trim()}；${preset}` : preset,
                                )
                              }
                              className="h-6 px-2 py-0 text-2xs"
                            >
                              {preset}
                            </Button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* 字段明细编辑列表 */}
                {result.fields.length === 0 ? (
                  <Alert variant="info">
                    <CheckCircle2 />
                    <AlertDescription>
                      未在该模板中检测到空白待填槽位；若模板中的表单格已预先填有示例占位文字，可在 Word 中清空待填格或改为下划线/【待填】占位后重新上传。
                    </AlertDescription>
                  </Alert>
                ) : filteredFields.length === 0 ? (
                  <Empty className="border border-dashed bg-muted/30 py-10">
                    <EmptyHeader>
                      <EmptyTitle className="text-sm font-medium text-body">
                        当前筛选条件下无匹配字段
                      </EmptyTitle>
                      <EmptyDescription>
                        可切换状态标签或清空关键词查看全部 {result.fields.length} 个字段。
                      </EmptyDescription>
                    </EmptyHeader>
                  </Empty>
                ) : (
                  <div className="flex flex-col gap-2.5">
                    {filteredFields.map((field) => {
                      const baseValue = field.filled_value ?? '';
                      const isDirty =
                        field.field_id in editedValues &&
                        editedValues[field.field_id] !== baseValue;
                      const currentValue =
                        field.field_id in editedValues ? editedValues[field.field_id] : baseValue;
                      const sourceMeta = getSourceBadgeMeta(field.source);
                      const useMultiline = shouldUseMultilineFieldInput(field, currentValue);
                      const inputId = `tf-field-${field.field_id}`;
                      const selectId = `tf-select-${field.field_id}`;

                      const isHighlighted = highlightedFieldId === field.field_id;
                      const isSelected = selectedFieldSet.has(field.field_id);
                      const isInlineOpen = inlineOptimizeFieldId === field.field_id;
                      const isFieldRefilling = refillingFieldSet.has(field.field_id);
                      const isRecentlyRefilled = recentlyRefilledSet.has(field.field_id);

                      return (
                        <div
                          key={field.field_id}
                          className={cn(
                            'flex flex-col gap-2 rounded-lg border p-3 transition-colors',
                            isHighlighted
                              ? 'border-warning bg-warning-soft/45'
                              : isRecentlyRefilled
                                ? 'border-success bg-success-soft/30'
                                : isSelected || isInlineOpen
                                  ? 'border-primary bg-primary-soft/20'
                                  : isDirty
                                    ? 'border-primary-border bg-primary-soft/25'
                                    : field.status === 'unfilled'
                                      ? 'border-warning-border/70 bg-warning-soft/20'
                                      : 'border-border bg-card',
                          )}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                              <Checkbox
                                id={selectId}
                                checked={isSelected}
                                disabled={busy}
                                aria-label={`勾选字段用于批量优化：${field.label || field.field_id}`}
                                onCheckedChange={(val) =>
                                  handleToggleSelectField(field.field_id, val === true)
                                }
                              />
                              <Label
                                htmlFor={inputId}
                                className="text-sm font-semibold text-foreground"
                              >
                                {field.label || field.field_id}
                              </Label>
                              <Badge variant="neutral" size="sm">
                                {field.location}
                              </Badge>
                              <Badge variant="neutral" size="sm">
                                {getSectionTypeLabel(field.section_type)}
                              </Badge>
                            </div>
                            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                              <Badge variant={sourceMeta.variant} size="sm">
                                {sourceMeta.label}
                              </Badge>
                              {field.status === 'filled' ? (
                                <Badge variant="success" size="sm">
                                  <CheckCircle2 />
                                  <span>已补充</span>
                                </Badge>
                              ) : (
                                <Badge variant="warning" size="sm">
                                  <Clock />
                                  <span>待补充</span>
                                </Badge>
                              )}
                              <Button
                                variant={isInlineOpen ? 'soft' : 'ghost'}
                                size="sm"
                                type="button"
                                disabled={busy && !isFieldRefilling}
                                onClick={() => handleToggleInlineOptimize(field.field_id)}
                                className="h-6 px-2 py-0 text-2xs text-primary hover:not-disabled:text-primary"
                              >
                                {isFieldRefilling ? <Spinner aria-hidden="true" /> : <Wand2 />}
                                <span>{isFieldRefilling ? '优化中...' : 'AI 单项优化'}</span>
                              </Button>
                              {isDirty && (
                                <Tooltip content="恢复为上次已保存的值">
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    type="button"
                                    disabled={busy}
                                    onClick={() => handleResetFieldEdit(field.field_id)}
                                    className="h-5 px-1.5 py-0 text-2xs text-primary hover:not-disabled:text-primary"
                                  >
                                    <RotateCcw />
                                    <span>还原</span>
                                  </Button>
                                </Tooltip>
                              )}
                            </div>
                          </div>

                          {isInlineOpen && (
                            <div
                              role="region"
                              aria-label={`AI 单项优化：${field.label || field.field_id}`}
                              className="flex flex-col gap-2 rounded-md border border-primary-border/70 bg-primary-soft/25 p-2.5"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-1.5 text-2xs text-muted-foreground">
                                <span className="inline-flex items-center gap-1 font-medium text-foreground">
                                  <Lock className="size-3 text-primary" />
                                  <span>
                                    仅重填「{field.label || field.field_id}」，其余{' '}
                                    {Math.max(0, result.fields.length - 1)} 个字段 100% 锁定不动
                                  </span>
                                </span>
                                {hasUnsavedEdits && (
                                  <span className="text-primary-strong">
                                    将先同步锁定当前未保存修改
                                  </span>
                                )}
                              </div>
                              <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center">
                                <Input
                                  size="sm"
                                  type="text"
                                  aria-label={`输入「${field.label || field.field_id}」的 AI 优化要求`}
                                  disabled={busy}
                                  value={inlineInstruction}
                                  onChange={(e) => setInlineInstruction(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter' && !busy) {
                                      e.preventDefault();
                                      void handleRefillFields(
                                        [field.field_id],
                                        inlineInstruction,
                                        'single',
                                      );
                                    } else if (e.key === 'Escape' && !busy) {
                                      setInlineOptimizeFieldId('');
                                      setInlineInstruction('');
                                    }
                                  }}
                                  placeholder="输入修改要求，如：精简至80字以内 / 突出政企云安全资质 / 改为要点表述..."
                                  className="flex-1 bg-card"
                                />
                                <div className="flex shrink-0 items-center gap-1.5">
                                  <Button
                                    variant="primary"
                                    size="sm"
                                    type="button"
                                    disabled={busy}
                                    onClick={() =>
                                      void handleRefillFields(
                                        [field.field_id],
                                        inlineInstruction,
                                        'single',
                                      )
                                    }
                                  >
                                    {isFieldRefilling ? (
                                      <Spinner aria-hidden="true" />
                                    ) : (
                                      <Sparkles />
                                    )}
                                    <span>{isFieldRefilling ? '正在优化...' : '执行优化'}</span>
                                  </Button>
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    type="button"
                                    disabled={busy}
                                    onClick={() => {
                                      setInlineOptimizeFieldId('');
                                      setInlineInstruction('');
                                    }}
                                  >
                                    取消
                                  </Button>
                                </div>
                              </div>
                              <div className="flex flex-wrap items-center gap-1">
                                {REFILL_INSTRUCTION_PRESETS.slice(0, 3).map((preset) => (
                                  <Button
                                    key={preset}
                                    variant="chip"
                                    size="sm"
                                    type="button"
                                    disabled={busy}
                                    onClick={() => setInlineInstruction(preset)}
                                    className="h-5.5 px-2 py-0 text-2xs"
                                  >
                                    {preset}
                                  </Button>
                                ))}
                              </div>
                            </div>
                          )}

                          {useMultiline ? (
                            <Textarea
                              id={inputId}
                              rows={Math.min(5, Math.max(2, currentValue.split('\n').length + 1))}
                              disabled={busy}
                              value={currentValue}
                              onChange={(e) =>
                                handleFieldValueChange(field.field_id, e.target.value, baseValue)
                              }
                              placeholder={`请输入「${field.label}」的真实填充内容（留空将保持原模板不变）`}
                              className="bg-card"
                            />
                          ) : (
                            <Input
                              id={inputId}
                              size="sm"
                              type="text"
                              disabled={busy}
                              value={currentValue}
                              onChange={(e) =>
                                handleFieldValueChange(field.field_id, e.target.value, baseValue)
                              }
                              placeholder={`请输入「${field.label}」的真实填充内容（留空将保持原模板不变）`}
                              className="bg-card"
                            />
                          )}

                          {field.evidence && (
                            <div className="text-2xs leading-relaxed text-muted-foreground">
                              来源依据：{field.evidence}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </section>
        </Card>
      </div>

      {/* 会话多轮编辑历史与一键回退抽屉 */}
      <Sheet open={historyOpen} onOpenChange={setHistoryOpen}>
        <SheetContent
          side="right"
          size="sm"
          dismissible={!restoringVersionId}
          closeLabel="关闭编辑历史抽屉"
        >
          <SheetHeader>
            <SheetTitle className="inline-flex items-center gap-2">
              <History className="size-4 text-primary" />
              <span>编辑历史（当前第 {currentVersionNo} 轮）</span>
            </SheetTitle>
            <SheetDescription>
              自动记录初始填充、人工保存与 AI 定向优化快照（最多保留 20 轮），支持随时一键回退并重生成 Word 文档。
            </SheetDescription>
            {result && (
              <SheetHeaderActions>
                <Tooltip content="刷新历史记录">
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    type="button"
                    aria-label="刷新编辑历史"
                    disabled={historyLoading || Boolean(restoringVersionId)}
                    onClick={() => void loadSessionVersions(result.session_id)}
                  >
                    <RefreshCw className={cn(historyLoading && 'animate-spin')} />
                  </Button>
                </Tooltip>
              </SheetHeaderActions>
            )}
          </SheetHeader>
          <SheetBody className="flex flex-col gap-3">
            {historyError && (
              <Alert variant="danger" role="alert">
                <AlertTriangle />
                <AlertDescription>{historyError}</AlertDescription>
              </Alert>
            )}

            {hasUnsavedEdits && (
              <Alert variant="warning" role="status">
                <AlertTriangle />
                <AlertDescription className="text-xs">
                  当前有 {dirtyCount} 处未保存本地修改；执行回退前系统会自动将它们存为一轮保护快照，不会丢失。
                </AlertDescription>
              </Alert>
            )}

            {historyLoading && sortedVersions.length === 0 ? (
              <div className="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
                <Spinner aria-hidden="true" className="size-4" />
                <span>正在加载编辑历史...</span>
              </div>
            ) : sortedVersions.length === 0 ? (
              <Empty className="border border-dashed bg-muted/30 py-10">
                <EmptyHeader>
                  <EmptyTitle className="text-sm font-medium text-body">
                    暂无历史版本记录
                  </EmptyTitle>
                  <EmptyDescription>
                    完成模板填充、保存人工修改或执行 AI 定向优化后，将自动在此保留每一轮快照。
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <div className="flex flex-col gap-2.5">
                {sortedVersions.map((ver) => {
                  const isCurrent =
                    Boolean(currentVersionId) && ver.version_id === currentVersionId;
                  const sourceMeta = getVersionSourceMeta(ver.source);
                  const changedLabels = resolveVersionChangedLabels(ver, result?.fields ?? []);
                  const isRestoringThis = restoringVersionId === ver.version_id;
                  const filledCount =
                    typeof ver.filled_count === 'number'
                      ? ver.filled_count
                      : Object.values(ver.values_snapshot || {}).filter((v) =>
                          String(v || '').trim(),
                        ).length;
                  const totalCount =
                    typeof ver.total_fields === 'number' && ver.total_fields > 0
                      ? ver.total_fields
                      : result?.summary.total_fields ?? Object.keys(ver.values_snapshot || {}).length;

                  return (
                    <div
                      key={ver.version_id}
                      className={cn(
                        'flex flex-col gap-2 rounded-lg border p-3 transition-colors',
                        isCurrent
                          ? 'border-primary-border bg-primary-soft/25'
                          : 'border-border bg-card',
                      )}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant={isCurrent ? 'primary' : 'neutral'} size="sm" className="tabular-nums">
                            第 {ver.version_no} 轮
                          </Badge>
                          <Badge variant={sourceMeta.variant} size="sm">
                            {sourceMeta.label}
                          </Badge>
                          {isCurrent && (
                            <Badge variant="success" size="sm">
                              当前版本
                            </Badge>
                          )}
                        </div>
                        {ver.created_at && (
                          <span className="text-2xs text-muted-foreground tabular-nums">
                            {formatVersionTimestamp(ver.created_at)}
                          </span>
                        )}
                      </div>

                      {ver.note && (
                        <p className="m-0 text-xs leading-relaxed text-foreground">
                          {ver.note}
                        </p>
                      )}

                      {changedLabels.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1">
                          <span className="text-2xs text-muted-foreground">涉及字段：</span>
                          {changedLabels.slice(0, 6).map((lbl, idx) => (
                            <Badge key={`${ver.version_id}-${idx}`} variant="neutral" size="sm">
                              <span className="max-w-40 truncate" title={lbl}>
                                {lbl}
                              </span>
                            </Badge>
                          ))}
                          {changedLabels.length > 6 && (
                            <Badge variant="neutral" size="sm" className="tabular-nums">
                              +{changedLabels.length - 6} 项
                            </Badge>
                          )}
                        </div>
                      )}

                      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                        <span className="text-2xs text-muted-foreground tabular-nums">
                          已补充 {filledCount}/{totalCount} 项
                        </span>
                        {!isCurrent && (
                          <Button
                            variant="secondary"
                            size="sm"
                            type="button"
                            disabled={busy}
                            onClick={() => void handleRestoreVersion(ver)}
                            className="h-6.5 px-2.5 py-0 text-2xs"
                          >
                            {isRestoringThis ? <Spinner aria-hidden="true" /> : <RotateCcw />}
                            <span>{isRestoringThis ? '正在回退...' : '回退到此轮'}</span>
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </SheetBody>
        </SheetContent>
      </Sheet>
    </PageContainer>
  );
}
