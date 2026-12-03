import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FileImage,
  Upload,
  ShieldAlert,
  Lock,
  Copy,
  Check,
  Trash2,
  Edit3,
  ChevronRight,
  ChevronDown,
  ChevronUp,
  ZoomIn,
  X,
  Plus,
  Search,
  Building2,
  HelpCircle,
  RefreshCw,
} from 'lucide-react';
import {
  buildCertTag,
  companyApi,
  FALLBACK_STANDARD_ASSET_SLOTS,
  formatBytes,
  formatExpiryMeta,
  getApiErrorMessage,
  getSlotMaxPdfPages,
  hasCompanyPermission,
  isExpiryTrackedSlot,
  validateCustomSlotKey,
  validatePdfPageRangeInput,
  type AssetSlotMeta,
  type CompanyAsset,
  type CompanyAssetUpdate,
  type CompanyProfile,
} from '../../services/companyApi';
import { useAppStore } from '../../stores/appStore';
import { useResponsive } from '../../hooks/useResponsive';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { Badge } from '@/components/ui/badge';
import { Alert, AlertAction, AlertDescription } from '@/components/ui/alert';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Field, FieldDescription, FieldGroup, FieldLabel, FieldTitle } from '@/components/ui/field';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { TabsCount } from '@/components/ui/tabs';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import PaginationBar from '@/components/common/PaginationBar';
import SectionHeader from '@/components/common/SectionHeader';
import Tooltip from '@/components/common/Tooltip';
import { cn } from '@/lib/utils';

interface CompanyAssetsPanelProps {
  profiles: CompanyProfile[];
  selectedProfileId: string;
  slots: AssetSlotMeta[];
  initialSlotKey?: string;
  onSelectProfile: (profileId: string) => void;
  onProfilesChanged: (preferredId?: string) => Promise<void> | void;
  onSwitchToProfile?: () => void;
  onOpenAdvisor?: () => void;
}

type AssetFilterMode =
  | 'all'
  | 'uploaded'
  | 'valid'
  | 'missing'
  | 'unset'
  | 'expiring_soon'
  | 'expired'
  | 'sensitive';

const FILTER_OPTIONS: Array<{ id: AssetFilterMode; label: string }> = [
  { id: 'all', label: '全部证照' },
  { id: 'uploaded', label: '已上传' },
  { id: 'valid', label: '有效 / 长期' },
  { id: 'missing', label: '待补传' },
  { id: 'sensitive', label: '敏感身份原件' },
  { id: 'unset', label: '未填有效期' },
  { id: 'expiring_soon', label: '即将到期' },
  { id: 'expired', label: '已过期' },
];

// 证照的有效期展示信息；无有效期概念的分类（如审计报告）留空属正常，返回 null（不显示标签、按有效处理）
function getAssetExpiry(asset: CompanyAsset): ReturnType<typeof formatExpiryMeta> | null {
  const meta = formatExpiryMeta(asset.expiry_status, asset.expires_at, asset.days_remaining);
  if (meta.status === 'unset' && !isExpiryTrackedSlot(asset.slot_key)) return null;
  return meta;
}

// 筛选规则集中在此，筛选结果与分段计数共用，避免两处口径不一致
function slotMatchesFilter(slot: AssetSlotMeta, list: CompanyAsset[], mode: AssetFilterMode): boolean {
  switch (mode) {
    case 'uploaded':
      return list.length > 0;
    case 'missing':
      return list.length === 0;
    case 'sensitive':
      return slot.sensitive || list.some((a) => a.is_sensitive);
    case 'valid':
      return list.some((a) => {
        const expiry = getAssetExpiry(a);
        return !expiry || expiry.status === 'valid' || expiry.status === 'permanent';
      });
    case 'unset':
    case 'expiring_soon':
    case 'expired':
      return list.some((a) => getAssetExpiry(a)?.status === mode);
    default:
      return true;
  }
}

function generateAutoCustomSlotKey(chineseLabel: string): string {
  const asciiPart = chineseLabel
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 24);
  const hashVal = Array.from(chineseLabel.trim()).reduce(
    (acc, ch) => ((acc * 31 + ch.charCodeAt(0)) >>> 0),
    7,
  );
  const hashStr = hashVal.toString(36).slice(0, 6);
  const suffix = Date.now().toString(36).slice(-4);
  const candidate = asciiPart ? `cert_${asciiPart}_${suffix}` : `cert_${hashStr}_${suffix}`;
  return candidate.slice(0, 48);
}

const ALLOWED_ASSET_EXTS = ['.png', '.jpg', '.jpeg', '.webp', '.pdf'];
const MAX_ASSET_BYTES = 50 * 1024 * 1024;
const CUSTOM_SLOT_OPTION = '__custom__';

const CUSTOM_CATEGORY = '自定义证照';

// 「复制引用标签」小芯片（Button variant="chip"）：长标签在窄屏折行
const COPY_CHIP_CLASS = 'h-auto min-h-7.5 max-w-full flex-wrap gap-1.5 py-1 text-left text-2xs whitespace-normal';

const CATEGORY_ORDER = [
  '基础核心证照',
  '身份敏感原件',
  '体系与行业资质',
  '信用财务与完税',
  '其他证照',
  CUSTOM_CATEGORY,
];

function getExtLower(filename: string): string {
  const idx = filename.lastIndexOf('.');
  return idx >= 0 ? filename.slice(idx).toLowerCase() : '';
}

function getCompositeIdTag(slotKey: string): string | null {
  if (slotKey === 'legal_rep_id_front' || slotKey === 'legal_rep_id_back') {
    return '[[证照:legal_rep_id_card]]';
  }
  if (slotKey === 'authorized_rep_id_front' || slotKey === 'authorized_rep_id_back') {
    return '[[证照:authorized_rep_id_card]]';
  }
  return null;
}

