import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FileImage,
  Upload,
  ShieldAlert,
  ShieldCheck,
  Lock,
  Copy,
  Check,
  Trash2,
  Edit3,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  ChevronUp,
  ZoomIn,
  X,
  Plus,
  Loader2,
  AlertTriangle,
  Clock,
  CheckCircle2,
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
  validateCustomSlotKey,
  validatePdfPageRangeInput,
  type AssetSlotMeta,
  type CompanyAsset,
  type CompanyAssetUpdate,
  type CompanyProfile,
} from '../../services/companyApi';
import { useAppStore } from '../../stores/appStore';
import { useResponsive } from '../../hooks/useResponsive';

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

type AssetFilterMode = 'all' | 'uploaded' | 'valid' | 'missing' | 'expiring_soon' | 'expired' | 'sensitive';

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

const CATEGORY_ORDER = [
  '基础核心证照',
  '身份敏感原件',
  '体系与行业资质',
  '信用财务与完税',
  '其他证照',
  '自定义证照槽位',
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

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const detailPanelRef = useRef<HTMLDivElement | null>(null);

  const loadAssets = useCallback(async (profileId: string) => {
    if (!profileId) {
      setAssets([]);
      return;
    }
    setLoadingAssets(true);
    setLoadError(null);
    setBrokenImgKeys({});
    try {
      const res = await companyApi.listAssets(profileId);
      setAssets(Array.isArray(res.data?.assets) ? res.data.assets : []);
    } catch (err: unknown) {
      setLoadError(getApiErrorMessage(err, '加载企业证照库失败'));
    } finally {
      setLoadingAssets(false);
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
          category: '自定义证照槽位',
          sensitive: Boolean(asset.is_sensitive),
          multi_allowed: true,
          description: '用户自定义证照槽位',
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

  const kpiStats = useMemo(() => {
    let validCount = 0;
    let expiringSoonCount = 0;
    let expiredCount = 0;
    let sensitiveCount = 0;
    for (const asset of assets) {
      const meta = formatExpiryMeta(asset.expiry_status, asset.expires_at, asset.days_remaining);
      if (meta.status === 'expired') expiredCount += 1;
      else if (meta.status === 'expiring_soon') expiringSoonCount += 1;
      else validCount += 1;
      if (asset.is_sensitive) sensitiveCount += 1;
    }
    return {
      total: assets.length,
      validCount,
      expiringSoonCount,
      expiredCount,
      sensitiveCount,
    };
  }, [assets]);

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

      if (filterMode === 'uploaded') return list.length > 0;
      if (filterMode === 'valid') {
        return list.some((a) => {
          const st = formatExpiryMeta(a.expiry_status, a.expires_at, a.days_remaining).status;
          return st === 'valid' || st === 'permanent';
        });
      }
      if (filterMode === 'missing') return list.length === 0;
      if (filterMode === 'sensitive') return slot.sensitive || list.some((a) => a.is_sensitive);
      if (filterMode === 'expired') {
        return list.some(
          (a) => formatExpiryMeta(a.expiry_status, a.expires_at, a.days_remaining).status === 'expired',
        );
      }
      if (filterMode === 'expiring_soon') {
        return list.some(
          (a) =>
            formatExpiryMeta(a.expiry_status, a.expires_at, a.days_remaining).status ===
            'expiring_soon',
        );
      }
      return true;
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
      category: '自定义证照槽位',
      sensitive: false,
      multi_allowed: true,
      description: '自定义槽位证照原件',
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
        setUploadError('请输入自定义证照名称，如：软件著作权登记证书');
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
        `已上传「${uploaded?.title || effectiveTitle}」（共 ${uploaded?.page_count || 1} 页高清原件${rangeSuffix}，仅本地保密保存、不入向量库）`,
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
    setEditingAssetId(asset.id);
    setDeleteConfirmId(null);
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
    const rawExpiry = (editDraft.expires_at || '').trim();
    if (
      rawExpiry &&
      rawExpiry !== '长期' &&
      rawExpiry !== '长期有效' &&
      !/^\d{4}-\d{2}-\d{2}$/.test(rawExpiry)
    ) {
      setLoadError('有效期格式不正确，请选择具体日期（YYYY-MM-DD）或勾选「长期有效」');
      return;
    }
    setSavingEdit(true);
    setLoadError(null);
    try {
      await companyApi.updateAsset(assetId, editDraft);
      setEditingAssetId(null);
      await loadAssets(selectedProfileId);
      await onProfilesChanged(selectedProfileId);
    } catch (err: unknown) {
      setLoadError(getApiErrorMessage(err, '更新证照信息失败'));
    } finally {
      setSavingEdit(false);
    }
  };

  const handleDeleteAsset = async (assetId: string) => {
    if (!canWrite) return;
    setDeletingId(assetId);
    setLoadError(null);
    try {
      await companyApi.deleteAsset(assetId);
      setDeleteConfirmId(null);
      await loadAssets(selectedProfileId);
      await onProfilesChanged(selectedProfileId);
    } catch (err: unknown) {
      setLoadError(getApiErrorMessage(err, '删除证照失败'));
    } finally {
      setDeletingId(null);
    }
  };

  if (profiles.length === 0) {
    return (
      <section className="bm-card bm-empty" style={{ padding: '56px 24px' }}>
        <FileImage size={42} color="var(--color-border-strong)" style={{ marginBottom: '12px' }} />
        <div style={{ fontSize: '15px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '6px' }}>
          {canWrite ? '请先创建企业基础档案，再上传证照原件' : '尚未建立企业证照库'}
        </div>
        <div style={{ fontSize: '13px', color: 'var(--color-text-secondary)', marginBottom: '18px' }}>
          {canWrite
            ? '每份营业执照、身份证正反面、ISO 资质证书均归属于具体的投标主体企业档案。'
            : '管理员维护企业基础档案并上传证照原件后，您在编写与导出标书时即可直接引用自动贴图。'}
        </div>
        {onSwitchToProfile && (
          <button type="button" onClick={onSwitchToProfile} className="bm-btn bm-btn-primary">
            <Building2 size={14} />
            <span>{canWrite ? '前往创建企业档案' : '查看企业基础档案'}</span>
          </button>
        )}
      </section>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      {/* 顶部主体选择器 + 隐私说明 */}
      <section className="bm-card bm-card-pad-sm">
        <div className="bm-toolbar">
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', flex: '1 1 240px', minWidth: 0 }}>
            <FileImage size={16} color="var(--color-primary)" />
            <span style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)' }}>
              当前企业证照库
            </span>
            <select
              aria-label="切换企业证照库所属企业"
              value={selectedProfileId}
              onChange={(e) => onSelectProfile(e.target.value)}
              className="bm-select bm-select-sm"
              style={{
                width: isMobile ? '100%' : 'auto',
                minWidth: isMobile ? 0 : '220px',
                maxWidth: isMobile ? '100%' : '340px',
                fontWeight: 600,
              }}
            >
              {profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                  {p.is_default ? '（默认主体）' : ''}
                </option>
              ))}
            </select>
            <span className="bm-badge bm-badge-success">
              <ShieldCheck size={11} />
              原件独立保存 · 导出自动贴图与加水印
            </span>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <button
              type="button"
              onClick={() => void loadAssets(selectedProfileId)}
              disabled={loadingAssets}
              title="刷新证照列表"
              className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
            >
              <RefreshCw size={13} style={loadingAssets ? { animation: 'spin 1s linear infinite' } : undefined} />
            </button>
            {onOpenAdvisor && (
              <button
                type="button"
                onClick={onOpenAdvisor}
                className="bm-btn bm-btn-ghost bm-btn-sm"
              >
                <HelpCircle size={13} />
                <span>文件放哪儿？</span>
              </button>
            )}
            {canWrite && (
              <button
                type="button"
                onClick={() => {
                  const nextOpen = !showUploadBox;
                  setShowUploadBox(nextOpen);
                  setUploadError(null);
                  setUploadSuccess(null);
                  if (nextOpen && isMobile) {
                    window.requestAnimationFrame(() => {
                      detailPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                    });
                  }
                }}
                className="bm-btn bm-btn-primary bm-btn-sm"
              >
                <Upload size={13} />
                <span>{showUploadBox ? '收起上传区' : '上传证照原件'}</span>
              </button>
            )}
          </div>
        </div>
      </section>

      {!canWrite && (
        <div className="bm-callout bm-callout-info">
          <Lock size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
          <div>
            企业公共资料库（只读）：编写与导出标书时可直接复制标签引用证照，系统会自动贴图与加水印；如需新增或变更证照请联系管理员。
          </div>
        </div>
      )}

      {/* KPI 状态概览卡片（可点击筛选） */}
      <div className="bm-kpi-grid">
        <button
          type="button"
          onClick={() => setFilterMode(filterMode === 'uploaded' ? 'all' : 'uploaded')}
          className={`bm-kpi-card bm-kpi-accent-primary is-interactive${filterMode === 'uploaded' ? ' is-active' : ''}`}
        >
          <div className="bm-kpi-head">
            <span className="bm-kpi-label">已入库证照原件</span>
            <span className="bm-kpi-icon" style={{ background: 'var(--color-primary-light)', color: 'var(--color-primary)' }}>
              <FileImage size={15} />
            </span>
          </div>
          <div className="bm-kpi-value">{kpiStats.total}</div>
          <div className="bm-kpi-meta">
            覆盖 {assetsBySlot.size} / {standardSlots.length} 个标准槽位
          </div>
        </button>

        <button
          type="button"
          onClick={() => setFilterMode(filterMode === 'valid' ? 'all' : 'valid')}
          className={`bm-kpi-card bm-kpi-accent-success is-interactive${filterMode === 'valid' ? ' is-active' : ''}`}
        >
          <div className="bm-kpi-head">
            <span className="bm-kpi-label">有效 / 长期证照</span>
            <span className="bm-kpi-icon" style={{ background: 'var(--color-success-light)', color: 'var(--color-success)' }}>
              <CheckCircle2 size={15} />
            </span>
          </div>
          <div className="bm-kpi-value">{kpiStats.validCount}</div>
          <div className="bm-kpi-meta">可直接用于导出贴图与项目水印</div>
        </button>

        <button
          type="button"
          onClick={() => setFilterMode(filterMode === 'expiring_soon' ? 'all' : 'expiring_soon')}
          className={`bm-kpi-card bm-kpi-accent-warning is-interactive${filterMode === 'expiring_soon' ? ' is-active' : ''}`}
        >
          <div className="bm-kpi-head">
            <span className="bm-kpi-label">30 天内即将到期</span>
            <span className="bm-kpi-icon" style={{ background: 'var(--color-warning-light)', color: 'var(--color-warning)' }}>
              <Clock size={15} />
            </span>
          </div>
          <div className="bm-kpi-value">{kpiStats.expiringSoonCount}</div>
          <div className="bm-kpi-meta">建议提前续期避免投标前失效</div>
        </button>

        <button
          type="button"
          onClick={() => setFilterMode(filterMode === 'expired' ? 'all' : 'expired')}
          className={`bm-kpi-card bm-kpi-accent-danger is-interactive${filterMode === 'expired' ? ' is-active' : ''}`}
        >
          <div className="bm-kpi-head">
            <span className="bm-kpi-label">已过期（导出将拦截）</span>
            <span className="bm-kpi-icon" style={{ background: 'var(--color-danger-light)', color: 'var(--color-danger)' }}>
              <AlertTriangle size={15} />
            </span>
          </div>
          <div className="bm-kpi-value">{kpiStats.expiredCount}</div>
          <div className="bm-kpi-meta">标书引用已过期证照时默认拦截导出</div>
        </button>
      </div>

      {loadError && (
        <div className="bm-callout bm-callout-danger">
          <ShieldAlert size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
          <span>{loadError}</span>
        </div>
      )}

      {/* 筛选与搜索条 */}
      <div className="bm-toolbar">
        <div className={isMobile ? 'bm-segmented bm-scroll-tabs' : 'bm-segmented'} role="tablist" aria-label="证照状态筛选">
          {[
            { id: 'all' as const, label: '全部证照' },
            { id: 'uploaded' as const, label: '已上传' },
            { id: 'valid' as const, label: '有效 / 长期' },
            { id: 'missing' as const, label: '待补传' },
            { id: 'sensitive' as const, label: '敏感身份原件' },
            { id: 'expiring_soon' as const, label: '即将到期' },
            { id: 'expired' as const, label: '已过期' },
          ].map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setFilterMode(item.id)}
              className={`bm-segmented-item${filterMode === item.id ? ' is-active' : ''}`}
            >
              {item.label}
            </button>
          ))}
        </div>

        <div className="bm-search-box" style={{ width: isMobile ? '100%' : '240px', minWidth: isMobile ? 0 : undefined }}>
          <span className="bm-search-icon">
            <Search size={13} />
          </span>
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="搜索槽位、证书名或编号..."
            className="bm-input bm-input-sm"
          />
        </div>
      </div>

      {/* 主体两栏：左侧标准槽位状态网格 + 右侧所选槽位详情/上传/预览 */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : 'minmax(0, 1.35fr) minmax(340px, 1fr)',
          gap: isMobile ? '14px' : '18px',
          alignItems: 'start',
        }}
      >
        {/* 左栏：分组证照槽位卡片 */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', minWidth: 0 }}>
          {loadingAssets && assets.length === 0 ? (
            <section className="bm-card bm-empty" style={{ padding: '44px 16px' }}>
              <Loader2 size={22} style={{ marginBottom: '8px', animation: 'spin 1s linear infinite' }} />
              <span style={{ fontSize: '13px' }}>正在加载企业证照原件...</span>
            </section>
          ) : groupedSlots.length === 0 ? (
            <section className="bm-card bm-empty" style={{ padding: '44px 16px', fontSize: '13px' }}>
              当前筛选条件下暂无匹配槽位
            </section>
          ) : (
            groupedSlots.map(([category, categorySlots]) => (
              <section key={category} className="bm-card bm-card-pad-sm">
                <div className="bm-card-header" style={{ marginBottom: '10px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <h3 className="bm-section-title" style={{ fontSize: '14px' }}>
                      {category === '身份敏感原件' && (
                        <Lock size={14} color="var(--color-warning-hover)" />
                      )}
                      <span>{category}</span>
                    </h3>
                    <span className="bm-tab-count">{categorySlots.length}</span>
                  </div>
                  {category === '身份敏感原件' && (
                    <span className="bm-badge bm-badge-warning">本地加密隔离 · 暗标自动禁贴</span>
                  )}
                </div>

                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: isMobile ? '1fr' : 'repeat(auto-fill, minmax(min(100%, 225px), 1fr))',
                    gap: '10px',
                  }}
                >
                  {categorySlots.map((slot) => {
                    const slotList = assetsBySlot.get(slot.slot_key) || [];
                    const isSelected = slot.slot_key === selectedSlotKey;
                    const firstAsset = slotList[0] || null;
                    const hasExpired = slotList.some(
                      (a) =>
                        formatExpiryMeta(a.expiry_status, a.expires_at, a.days_remaining).status ===
                        'expired',
                    );
                    const hasSoon = slotList.some(
                      (a) =>
                        formatExpiryMeta(a.expiry_status, a.expires_at, a.days_remaining).status ===
                        'expiring_soon',
                    );
                    const certTag = buildCertTag(slot.slot_key);
                    const isCopied = copiedText === certTag;
                    const canPreviewThumb =
                      firstAsset && !(authRequired && !canSensitive && firstAsset.is_sensitive);

                    return (
                      <div
                        key={slot.slot_key}
                        onClick={() => handleSelectSlot(slot, false)}
                        role="button"
                        tabIndex={0}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            handleSelectSlot(slot, false);
                          }
                        }}
                        style={{
                          padding: '11px 12px',
                          borderRadius: 'var(--radius-md)',
                          border: `1px solid ${
                            isSelected
                              ? 'var(--color-primary)'
                              : hasExpired
                                ? 'var(--color-danger-border)'
                                : slotList.length > 0
                                  ? 'var(--color-border-strong)'
                                  : 'var(--color-border)'
                          }`,
                          background: isSelected ? '#f8fbff' : 'var(--color-surface)',
                          boxShadow: isSelected ? '0 0 0 2px rgba(37, 99, 235, 0.12)' : 'none',
                          cursor: 'pointer',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '8px',
                          transition: 'all var(--transition-fast)',
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '6px' }}>
                          <div style={{ minWidth: 0 }}>
                            <div
                              style={{
                                fontSize: '13px',
                                fontWeight: 600,
                                color: 'var(--color-text)',
                                lineHeight: 1.35,
                              }}
                            >
                              {slot.label}
                            </div>
                          </div>

                          {slotList.length === 0 ? (
                            <span className="bm-badge bm-badge-neutral">未上传</span>
                          ) : hasExpired ? (
                            <span className="bm-badge bm-badge-danger">已过期</span>
                          ) : hasSoon ? (
                            <span className="bm-badge bm-badge-warning">即将到期</span>
                          ) : (
                            <span className="bm-badge bm-badge-success">
                              已传{slotList.length > 1 ? ` ${slotList.length} 份` : ''}
                            </span>
                          )}
                        </div>

                        {/* 缩略图预览区 */}
                        {firstAsset ? (
                          canPreviewThumb ? (
                            <div
                              style={{
                                height: '82px',
                                borderRadius: 'var(--radius-sm)',
                                border: '1px solid var(--color-border)',
                                background: 'var(--color-surface-subtle)',
                                overflow: 'hidden',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                position: 'relative',
                              }}
                            >
                              {brokenImgKeys[`thumb:${firstAsset.id}`] ? (
                                <div style={{ fontSize: '11.5px', color: 'var(--color-text-muted)', textAlign: 'center', padding: '6px' }}>
                                  <FileImage size={18} style={{ margin: '0 auto 4px' }} />
                                  <div>预览加载失败</div>
                                </div>
                              ) : (
                                <img
                                  src={companyApi.getAssetPageUrl(
                                    firstAsset.id,
                                    1,
                                    firstAsset.updated_at || firstAsset.created_at || undefined,
                                  )}
                                  alt={firstAsset.title}
                                  onError={() =>
                                    setBrokenImgKeys((prev) => ({ ...prev, [`thumb:${firstAsset.id}`]: true }))
                                  }
                                  style={{
                                    maxWidth: '100%',
                                    maxHeight: '100%',
                                    objectFit: 'contain',
                                  }}
                                  loading="lazy"
                                />
                              )}
                              {firstAsset.page_count > 1 && (
                                <span
                                  style={{
                                    position: 'absolute',
                                    right: '5px',
                                    bottom: '5px',
                                    fontSize: '10.5px',
                                    padding: '1px 6px',
                                    borderRadius: '999px',
                                    background: 'rgba(15, 23, 42, 0.72)',
                                    color: '#ffffff',
                                  }}
                                >
                                  共 {firstAsset.page_count} 页
                                </span>
                              )}
                            </div>
                          ) : (
                            <div
                              style={{
                                height: '82px',
                                borderRadius: 'var(--radius-sm)',
                                border: '1px dashed var(--color-warning-border)',
                                background: 'var(--color-warning-light)',
                                display: 'flex',
                                flexDirection: 'column',
                                alignItems: 'center',
                                justifyContent: 'center',
                                gap: '4px',
                                fontSize: '11.5px',
                                color: 'var(--color-warning-hover)',
                              }}
                            >
                              <Lock size={15} />
                              <span>敏感身份原件已受隐私保护</span>
                            </div>
                          )
                        ) : (
                          <div
                            style={{
                              fontSize: '11.5px',
                              color: 'var(--color-text-secondary)',
                              lineHeight: 1.45,
                              minHeight: '34px',
                            }}
                          >
                            {slot.description}
                          </div>
                        )}

                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: '6px',
                            marginTop: 'auto',
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' }}>
                            {slot.sensitive && (
                              <span
                                style={{
                                  fontSize: '10.5px',
                                  padding: '1px 5px',
                                  borderRadius: '4px',
                                  background: 'var(--color-warning-light)',
                                  color: 'var(--color-warning-hover)',
                                  border: '1px solid var(--color-warning-border)',
                                }}
                              >
                                敏感
                              </span>
                            )}
                            {slot.multi_allowed && (
                              <span
                                style={{
                                  fontSize: '10.5px',
                                  padding: '1px 5px',
                                  borderRadius: '4px',
                                  background: 'var(--color-surface-muted)',
                                  color: 'var(--color-text-secondary)',
                                }}
                              >
                                可多份
                              </span>
                            )}
                          </div>

                          <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleCopy(certTag);
                              }}
                              title={`复制 ${certTag}`}
                              className="bm-btn bm-btn-ghost bm-btn-sm"
                              style={{ height: '24px', padding: '0 6px', fontSize: '11px' }}
                            >
                              {isCopied ? <Check size={11} color="var(--color-success)" /> : <Copy size={11} />}
                              <span>{isCopied ? '已复制' : '标签'}</span>
                            </button>
                            {canWrite && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleSelectSlot(slot, true);
                                }}
                                className="bm-btn bm-btn-soft bm-btn-sm"
                                style={{ height: '24px', padding: '0 7px', fontSize: '11px' }}
                              >
                                {slotList.length > 0 ? (slot.multi_allowed ? '新增' : '替换') : '上传'}
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            ))
          )}
        </div>

        {/* 右栏：当前槽位详情、上传表单与多页预览 */}
        <div
          ref={detailPanelRef}
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: '14px',
            minWidth: 0,
            position: isMobile ? 'static' : 'sticky',
            top: isMobile ? undefined : '12px',
          }}
        >
          {/* 所选槽位标题卡 + 一键复制证照标签 */}
          <section className="bm-card bm-card-pad-sm">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '8px' }}>
              <div style={{ flex: '1 1 240px', minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                  <h3 style={{ fontSize: '15px', fontWeight: 700, color: 'var(--color-text)', margin: 0 }}>
                    {selectedSlotMeta.label}
                  </h3>
                  {selectedSlotMeta.sensitive && (
                    <span className="bm-badge bm-badge-warning">
                      <Lock size={11} />
                      敏感隔离
                    </span>
                  )}
                  {selectedSlotMeta.multi_allowed && (
                    <span className="bm-badge bm-badge-neutral">支持多份</span>
                  )}
                </div>
                <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '4px' }}>
                  {selectedSlotMeta.description}
                </p>
              </div>
              {canWrite && (
                <button
                  type="button"
                  onClick={() => {
                    setShowUploadBox((v) => !v);
                    setUploadError(null);
                    setUploadSuccess(null);
                  }}
                  className={`bm-btn bm-btn-sm ${showUploadBox ? 'bm-btn-secondary' : 'bm-btn-primary'}`}
                >
                  <Plus size={13} />
                  <span>{showUploadBox ? '收起上传' : '上传原件'}</span>
                </button>
              )}
            </div>

            <div
              style={{
                marginTop: '10px',
                paddingTop: '10px',
                borderTop: '1px solid var(--color-surface-muted)',
              }}
            >
              <button
                type="button"
                onClick={() => setShowManualTags((v) => !v)}
                className="bm-btn bm-btn-ghost bm-btn-sm"
                style={{
                  width: '100%',
                  justifyContent: 'space-between',
                  padding: '2px 4px',
                  height: 'auto',
                  fontSize: '12px',
                  color: 'var(--color-text-secondary)',
                }}
              >
                <span>高级：手动复制引用标签（导出会自动贴图，一般无需复制）</span>
                {showManualTags ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
              </button>

              {showManualTags && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '8px' }}>
                  <div style={{ fontSize: '11.5px', color: 'var(--color-text-muted)', lineHeight: 1.5 }}>
                    如需在「第 2 步 投标生成」正文编辑器中指定位置插图，点击下方标签复制粘贴即可。
                  </div>
                  {copyError && (
                    <div className="bm-callout bm-callout-warning" style={{ padding: '6px 9px', fontSize: '11.5px' }}>
                      <span>{copyError}</span>
                    </div>
                  )}
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      onClick={() => void handleCopy(buildCertTag(selectedSlotMeta.slot_key))}
                      className="bm-quick-chip"
                      style={{ padding: '4px 9px', fontSize: '11.5px', gap: '5px', maxWidth: '100%', flexWrap: 'wrap' }}
                    >
                      <code style={{ fontFamily: 'var(--font-mono)', color: 'var(--color-primary)', wordBreak: 'break-all' }}>
                        {buildCertTag(selectedSlotMeta.slot_key)}
                      </code>
                      {copiedText === buildCertTag(selectedSlotMeta.slot_key) ? (
                        <Check size={12} color="var(--color-success)" />
                      ) : (
                        <Copy size={12} color="var(--color-text-muted)" />
                      )}
                    </button>

                    {getCompositeIdTag(selectedSlotMeta.slot_key) && (
                      <button
                        type="button"
                        onClick={() => void handleCopy(getCompositeIdTag(selectedSlotMeta.slot_key)!)}
                        className="bm-quick-chip"
                        style={{ padding: '4px 9px', fontSize: '11.5px', gap: '5px', maxWidth: '100%', flexWrap: 'wrap' }}
                        title="正反面自动同页成对贴图快捷标签"
                      >
                        <span>正反面成对：</span>
                        <code style={{ fontFamily: 'var(--font-mono)', color: 'var(--color-primary)', wordBreak: 'break-all' }}>
                          {getCompositeIdTag(selectedSlotMeta.slot_key)}
                        </code>
                        {copiedText === getCompositeIdTag(selectedSlotMeta.slot_key) ? (
                          <Check size={12} color="var(--color-success)" />
                        ) : (
                          <Copy size={12} color="var(--color-text-muted)" />
                        )}
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          </section>

          {/* 上传证照原件表单（3 步清晰上传流，选填元数据默认折叠） */}
          {showUploadBox && canWrite && (
            <section className="bm-card bm-card-pad-sm" style={{ borderColor: 'var(--color-primary-border)' }}>
              <div className="bm-card-header" style={{ marginBottom: '8px' }}>
                <h4 className="bm-section-title" style={{ fontSize: '13.5px' }}>
                  <Upload size={14} color="var(--color-primary)" />
                  <span>上传证照 / 审计扫描件</span>
                </h4>
                <button
                  type="button"
                  onClick={() => setShowUploadBox(false)}
                  title="收起上传区"
                  className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                  style={{ width: '24px', height: '24px' }}
                >
                  <X size={13} />
                </button>
              </div>

              <div
                style={{
                  fontSize: '11.5px',
                  lineHeight: 1.55,
                  color: 'var(--color-text-secondary)',
                  background: 'var(--color-surface-subtle)',
                  border: '1px solid var(--color-border)',
                  borderRadius: 'var(--radius-sm)',
                  padding: '8px 10px',
                  marginBottom: '10px',
                }}
              >
                <div style={{ fontWeight: 600, color: 'var(--color-text)' }}>
                  上传步骤：① 选归属分类 → ② 选文件（PDF 可填页码范围） → ③ 点确认上传
                </div>
                <div style={{ marginTop: '2px' }}>
                  仅本地隔离保存，永不入参考文档库/向量库、不发外部 AI；导出自动加防盗水印，暗标自动屏蔽。
                </div>
              </div>

              <input
                ref={fileInputRef}
                type="file"
                accept={ALLOWED_ASSET_EXTS.join(',')}
                onChange={(e) => {
                  const picked = e.target.files?.[0] || null;
                  e.target.value = '';
                  handlePickFile(picked);
                }}
                style={{ display: 'none' }}
              />

              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                <div>
                  <label className="bm-label">① 归属证照分类</label>
                  <select
                    value={uploadSlotSelect}
                    onChange={(e) => {
                      const val = e.target.value;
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
                    className="bm-select bm-select-sm"
                  >
                    {allSlots.map((s) => (
                      <option key={s.slot_key} value={s.slot_key}>
                        {s.label}{s.sensitive ? ' [敏感保密]' : ''}
                      </option>
                    ))}
                    <option value={CUSTOM_SLOT_OPTION}>+ 新增自定义证照类型...</option>
                  </select>
                </div>

                {uploadSlotSelect === CUSTOM_SLOT_OPTION && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                    <div>
                      <label className="bm-label">
                        自定义证照类型名称 <span style={{ color: 'var(--color-danger)' }}>*</span>
                      </label>
                      <input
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
                        className="bm-input bm-input-sm"
                      />
                    </div>
                    <details style={{ fontSize: '11.5px', color: 'var(--color-text-muted)' }}>
                      <summary style={{ cursor: 'pointer', userSelect: 'none' }}>
                        高级：指定自定义内部编号（可选，默认自动生成）
                      </summary>
                      <input
                        type="text"
                        value={customSlotKey}
                        onChange={(e) => setCustomSlotKey(e.target.value)}
                        placeholder="留空自动生成；手动填写仅支持小写字母/数字/下划线"
                        className="bm-input bm-input-sm"
                        style={{ marginTop: '6px', fontFamily: 'var(--font-mono)' }}
                      />
                    </details>
                  </div>
                )}

                <div>
                  <label className="bm-label">② 选择图片或扫描版 PDF</label>
                  <div
                    onClick={() => !uploading && fileInputRef.current?.click()}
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
                    style={{
                      border: `1.5px dashed ${isDragOver ? 'var(--color-primary)' : uploadFile ? 'var(--color-primary-border)' : 'var(--color-border-strong)'}`,
                      borderRadius: 'var(--radius-md)',
                      padding: '14px 12px',
                      textAlign: 'center',
                      background: isDragOver ? 'var(--color-primary-light)' : uploadFile ? '#f8fbff' : 'var(--color-surface-subtle)',
                      cursor: uploading ? 'not-allowed' : 'pointer',
                    }}
                  >
                    {uploadFile ? (
                      <div>
                        <div style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-primary-hover)', wordBreak: 'break-all' }}>
                          {uploadFile.name}
                        </div>
                        <div style={{ fontSize: '11.5px', color: 'var(--color-text-secondary)', marginTop: '3px' }}>
                          {formatBytes(uploadFile.size)} · 已选定，点击下方按钮确认上传（或点此更换文件）
                        </div>
                      </div>
                    ) : (
                      <>
                        <Upload size={20} color="var(--color-text-secondary)" style={{ margin: '0 auto 6px' }} />
                        <div style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text)' }}>
                          点击选择或拖拽证照/审计文件至此处
                        </div>
                        <div style={{ fontSize: '11.5px', color: 'var(--color-text-secondary)', marginTop: '3px', lineHeight: 1.45 }}>
                          支持 PNG / JPG / WEBP / PDF（≤50MB，当前分类单份最多 {currentUploadMaxPdfPages} 页，支持按页码范围截取）
                        </div>
                      </>
                    )}
                  </div>
                </div>

                {(isSelectedPdfFile || uploadSlotSelect === 'audit_report') && (
                  <div>
                    <label className="bm-label" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px' }}>
                      <span>PDF 页码范围（选填，留空传全本）</span>
                      {uploadPageRange.trim() && (
                        <button
                          type="button"
                          onClick={() => setUploadPageRange('')}
                          style={{
                            border: 'none',
                            background: 'transparent',
                            color: 'var(--color-text-muted)',
                            fontSize: '11px',
                            cursor: 'pointer',
                            padding: 0,
                          }}
                        >
                          清空（传全本）
                        </button>
                      )}
                    </label>
                    <input
                      type="text"
                      value={uploadPageRange}
                      onChange={(e) => {
                        setUploadPageRange(e.target.value);
                        if (uploadError) setUploadError(null);
                      }}
                      placeholder={`如 1-8,38-40（留空传全本，当前分类最多 ${currentUploadMaxPdfPages} 页）`}
                      className="bm-input bm-input-sm"
                    />
                    <div style={{ fontSize: '11px', color: 'var(--color-text-muted)', marginTop: '3px', lineHeight: 1.45 }}>
                      {uploadSlotSelect === 'audit_report'
                        ? `审计报告支持整本上传（≤${currentUploadMaxPdfPages} 页）；若标书只需审计意见、三表与注会证，填页码范围即可直接截取，无需额外拆分 PDF。`
                        : `当前分类单份最多 ${currentUploadMaxPdfPages} 页；长 PDF 可直接输入页码范围（如 1-5,18-20）只保留关键盖章页。`}
                    </div>
                  </div>
                )}

                <div>
                  <label className="bm-label">显示标题（选填，用于 Word 图题注）</label>
                  <input
                    type="text"
                    value={uploadTitle}
                    onChange={(e) => setUploadTitle(e.target.value)}
                    placeholder="如：2023年度财务审计报告 / 营业执照副本"
                    className="bm-input bm-input-sm"
                  />
                </div>

                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '6px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', fontSize: '11.5px', color: 'var(--color-text-secondary)' }}>
                    {uploadSensitive ? (
                      <span className="bm-badge bm-badge-warning">
                        <Lock size={10} />
                        敏感原件保护已开启
                      </span>
                    ) : (
                      <span className="bm-badge bm-badge-neutral">常规证照原件</span>
                    )}
                    <span>{uploadReplaceExisting ? '覆盖同分类旧件' : '保留旧件并追加'}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowMoreUploadFields((v) => !v)}
                    className="bm-btn bm-btn-ghost bm-btn-sm"
                    style={{ height: '24px', padding: '0 6px', fontSize: '11.5px' }}
                  >
                    <span>{showMoreUploadFields ? '收起选填项' : '有效期 / 编号 / 隐私设置（选填）'}</span>
                    {showMoreUploadFields ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                  </button>
                </div>

                {showMoreUploadFields && (
                  <div
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '9px',
                      padding: '10px',
                      borderRadius: 'var(--radius-sm)',
                      background: 'var(--color-surface-subtle)',
                      border: '1px solid var(--color-border)',
                    }}
                  >
                    <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: '8px' }}>
                      <div>
                        <label className="bm-label">证书编号（选填）</label>
                        <input
                          type="text"
                          value={uploadCertNo}
                          onChange={(e) => setUploadCertNo(e.target.value)}
                          placeholder="证书编号/注册号"
                          className="bm-input bm-input-sm"
                        />
                      </div>
                      <div>
                        <label className="bm-label">发证机构（选填）</label>
                        <input
                          type="text"
                          value={uploadIssuedBy}
                          onChange={(e) => setUploadIssuedBy(e.target.value)}
                          placeholder="发证单位/会计师事务所"
                          className="bm-input bm-input-sm"
                        />
                      </div>
                    </div>

                    <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: '8px' }}>
                      <div>
                        <label className="bm-label">发证/出具日期</label>
                        <input
                          type="date"
                          value={uploadIssueDate}
                          onChange={(e) => setUploadIssueDate(e.target.value)}
                          className="bm-input bm-input-sm"
                        />
                      </div>
                      <div>
                        <label className="bm-label" style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '4px' }}>
                          <span>有效期至</span>
                          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '11.5px', fontWeight: 400, cursor: 'pointer' }}>
                            <input
                              type="checkbox"
                              checked={uploadPermanent}
                              onChange={(e) => {
                                setUploadPermanent(e.target.checked);
                                if (e.target.checked) setUploadExpiresAt('');
                              }}
                            />
                            <span>长期有效</span>
                          </label>
                        </label>
                        <input
                          type="date"
                          value={uploadExpiresAt}
                          disabled={uploadPermanent}
                          onChange={(e) => setUploadExpiresAt(e.target.value)}
                          className="bm-input bm-input-sm"
                        />
                      </div>
                    </div>

                    <div>
                      <label className="bm-label">备注（选填，多份证照可用关键词区分）</label>
                      <input
                        type="text"
                        value={uploadNotes}
                        onChange={(e) => setUploadNotes(e.target.value)}
                        placeholder="如：2023年度审计报告 / 电子与智能化一级"
                        className="bm-input bm-input-sm"
                      />
                    </div>

                    <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '12px', color: 'var(--color-text-body)' }}>
                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={uploadSensitive}
                          onChange={(e) => setUploadSensitive(e.target.checked)}
                        />
                        <span>标记为敏感原件（团队模式下限制无权成员预览，不向 AI 暴露编号备注）</span>
                      </label>
                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={uploadReplaceExisting}
                          onChange={(e) => setUploadReplaceExisting(e.target.checked)}
                        />
                        <span>替换同槽位旧证照（关闭则保留并追加一份）</span>
                      </label>
                    </div>
                  </div>
                )}

                {uploadError && (
                  <div className="bm-callout bm-callout-danger" style={{ padding: '8px 10px', fontSize: '12px', lineHeight: 1.5 }}>
                    <span>{uploadError}</span>
                  </div>
                )}

                {uploadSuccess && (
                  <div className="bm-callout bm-callout-success" style={{ padding: '8px 10px', fontSize: '12px', lineHeight: 1.5 }}>
                    <span>{uploadSuccess}</span>
                  </div>
                )}

                <button
                  type="button"
                  onClick={() => void handleUploadSubmit()}
                  disabled={uploading || !uploadFile}
                  className="bm-btn bm-btn-primary"
                  style={{ width: '100%' }}
                >
                  {uploading ? (
                    <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
                  ) : (
                    <Upload size={14} />
                  )}
                  <span>
                    {uploading
                      ? '正在本地处理并生成高清页图...'
                      : uploadFile
                        ? '③ 确认上传到资质证照库'
                        : '请先在上方选择文件'}
                  </span>
                </button>
              </div>
            </section>
          )}

          {/* 当前槽位已上传证照列表与多页预览 */}
          <section className="bm-card bm-card-pad-sm">
            <div className="bm-card-header" style={{ marginBottom: '10px' }}>
              <span style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--color-text)' }}>
                本槽位已存原件（{selectedSlotAssets.length}）
              </span>
            </div>

            {selectedSlotAssets.length === 0 ? (
              <div className="bm-empty" style={{ padding: '24px 12px', fontSize: '12.5px' }}>
                <FileImage size={26} color="var(--color-border-strong)" style={{ marginBottom: '8px' }} />
                <div>该槽位尚未上传证照原件</div>
                {canWrite && !showUploadBox && (
                  <button
                    type="button"
                    onClick={() => setShowUploadBox(true)}
                    className="bm-btn bm-btn-soft bm-btn-sm"
                    style={{ marginTop: '10px' }}
                  >
                    <Upload size={12} />
                    <span>立即上传</span>
                  </button>
                )}
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                {selectedSlotAssets.map((asset) => {
                  const expiry = formatExpiryMeta(
                    asset.expiry_status,
                    asset.expires_at,
                    asset.days_remaining,
                  );
                  const totalPages = Math.max(1, asset.page_count || 1);
                  const currentPage = Math.min(totalPages, Math.max(1, pageByAssetId[asset.id] || 1));
                  const blockedPreview = authRequired && !canSensitive && asset.is_sensitive;
                  const isEditing = editingAssetId === asset.id;
                  const confirmingDelete = deleteConfirmId === asset.id;

                  return (
                    <div
                      key={asset.id}
                      style={{
                        border: '1px solid var(--color-border)',
                        borderRadius: 'var(--radius-md)',
                        padding: '12px',
                        background: 'var(--color-surface)',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px', marginBottom: '8px' }}>
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--color-text)', wordBreak: 'break-word' }}>
                            {asset.title}
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginTop: '4px' }}>
                            <span className={`bm-badge ${expiry.badgeClass}`}>{expiry.label}</span>
                            {asset.is_sensitive && (
                              <span className="bm-badge bm-badge-warning">
                                <Lock size={10} />
                                敏感
                              </span>
                            )}
                            <span style={{ fontSize: '11.5px', color: 'var(--color-text-muted)' }}>
                              {totalPages} 页{asset.file_size ? ` · ${formatBytes(asset.file_size)}` : ''}
                            </span>
                          </div>
                        </div>

                        {canWrite && (
                          <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0 }}>
                            <button
                              type="button"
                              onClick={() =>
                                isEditing ? setEditingAssetId(null) : handleStartEditAsset(asset)
                              }
                              title="编辑证照信息"
                              className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                              style={{ width: '26px', height: '26px' }}
                            >
                              <Edit3 size={13} />
                            </button>
                            <button
                              type="button"
                              onClick={() => setDeleteConfirmId(confirmingDelete ? null : asset.id)}
                              title="删除证照"
                              className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                              style={{ width: '26px', height: '26px' }}
                            >
                              <Trash2 size={13} color="var(--color-danger)" />
                            </button>
                          </div>
                        )}
                      </div>

                      {/* 多页图片预览 */}
                      {blockedPreview ? (
                        <div
                          style={{
                            padding: '22px 12px',
                            borderRadius: 'var(--radius-sm)',
                            border: '1px dashed var(--color-warning-border)',
                            background: 'var(--color-warning-light)',
                            textAlign: 'center',
                            fontSize: '12px',
                            color: 'var(--color-warning-hover)',
                            marginBottom: '8px',
                          }}
                        >
                          <Lock size={18} style={{ margin: '0 auto 6px' }} />
                          <div>敏感身份原件已受隐私保护，导出标书时系统将自动完成贴图</div>
                        </div>
                      ) : (
                        <div
                          style={{
                            borderRadius: 'var(--radius-sm)',
                            border: '1px solid var(--color-border)',
                            background: 'var(--color-surface-subtle)',
                            overflow: 'hidden',
                            marginBottom: '8px',
                          }}
                        >
                          <div
                            onClick={() => setLightbox({ asset, pageNo: currentPage })}
                            style={{
                              height: '190px',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              cursor: 'zoom-in',
                              position: 'relative',
                              padding: '6px',
                            }}
                          >
                            {brokenImgKeys[`detail:${asset.id}:${currentPage}`] ? (
                              <div style={{ fontSize: '12px', color: 'var(--color-text-muted)', textAlign: 'center' }}>
                                <FileImage size={24} style={{ margin: '0 auto 6px' }} />
                                <div>图片预览暂时无法加载，请点击上方刷新重试</div>
                              </div>
                            ) : (
                              <img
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
                                style={{
                                  maxWidth: '100%',
                                  maxHeight: '100%',
                                  objectFit: 'contain',
                                }}
                              />
                            )}
                            <span
                              style={{
                                position: 'absolute',
                                right: '8px',
                                top: '8px',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '3px',
                                padding: '2px 7px',
                                borderRadius: '999px',
                                background: 'rgba(15, 23, 42, 0.65)',
                                color: '#ffffff',
                                fontSize: '11px',
                              }}
                            >
                              <ZoomIn size={11} />
                              放大
                            </span>
                          </div>

                          {totalPages > 1 && (
                            <div
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                padding: '5px 8px',
                                borderTop: '1px solid var(--color-border)',
                                background: 'var(--color-surface)',
                                fontSize: '12px',
                              }}
                            >
                              <button
                                type="button"
                                disabled={currentPage <= 1}
                                onClick={() =>
                                  setPageByAssetId((prev) => ({
                                    ...prev,
                                    [asset.id]: Math.max(1, currentPage - 1),
                                  }))
                                }
                                className="bm-btn bm-btn-ghost bm-btn-sm"
                                style={{ height: '24px', padding: '0 6px' }}
                              >
                                <ChevronLeft size={13} />
                                上一页
                              </button>
                              <span style={{ color: 'var(--color-text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
                                第 {currentPage} / {totalPages} 页
                              </span>
                              <button
                                type="button"
                                disabled={currentPage >= totalPages}
                                onClick={() =>
                                  setPageByAssetId((prev) => ({
                                    ...prev,
                                    [asset.id]: Math.min(totalPages, currentPage + 1),
                                  }))
                                }
                                className="bm-btn bm-btn-ghost bm-btn-sm"
                                style={{ height: '24px', padding: '0 6px' }}
                              >
                                下一页
                                <ChevronRight size={13} />
                              </button>
                            </div>
                          )}
                        </div>
                      )}

                      {/* 元数据展示或编辑 */}
                      {isEditing ? (
                        <div
                          style={{
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '8px',
                            paddingTop: '8px',
                            borderTop: '1px solid var(--color-surface-muted)',
                          }}
                        >
                          <input
                            type="text"
                            value={editDraft.title || ''}
                            onChange={(e) => setEditDraft((p) => ({ ...p, title: e.target.value }))}
                            placeholder="证照标题"
                            className="bm-input bm-input-sm"
                          />
                          <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: '6px' }}>
                            <input
                              type="text"
                              value={editDraft.cert_no || ''}
                              onChange={(e) => setEditDraft((p) => ({ ...p, cert_no: e.target.value }))}
                              placeholder="证书编号"
                              className="bm-input bm-input-sm"
                            />
                            <input
                              type="text"
                              value={editDraft.issued_by || ''}
                              onChange={(e) => setEditDraft((p) => ({ ...p, issued_by: e.target.value }))}
                              placeholder="发证机构"
                              className="bm-input bm-input-sm"
                            />
                          </div>
                          <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: '6px' }}>
                            <div>
                              <label className="bm-label" style={{ fontSize: '11px', marginBottom: '3px' }}>发证日期</label>
                              <input
                                type="date"
                                value={/^\d{4}-\d{2}-\d{2}$/.test(editDraft.issue_date || '') ? editDraft.issue_date || '' : ''}
                                onChange={(e) => setEditDraft((p) => ({ ...p, issue_date: e.target.value }))}
                                className="bm-input bm-input-sm"
                              />
                            </div>
                            <div>
                              <label
                                className="bm-label"
                                style={{
                                  fontSize: '11px',
                                  marginBottom: '3px',
                                  display: 'flex',
                                  justifyContent: 'space-between',
                                  alignItems: 'center',
                                }}
                              >
                                <span>有效期至</span>
                                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '3px', fontWeight: 400, cursor: 'pointer' }}>
                                  <input
                                    type="checkbox"
                                    checked={editDraft.expires_at === '长期' || editDraft.expires_at === '长期有效'}
                                    onChange={(e) =>
                                      setEditDraft((p) => ({
                                        ...p,
                                        expires_at: e.target.checked ? '长期' : '',
                                      }))
                                    }
                                  />
                                  <span>长期有效</span>
                                </label>
                              </label>
                              <input
                                type="date"
                                disabled={editDraft.expires_at === '长期' || editDraft.expires_at === '长期有效'}
                                value={/^\d{4}-\d{2}-\d{2}$/.test(editDraft.expires_at || '') ? editDraft.expires_at || '' : ''}
                                onChange={(e) => setEditDraft((p) => ({ ...p, expires_at: e.target.value }))}
                                className="bm-input bm-input-sm"
                              />
                            </div>
                          </div>
                          <input
                            type="text"
                            value={editDraft.notes || ''}
                            onChange={(e) => setEditDraft((p) => ({ ...p, notes: e.target.value }))}
                            placeholder="备注"
                            className="bm-input bm-input-sm"
                          />
                          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px', color: 'var(--color-text-body)', cursor: 'pointer' }}>
                            <input
                              type="checkbox"
                              checked={Boolean(editDraft.is_sensitive)}
                              onChange={(e) => setEditDraft((p) => ({ ...p, is_sensitive: e.target.checked }))}
                            />
                            <span>标记为敏感身份原件（团队模式下限制无权成员预览）</span>
                          </label>
                          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '6px' }}>
                            <button
                              type="button"
                              onClick={() => setEditingAssetId(null)}
                              className="bm-btn bm-btn-secondary bm-btn-sm"
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              disabled={savingEdit}
                              onClick={() => void handleSaveEditAsset(asset.id)}
                              className="bm-btn bm-btn-primary bm-btn-sm"
                            >
                              {savingEdit ? '保存中...' : '保存'}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', display: 'flex', flexDirection: 'column', gap: '3px' }}>
                          {asset.cert_no && <div>编号：{asset.cert_no}</div>}
                          {asset.issued_by && <div>发证机构：{asset.issued_by}</div>}
                          {asset.issue_date && <div>发证日期：{asset.issue_date}</div>}
                          {asset.notes && <div>备注：{asset.notes}</div>}
                          {selectedSlotMeta.multi_allowed && asset.title && (
                            <div style={{ marginTop: '4px' }}>
                              <button
                                type="button"
                                onClick={() =>
                                  void handleCopy(`[[证照:${asset.slot_key}:${asset.title}]]`)
                                }
                                className="bm-quick-chip"
                                style={{ padding: '2px 7px', fontSize: '11px', gap: '4px', maxWidth: '100%', flexWrap: 'wrap' }}
                              >
                                <span>精准引用：</span>
                                <code style={{ fontFamily: 'var(--font-mono)', color: 'var(--color-primary)', wordBreak: 'break-all' }}>
                                  {`[[证照:${asset.slot_key}:${asset.title}]]`}
                                </code>
                                {copiedText === `[[证照:${asset.slot_key}:${asset.title}]]` ? (
                                  <Check size={11} color="var(--color-success)" />
                                ) : (
                                  <Copy size={11} color="var(--color-text-muted)" />
                                )}
                              </button>
                            </div>
                          )}
                        </div>
                      )}

                      {confirmingDelete && (
                        <div
                          style={{
                            marginTop: '10px',
                            paddingTop: '8px',
                            borderTop: '1px dashed var(--color-danger-border)',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            flexWrap: 'wrap',
                            gap: '8px',
                          }}
                        >
                          <span style={{ fontSize: '12px', color: 'var(--color-danger)' }}>
                            确认永久删除此证照原件？
                          </span>
                          <div style={{ display: 'flex', gap: '6px' }}>
                            <button
                              type="button"
                              onClick={() => void handleDeleteAsset(asset.id)}
                              disabled={deletingId === asset.id}
                              className="bm-btn bm-btn-danger bm-btn-sm"
                              style={{ height: '24px', padding: '0 8px' }}
                            >
                              {deletingId === asset.id ? '删除中' : '确认'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setDeleteConfirmId(null)}
                              className="bm-btn bm-btn-secondary bm-btn-sm"
                              style={{ height: '24px', padding: '0 8px' }}
                            >
                              取消
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </div>

      {/* 原件大图灯箱预览模态框 */}
      {lightbox && (
        <div
          onClick={() => setLightbox(null)}
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(15, 23, 42, 0.72)',
            zIndex: 300,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: isMobile ? '12px' : '24px',
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bm-card"
            style={{
              maxWidth: 'min(960px, calc(100vw - 24px))',
              width: '100%',
              maxHeight: '90dvh',
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '8px',
                padding: isMobile ? '10px 12px' : '12px 16px',
                borderBottom: '1px solid var(--color-border)',
                background: 'var(--color-surface-subtle)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', minWidth: 0 }}>
                <span style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)', wordBreak: 'break-word' }}>
                  {lightbox.asset.title}
                </span>
                <span className="bm-badge bm-badge-neutral">
                  第 {lightbox.pageNo} / {Math.max(1, lightbox.asset.page_count || 1)} 页
                </span>
              </div>
              <button
                type="button"
                onClick={() => setLightbox(null)}
                className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
              >
                <X size={16} />
              </button>
            </div>

            <div
              style={{
                flex: 1,
                overflow: 'auto',
                padding: isMobile ? '10px' : '16px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                background: '#0f172a',
              }}
            >
              <img
                src={companyApi.getAssetPageUrl(
                  lightbox.asset.id,
                  lightbox.pageNo,
                  lightbox.asset.updated_at || lightbox.asset.created_at || undefined,
                )}
                alt={`${lightbox.asset.title} 第 ${lightbox.pageNo} 页`}
                style={{ maxWidth: '100%', maxHeight: '72vh', objectFit: 'contain' }}
              />
            </div>

            {(lightbox.asset.page_count || 1) > 1 && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '12px',
                  padding: '10px 16px',
                  borderTop: '1px solid var(--color-border)',
                  background: 'var(--color-surface)',
                }}
              >
                <button
                  type="button"
                  disabled={lightbox.pageNo <= 1}
                  onClick={() =>
                    setLightbox((prev) =>
                      prev ? { ...prev, pageNo: Math.max(1, prev.pageNo - 1) } : null,
                    )
                  }
                  className="bm-btn bm-btn-secondary bm-btn-sm"
                >
                  <ChevronLeft size={14} />
                  <span>上一页</span>
                </button>
                <span style={{ fontSize: '13px', color: 'var(--color-text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
                  第 {lightbox.pageNo} / {lightbox.asset.page_count} 页
                </span>
                <button
                  type="button"
                  disabled={lightbox.pageNo >= (lightbox.asset.page_count || 1)}
                  onClick={() =>
                    setLightbox((prev) =>
                      prev
                        ? {
                            ...prev,
                            pageNo: Math.min(prev.asset.page_count || 1, prev.pageNo + 1),
                          }
                        : null,
                    )
                  }
                  className="bm-btn bm-btn-secondary bm-btn-sm"
                >
                  <span>下一页</span>
                  <ChevronRight size={14} />
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