export default function CompanyAssetsPanel({
  profiles,
  selectedProfileId,
  slots,
  initialSlotKey,
  onSelectProfile,
  onProfilesChanged,
  onSwitchToProfile,
  onOpenAdvisor,
}: CompanyAssetsPanelProps) {
  const { isMobile } = useResponsive();
  const user = useAppStore((s) => s.user);
  const authRequired = useAppStore((s) => s.authRequired);

  const canWrite = hasCompanyPermission(user, authRequired, 'company.write');
  const canSensitive = hasCompanyPermission(user, authRequired, 'company.sensitive');

  const standardSlots = useMemo(
    () => (slots.length > 0 ? slots : FALLBACK_STANDARD_ASSET_SLOTS),
    [slots],
  );

  const [assets, setAssets] = useState<CompanyAsset[]>([]);
  const [loadingAssets, setLoadingAssets] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [filterMode, setFilterMode] = useState<AssetFilterMode>('all');
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedSlotKey, setSelectedSlotKey] = useState<string>(
    initialSlotKey?.trim() || 'business_license',
  );
  const [copiedText, setCopiedText] = useState('');
  const [copyError, setCopyError] = useState<string | null>(null);
  const [showManualTags, setShowManualTags] = useState(false);
  const [brokenImgKeys, setBrokenImgKeys] = useState<Record<string, boolean>>({});

  // 上传表单状态（具备写权限时默认展开，避免新手找不到上传入口）
  const [showUploadBox, setShowUploadBox] = useState<boolean>(true);
  const [showMoreUploadFields, setShowMoreUploadFields] = useState<boolean>(false);
  const [uploadSlotSelect, setUploadSlotSelect] = useState<string>(
    initialSlotKey?.trim() || 'business_license',
  );
  const [customSlotName, setCustomSlotName] = useState('');
  const [customSlotKey, setCustomSlotKey] = useState('');
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadPageRange, setUploadPageRange] = useState('');
  const [uploadTitle, setUploadTitle] = useState('');
  const [uploadCertNo, setUploadCertNo] = useState('');
  const [uploadIssuedBy, setUploadIssuedBy] = useState('');
  const [uploadIssueDate, setUploadIssueDate] = useState('');
  const [uploadExpiresAt, setUploadExpiresAt] = useState('');
  const [uploadPermanent, setUploadPermanent] = useState(false);
  const [uploadSensitive, setUploadSensitive] = useState(false);
  const [uploadNotes, setUploadNotes] = useState('');
  const [uploadReplaceExisting, setUploadReplaceExisting] = useState(true);
  const [isDragOver, setIsDragOver] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadSuccess, setUploadSuccess] = useState<string | null>(null);

  // 单证照多页翻页与灯箱
  const [pageByAssetId, setPageByAssetId] = useState<Record<string, number>>({});
  const [lightbox, setLightbox] = useState<{ asset: CompanyAsset; pageNo: number } | null>(null);

  // 编辑与删除状态
  const [editingAssetId, setEditingAssetId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<CompanyAssetUpdate>({});
  const [savingEdit, setSavingEdit] = useState(false);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  // 编辑/保存/删除失败时的提示，显示在对应证照卡片内
  const [assetActionError, setAssetActionError] = useState<{ assetId: string; message: string } | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const detailPanelRef = useRef<HTMLDivElement | null>(null);
  const assetsSeqRef = useRef(0);
  const assetsProfileIdRef = useRef('');

  const loadAssets = useCallback(async (profileId: string) => {
    const seq = ++assetsSeqRef.current;
    // 切换档案时先清空上一份档案的证照，避免加载期间或加载失败时串档显示
    if (assetsProfileIdRef.current !== profileId) {
      assetsProfileIdRef.current = profileId;
      setAssets([]);
    }
    if (!profileId) {
      setLoadingAssets(false);
      setLoadError(null);
      return;
    }
    setLoadingAssets(true);
    setLoadError(null);
    setBrokenImgKeys({});
    try {
      const res = await companyApi.listAssets(profileId);
      if (seq !== assetsSeqRef.current) return;
      setAssets(Array.isArray(res.data?.assets) ? res.data.assets : []);
    } catch (err: unknown) {
      if (seq !== assetsSeqRef.current) return;
      setAssets([]);
      setLoadError(getApiErrorMessage(err, '加载企业证照库失败'));
    } finally {
      if (seq === assetsSeqRef.current) {
        setLoadingAssets(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadAssets(selectedProfileId);
  }, [selectedProfileId, loadAssets]);

  // 将标准槽位与已上传的自定义槽位合并
  const allSlots = useMemo<AssetSlotMeta[]>(() => {
    const known = new Set(standardSlots.map((s) => s.slot_key));
    const extras: AssetSlotMeta[] = [];
    for (const asset of assets) {
      if (!known.has(asset.slot_key)) {
        known.add(asset.slot_key);
        extras.push({
          slot_key: asset.slot_key,
          label: asset.title || asset.slot_key,
          category: CUSTOM_CATEGORY,
          sensitive: Boolean(asset.is_sensitive),
          multi_allowed: true,
          description: '自定义证照',
        });
      }
    }
    return [...standardSlots, ...extras];
  }, [standardSlots, assets]);

  const slotMap = useMemo(() => {
    const map = new Map<string, AssetSlotMeta>();
    for (const s of allSlots) {
      map.set(s.slot_key, s);
    }
    return map;
  }, [allSlots]);

  const assetsBySlot = useMemo(() => {
    const grouped = new Map<string, CompanyAsset[]>();
    for (const asset of assets) {
      const list = grouped.get(asset.slot_key) || [];
      list.push(asset);
      grouped.set(asset.slot_key, list);
    }
    return grouped;
  }, [assets]);

  const applyUploadDefaultsForSlot = useCallback(
    (slotKey: string) => {
      const meta = slotMap.get(slotKey);
      if (meta) {
        setUploadSlotSelect(slotKey);
        setCustomSlotKey('');
        setUploadSensitive(meta.sensitive);
        setUploadReplaceExisting(!meta.multi_allowed);
        setUploadTitle((prev) => prev || meta.label);
      } else if (slotKey) {
        setUploadSlotSelect(CUSTOM_SLOT_OPTION);
        setCustomSlotKey(slotKey);
        setUploadSensitive(false);
        setUploadReplaceExisting(false);
      }
    },
    [slotMap],
  );

  // 响应 URL 参数 &slot=<slot_key> 自动选中并展开上传面板
  useEffect(() => {
    const target = (initialSlotKey || '').trim();
    if (!target) return;
    setSelectedSlotKey(target);
    setFilterMode('all');
    setSearchTerm('');
    setShowUploadBox(true);
    setUploadError(null);
    setUploadSuccess(null);
    applyUploadDefaultsForSlot(target);
    const meta = slotMap.get(target);
    if (meta) {
      setUploadTitle(meta.label);
    }
    const timer = window.setTimeout(() => {
      detailPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }, 120);
    return () => window.clearTimeout(timer);
  }, [initialSlotKey, applyUploadDefaultsForSlot, slotMap]);

  // 各筛选项对应的分类数量（不受搜索词影响），显示在分段筛选上
  const filterCounts = useMemo(() => {
    const counts = {} as Record<AssetFilterMode, number>;
    for (const option of FILTER_OPTIONS) {
      counts[option.id] = allSlots.filter((slot) =>
        slotMatchesFilter(slot, assetsBySlot.get(slot.slot_key) || [], option.id),
      ).length;
    }
    return counts;
  }, [allSlots, assetsBySlot]);

  const filteredSlots = useMemo(() => {
    const kw = searchTerm.trim().toLowerCase();
    return allSlots.filter((slot) => {
      const list = assetsBySlot.get(slot.slot_key) || [];
      if (kw) {
        const hitSlot =
          slot.label.toLowerCase().includes(kw) ||
          slot.slot_key.toLowerCase().includes(kw) ||
          slot.description.toLowerCase().includes(kw);
        const hitAsset = list.some(
          (a) =>
            (a.title || '').toLowerCase().includes(kw) ||
            (a.cert_no || '').toLowerCase().includes(kw) ||
            (a.issued_by || '').toLowerCase().includes(kw),
        );
        if (!hitSlot && !hitAsset) return false;
      }

      return slotMatchesFilter(slot, list, filterMode);
    });
  }, [allSlots, assetsBySlot, filterMode, searchTerm]);

  const groupedSlots = useMemo(() => {
    const groups = new Map<string, AssetSlotMeta[]>();
    for (const slot of filteredSlots) {
      const cat = slot.category || '其他证照';
      const arr = groups.get(cat) || [];
      arr.push(slot);
      groups.set(cat, arr);
    }
    return Array.from(groups.entries()).sort(([a], [b]) => {
      const idxA = CATEGORY_ORDER.indexOf(a);
      const idxB = CATEGORY_ORDER.indexOf(b);
      return (idxA === -1 ? 99 : idxA) - (idxB === -1 ? 99 : idxB);
    });
  }, [filteredSlots]);

  const selectedSlotMeta = useMemo<AssetSlotMeta>(() => {
    const found = slotMap.get(selectedSlotKey);
    if (found) return found;
    return {
      slot_key: selectedSlotKey || 'other_cert',
      label: selectedSlotKey || '自定义证照',
      category: CUSTOM_CATEGORY,
      sensitive: false,
      multi_allowed: true,
      description: '自定义证照原件',
    };
  }, [slotMap, selectedSlotKey]);

  const selectedSlotAssets = useMemo(
    () => assetsBySlot.get(selectedSlotKey) || [],
    [assetsBySlot, selectedSlotKey],
  );

  const activeUploadSlotMeta = useMemo(
    () => (uploadSlotSelect === CUSTOM_SLOT_OPTION ? null : slotMap.get(uploadSlotSelect) || null),
    [slotMap, uploadSlotSelect],
  );

  const currentUploadMaxPdfPages = useMemo(
    () =>
      uploadSlotSelect === CUSTOM_SLOT_OPTION
        ? 20
        : getSlotMaxPdfPages(activeUploadSlotMeta || { slot_key: uploadSlotSelect }),
    [uploadSlotSelect, activeUploadSlotMeta],
  );

  const isSelectedPdfFile = useMemo(
    () => Boolean(uploadFile && getExtLower(uploadFile.name) === '.pdf'),
    [uploadFile],
  );

  // 需要有效期的分类直接展示有效期字段，不收在选填项里（自定义分类同样视为需要）
  const uploadExpiryTracked = isExpiryTrackedSlot(uploadSlotSelect);

  const uploadTargetHasSensitive = useMemo(() => {
    if (uploadSlotSelect === CUSTOM_SLOT_OPTION) return false;
    return (assetsBySlot.get(uploadSlotSelect) || []).some((a) => a.is_sensitive);
  }, [assetsBySlot, uploadSlotSelect]);

  const uploadBlockedBySensitive =
    !canSensitive &&
    (uploadSensitive ||
      Boolean(activeUploadSlotMeta?.sensitive) ||
      (uploadReplaceExisting && uploadTargetHasSensitive));

  const handleCopy = async (text: string) => {
    setCopyError(null);
    let ok = false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok) {
      try {
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.setAttribute('readonly', 'true');
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        textarea.style.pointerEvents = 'none';
        document.body.appendChild(textarea);
        textarea.select();
        ok = document.execCommand('copy');
        textarea.remove();
      } catch {
        ok = false;
      }
    }
    if (ok) {
      setCopiedText(text);
      window.setTimeout(() => {
        setCopiedText((prev) => (prev === text ? '' : prev));
      }, 1600);
    } else {
      setCopyError(`自动复制失败，请手动选中复制：${text}`);
    }
  };

  const handleSelectSlot = (slot: AssetSlotMeta, openUpload: boolean = false) => {
    setSelectedSlotKey(slot.slot_key);
    setEditingAssetId(null);
    setDeleteConfirmId(null);
    setAssetActionError(null);
    setUploadError(null);
    setUploadSuccess(null);
    setUploadSlotSelect(slot.slot_key);
    setCustomSlotKey('');
    setUploadTitle(
      uploadFile && slot.multi_allowed
        ? uploadFile.name.replace(/\.[^.]+$/, '')
        : slot.label,
    );
    setUploadSensitive(slot.sensitive);
    setUploadReplaceExisting(!slot.multi_allowed);
    if (openUpload) {
      setShowUploadBox(true);
    }
    if (isMobile) {
      window.requestAnimationFrame(() => {
        detailPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    }
  };

  const handlePickFile = (file: File | null) => {
    setUploadError(null);
    setUploadSuccess(null);
    if (!file) {
      setUploadFile(null);
      setUploadPageRange('');
      return;
    }
    const ext = getExtLower(file.name);
    if (!ALLOWED_ASSET_EXTS.includes(ext)) {
      setUploadError(
        `不支持 ${ext || '该格式'}。资质证照库仅支持 PNG / JPG / JPEG / WEBP / PDF 扫描原件；若是可编辑文字版 Word/TXT 历史标书或产品手册，请放入「知识库 → 参考文档库」。`,
      );
      return;
    }
    if (file.size <= 0) {
      setUploadError('所选文件为空（0 字节），请确认原文件存在且内容完整后重新选择。');
      return;
    }
    if (file.size > MAX_ASSET_BYTES) {
      setUploadError(`文件大小 ${formatBytes(file.size)} 超过 50MB 上限，请适当压缩或拆分后上传。`);
      return;
    }
    setUploadFile(file);
    setUploadPageRange('');
    const slotMeta = slotMap.get(uploadSlotSelect);
    const baseName = file.name.replace(/\.[^.]+$/, '');
    if (!uploadTitle.trim() || (slotMeta && uploadTitle.trim() === slotMeta.label && slotMeta.multi_allowed)) {
      setUploadTitle(slotMeta?.multi_allowed ? baseName : slotMeta?.label || baseName);
    }
  };

  const handleUploadSubmit = async () => {
    if (!canWrite || !selectedProfileId) return;
    if (!uploadFile) {
      setUploadError('请先选择证照图片或 PDF 扫描件');
      return;
    }

    const isPdf = getExtLower(uploadFile.name) === '.pdf';
    let normalizedPageRange = '';
    if (isPdf && uploadPageRange.trim()) {
      const rangeCheck = validatePdfPageRangeInput(uploadPageRange);
      if (!rangeCheck.valid) {
        setUploadError(rangeCheck.error || 'PDF 页码范围格式不正确');
        return;
      }
      normalizedPageRange = rangeCheck.normalized;
    }

    let finalSlotKey = uploadSlotSelect;
    let effectiveCustomTitle = uploadTitle.trim();
    if (uploadSlotSelect === CUSTOM_SLOT_OPTION) {
      const cleanName = customSlotName.trim() || effectiveCustomTitle;
      if (!cleanName && !customSlotKey.trim()) {
        setUploadError('请输入自定义分类名称，如：软件著作权登记证书');
        return;
      }
      if (!effectiveCustomTitle && cleanName) {
        effectiveCustomTitle = cleanName;
      }
      if (customSlotKey.trim()) {
        const check = validateCustomSlotKey(customSlotKey);
        if (!check.valid) {
          setUploadError(check.error || '自定义内部编号格式不正确');
          return;
        }
        finalSlotKey = check.normalized;
      } else {
        finalSlotKey = generateAutoCustomSlotKey(cleanName);
      }
    }

    const existingInTargetSlot = assetsBySlot.get(finalSlotKey) || [];
    const targetSlotMeta = slotMap.get(finalSlotKey);
    const willTouchSensitive =
      uploadSensitive ||
      Boolean(targetSlotMeta?.sensitive) ||
      (uploadReplaceExisting && existingInTargetSlot.some((a) => a.is_sensitive));
    if (!canSensitive && willTouchSensitive) {
      setUploadError('权限不足：上传或替换敏感证照原件需要敏感身份维护权限');
      return;
    }

    setUploading(true);
    setUploadError(null);
    setUploadSuccess(null);

    try {
      const slotMeta = slotMap.get(finalSlotKey);
      const effectiveTitle =
        effectiveCustomTitle || slotMeta?.label || uploadFile.name.replace(/\.[^.]+$/, '');

      const res = await companyApi.uploadAsset(selectedProfileId, {
        file: uploadFile,
        slot_key: finalSlotKey,
        title: effectiveTitle,
        cert_no: uploadCertNo.trim(),
        issued_by: uploadIssuedBy.trim(),
        issue_date: uploadIssueDate.trim(),
        expires_at: uploadPermanent ? '长期' : uploadExpiresAt.trim(),
        is_sensitive: uploadSensitive,
        notes: uploadNotes.trim(),
        replace_existing: uploadReplaceExisting,
        page_range: normalizedPageRange || undefined,
      });

      const uploaded = res.data?.asset;
      const srcPages = res.data?.source_page_count;
      const usedRange = res.data?.selected_page_range;
      setUploadFile(null);
      setUploadPageRange('');
      setCustomSlotName('');
      setCustomSlotKey('');
      setUploadCertNo('');
      setUploadIssuedBy('');
      setUploadIssueDate('');
      setUploadExpiresAt('');
      setUploadPermanent(false);
      setUploadNotes('');
      setSelectedSlotKey(finalSlotKey);
      const rangeSuffix =
        usedRange && srcPages && srcPages > (uploaded?.page_count || 0)
          ? `（已按页码 ${usedRange} 从原 ${srcPages} 页截取）`
          : '';
      setUploadSuccess(
        `已上传「${uploaded?.title || effectiveTitle}」（共 ${uploaded?.page_count || 1} 页${rangeSuffix}）`,
      );
      await loadAssets(selectedProfileId);
      await onProfilesChanged(selectedProfileId);
    } catch (err: unknown) {
      setUploadError(getApiErrorMessage(err, '上传证照原件失败'));
    } finally {
      setUploading(false);
    }
  };

  const handleStartEditAsset = (asset: CompanyAsset) => {
    if (!canWrite || (asset.is_sensitive && !canSensitive)) return;
    setEditingAssetId(asset.id);
    setDeleteConfirmId(null);
    setAssetActionError(null);
    setEditDraft({
      title: asset.title || '',
      cert_no: asset.cert_no || '',
      issued_by: asset.issued_by || '',
      issue_date: asset.issue_date || '',
      expires_at: asset.expires_at || '',
      is_sensitive: Boolean(asset.is_sensitive),
      notes: asset.notes || '',
    });
  };

  const handleSaveEditAsset = async (assetId: string) => {
    if (!canWrite) return;
    const targetAsset = assets.find((a) => a.id === assetId);
    if (!canSensitive && (targetAsset?.is_sensitive || editDraft.is_sensitive)) {
      setAssetActionError({ assetId, message: '权限不足：编辑敏感证照需要敏感身份维护权限' });
      return;
    }
    const rawExpiry = (editDraft.expires_at || '').trim();
    if (
      rawExpiry &&
      rawExpiry !== '长期' &&
      rawExpiry !== '长期有效' &&
      !/^\d{4}-\d{2}-\d{2}$/.test(rawExpiry)
    ) {
      setAssetActionError({
        assetId,
        message: '有效期格式不正确，请选择具体日期（YYYY-MM-DD）或勾选「长期有效」',
      });
      return;
    }
    setSavingEdit(true);
    setAssetActionError(null);
    try {
      await companyApi.updateAsset(assetId, editDraft);
      setEditingAssetId(null);
      await loadAssets(selectedProfileId);
      await onProfilesChanged(selectedProfileId);
    } catch (err: unknown) {
      setAssetActionError({ assetId, message: getApiErrorMessage(err, '更新证照信息失败') });
    } finally {
      setSavingEdit(false);
    }
  };

  const handleDeleteAsset = async (assetId: string) => {
    if (!canWrite) return;
    const targetAsset = assets.find((a) => a.id === assetId);
    if (!canSensitive && targetAsset?.is_sensitive) {
      setAssetActionError({ assetId, message: '权限不足：删除敏感证照需要敏感身份维护权限' });
      return;
    }
    setDeletingId(assetId);
    setAssetActionError(null);
    try {
      await companyApi.deleteAsset(assetId);
      setDeleteConfirmId(null);
      await loadAssets(selectedProfileId);
      await onProfilesChanged(selectedProfileId);
    } catch (err: unknown) {
      setAssetActionError({ assetId, message: getApiErrorMessage(err, '删除证照失败') });
    } finally {
      setDeletingId(null);
    }
  };

  if (profiles.length === 0) {
    return (
      <Card asChild>
        <section>
          <Empty>
            <EmptyHeader>
              <EmptyMedia>
                <FileImage className="size-10.5 text-muted-foreground/50" />
              </EmptyMedia>
              <EmptyTitle>
                {canWrite ? '请先创建企业基础档案，再上传证照原件' : '尚未建立企业证照库'}
              </EmptyTitle>
              {!canWrite && (
                <EmptyDescription>管理员上传证照后，编写与导出标书时可直接引用。</EmptyDescription>
              )}
            </EmptyHeader>
            {onSwitchToProfile && (
              <EmptyContent>
                <Button variant="primary" type="button" onClick={onSwitchToProfile}>
                  <Building2 />
                  <span>{canWrite ? '前往创建企业档案' : '查看企业基础档案'}</span>
                </Button>
              </EmptyContent>
            )}
          </Empty>
        </section>
      </Card>
    );
  }

  // 上传表单的有效期字段：需要有效期的分类直接展示，其余分类收在「更多选填项」里
  const uploadExpiryField = (
    <Field>
      <div className="flex flex-wrap items-center justify-between gap-1">
        <FieldLabel htmlFor="company-asset-upload-expires-at">有效期至</FieldLabel>
        <div className="inline-flex items-center gap-1.5">
          <Checkbox
            id="company-asset-upload-permanent"
            checked={uploadPermanent}
            onCheckedChange={(value) => {
              const checked = value === true;
              setUploadPermanent(checked);
              if (checked) setUploadExpiresAt('');
            }}
          />
          <Label htmlFor="company-asset-upload-permanent" className="cursor-pointer text-2xs font-normal">
            长期有效
          </Label>
        </div>
      </div>
      <Input
        id="company-asset-upload-expires-at"
        size="sm"
        type="date"
        aria-label="有效期至"
        value={uploadExpiresAt}
        disabled={uploadPermanent}
        onChange={(e) => setUploadExpiresAt(e.target.value)}
      />
    </Field>
  );

  return (
    <div className="flex flex-col gap-4">
      {/* 顶部企业档案选择器 */}
      <Card asChild size="sm">
        <section>
          <CardContent>
            <div className="flex flex-wrap items-center justify-between gap-2.5 md:gap-3">
              <div className="flex min-w-0 flex-wrap flex-[1_1_240px] items-center gap-2.5">
                <FileImage className="size-4 text-primary" />
                <span className="text-base font-semibold text-foreground">
                  当前企业证照库
                </span>
                <Select value={selectedProfileId} onValueChange={onSelectProfile}>
                  <SelectTrigger
                    size="sm"
                    aria-label="切换企业档案"
                    className="w-full min-w-0 max-w-full font-semibold md:w-auto md:min-w-55 md:max-w-85"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {profiles.map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {p.name}
                        {p.is_default ? '（默认）' : ''}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Tooltip content="刷新证照列表">
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    type="button"
                    onClick={() => void loadAssets(selectedProfileId)}
                    disabled={loadingAssets}
                    aria-label="刷新证照列表"
                  >
                    <RefreshCw className={cn(loadingAssets && 'animate-spin')} />
                  </Button>
                </Tooltip>
                {onOpenAdvisor && (
                  <Button
                    variant="ghost"
                    size="sm"
                    type="button"
                    onClick={onOpenAdvisor}
                  >
                    <HelpCircle />
                    <span>文件放哪儿？</span>
                  </Button>
                )}
              </div>
            </div>
            {!canWrite && (
              <div className="text-xs text-muted-foreground mt-2">
                只读，如需修改请联系管理员
              </div>
            )}
          </CardContent>
        </section>
      </Card>

      {/* 加载失败单独提示，不把失败显示成「全部未上传」 */}
      {loadError ? (
        <Alert variant="danger">
          <ShieldAlert />
          <AlertDescription>{loadError}</AlertDescription>
          <AlertAction>
            <Button
              variant="secondary"
              size="sm"
              type="button"
              onClick={() => void loadAssets(selectedProfileId)}
              disabled={loadingAssets}
            >
              <RefreshCw className={cn(loadingAssets && 'animate-spin')} />
              <span>重试加载</span>
            </Button>
          </AlertAction>
        </Alert>
      ) : (
      <>
      {/* 筛选与搜索条 */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 md:gap-3">
        <ToggleGroup
          type="single"
          variant="segmented"
          rovingFocus={false}
          aria-label="证照状态筛选"
          value={filterMode}
          onValueChange={(next) => {
            // 再次点击已选中项时 Radix 给出空值，筛选始终保持一个取值
            if (next) setFilterMode(next as AssetFilterMode);
          }}
        >
          {FILTER_OPTIONS.map((item) => (
            <ToggleGroupItem key={item.id} value={item.id}>
              <span>{item.label}</span>
              {item.id !== 'all' && <TabsCount>{filterCounts[item.id]}</TabsCount>}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>

        <InputGroup size="sm" className="max-md:min-w-0 md:w-60">
          <InputGroupAddon>
            <Search />
          </InputGroupAddon>
          <InputGroupInput
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="搜索证照名称或编号..."
          />
        </InputGroup>
      </div>

      {/* 主体两栏：左侧证照分类网格 + 右侧所选分类详情/上传/预览 */}
      <div
        className="grid grid-cols-1 items-start gap-3.5 md:grid-cols-[minmax(0,1.35fr)_minmax(340px,1fr)] md:gap-5"
      >
        {/* 左栏：分组证照槽位卡片 */}
        <div className="flex min-w-0 flex-col gap-4">
          {loadingAssets && assets.length === 0 ? (
            <Card asChild className="py-0 md:py-0">
              <section>
                <Empty className="gap-2 py-12">
                  <Spinner className="size-6 text-primary" aria-hidden="true" />
                  <p className="text-sm text-muted-foreground">正在加载企业证照原件...</p>
                </Empty>
              </section>
            </Card>
          ) : groupedSlots.length === 0 ? (
            <Card asChild className="py-0 md:py-0">
              <section>
                <Empty className="py-12">
                  <EmptyDescription>当前筛选条件下没有匹配的证照</EmptyDescription>
                </Empty>
              </section>
            </Card>
          ) : (
            groupedSlots.map(([category, categorySlots]) => (
              <Card asChild size="sm" key={category}>
                <section>
                  <CardHeader>
                    <SectionHeader
                      icon={category === '身份敏感原件' ? <Lock /> : undefined}
                      iconTone="warning"
                      title={category}
                      titleExtra={<TabsCount>{categorySlots.length}</TabsCount>}
                    />
                  </CardHeader>

                  <CardContent
                    className="grid grid-cols-1 gap-2.5 md:grid-cols-[repeat(auto-fill,minmax(min(100%,225px),1fr))]"
                  >
                    {categorySlots.map((slot) => {
                      const slotList = assetsBySlot.get(slot.slot_key) || [];
                      const isSelected = slot.slot_key === selectedSlotKey;
                      const firstAsset = slotList[0] || null;
                      const slotStatuses = slotList.map((a) => getAssetExpiry(a)?.status);
                      const hasExpired = slotStatuses.includes('expired');
                      const hasSoon = slotStatuses.includes('expiring_soon');
                      const hasUnset = slotStatuses.includes('unset');
                      const canPreviewThumb =
                        firstAsset && !(authRequired && !canSensitive && firstAsset.is_sensitive);

                      return (
                        <div
                          className={cn(
                            'flex cursor-pointer flex-col gap-2 rounded-md border p-3 transition-all',
                            isSelected
                              ? 'border-primary bg-primary-soft/50 ring-2 ring-primary/12'
                              : hasExpired
                                ? 'border-destructive-border bg-card'
                                : slotList.length > 0
                                  ? 'border-input bg-card'
                                  : 'border-border bg-card',
                          )}
                          key={slot.slot_key}
                          onClick={() => handleSelectSlot(slot, false)}
                          role="button"
                          tabIndex={0}
                          aria-pressed={isSelected}
                          onKeyDown={(e) => {
                            // 仅响应卡片自身的按键，卡片内按钮的 Enter/空格交给按钮处理
                            if (e.target !== e.currentTarget) return;
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              handleSelectSlot(slot, false);
                            }
                          }}
                        >
                          <div className="flex justify-between items-start gap-1.5">
                            <div className="min-w-0">
                              <div
                                className="text-sm leading-snug font-semibold text-foreground"
                              >
                                {slot.label}
                              </div>
                            </div>

                            {slotList.length === 0 ? (
                              <Badge variant="neutral">未上传</Badge>
                            ) : hasExpired ? (
                              <Badge variant="danger">已过期</Badge>
                            ) : hasSoon ? (
                              <Badge variant="warning">即将到期</Badge>
                            ) : hasUnset ? (
                              <Badge variant="warning">未填有效期</Badge>
                            ) : (
                              <Badge variant="success">
                                已传{slotList.length > 1 ? ` ${slotList.length} 份` : ''}
                              </Badge>
                            )}
                          </div>

                          {/* 缩略图预览区 */}
                          {firstAsset ? (
                            canPreviewThumb ? (
                              <div
                                className="relative flex h-20.5 items-center justify-center overflow-hidden rounded-sm border bg-muted/50"
                              >
                                {brokenImgKeys[`thumb:${firstAsset.id}`] ? (
                                  <div className="p-1.5 text-center text-2xs text-muted-foreground">
                                    <FileImage className="mx-auto mt-0 mb-1 size-5" />
                                    <div>预览加载失败</div>
                                  </div>
                                ) : (
                                  <img
                                    className="max-w-full max-h-full object-contain"
                                    src={companyApi.getAssetPageUrl(
                                      firstAsset.id,
                                      1,
                                      firstAsset.updated_at || firstAsset.created_at || undefined,
                                    )}
                                    alt={firstAsset.title}
                                    onError={() =>
                                      setBrokenImgKeys((prev) => ({ ...prev, [`thumb:${firstAsset.id}`]: true }))
                                    }
                                    loading="lazy"
                                  />
                                )}
                                {firstAsset.page_count > 1 && (
                                  <span className="absolute right-1.25 bottom-1.25 rounded-full bg-foreground/70 px-1.5 py-0.5 text-2xs text-primary-foreground">
                                    共 {firstAsset.page_count} 页
                                  </span>
                                )}
                              </div>
                            ) : (
                              <div
                                className="flex h-20.5 flex-col items-center justify-center gap-1 rounded-sm border border-dashed border-warning-border bg-warning-soft text-2xs text-warning-strong"
                              >
                                <Lock className="size-4" />
                                <span>敏感身份原件已受隐私保护</span>
                              </div>
                            )
                          ) : (
                            <div
                              className="min-h-8.5 text-2xs leading-normal text-muted-foreground"
                            >
                              {slot.description}
                            </div>
                          )}

                          {canWrite &&
                            (canSensitive ||
                              (!slot.sensitive &&
                                !(!slot.multi_allowed && slotList.some((a) => a.is_sensitive)))) && (
                            <div className="mt-auto flex justify-end">
                              <Button
                                variant="soft"
                                size="sm"
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleSelectSlot(slot, true);
                                }}
                                className="h-6 px-2 py-0 text-2xs"
                              >
                                {slotList.length > 0 ? (slot.multi_allowed ? '新增' : '替换') : '上传'}
                              </Button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </CardContent>
                </section>
              </Card>
            ))
          )}
        </div>

        {/* 右栏：当前槽位详情、上传表单与多页预览 */}
        <div
          className="static flex min-w-0 flex-col gap-3.5 md:sticky md:top-3"
          ref={detailPanelRef}
        >
          {/* 所选槽位标题卡 + 一键复制证照标签 */}
          <Card asChild size="sm">
            <section>
              <CardContent>
                {/* 标题与说明占左侧剩余宽度（说明在窄屏上折行），「上传原件 / 收起上传」固定在标题行右侧 */}
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <h3 className="m-0 text-base font-bold text-foreground">
                        {selectedSlotMeta.label}
                      </h3>
                      {selectedSlotMeta.multi_allowed && (
                        <Badge variant="neutral">支持多份</Badge>
                      )}
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {selectedSlotMeta.description}
                    </p>
                  </div>
                  {/* 上传区唯一的开关入口 */}
                  {canWrite && (
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      onClick={() => {
                        setShowUploadBox((v) => !v);
                        setUploadError(null);
                        setUploadSuccess(null);
                      }}
                      aria-expanded={showUploadBox}
                    >
                      {showUploadBox ? <X /> : <Plus />}
                      <span>{showUploadBox ? '收起上传' : '上传原件'}</span>
                    </Button>
                  )}
                </div>

                <Collapsible
                  open={showManualTags}
                  onOpenChange={setShowManualTags}
                  className="mt-2.5 border-t border-t-muted pt-2.5"
                >
                  <CollapsibleTrigger asChild>
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      className="h-auto w-full justify-between px-1 py-0.5 text-xs text-muted-foreground hover:not-disabled:text-muted-foreground"
                    >
                      <span>高级：复制引用标签</span>
                      {showManualTags ? <ChevronUp /> : <ChevronDown />}
                    </Button>
                  </CollapsibleTrigger>

                  {copyError && (
                    <Alert variant="warning" size="sm" className="mt-2 px-2.5 py-1.5 text-2xs">
                      <AlertDescription>{copyError}</AlertDescription>
                    </Alert>
                  )}

                  <CollapsibleContent className="mt-2 flex flex-col gap-2">
                    <div className="text-2xs leading-normal text-muted-foreground">
                      导出时会自动贴图；如需在「投标生成」正文中指定位置插图，复制下方标签粘贴即可。
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        variant="chip"
                        size="sm"
                        type="button"
                        onClick={() => void handleCopy(buildCertTag(selectedSlotMeta.slot_key))}
                        className={COPY_CHIP_CLASS}
                      >
                        <code className="font-mono break-all text-primary">
                          {buildCertTag(selectedSlotMeta.slot_key)}
                        </code>
                        {copiedText === buildCertTag(selectedSlotMeta.slot_key) ? (
                          <Check className="size-3 text-success" />
                        ) : (
                          <Copy className="size-3 text-muted-foreground/70" />
                        )}
                      </Button>

                      {getCompositeIdTag(selectedSlotMeta.slot_key) && (
                        <Tooltip content="正反面自动同页成对贴图快捷标签" wrapperClassName="max-w-full">
                          <Button
                            variant="chip"
                            size="sm"
                            type="button"
                            onClick={() => void handleCopy(getCompositeIdTag(selectedSlotMeta.slot_key)!)}
                            className={COPY_CHIP_CLASS}
                          >
                            <span>正反面成对：</span>
                            <code className="font-mono break-all text-primary">
                              {getCompositeIdTag(selectedSlotMeta.slot_key)}
                            </code>
                            {copiedText === getCompositeIdTag(selectedSlotMeta.slot_key) ? (
                              <Check className="size-3 text-success" />
                            ) : (
                              <Copy className="size-3 text-muted-foreground/70" />
                            )}
                          </Button>
                        </Tooltip>
                      )}
                    </div>
                  </CollapsibleContent>
                </Collapsible>
              </CardContent>
            </section>
          </Card>

          {/* 上传证照原件表单（3 步上传流；需要有效期的分类直接展示有效期，其余选填项默认折叠） */}
          {showUploadBox && canWrite && (
            <Card asChild size="sm" className="border-primary-border">
              <section>
                <CardHeader>
                  <h4 className="m-0 inline-flex items-center gap-2 text-sm leading-snug font-semibold text-foreground">
                    <Upload className="size-3.5 text-primary" />
                    <span>上传证照 / 审计扫描件</span>
                  </h4>
                </CardHeader>

                <CardContent>
                  <input
                    className="hidden"
                    ref={fileInputRef}
                    type="file"
                    accept={ALLOWED_ASSET_EXTS.join(',')}
                    onChange={(e) => {
                      const picked = e.target.files?.[0] || null;
                      e.target.value = '';
                      handlePickFile(picked);
                    }}
                  />

                  <FieldGroup className="gap-2.5">
                    <Field>
                      <FieldLabel htmlFor="company-asset-upload-slot">① 归属证照分类</FieldLabel>
                      <Select
                        value={uploadSlotSelect}
                        onValueChange={(val) => {
                          setUploadSlotSelect(val);
                          setUploadError(null);
                          if (val === CUSTOM_SLOT_OPTION) {
                            setCustomSlotName('');
                            setCustomSlotKey('');
                            setUploadSensitive(false);
                            setUploadReplaceExisting(false);
                            return;
                          }
                          const m = slotMap.get(val);
                          if (m) {
                            setSelectedSlotKey(m.slot_key);
                            setUploadTitle(
                              uploadFile && m.multi_allowed
                                ? uploadFile.name.replace(/\.[^.]+$/, '')
                                : m.label,
                            );
                            setUploadSensitive(m.sensitive);
                            setUploadReplaceExisting(!m.multi_allowed);
                          }
                        }}
                      >
                        <SelectTrigger id="company-asset-upload-slot" size="sm">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {allSlots.map((s) => (
                            <SelectItem key={s.slot_key} value={s.slot_key}>
                              {s.label}{s.sensitive ? ' [敏感保密]' : ''}
                            </SelectItem>
                          ))}
                          <SelectItem value={CUSTOM_SLOT_OPTION}>+ 新增自定义分类...</SelectItem>
                        </SelectContent>
                      </Select>
                    </Field>

                    {uploadSlotSelect === CUSTOM_SLOT_OPTION && (
                      <div className="flex flex-col gap-1.5">
                        <Field>
                          <FieldLabel htmlFor="company-asset-custom-slot-name">
                            自定义分类名称 <span className="text-destructive">*</span>
                          </FieldLabel>
                          <Input
                            id="company-asset-custom-slot-name"
                            size="sm"
                            type="text"
                            value={customSlotName}
                            onChange={(e) => {
                              const v = e.target.value;
                              setCustomSlotName(v);
                              if (!uploadTitle.trim() || uploadTitle === customSlotName) {
                                setUploadTitle(v);
                              }
                            }}
                            placeholder="直接填中文名称，如：软件著作权登记证书"
                          />
                        </Field>
                        <Collapsible>
                          <CollapsibleTrigger asChild>
                            <Button
                              variant="ghost"
                              size="sm"
                              type="button"
                              className="h-auto justify-start px-0 py-0.5 text-left text-2xs font-normal whitespace-normal text-muted-foreground hover:not-disabled:bg-transparent [&[data-state=open]>svg]:rotate-90"
                            >
                              <ChevronRight className="size-3" />
                              <span>高级：指定自定义内部编号（可选，默认自动生成）</span>
                            </Button>
                          </CollapsibleTrigger>
                          <CollapsibleContent>
                            <Input
                              size="sm"
                              type="text"
                              aria-label="自定义内部编号"
                              value={customSlotKey}
                              onChange={(e) => setCustomSlotKey(e.target.value)}
                              placeholder="留空自动生成；手动填写仅支持小写字母/数字/下划线"
                              className="mt-1.5 font-mono"
                            />
                          </CollapsibleContent>
                        </Collapsible>
                      </div>
                    )}

                    <Field>
                      <FieldTitle>② 选择图片或扫描版 PDF</FieldTitle>
                      <div
                        className={cn(
                          'rounded-md border-[1.5px] border-dashed px-3 py-3.5 text-center',
                          isDragOver
                            ? 'border-primary bg-primary-soft'
                            : uploadFile
                              ? 'border-primary-border bg-primary-soft/50'
                              : 'border-input bg-muted/50',
                          uploading ? 'cursor-not-allowed' : 'cursor-pointer',
                        )}
                        role="button"
                        tabIndex={uploading ? -1 : 0}
                        aria-disabled={uploading}
                        aria-label={uploadFile ? `已选择 ${uploadFile.name}，点击更换文件` : '选择证照文件'}
                        onClick={() => !uploading && fileInputRef.current?.click()}
                        onKeyDown={(e) => {
                          if (uploading || (e.key !== 'Enter' && e.key !== ' ')) return;
                          e.preventDefault();
                          fileInputRef.current?.click();
                        }}
                        onDragOver={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          if (!uploading) setIsDragOver(true);
                        }}
                        onDragLeave={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          setIsDragOver(false);
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          setIsDragOver(false);
                          if (!uploading && e.dataTransfer.files?.[0]) {
                            handlePickFile(e.dataTransfer.files[0]);
                          }
                        }}
                      >
                        {uploadFile ? (
                          <div>
                            <div className="text-sm font-semibold break-all text-primary-strong">
                              {uploadFile.name}
                            </div>
                            <div className="mt-1 text-2xs text-muted-foreground">
                              {formatBytes(uploadFile.size)} · 点此可更换文件
                            </div>
                          </div>
                        ) : (
                          <>
                            <Upload className="mx-auto mt-0 mb-1.5 size-5 text-muted-foreground" />
                            <div className="text-sm font-semibold text-foreground">
                              点击选择或拖拽证照/审计文件至此处
                            </div>
                            <div className="mt-1 text-2xs leading-normal text-muted-foreground">
                              支持 PNG / JPG / WEBP / PDF（≤50MB，当前分类单份最多 {currentUploadMaxPdfPages} 页，支持按页码范围截取）
                            </div>
                          </>
                        )}
                      </div>
                    </Field>

                    {(isSelectedPdfFile || uploadSlotSelect === 'audit_report') && (
                      <Field>
                        <div className="flex items-center justify-between gap-1.5">
                          <FieldLabel htmlFor="company-asset-upload-page-range">
                            PDF 页码范围（选填，留空传全本）
                          </FieldLabel>
                          {uploadPageRange.trim() && (
                            <Button
                              variant="ghost"
                              size="sm"
                              type="button"
                              onClick={() => setUploadPageRange('')}
                              className="shrink-0 h-6 px-1.5 py-0 text-2xs font-normal"
                            >
                              清空（传全本）
                            </Button>
                          )}
                        </div>
                        <Input
                          id="company-asset-upload-page-range"
                          size="sm"
                          type="text"
                          value={uploadPageRange}
                          onChange={(e) => {
                            setUploadPageRange(e.target.value);
                            if (uploadError) setUploadError(null);
                          }}
                          placeholder={`如 1-8,38-40（留空传全本，当前分类最多 ${currentUploadMaxPdfPages} 页）`}
                        />
                        <FieldDescription className="text-2xs">
                          {uploadSlotSelect === 'audit_report'
                            ? `审计报告支持整本上传（≤${currentUploadMaxPdfPages} 页）；若标书只需审计意见、三表与注会证，填页码范围即可直接截取，无需额外拆分 PDF。`
                            : `当前分类单份最多 ${currentUploadMaxPdfPages} 页；长 PDF 可直接输入页码范围（如 1-5,18-20）只保留关键盖章页。`}
                        </FieldDescription>
                      </Field>
                    )}

                    <Field>
                      <FieldLabel htmlFor="company-asset-upload-title">显示标题（选填，用于 Word 图题注）</FieldLabel>
                      <Input
                        id="company-asset-upload-title"
                        size="sm"
                        type="text"
                        value={uploadTitle}
                        onChange={(e) => setUploadTitle(e.target.value)}
                        placeholder="如：2023年度财务审计报告 / 营业执照副本"
                      />
                    </Field>

                    {uploadExpiryTracked && uploadExpiryField}

                    <Collapsible
                      open={showMoreUploadFields}
                      onOpenChange={setShowMoreUploadFields}
                      className="flex flex-col gap-2.5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <span className="text-2xs text-muted-foreground">
                          {uploadReplaceExisting ? '覆盖同分类旧件' : '保留旧件并追加'}
                        </span>
                        <CollapsibleTrigger asChild>
                          <Button
                            variant="ghost"
                            size="sm"
                            type="button"
                            className="h-6 px-1.5 py-0 text-2xs"
                          >
                            <span>{showMoreUploadFields ? '收起选填项' : '更多选填项'}</span>
                            {showMoreUploadFields ? <ChevronUp /> : <ChevronDown />}
                          </Button>
                        </CollapsibleTrigger>
                      </div>

                      <CollapsibleContent className="flex flex-col gap-2.5 rounded-sm border bg-muted/50 p-2.5">
                        <div className="grid grid-cols-1 gap-2 md:grid-cols-[1fr_1fr]">
                          <Field>
                            <FieldLabel htmlFor="company-asset-upload-cert-no">证书编号（选填）</FieldLabel>
                            <Input
                              id="company-asset-upload-cert-no"
                              size="sm"
                              type="text"
                              value={uploadCertNo}
                              onChange={(e) => setUploadCertNo(e.target.value)}
                              placeholder="证书编号/注册号"
                            />
                          </Field>
                          <Field>
                            <FieldLabel htmlFor="company-asset-upload-issued-by">发证机构（选填）</FieldLabel>
                            <Input
                              id="company-asset-upload-issued-by"
                              size="sm"
                              type="text"
                              value={uploadIssuedBy}
                              onChange={(e) => setUploadIssuedBy(e.target.value)}
                              placeholder="发证单位/会计师事务所"
                            />
                          </Field>
                        </div>

                        <div className="grid grid-cols-1 gap-2 md:grid-cols-[1fr_1fr]">
                          <Field>
                            <FieldLabel htmlFor="company-asset-upload-issue-date">发证/出具日期</FieldLabel>
                            <Input
                              id="company-asset-upload-issue-date"
                              size="sm"
                              type="date"
                              value={uploadIssueDate}
                              onChange={(e) => setUploadIssueDate(e.target.value)}
                            />
                          </Field>
                          {!uploadExpiryTracked && uploadExpiryField}
                        </div>

                        <Field>
                          <FieldLabel htmlFor="company-asset-upload-notes">备注（选填，多份证照可用关键词区分）</FieldLabel>
                          <Input
                            id="company-asset-upload-notes"
                            size="sm"
                            type="text"
                            value={uploadNotes}
                            onChange={(e) => setUploadNotes(e.target.value)}
                            placeholder="如：2023年度审计报告 / 电子与智能化一级"
                          />
                        </Field>

                        <div className="flex flex-col gap-1.5">
                          <Field orientation="horizontal" className="items-start gap-1.5">
                            <Checkbox
                              id="company-asset-upload-sensitive"
                              checked={uploadSensitive}
                              disabled={!canSensitive}
                              onCheckedChange={(value) => setUploadSensitive(value === true)}
                              className="mt-0.5"
                            />
                            <FieldLabel htmlFor="company-asset-upload-sensitive" className="cursor-pointer text-xs font-normal">
                              标记为敏感原件（团队模式下限制无权成员预览，不向 AI 暴露编号备注）
                            </FieldLabel>
                          </Field>
                          <Field orientation="horizontal" className="items-start gap-1.5">
                            <Checkbox
                              id="company-asset-upload-replace"
                              checked={uploadReplaceExisting}
                              disabled={!canSensitive && uploadTargetHasSensitive}
                              onCheckedChange={(value) => setUploadReplaceExisting(value === true)}
                              className="mt-0.5"
                            />
                            <FieldLabel htmlFor="company-asset-upload-replace" className="cursor-pointer text-xs font-normal">
                              替换同分类旧证照（关闭则保留并追加一份）
                            </FieldLabel>
                          </Field>
                        </div>
                      </CollapsibleContent>
                    </Collapsible>

                    {uploadError && (
                      <Alert variant="danger" size="sm">
                        <AlertDescription>{uploadError}</AlertDescription>
                      </Alert>
                    )}

                    {uploadSuccess && (
                      <Alert variant="success" size="sm">
                        <AlertDescription>{uploadSuccess}</AlertDescription>
                      </Alert>
                    )}

                    <Button
                      variant="primary"
                      type="button"
                      onClick={() => void handleUploadSubmit()}
                      disabled={uploading || !uploadFile || uploadBlockedBySensitive}
                      className="w-full"
                    >
                      {uploading ? (
                        <Spinner className="size-3.5" aria-hidden="true" />
                      ) : (
                        <Upload />
                      )}
                      <span>
                        {uploading
                          ? '正在处理并生成页图...'
                          : uploadBlockedBySensitive
                            ? '敏感证照需敏感权限方可上传或替换'
                            : uploadFile
                              ? '③ 确认上传到资质证照库'
                              : '请先在上方选择文件'}
                      </span>
                    </Button>
                  </FieldGroup>
                </CardContent>
              </section>
            </Card>
          )}

          {/* 当前分类已上传证照列表与多页预览 */}
          <Card asChild size="sm">
            <section>
              <CardHeader>
                <span className="text-sm font-semibold text-foreground">
                  已上传原件（{selectedSlotAssets.length}）
                </span>
              </CardHeader>

              <CardContent>
                {loadingAssets && selectedSlotAssets.length === 0 ? (
                  <Empty className="gap-1.5 px-3 py-6">
                    <Spinner className="size-5 text-primary" aria-hidden="true" />
                    <p className="text-xs text-muted-foreground">正在加载...</p>
                  </Empty>
                ) : selectedSlotAssets.length === 0 ? (
                  <Empty className="gap-2 px-3 py-6">
                    <FileImage className="size-7 text-muted-foreground/50" />
                    <p className="text-xs text-muted-foreground">尚未上传</p>
                  </Empty>
                ) : (
                  <div className="flex flex-col gap-3">
                    {selectedSlotAssets.map((asset) => {
                      const expiry = getAssetExpiry(asset);
                      const totalPages = Math.max(1, asset.page_count || 1);
                      const currentPage = Math.min(totalPages, Math.max(1, pageByAssetId[asset.id] || 1));
                      const blockedPreview = authRequired && !canSensitive && asset.is_sensitive;
                      const canManageAsset = canWrite && (!asset.is_sensitive || canSensitive);
                      const isEditing = canManageAsset && editingAssetId === asset.id;
                      const confirmingDelete = canManageAsset && deleteConfirmId === asset.id;

                      return (
                        <div
                          className="rounded-md border bg-card p-3"
                          key={asset.id}
                        >
                          <div className="mb-2 flex justify-between items-start gap-2">
                            <div className="min-w-0">
                              <div className="text-sm font-semibold break-words text-foreground">
                                {asset.title}
                              </div>
                              <div className="mt-1 flex flex-wrap items-center gap-1.5">
                                {expiry && <Badge variant={expiry.tone}>{expiry.label}</Badge>}
                                {/* 分类本身已标注敏感时不再重复，仅提示手动标记为敏感的证照 */}
                                {asset.is_sensitive && !selectedSlotMeta.sensitive && (
                                  <Badge variant="warning">
                                    <Lock />
                                    敏感
                                  </Badge>
                                )}
                                <span className="text-2xs text-muted-foreground">
                                  {totalPages} 页{asset.file_size ? ` · ${formatBytes(asset.file_size)}` : ''}
                                </span>
                              </div>
                            </div>

                            {canManageAsset && (
                              <div className="flex shrink-0 items-center gap-1">
                                <Tooltip content="编辑证照信息">
                                  <Button
                                    variant="ghost"
                                    size="icon-sm"
                                    type="button"
                                    onClick={() => {
                                      if (isEditing) {
                                        setEditingAssetId(null);
                                        setAssetActionError(null);
                                      } else {
                                        handleStartEditAsset(asset);
                                      }
                                    }}
                                    aria-label={`编辑证照「${asset.title}」`}
                                    aria-expanded={isEditing}
                                    className="size-6.5"
                                  >
                                    <Edit3 />
                                  </Button>
                                </Tooltip>
                                <Tooltip content="删除证照">
                                  <Button
                                    variant="ghost"
                                    size="icon-sm"
                                    type="button"
                                    onClick={() => {
                                      setDeleteConfirmId(confirmingDelete ? null : asset.id);
                                      setAssetActionError(null);
                                    }}
                                    aria-label={`删除证照「${asset.title}」`}
                                    className="size-6.5"
                                  >
                                    <Trash2 className="text-destructive" />
                                  </Button>
                                </Tooltip>
                              </div>
                            )}
                          </div>

                          {/* 多页图片预览 */}
                          {blockedPreview ? (
                            <div
                              className="mb-2 rounded-sm border border-dashed border-warning-border bg-warning-soft px-3 py-6 text-center text-xs text-warning-strong"
                            >
                              <Lock className="mx-auto mt-0 mb-1.5 size-5" />
                              <div>敏感身份原件已受隐私保护，导出标书时系统将自动完成贴图</div>
                            </div>
                          ) : (
                            <div
                              className="mb-2 overflow-hidden rounded-sm border bg-muted/50"
                            >
                              <div
                                className="relative flex h-47.5 items-center justify-center p-1.5 cursor-zoom-in"
                                role="button"
                                tabIndex={0}
                                aria-label={`放大查看「${asset.title}」第 ${currentPage} 页`}
                                onClick={() => setLightbox({ asset, pageNo: currentPage })}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault();
                                    setLightbox({ asset, pageNo: currentPage });
                                  }
                                }}
                              >
                                {brokenImgKeys[`detail:${asset.id}:${currentPage}`] ? (
                                  <div className="text-center text-xs text-muted-foreground">
                                    <FileImage className="mx-auto mt-0 mb-1.5 size-6" />
                                    <div>图片预览暂时无法加载，请点击上方刷新重试</div>
                                  </div>
                                ) : (
                                  <img
                                    className="max-w-full max-h-full object-contain"
                                    src={companyApi.getAssetPageUrl(
                                      asset.id,
                                      currentPage,
                                      asset.updated_at || asset.created_at || undefined,
                                    )}
                                    alt={`${asset.title} 第 ${currentPage} 页`}
                                    onError={() =>
                                      setBrokenImgKeys((prev) => ({
                                        ...prev,
                                        [`detail:${asset.id}:${currentPage}`]: true,
                                      }))
                                    }
                                  />
                                )}
                                <span className="absolute top-2 right-2 inline-flex items-center gap-1 rounded-full bg-foreground/65 px-2 py-0.5 text-2xs text-primary-foreground">
                                  <ZoomIn className="size-3" />
                                  放大
                                </span>
                              </div>

                              {totalPages > 1 && (
                                <PaginationBar
                                  page={currentPage}
                                  totalPages={totalPages}
                                  onPageChange={(pageNo) =>
                                    setPageByAssetId((prev) => ({
                                      ...prev,
                                      [asset.id]: pageNo,
                                    }))
                                  }
                                  className="border-t bg-card px-2 py-1.5"
                                  aria-label={`「${asset.title}」页码`}
                                />
                              )}
                            </div>
                          )}

                          {/* 元数据展示或编辑 */}
                          {isEditing ? (
                            <div
                              className="flex flex-col gap-2 border-t border-t-muted pt-2"
                            >
                              <Input
                                size="sm"
                                type="text"
                                aria-label="证照标题"
                                value={editDraft.title || ''}
                                onChange={(e) => setEditDraft((p) => ({ ...p, title: e.target.value }))}
                                placeholder="证照标题"
                              />
                              <div className="grid grid-cols-1 gap-1.5 md:grid-cols-[1fr_1fr]">
                                <Input
                                  size="sm"
                                  type="text"
                                  aria-label="证书编号"
                                  value={editDraft.cert_no || ''}
                                  onChange={(e) => setEditDraft((p) => ({ ...p, cert_no: e.target.value }))}
                                  placeholder="证书编号"
                                />
                                <Input
                                  size="sm"
                                  type="text"
                                  aria-label="发证机构"
                                  value={editDraft.issued_by || ''}
                                  onChange={(e) => setEditDraft((p) => ({ ...p, issued_by: e.target.value }))}
                                  placeholder="发证机构"
                                />
                              </div>
                              <div className="grid grid-cols-1 gap-1.5 md:grid-cols-[1fr_1fr]">
                                <Field className="gap-1">
                                  <FieldLabel htmlFor={`company-asset-edit-issue-date-${asset.id}`} className="text-2xs">
                                    发证日期
                                  </FieldLabel>
                                  <Input
                                    id={`company-asset-edit-issue-date-${asset.id}`}
                                    size="sm"
                                    type="date"
                                    value={/^\d{4}-\d{2}-\d{2}$/.test(editDraft.issue_date || '') ? editDraft.issue_date || '' : ''}
                                    onChange={(e) => setEditDraft((p) => ({ ...p, issue_date: e.target.value }))}
                                  />
                                </Field>
                                <Field className="gap-1">
                                  <div className="flex items-center justify-between gap-1">
                                    <FieldLabel htmlFor={`company-asset-edit-expires-at-${asset.id}`} className="text-2xs">
                                      有效期至
                                    </FieldLabel>
                                    <div className="inline-flex items-center gap-1.5">
                                      <Checkbox
                                        id={`company-asset-edit-permanent-${asset.id}`}
                                        checked={editDraft.expires_at === '长期' || editDraft.expires_at === '长期有效'}
                                        onCheckedChange={(value) =>
                                          setEditDraft((p) => ({
                                            ...p,
                                            expires_at: value === true ? '长期' : '',
                                          }))
                                        }
                                      />
                                      <Label
                                        htmlFor={`company-asset-edit-permanent-${asset.id}`}
                                        className="cursor-pointer text-2xs font-normal"
                                      >
                                        长期有效
                                      </Label>
                                    </div>
                                  </div>
                                  <Input
                                    id={`company-asset-edit-expires-at-${asset.id}`}
                                    size="sm"
                                    type="date"
                                    disabled={editDraft.expires_at === '长期' || editDraft.expires_at === '长期有效'}
                                    value={/^\d{4}-\d{2}-\d{2}$/.test(editDraft.expires_at || '') ? editDraft.expires_at || '' : ''}
                                    onChange={(e) => setEditDraft((p) => ({ ...p, expires_at: e.target.value }))}
                                  />
                                </Field>
                              </div>
                              <Input
                                size="sm"
                                type="text"
                                aria-label="备注"
                                value={editDraft.notes || ''}
                                onChange={(e) => setEditDraft((p) => ({ ...p, notes: e.target.value }))}
                                placeholder="备注"
                              />
                              <Field orientation="horizontal" className="items-start gap-1.5">
                                <Checkbox
                                  id={`company-asset-edit-sensitive-${asset.id}`}
                                  checked={Boolean(editDraft.is_sensitive)}
                                  disabled={!canSensitive}
                                  onCheckedChange={(value) => setEditDraft((p) => ({ ...p, is_sensitive: value === true }))}
                                  className="mt-0.5"
                                />
                                <FieldLabel
                                  htmlFor={`company-asset-edit-sensitive-${asset.id}`}
                                  className="cursor-pointer text-xs font-normal"
                                >
                                  标记为敏感身份原件（团队模式下限制无权成员预览）
                                </FieldLabel>
                              </Field>
                              <div className="flex justify-end gap-1.5">
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  type="button"
                                  disabled={savingEdit}
                                  onClick={() => {
                                    setEditingAssetId(null);
                                    setAssetActionError(null);
                                  }}
                                >
                                  取消
                                </Button>
                                <Button
                                  variant="primary"
                                  size="sm"
                                  type="button"
                                  disabled={savingEdit}
                                  onClick={() => void handleSaveEditAsset(asset.id)}
                                >
                                  {savingEdit ? '保存中...' : '保存'}
                                </Button>
                              </div>
                            </div>
                          ) : (
                            <div className="flex flex-col gap-1 text-xs text-muted-foreground">
                              {asset.cert_no && <div>编号：{asset.cert_no}</div>}
                              {asset.issued_by && <div>发证机构：{asset.issued_by}</div>}
                              {asset.issue_date && <div>发证日期：{asset.issue_date}</div>}
                              {asset.notes && <div>备注：{asset.notes}</div>}
                              {selectedSlotMeta.multi_allowed && asset.title && (
                                <div className="mt-1">
                                  <Button
                                    variant="chip"
                                    size="sm"
                                    type="button"
                                    onClick={() =>
                                      void handleCopy(`[[证照:${asset.slot_key}:${asset.title}]]`)
                                    }
                                    className={cn(COPY_CHIP_CLASS, 'gap-1 px-2 py-0.5')}
                                  >
                                    <span>精准引用：</span>
                                    <code className="font-mono break-all text-primary">
                                      {`[[证照:${asset.slot_key}:${asset.title}]]`}
                                    </code>
                                    {copiedText === `[[证照:${asset.slot_key}:${asset.title}]]` ? (
                                      <Check className="size-3 text-success" />
                                    ) : (
                                      <Copy className="size-3 text-muted-foreground/70" />
                                    )}
                                  </Button>
                                </div>
                              )}
                            </div>
                          )}

                          {confirmingDelete && (
                            <div
                              className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-dashed border-t-destructive-border pt-2"
                            >
                              <span className="text-xs text-destructive">
                                确认永久删除此证照原件？
                              </span>
                              <div className="flex gap-1.5">
                                <Button
                                  variant="danger"
                                  size="sm"
                                  type="button"
                                  onClick={() => void handleDeleteAsset(asset.id)}
                                  disabled={deletingId === asset.id}
                                  className="h-6 px-2 py-0"
                                >
                                  {deletingId === asset.id ? '删除中' : '确认'}
                                </Button>
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  type="button"
                                  onClick={() => setDeleteConfirmId(null)}
                                  disabled={deletingId === asset.id}
                                  className="h-6 px-2 py-0"
                                >
                                  取消
                                </Button>
                              </div>
                            </div>
                          )}

                          {/* 编辑/保存/删除失败提示就近显示在本卡片内 */}
                          {assetActionError?.assetId === asset.id && (
                            <Alert variant="danger" size="sm" className="mt-2" role="alert">
                              <AlertDescription>{assetActionError.message}</AlertDescription>
                            </Alert>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </CardContent>
            </section>
          </Card>
        </div>
      </div>
      </>
      )}

      {/* 原件大图灯箱预览 */}
      <Dialog
        open={Boolean(lightbox)}
        onOpenChange={(next) => {
          if (!next) setLightbox(null);
        }}
      >
        {lightbox && (
          <DialogContent size="xl" closeLabel="关闭预览">
            <DialogHeader className="flex-row flex-wrap items-center gap-2">
              <DialogTitle className="min-w-0 break-words md:text-base">
                {lightbox.asset.title}
                <span className="sr-only"> 原件预览</span>
              </DialogTitle>
              <Badge variant="neutral">
                第 {lightbox.pageNo} / {Math.max(1, lightbox.asset.page_count || 1)} 页
              </Badge>
            </DialogHeader>

            <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-foreground p-2.5 md:p-4">
              <img
                className="max-h-[72vh] max-w-full object-contain"
                src={companyApi.getAssetPageUrl(
                  lightbox.asset.id,
                  lightbox.pageNo,
                  lightbox.asset.updated_at || lightbox.asset.created_at || undefined,
                )}
                alt={`${lightbox.asset.title} 第 ${lightbox.pageNo} 页`}
              />
            </div>

            {(lightbox.asset.page_count || 1) > 1 && (
              <PaginationBar
                page={lightbox.pageNo}
                totalPages={lightbox.asset.page_count || 1}
                onPageChange={(pageNo) =>
                  setLightbox((prev) => (prev ? { ...prev, pageNo } : null))
                }
                className="shrink-0 border-t bg-card px-4 py-2.5"
                aria-label="预览页码"
              />
            )}
          </DialogContent>
        )}
      </Dialog>
    </div>
  );
}
