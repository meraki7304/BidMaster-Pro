import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Building2,
  Plus,
  Save,
  Trash2,
  Star,
  Lock,
  ShieldAlert,
  ShieldCheck,
  Copy,
  Check,
  Eye,
  EyeOff,
  Loader2,
  Users,
  Landmark,
  UserCheck,
  FileImage,
  HelpCircle,
  Sparkles,
  X,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import {
  companyApi,
  extractProfileFromResponse,
  FALLBACK_PLACEHOLDER_SPECS,
  getApiErrorMessage,
  hasCompanyPermission,
  isMaskedSensitiveValue,
  type CompanyProfile,
  type CompanyProfileUpsert,
  type PlaceholderSpec,
  type ShareholderItem,
} from '../../services/companyApi';
import { useAppStore } from '../../stores/appStore';
import { useResponsive } from '../../hooks/useResponsive';

interface CompanyProfilePanelProps {
  profiles: CompanyProfile[];
  selectedProfileId: string;
  loadingProfiles: boolean;
  placeholders: PlaceholderSpec[];
  focusSection?: string;
  onSelectProfile: (profileId: string) => void;
  onProfilesChanged: (preferredId?: string) => Promise<void> | void;
  onSwitchToAssets?: () => void;
  onOpenAdvisor?: () => void;
}

interface ExtraFieldRow {
  key: string;
  value: string;
}

interface ProfileFormState {
  name: string;
  short_name: string;
  credit_code: string;
  registered_capital: string;
  established_date: string;
  company_type: string;
  registered_address: string;
  business_scope: string;
  phone: string;
  email: string;
  website: string;
  postal_code: string;
  bank_name: string;
  bank_account: string;
  legal_rep_name: string;
  legal_rep_title: string;
  legal_rep_phone: string;
  authorized_rep_name: string;
  authorized_rep_title: string;
  authorized_rep_phone: string;
  legal_rep_id_no: string;
  authorized_rep_id_no: string;
  shareholders: ShareholderItem[];
  extraFields: ExtraFieldRow[];
  is_default: boolean;
}

const SHAREHOLDER_TYPES = ['自然人', '企业法人', '合伙企业', '国有独资/国企', '其他'];

function createEmptyForm(isFirstProfile: boolean): ProfileFormState {
  return {
    name: '',
    short_name: '',
    credit_code: '',
    registered_capital: '',
    established_date: '',
    company_type: '',
    registered_address: '',
    business_scope: '',
    phone: '',
    email: '',
    website: '',
    postal_code: '',
    bank_name: '',
    bank_account: '',
    legal_rep_name: '',
    legal_rep_title: '法定代表人',
    legal_rep_phone: '',
    authorized_rep_name: '',
    authorized_rep_title: '',
    authorized_rep_phone: '',
    legal_rep_id_no: '',
    authorized_rep_id_no: '',
    shareholders: [],
    extraFields: [],
    is_default: isFirstProfile,
  };
}

function profileToForm(profile: CompanyProfile): ProfileFormState {
  const rawExtra = profile.extra_fields && typeof profile.extra_fields === 'object' ? profile.extra_fields : {};
  const extraFields: ExtraFieldRow[] = Object.entries(rawExtra).map(([key, value]) => ({
    key,
    value: value === null || value === undefined ? '' : String(value),
  }));
  const shareholders: ShareholderItem[] = Array.isArray(profile.shareholders)
    ? profile.shareholders.map((item) => ({
        name: String(item?.name || ''),
        shareholder_type: String(item?.shareholder_type || '自然人'),
        id_no: String(item?.id_no || ''),
        ratio: String(item?.ratio || ''),
        capital: String(item?.capital || ''),
      }))
    : [];

  return {
    name: profile.name || '',
    short_name: profile.short_name || '',
    credit_code: profile.credit_code || '',
    registered_capital: profile.registered_capital || '',
    established_date: profile.established_date || '',
    company_type: profile.company_type || '',
    registered_address: profile.registered_address || '',
    business_scope: profile.business_scope || '',
    phone: profile.phone || '',
    email: profile.email || '',
    website: profile.website || '',
    postal_code: profile.postal_code || '',
    bank_name: profile.bank_name || '',
    bank_account: profile.bank_account || '',
    legal_rep_name: profile.legal_rep_name || '',
    legal_rep_title: profile.legal_rep_title || '法定代表人',
    legal_rep_phone: profile.legal_rep_phone || '',
    authorized_rep_name: profile.authorized_rep_name || '',
    authorized_rep_title: profile.authorized_rep_title || '',
    authorized_rep_phone: profile.authorized_rep_phone || '',
    legal_rep_id_no: profile.legal_rep_id_no || '',
    authorized_rep_id_no: profile.authorized_rep_id_no || '',
    shareholders,
    extraFields,
    is_default: Boolean(profile.is_default),
  };
}

function isPlaceholderFilled(spec: PlaceholderSpec, form: ProfileFormState): boolean {
  if (spec.key === 'shareholders.table') {
    return form.shareholders.some((s) => s.name.trim().length > 0);
  }
  const map: Record<string, string> = {
    'company.name': form.name,
    'company.short_name': form.short_name,
    'company.credit_code': form.credit_code,
    'company.registered_capital': form.registered_capital,
    'company.established_date': form.established_date,
    'company.company_type': form.company_type,
    'company.address': form.registered_address,
    'company.registered_address': form.registered_address,
    'company.business_scope': form.business_scope,
    'company.phone': form.phone,
    'company.email': form.email,
    'company.website': form.website,
    'company.postal_code': form.postal_code,
    'company.bank_name': form.bank_name,
    'company.bank_account': form.bank_account,
    'legal_rep.name': form.legal_rep_name,
    'legal_rep.title': form.legal_rep_title,
    'legal_rep.phone': form.legal_rep_phone,
    'authorized_rep.name': form.authorized_rep_name,
    'authorized_rep.title': form.authorized_rep_title,
    'authorized_rep.phone': form.authorized_rep_phone,
    'legal_rep.id_no': form.legal_rep_id_no,
    'authorized_rep.id_no': form.authorized_rep_id_no,
  };
  return Boolean((map[spec.key] || '').trim());
}

export default function CompanyProfilePanel({
  profiles,
  selectedProfileId,
  loadingProfiles,
  placeholders,
  focusSection,
  onSelectProfile,
  onProfilesChanged,
  onSwitchToAssets,
  onOpenAdvisor,
}: CompanyProfilePanelProps) {
  const { isMobile } = useResponsive();
  const user = useAppStore((s) => s.user);
  const authRequired = useAppStore((s) => s.authRequired);

  const canWrite = hasCompanyPermission(user, authRequired, 'company.write');
  const canSensitive = hasCompanyPermission(user, authRequired, 'company.sensitive');

  const [creatingNew, setCreatingNew] = useState(false);
  const [form, setForm] = useState<ProfileFormState>(() => createEmptyForm(profiles.length === 0));
  const [detailLoading, setDetailLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [settingDefault, setSettingDefault] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [showLegalId, setShowLegalId] = useState(false);
  const [showAuthId, setShowAuthId] = useState(false);
  const [showExtraFields, setShowExtraFields] = useState(false);
  const [showPlaceholders, setShowPlaceholders] = useState(false);
  const [copiedToken, setCopiedToken] = useState<string>('');
  const [copyErrorMsg, setCopyErrorMsg] = useState<string | null>(null);
  const [highlightSensitive, setHighlightSensitive] = useState(false);
  const [isDirty, setIsDirty] = useState(false);
  const [pendingSwitchAction, setPendingSwitchAction] = useState<
    | { type: 'select'; profileId: string }
    | { type: 'create' }
    | null
  >(null);

  const sensitiveSectionRef = useRef<HTMLElement | null>(null);
  const loadedProfileIdRef = useRef<string>('');
  const detailSeqRef = useRef(0);

  const activeProfile = useMemo(
    () => profiles.find((p) => p.id === selectedProfileId) || null,
    [profiles, selectedProfileId],
  );

  const effectivePlaceholders = useMemo(
    () => (placeholders.length > 0 ? placeholders : FALLBACK_PLACEHOLDER_SPECS),
    [placeholders],
  );

  const loadSelectedDetail = useCallback(async (profileId: string) => {
    const seq = ++detailSeqRef.current;
    setDetailLoading(true);
    setErrorMsg(null);
    try {
      const res = await companyApi.getProfile(profileId);
      if (seq !== detailSeqRef.current) return;
      const profile = res.data?.profile;
      if (profile) {
        const nextForm = profileToForm(profile);
        setForm(nextForm);
        setIsDirty(false);
        setShowExtraFields(nextForm.extraFields.length > 0);
      }
    } catch (err: unknown) {
      if (seq !== detailSeqRef.current) return;
      setErrorMsg(getApiErrorMessage(err, '加载企业档案详情失败'));
    } finally {
      if (seq === detailSeqRef.current) {
        setDetailLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (creatingNew) return;
    if (selectedProfileId) {
      if (loadedProfileIdRef.current === selectedProfileId) return;
      loadedProfileIdRef.current = selectedProfileId;
      const cached = profiles.find((p) => p.id === selectedProfileId);
      if (cached) {
        setForm(profileToForm(cached));
        setIsDirty(false);
      }
      void loadSelectedDetail(selectedProfileId);
    } else if (profiles.length === 0 && !loadingProfiles) {
      loadedProfileIdRef.current = '';
      setForm(createEmptyForm(true));
      setIsDirty(false);
    }
  }, [selectedProfileId, creatingNew, loadingProfiles, loadSelectedDetail, profiles]);

  useEffect(() => {
    if (focusSection !== 'sensitive') return;
    const timer = window.setTimeout(() => {
      sensitiveSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setHighlightSensitive(true);
    }, 120);
    const clearTimer = window.setTimeout(() => {
      setHighlightSensitive(false);
    }, 2800);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(clearTimer);
    };
  }, [focusSection, selectedProfileId, creatingNew]);

  const handleCopyToken = async (token: string) => {
    setCopyErrorMsg(null);
    let ok = false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(token);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok) {
      try {
        const textarea = document.createElement('textarea');
        textarea.value = token;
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
      setCopiedToken(token);
      window.setTimeout(() => {
        setCopiedToken((prev) => (prev === token ? '' : prev));
      }, 1600);
    } else {
      setCopyErrorMsg(`自动复制失败，请手动选中复制：${token}`);
    }
  };

  const applyStartCreate = () => {
    setPendingSwitchAction(null);
    setCreatingNew(true);
    setConfirmDelete(false);
    setErrorMsg(null);
    setSuccessMsg(null);
    setForm(createEmptyForm(profiles.length === 0));
    setIsDirty(false);
    setShowExtraFields(false);
  };

  const handleStartCreate = () => {
    if (isDirty) {
      setPendingSwitchAction({ type: 'create' });
      return;
    }
    applyStartCreate();
  };

  const handleRequestSelectProfile = (nextId: string) => {
    if (nextId === selectedProfileId) return;
    if (isDirty) {
      setPendingSwitchAction({ type: 'select', profileId: nextId });
      return;
    }
    setPendingSwitchAction(null);
    setConfirmDelete(false);
    setSuccessMsg(null);
    onSelectProfile(nextId);
  };

  const handleConfirmDiscardAndSwitch = () => {
    const action = pendingSwitchAction;
    setPendingSwitchAction(null);
    setIsDirty(false);
    if (!action) return;
    if (action.type === 'create') {
      applyStartCreate();
    } else {
      setConfirmDelete(false);
      setSuccessMsg(null);
      loadedProfileIdRef.current = '';
      onSelectProfile(action.profileId);
    }
  };

  const handleCancelCreate = () => {
    setPendingSwitchAction(null);
    setCreatingNew(false);
    setErrorMsg(null);
    setSuccessMsg(null);
    setIsDirty(false);
    if (selectedProfileId) {
      loadedProfileIdRef.current = selectedProfileId;
      void loadSelectedDetail(selectedProfileId);
    }
  };

  const updateField = <K extends keyof ProfileFormState>(key: K, value: ProfileFormState[K]) => {
    setForm((prev) => ({ ...prev, [key]: value }));
    setIsDirty(true);
    if (successMsg) setSuccessMsg(null);
  };

  const handleAddShareholder = () => {
    setIsDirty(true);
    setForm((prev) => ({
      ...prev,
      shareholders: [
        ...prev.shareholders,
        { name: '', shareholder_type: '自然人', id_no: '', ratio: '', capital: '' },
      ],
    }));
  };

  const handleUpdateShareholder = (index: number, field: keyof ShareholderItem, value: string) => {
    setIsDirty(true);
    setForm((prev) => ({
      ...prev,
      shareholders: prev.shareholders.map((item, idx) =>
        idx === index ? { ...item, [field]: value } : item,
      ),
    }));
  };

  const handleRemoveShareholder = (index: number) => {
    setIsDirty(true);
    setForm((prev) => ({
      ...prev,
      shareholders: prev.shareholders.filter((_, idx) => idx !== index),
    }));
  };

  const handleAddExtraField = () => {
    setIsDirty(true);
    setShowExtraFields(true);
    setForm((prev) => ({
      ...prev,
      extraFields: [...prev.extraFields, { key: '', value: '' }],
    }));
  };

  const handleUpdateExtraField = (index: number, part: 'key' | 'value', val: string) => {
    setIsDirty(true);
    setForm((prev) => ({
      ...prev,
      extraFields: prev.extraFields.map((row, idx) =>
        idx === index ? { ...row, [part]: val } : row,
      ),
    }));
  };

  const handleRemoveExtraField = (index: number) => {
    setIsDirty(true);
    setForm((prev) => ({
      ...prev,
      extraFields: prev.extraFields.filter((_, idx) => idx !== index),
    }));
  };

  const handleSave = async () => {
    if (!canWrite) return;
    const trimmedName = form.name.trim();
    if (!trimmedName) {
      setErrorMsg('请填写企业全称（工商注册名称）');
      return;
    }

    setSaving(true);
    setErrorMsg(null);
    setSuccessMsg(null);

    const extraObj: Record<string, string> = {};
    for (const row of form.extraFields) {
      const k = row.key.trim();
      if (k) {
        extraObj[k] = row.value.trim();
      }
    }

    const cleanedShareholders = form.shareholders
      .map((s) => ({
        name: s.name.trim(),
        shareholder_type: s.shareholder_type.trim() || '自然人',
        id_no: s.id_no.trim(),
        ratio: s.ratio.trim(),
        capital: s.capital.trim(),
      }))
      .filter((s) => s.name || s.id_no || s.ratio || s.capital);

    const payload: CompanyProfileUpsert = {
      name: trimmedName,
      short_name: form.short_name.trim(),
      credit_code: form.credit_code.trim(),
      registered_capital: form.registered_capital.trim(),
      established_date: form.established_date.trim(),
      company_type: form.company_type.trim(),
      registered_address: form.registered_address.trim(),
      business_scope: form.business_scope.trim(),
      phone: form.phone.trim(),
      email: form.email.trim(),
      website: form.website.trim(),
      postal_code: form.postal_code.trim(),
      bank_name: form.bank_name.trim(),
      bank_account: form.bank_account.trim(),
      legal_rep_name: form.legal_rep_name.trim(),
      legal_rep_title: form.legal_rep_title.trim() || '法定代表人',
      legal_rep_phone: form.legal_rep_phone.trim(),
      authorized_rep_name: form.authorized_rep_name.trim(),
      authorized_rep_title: form.authorized_rep_title.trim(),
      authorized_rep_phone: form.authorized_rep_phone.trim(),
      extra_fields: extraObj,
      is_default: form.is_default,
    };

    const isCreate = creatingNew || !selectedProfileId;
    if (canSensitive || !isCreate) {
      // 编辑已有档案且无 company.sensitive 权限时，原样回传服务端脱敏串（含 ****），
      // 后端自动保留真实数据库值而不误判为修改敏感字段。
      payload.legal_rep_id_no = form.legal_rep_id_no.trim();
      payload.authorized_rep_id_no = form.authorized_rep_id_no.trim();
      payload.shareholders = cleanedShareholders;
    }

    try {
      const res = isCreate
        ? await companyApi.createProfile(payload)
        : await companyApi.updateProfile(selectedProfileId, payload);

      const saved = extractProfileFromResponse(res.data);
      const savedId = saved?.id || selectedProfileId;
      if (saved) {
        setForm(profileToForm(saved));
      }
      if (savedId) {
        loadedProfileIdRef.current = savedId;
      }
      setIsDirty(false);
      setPendingSwitchAction(null);
      setCreatingNew(false);
      setSuccessMsg(isCreate ? '已新建企业档案并保存' : '企业档案修改已保存');
      await onProfilesChanged(savedId || undefined);
      if (savedId) {
        onSelectProfile(savedId);
      }
    } catch (err: unknown) {
      setErrorMsg(getApiErrorMessage(err, '保存企业档案失败'));
    } finally {
      setSaving(false);
    }
  };

  const handleSetDefault = async () => {
    if (!canWrite || !selectedProfileId || creatingNew) return;
    setSettingDefault(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      await companyApi.setDefaultProfile(selectedProfileId);
      setForm((prev) => ({ ...prev, is_default: true }));
      setSuccessMsg('已设为默认投标主体');
      await onProfilesChanged(selectedProfileId);
    } catch (err: unknown) {
      setErrorMsg(getApiErrorMessage(err, '设置默认企业档案失败'));
    } finally {
      setSettingDefault(false);
    }
  };

  const handleDeleteProfile = async () => {
    if (!canWrite || !selectedProfileId || creatingNew) return;
    setDeleting(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      await companyApi.deleteProfile(selectedProfileId);
      setConfirmDelete(false);
      setSuccessMsg('已删除企业档案及其关联证照原件');
      await onProfilesChanged();
    } catch (err: unknown) {
      setErrorMsg(getApiErrorMessage(err, '删除企业档案失败'));
    } finally {
      setDeleting(false);
    }
  };

  const placeholderGroups = useMemo(
    () => [
      { id: 'basic' as const, label: '基础工商信息' },
      { id: 'bank' as const, label: '开户银行' },
      { id: 'reps' as const, label: '法人与授权代表' },
      { id: 'sensitive' as const, label: '隐私保密字段（绝不发送外部 AI）' },
    ],
    [],
  );

  const isEmptyState = !loadingProfiles && profiles.length === 0 && !creatingNew;
  const legalIdMasked = isMaskedSensitiveValue(form.legal_rep_id_no);
  const authIdMasked = isMaskedSensitiveValue(form.authorized_rep_id_no);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      {/* 顶部吸顶主体切换与快捷保存栏 */}
      <section
        className="bm-card bm-card-pad-sm"
        style={{
          position: isMobile ? 'static' : 'sticky',
          top: isMobile ? undefined : '8px',
          zIndex: 20,
          boxShadow: isDirty ? '0 4px 16px rgba(37, 99, 235, 0.1)' : undefined,
        }}
      >
        <div className="bm-toolbar">
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', flex: isMobile ? '1 1 100%' : '1 1 320px', minWidth: 0 }}>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
              <Building2 size={16} color="var(--color-primary)" />
              <span style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)' }}>
                投标主体档案
              </span>
            </div>

            {profiles.length > 0 && !creatingNew && (
              <select
                aria-label="选择企业档案"
                value={selectedProfileId}
                onChange={(e) => handleRequestSelectProfile(e.target.value)}
                className="bm-select bm-select-sm"
                style={{
                  width: isMobile ? '100%' : 'auto',
                  minWidth: isMobile ? 0 : '220px',
                  maxWidth: isMobile ? '100%' : '360px',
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
            )}

            {creatingNew && (
              <span className="bm-badge bm-badge-primary">正在新建企业档案</span>
            )}

            {canWrite && isDirty && !isEmptyState && (
              <span className="bm-badge bm-badge-warning">有未保存修改</span>
            )}

            {activeProfile && !creatingNew && (
              <>
                {activeProfile.is_default && (
                  <span className="bm-badge bm-badge-success">
                    <Star size={11} />
                    默认主体
                  </span>
                )}
                <span className="bm-badge bm-badge-neutral">
                  已传证照 {activeProfile.asset_count ?? 0} 份
                </span>
                {(activeProfile.expired_asset_count ?? 0) > 0 && (
                  <span className="bm-badge bm-badge-danger">
                    已过期 {activeProfile.expired_asset_count} 份
                  </span>
                )}
                {(activeProfile.expiring_soon_count ?? 0) > 0 && (
                  <span className="bm-badge bm-badge-warning">
                    即将到期 {activeProfile.expiring_soon_count} 份
                  </span>
                )}
              </>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            {canWrite && !isEmptyState && (
              <button
                type="button"
                onClick={() => void handleSave()}
                disabled={saving || !form.name.trim()}
                className="bm-btn bm-btn-primary bm-btn-sm"
              >
                {saving ? (
                  <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} />
                ) : (
                  <Save size={13} />
                )}
                <span>{saving ? '保存中...' : creatingNew || !selectedProfileId ? '创建并保存' : '保存档案'}</span>
              </button>
            )}
            {onSwitchToAssets && (
              <button
                type="button"
                onClick={onSwitchToAssets}
                className="bm-btn bm-btn-secondary bm-btn-sm"
              >
                <FileImage size={13} />
                <span>{canWrite ? '管理证照原件' : '查看证照原件'}</span>
              </button>
            )}
            {onOpenAdvisor && (
              <button
                type="button"
                onClick={onOpenAdvisor}
                className="bm-btn bm-btn-ghost bm-btn-sm"
              >
                <HelpCircle size={13} />
                <span>不确定放哪儿？</span>
              </button>
            )}
            {canWrite && activeProfile && !creatingNew && !activeProfile.is_default && (
              <button
                type="button"
                onClick={() => void handleSetDefault()}
                disabled={settingDefault}
                className="bm-btn bm-btn-soft bm-btn-sm"
              >
                {settingDefault ? (
                  <Loader2 size={12} style={{ animation: 'spin 1s linear infinite' }} />
                ) : (
                  <Star size={12} />
                )}
                <span>设为默认</span>
              </button>
            )}
            {canWrite && !creatingNew && (
              <button
                type="button"
                onClick={handleStartCreate}
                className="bm-btn bm-btn-secondary bm-btn-sm"
              >
                <Plus size={13} />
                <span>新建企业档案</span>
              </button>
            )}
            {creatingNew && profiles.length > 0 && (
              <button
                type="button"
                onClick={handleCancelCreate}
                className="bm-btn bm-btn-secondary bm-btn-sm"
              >
                <X size={13} />
                <span>取消新建</span>
              </button>
            )}
          </div>
        </div>

        {pendingSwitchAction && (
          <div
            className="bm-callout bm-callout-warning"
            style={{
              marginTop: '10px',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: '8px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: '1 1 240px', minWidth: 0 }}>
              <ShieldAlert size={15} style={{ flexShrink: 0 }} />
              <span>当前企业档案有未保存的修改，切换将放弃这些改动。是否继续？</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
              <button
                type="button"
                onClick={handleConfirmDiscardAndSwitch}
                className="bm-btn bm-btn-danger bm-btn-sm"
              >
                放弃修改并切换
              </button>
              <button
                type="button"
                onClick={() => setPendingSwitchAction(null)}
                className="bm-btn bm-btn-secondary bm-btn-sm"
              >
                留下继续编辑
              </button>
            </div>
          </div>
        )}
      </section>

      {!canWrite && (
        <div className="bm-callout bm-callout-info">
          <Lock size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
          <div>
            企业公共资料库（只读）：编写与导出标书时可直接引用企业信息与证照；如需新增或变更资料请联系管理员。
          </div>
        </div>
      )}

      {errorMsg && (
        <div className="bm-callout bm-callout-danger">
          <ShieldAlert size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
          <span>{errorMsg}</span>
        </div>
      )}

      {successMsg && (
        <div className="bm-callout bm-callout-success">
          <ShieldCheck size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
          <span>{successMsg}</span>
        </div>
      )}

      {isEmptyState ? (
        <section className="bm-card bm-empty" style={{ padding: '56px 24px' }}>
          <Building2 size={42} color="var(--color-border-strong)" style={{ marginBottom: '12px' }} />
          <div style={{ fontSize: '15px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '6px' }}>
            尚未建立企业基础档案
          </div>
          <div
            style={{
              fontSize: '13px',
              color: 'var(--color-text-secondary)',
              maxWidth: '520px',
              lineHeight: 1.65,
              marginBottom: '18px',
            }}
          >
            录入企业工商信息、开户银行、法人及授权代表后，编写与导出 Word/PDF 标书时将自动填充封面与商务表格；银行账号、身份证号与股东名单独立保密保存，绝不发送给外部 AI。
          </div>
          {canWrite && (
            <button type="button" onClick={handleStartCreate} className="bm-btn bm-btn-primary">
              <Plus size={15} />
              <span>立即创建第一份企业档案</span>
            </button>
          )}
        </section>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', opacity: detailLoading ? 0.72 : 1 }}>
          {/* 1. 基础工商与联系信息 */}
          <section className="bm-card bm-card-pad">
            <div className="bm-card-header">
              <h3 className="bm-section-title">
                <Building2 size={15} color="var(--color-primary)" />
                <span>企业基础工商信息</span>
              </h3>
              <span className="bm-section-meta">
                AI 撰写商务标/资格审查表时仅引用脱敏字段名，导出时精确回填真实文本
              </span>
            </div>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: isMobile ? '1fr' : 'repeat(auto-fit, minmax(min(100%, 230px), 1fr))',
                gap: '14px',
              }}
            >
              <div style={{ gridColumn: isMobile ? '1 / -1' : 'span 2' }}>
                <label className="bm-label">
                  企业全称 <span style={{ color: 'var(--color-danger)' }}>*</span>
                </label>
                <input
                  type="text"
                  value={form.name}
                  disabled={!canWrite}
                  onChange={(e) => updateField('name', e.target.value)}
                  placeholder="如：中科智联信息技术有限公司"
                  className="bm-input"
                />
              </div>

              <div>
                <label className="bm-label">企业简称</label>
                <input
                  type="text"
                  value={form.short_name}
                  disabled={!canWrite}
                  onChange={(e) => updateField('short_name', e.target.value)}
                  placeholder="如：中科智联"
                  className="bm-input"
                />
              </div>

              <div>
                <label className="bm-label">统一社会信用代码</label>
                <input
                  type="text"
                  value={form.credit_code}
                  disabled={!canWrite}
                  onChange={(e) => updateField('credit_code', e.target.value)}
                  placeholder="18 位统一社会信用代码"
                  className="bm-input"
                  style={{ fontFamily: 'var(--font-mono)' }}
                />
              </div>

              <div>
                <label className="bm-label">企业类型</label>
                <input
                  type="text"
                  value={form.company_type}
                  disabled={!canWrite}
                  onChange={(e) => updateField('company_type', e.target.value)}
                  placeholder="如：有限责任公司（自然人投资或控股）"
                  className="bm-input"
                />
              </div>

              <div>
                <label className="bm-label">注册资本</label>
                <input
                  type="text"
                  value={form.registered_capital}
                  disabled={!canWrite}
                  onChange={(e) => updateField('registered_capital', e.target.value)}
                  placeholder="如：5000万元人民币"
                  className="bm-input"
                />
              </div>

              <div>
                <label className="bm-label">成立日期</label>
                <input
                  type="text"
                  value={form.established_date}
                  disabled={!canWrite}
                  onChange={(e) => updateField('established_date', e.target.value)}
                  placeholder="YYYY-MM-DD，如 2016-05-18"
                  className="bm-input"
                />
              </div>

              <div>
                <label className="bm-label">邮政编码</label>
                <input
                  type="text"
                  value={form.postal_code}
                  disabled={!canWrite}
                  onChange={(e) => updateField('postal_code', e.target.value)}
                  placeholder="如：100080"
                  className="bm-input"
                />
              </div>

              <div>
                <label className="bm-label">公司联系电话</label>
                <input
                  type="text"
                  value={form.phone}
                  disabled={!canWrite}
                  onChange={(e) => updateField('phone', e.target.value)}
                  placeholder="如：010-88886666"
                  className="bm-input"
                />
              </div>

              <div>
                <label className="bm-label">联系邮箱</label>
                <input
                  type="email"
                  value={form.email}
                  disabled={!canWrite}
                  onChange={(e) => updateField('email', e.target.value)}
                  placeholder="如：bid@company.com"
                  className="bm-input"
                />
              </div>

              <div>
                <label className="bm-label">企业官网</label>
                <input
                  type="text"
                  value={form.website}
                  disabled={!canWrite}
                  onChange={(e) => updateField('website', e.target.value)}
                  placeholder="如：https://www.company.com"
                  className="bm-input"
                />
              </div>

              <div style={{ gridColumn: '1 / -1' }}>
                <label className="bm-label">注册地址 / 办公地址</label>
                <input
                  type="text"
                  value={form.registered_address}
                  disabled={!canWrite}
                  onChange={(e) => updateField('registered_address', e.target.value)}
                  placeholder="按营业执照填写完整注册地址"
                  className="bm-input"
                />
              </div>

              <div style={{ gridColumn: '1 / -1' }}>
                <label className="bm-label">经营范围</label>
                <textarea
                  value={form.business_scope}
                  disabled={!canWrite}
                  onChange={(e) => updateField('business_scope', e.target.value)}
                  placeholder="按营业执照摘要填写经营范围"
                  className="bm-textarea"
                  rows={3}
                />
              </div>
            </div>
          </section>

          {/* 2. 开户银行与法人/授权代表 */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: isMobile ? '1fr' : 'repeat(auto-fit, minmax(min(100%, 280px), 1fr))',
              gap: '16px',
            }}
          >
            <section className="bm-card bm-card-pad" style={{ minWidth: 0 }}>
              <div className="bm-card-header">
                <h3 className="bm-section-title">
                  <Landmark size={15} color="var(--color-primary)" />
                  <span>开户银行与基本户信息</span>
                </h3>
                <span className="bm-badge bm-badge-neutral">银行账号绝不发送外部 AI</span>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                <div>
                  <label className="bm-label">开户银行全称</label>
                  <input
                    type="text"
                    value={form.bank_name}
                    disabled={!canWrite}
                    onChange={(e) => updateField('bank_name', e.target.value)}
                    placeholder="如：中国工商银行北京中关村支行"
                    className="bm-input"
                  />
                </div>
                <div>
                  <label className="bm-label">基本户银行账号</label>
                  <input
                    type="text"
                    value={form.bank_account}
                    disabled={!canWrite}
                    onChange={(e) => updateField('bank_account', e.target.value)}
                    placeholder="仅用于导出标书时自动回填，绝不发送给外部 AI"
                    className="bm-input"
                    style={{ fontFamily: 'var(--font-mono)' }}
                  />
                </div>
              </div>
            </section>

            <section className="bm-card bm-card-pad" style={{ minWidth: 0 }}>
              <div className="bm-card-header">
                <h3 className="bm-section-title">
                  <UserCheck size={15} color="var(--color-primary)" />
                  <span>法定代表人与授权代表</span>
                </h3>
                <span className="bm-section-meta">用于自动填充标书封面与授权委托书</span>
              </div>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: isMobile ? '1fr' : 'repeat(auto-fit, minmax(min(100%, 140px), 1fr))',
                  gap: '10px',
                }}
              >
                <div>
                  <label className="bm-label">法定代表人姓名</label>
                  <input
                    type="text"
                    value={form.legal_rep_name}
                    disabled={!canWrite}
                    onChange={(e) => updateField('legal_rep_name', e.target.value)}
                    placeholder="如：张三"
                    className="bm-input"
                  />
                </div>
                <div>
                  <label className="bm-label">法人职务</label>
                  <input
                    type="text"
                    value={form.legal_rep_title}
                    disabled={!canWrite}
                    onChange={(e) => updateField('legal_rep_title', e.target.value)}
                    placeholder="法定代表人"
                    className="bm-input"
                  />
                </div>
                <div>
                  <label className="bm-label">法人联系电话</label>
                  <input
                    type="text"
                    value={form.legal_rep_phone}
                    disabled={!canWrite}
                    onChange={(e) => updateField('legal_rep_phone', e.target.value)}
                    placeholder="选填"
                    className="bm-input"
                  />
                </div>

                <div>
                  <label className="bm-label">授权代表姓名</label>
                  <input
                    type="text"
                    value={form.authorized_rep_name}
                    disabled={!canWrite}
                    onChange={(e) => updateField('authorized_rep_name', e.target.value)}
                    placeholder="如：李四"
                    className="bm-input"
                  />
                </div>
                <div>
                  <label className="bm-label">授权代表职务</label>
                  <input
                    type="text"
                    value={form.authorized_rep_title}
                    disabled={!canWrite}
                    onChange={(e) => updateField('authorized_rep_title', e.target.value)}
                    placeholder="如：投标经理 / 销售总监"
                    className="bm-input"
                  />
                </div>
                <div>
                  <label className="bm-label">授权代表电话</label>
                  <input
                    type="text"
                    value={form.authorized_rep_phone}
                    disabled={!canWrite}
                    onChange={(e) => updateField('authorized_rep_phone', e.target.value)}
                    placeholder="选填"
                    className="bm-input"
                  />
                </div>
              </div>
            </section>
          </div>

          {/* 3. 本地敏感身份信息专区 */}
          <section
            ref={sensitiveSectionRef}
            className="bm-card bm-card-pad"
            style={{
              borderColor: highlightSensitive
                ? 'var(--color-warning)'
                : 'var(--color-warning-border)',
              boxShadow: highlightSensitive
                ? '0 0 0 4px rgba(217, 119, 6, 0.16)'
                : 'var(--shadow-xs)',
              transition: 'border-color 240ms ease, box-shadow 240ms ease',
            }}
          >
            <div className="bm-card-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <h3 className="bm-section-title">
                  <Lock size={15} color="var(--color-warning-hover)" />
                  <span>隐私身份信息专区（证件号与股东结构）</span>
                </h3>
                <span className="bm-badge bm-badge-warning">独立保密保存 · 绝不发送外部 AI</span>
              </div>
              {!canSensitive && (
                <span className="bm-badge bm-badge-neutral">
                  <Lock size={11} />
                  隐私保护中 · 导出自动回填
                </span>
              )}
            </div>

            <div className="bm-callout bm-callout-warning" style={{ marginBottom: '14px' }}>
              <ShieldCheck size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
              <div>
                <strong>隐私保护说明：</strong>
                本区身份证号与股东出资明细<strong>独立保存在系统安全库中</strong>，绝不进入参考文档库、绝不发送给任何外部 AI；导出 Word/PDF 标书时由系统自动安全回填（选择「技术标暗标」时会自动完全屏蔽）。
              </div>
            </div>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: isMobile ? '1fr' : 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))',
                gap: '14px',
                marginBottom: '18px',
              }}
            >
              <div style={{ minWidth: 0 }}>
                <label className="bm-label" style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '4px' }}>
                  <span>法定代表人身份证号</span>
                  <span style={{ fontSize: '11px', color: 'var(--color-text-muted)', fontWeight: 400 }}>
                    导出时自动回填
                  </span>
                </label>
                <div style={{ display: 'flex', gap: '6px' }}>
                  <input
                    type={showLegalId || legalIdMasked ? 'text' : 'password'}
                    value={form.legal_rep_id_no}
                    disabled={!canWrite || !canSensitive}
                    onChange={(e) => updateField('legal_rep_id_no', e.target.value)}
                    placeholder={canSensitive ? '18 位居民身份证号（独立保密保存）' : '已受隐私保护（导出标书时自动回填）'}
                    className="bm-input"
                    style={{ fontFamily: 'var(--font-mono)' }}
                  />
                  {canSensitive && !legalIdMasked && (
                    <button
                      type="button"
                      onClick={() => setShowLegalId((v) => !v)}
                      title={showLegalId ? '隐藏证件号' : '显示证件号'}
                      className="bm-btn bm-btn-secondary bm-btn-icon"
                    >
                      {showLegalId ? <EyeOff size={14} /> : <Eye size={14} />}
                    </button>
                  )}
                </div>
              </div>

              <div style={{ minWidth: 0 }}>
                <label className="bm-label" style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '4px' }}>
                  <span>授权代表身份证号</span>
                  <span style={{ fontSize: '11px', color: 'var(--color-text-muted)', fontWeight: 400 }}>
                    导出时自动回填
                  </span>
                </label>
                <div style={{ display: 'flex', gap: '6px' }}>
                  <input
                    type={showAuthId || authIdMasked ? 'text' : 'password'}
                    value={form.authorized_rep_id_no}
                    disabled={!canWrite || !canSensitive}
                    onChange={(e) => updateField('authorized_rep_id_no', e.target.value)}
                    placeholder={canSensitive ? '18 位居民身份证号（独立保密保存）' : '已受隐私保护（导出标书时自动回填）'}
                    className="bm-input"
                    style={{ fontFamily: 'var(--font-mono)' }}
                  />
                  {canSensitive && !authIdMasked && (
                    <button
                      type="button"
                      onClick={() => setShowAuthId((v) => !v)}
                      title={showAuthId ? '隐藏证件号' : '显示证件号'}
                      className="bm-btn bm-btn-secondary bm-btn-icon"
                    >
                      {showAuthId ? <EyeOff size={14} /> : <Eye size={14} />}
                    </button>
                  )}
                </div>
              </div>
            </div>

            {/* 股东及出资结构表 */}
            <div style={{ borderTop: '1px solid var(--color-border)', paddingTop: '14px' }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '10px',
                  flexWrap: 'wrap',
                  marginBottom: '10px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <Users size={15} color="var(--color-warning-hover)" />
                  <span style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--color-text)' }}>
                    股东名单及出资结构
                  </span>
                  <span className="bm-tab-count">{form.shareholders.length}</span>
                </div>

                {canWrite && canSensitive && (
                  <button
                    type="button"
                    onClick={handleAddShareholder}
                    className="bm-btn bm-btn-soft bm-btn-sm"
                  >
                    <Plus size={13} />
                    <span>新增股东</span>
                  </button>
                )}
              </div>

              {form.shareholders.length === 0 ? (
                <div
                  style={{
                    padding: '18px 14px',
                    borderRadius: 'var(--radius-md)',
                    border: '1px dashed var(--color-border-strong)',
                    background: 'var(--color-surface-subtle)',
                    fontSize: '12.5px',
                    color: 'var(--color-text-secondary)',
                    textAlign: 'center',
                  }}
                >
                  暂无股东信息。填写后，导出标书时将在股东结构章节自动生成规范的 Word 表格。
                </div>
              ) : isMobile ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                  {form.shareholders.map((sh, idx) => (
                    <div
                      key={idx}
                      style={{
                        padding: '12px',
                        borderRadius: 'var(--radius-md)',
                        border: '1px solid var(--color-border)',
                        background: 'var(--color-surface-subtle)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '8px',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                        <span style={{ fontSize: '12.5px', fontWeight: 600, color: 'var(--color-text)' }}>
                          股东 #{idx + 1}
                        </span>
                        {canWrite && canSensitive && (
                          <button
                            type="button"
                            onClick={() => handleRemoveShareholder(idx)}
                            title="移除该股东"
                            className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                          >
                            <Trash2 size={13} color="var(--color-danger)" />
                          </button>
                        )}
                      </div>
                      <div>
                        <label className="bm-label">股东名称 / 姓名</label>
                        <input
                          type="text"
                          value={sh.name}
                          disabled={!canWrite || !canSensitive}
                          onChange={(e) => handleUpdateShareholder(idx, 'name', e.target.value)}
                          placeholder="姓名或机构全称"
                          className="bm-input bm-input-sm"
                        />
                      </div>
                      <div>
                        <label className="bm-label">股东类型</label>
                        <select
                          value={sh.shareholder_type || '自然人'}
                          disabled={!canWrite || !canSensitive}
                          onChange={(e) =>
                            handleUpdateShareholder(idx, 'shareholder_type', e.target.value)
                          }
                          className="bm-select bm-select-sm"
                        >
                          {SHAREHOLDER_TYPES.map((t) => (
                            <option key={t} value={t}>
                              {t}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div>
                        <label className="bm-label">证件号码 / 信用代码</label>
                        <input
                          type="text"
                          value={sh.id_no}
                          disabled={!canWrite || !canSensitive}
                          onChange={(e) => handleUpdateShareholder(idx, 'id_no', e.target.value)}
                          placeholder="身份证号或统一信用代码"
                          className="bm-input bm-input-sm"
                          style={{ fontFamily: 'var(--font-mono)' }}
                        />
                      </div>
                      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: '8px' }}>
                        <div>
                          <label className="bm-label">持股比例</label>
                          <input
                            type="text"
                            value={sh.ratio}
                            disabled={!canWrite || !canSensitive}
                            onChange={(e) => handleUpdateShareholder(idx, 'ratio', e.target.value)}
                            placeholder="如 60%"
                            className="bm-input bm-input-sm"
                          />
                        </div>
                        <div>
                          <label className="bm-label">认缴出资额</label>
                          <input
                            type="text"
                            value={sh.capital}
                            disabled={!canWrite || !canSensitive}
                            onChange={(e) => handleUpdateShareholder(idx, 'capital', e.target.value)}
                            placeholder="如 3000万元"
                            className="bm-input bm-input-sm"
                          />
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="bm-table-wrap" style={{ overflowX: 'auto', maxWidth: '100%', WebkitOverflowScrolling: 'touch' }}>
                  <table className="bm-table">
                    <thead>
                      <tr>
                        <th style={{ width: '48px' }}>序号</th>
                        <th>股东名称 / 姓名</th>
                        <th style={{ width: '136px' }}>股东类型</th>
                        <th>证件号码 / 信用代码</th>
                        <th style={{ width: '110px' }}>持股比例</th>
                        <th style={{ width: '130px' }}>认缴出资额</th>
                        {canWrite && canSensitive && <th style={{ width: '56px' }}>操作</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {form.shareholders.map((sh, idx) => (
                        <tr key={idx}>
                          <td style={{ color: 'var(--color-text-muted)', fontVariantNumeric: 'tabular-nums' }}>
                            {idx + 1}
                          </td>
                          <td>
                            <input
                              type="text"
                              value={sh.name}
                              disabled={!canWrite || !canSensitive}
                              onChange={(e) => handleUpdateShareholder(idx, 'name', e.target.value)}
                              placeholder="姓名或机构全称"
                              className="bm-input bm-input-sm"
                            />
                          </td>
                          <td>
                            <select
                              value={sh.shareholder_type || '自然人'}
                              disabled={!canWrite || !canSensitive}
                              onChange={(e) =>
                                handleUpdateShareholder(idx, 'shareholder_type', e.target.value)
                              }
                              className="bm-select bm-select-sm"
                            >
                              {SHAREHOLDER_TYPES.map((t) => (
                                <option key={t} value={t}>
                                  {t}
                                </option>
                              ))}
                            </select>
                          </td>
                          <td>
                            <input
                              type="text"
                              value={sh.id_no}
                              disabled={!canWrite || !canSensitive}
                              onChange={(e) => handleUpdateShareholder(idx, 'id_no', e.target.value)}
                              placeholder="身份证号或统一信用代码"
                              className="bm-input bm-input-sm"
                              style={{ fontFamily: 'var(--font-mono)' }}
                            />
                          </td>
                          <td>
                            <input
                              type="text"
                              value={sh.ratio}
                              disabled={!canWrite || !canSensitive}
                              onChange={(e) => handleUpdateShareholder(idx, 'ratio', e.target.value)}
                              placeholder="如 60%"
                              className="bm-input bm-input-sm"
                            />
                          </td>
                          <td>
                            <input
                              type="text"
                              value={sh.capital}
                              disabled={!canWrite || !canSensitive}
                              onChange={(e) => handleUpdateShareholder(idx, 'capital', e.target.value)}
                              placeholder="如 3000万元"
                              className="bm-input bm-input-sm"
                            />
                          </td>
                          {canWrite && canSensitive && (
                            <td>
                              <button
                                type="button"
                                onClick={() => handleRemoveShareholder(idx)}
                                title="移除该股东"
                                className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                              >
                                <Trash2 size={13} color="var(--color-danger)" />
                              </button>
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </section>

          {/* 4. 扩展自定义字段（可折叠） */}
          <section className="bm-card bm-card-pad-sm">
            <div
              className="bm-card-header"
              style={{ marginBottom: showExtraFields ? '12px' : 0 }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)' }}>
                  扩展自定义字段（可选）
                </span>
                <span className="bm-tab-count">{form.extraFields.length}</span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                {canWrite && (
                  <button
                    type="button"
                    onClick={handleAddExtraField}
                    className="bm-btn bm-btn-soft bm-btn-sm"
                  >
                    <Plus size={12} />
                    <span>添加字段</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setShowExtraFields((v) => !v)}
                  className="bm-btn bm-btn-ghost bm-btn-sm"
                >
                  {showExtraFields ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                  <span>{showExtraFields ? '收起' : '展开'}</span>
                </button>
              </div>
            </div>

            {showExtraFields && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                {form.extraFields.length === 0 ? (
                  <div style={{ fontSize: '12.5px', color: 'var(--color-text-secondary)' }}>
                    可补充如「安全生产许可证号」「资质等级」「传真」等扩展信息。
                  </div>
                ) : (
                  form.extraFields.map((row, idx) => (
                    isMobile ? (
                      <div
                        key={idx}
                        style={{
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '8px',
                          padding: '10px',
                          borderRadius: 'var(--radius-md)',
                          border: '1px solid var(--color-border)',
                          background: 'var(--color-surface-subtle)',
                        }}
                      >
                        <input
                          type="text"
                          value={row.key}
                          disabled={!canWrite}
                          onChange={(e) => handleUpdateExtraField(idx, 'key', e.target.value)}
                          placeholder="字段名，如：资质等级"
                          className="bm-input bm-input-sm"
                        />
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                          <input
                            type="text"
                            value={row.value}
                            disabled={!canWrite}
                            onChange={(e) => handleUpdateExtraField(idx, 'value', e.target.value)}
                            placeholder="字段值"
                            className="bm-input bm-input-sm"
                            style={{ flex: 1, minWidth: 0 }}
                          />
                          {canWrite && (
                            <button
                              type="button"
                              onClick={() => handleRemoveExtraField(idx)}
                              title="删除字段"
                              className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                              style={{ flexShrink: 0 }}
                            >
                              <Trash2 size={13} color="var(--color-danger)" />
                            </button>
                          )}
                        </div>
                      </div>
                    ) : (
                    <div
                      key={idx}
                      style={{
                        display: 'grid',
                        gridTemplateColumns: 'minmax(140px, 220px) minmax(0, 1fr) auto',
                        gap: '8px',
                        alignItems: 'center',
                      }}
                    >
                      <input
                        type="text"
                        value={row.key}
                        disabled={!canWrite}
                        onChange={(e) => handleUpdateExtraField(idx, 'key', e.target.value)}
                        placeholder="字段名，如：资质等级"
                        className="bm-input bm-input-sm"
                      />
                      <input
                        type="text"
                        value={row.value}
                        disabled={!canWrite}
                        onChange={(e) => handleUpdateExtraField(idx, 'value', e.target.value)}
                        placeholder="字段值"
                        className="bm-input bm-input-sm"
                      />
                      {canWrite && (
                        <button
                          type="button"
                          onClick={() => handleRemoveExtraField(idx)}
                          title="删除字段"
                          className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                        >
                          <Trash2 size={13} color="var(--color-danger)" />
                        </button>
                      )}
                    </div>
                    )
                  ))
                )}
              </div>
            )}
          </section>

          {/* 5. 高级：手动复制引用标签（默认折叠） */}
          <section className={showPlaceholders ? 'bm-card bm-card-pad' : 'bm-card bm-card-pad-sm'}>
            <div
              className="bm-card-header"
              style={{ marginBottom: showPlaceholders ? '12px' : 0, alignItems: 'center' }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', flex: '1 1 240px', minWidth: 0 }}>
                <h3 className="bm-section-title" style={{ fontSize: '14px' }}>
                  <Sparkles size={14} color="var(--color-primary)" />
                  <span>高级：手动复制引用标签</span>
                </h3>
                <span className="bm-section-meta">
                  AI 写标书和导出时会自动套用，一般无需手动复制
                </span>
              </div>
              <button
                type="button"
                onClick={() => setShowPlaceholders((v) => !v)}
                className="bm-btn bm-btn-ghost bm-btn-sm"
              >
                {showPlaceholders ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                <span>{showPlaceholders ? '收起' : '展开标签'}</span>
              </button>
            </div>

            {showPlaceholders && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', lineHeight: 1.5 }}>
                  如需在「第 2 步 投标生成」正文编辑器中手动插入某项企业信息，点击下方标签复制并粘贴到目标位置即可（绿点表示当前档案已填值）。
                </div>
                {copyErrorMsg && (
                  <div className="bm-callout bm-callout-warning" style={{ padding: '8px 10px', fontSize: '12px' }}>
                    <span>{copyErrorMsg}</span>
                  </div>
                )}
                {placeholderGroups.map((group) => {
                  const items = effectivePlaceholders.filter((p) => p.group === group.id);
                  if (items.length === 0) return null;
                  return (
                    <div key={group.id}>
                      <div
                        style={{
                          fontSize: '12px',
                          fontWeight: 600,
                          color:
                            group.id === 'sensitive'
                              ? 'var(--color-warning-hover)'
                              : 'var(--color-text-secondary)',
                          marginBottom: '6px',
                        }}
                      >
                        {group.label}
                      </div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '7px' }}>
                        {items.map((spec) => {
                          const filled = isPlaceholderFilled(spec, form);
                          const isCopied = copiedToken === spec.token;
                          return (
                            <button
                              key={spec.token}
                              type="button"
                              onClick={() => void handleCopyToken(spec.token)}
                              title={`${spec.label} — 点击复制 ${spec.token}`}
                              className="bm-quick-chip"
                              style={{
                                padding: '5px 10px',
                                fontSize: '12px',
                                gap: '6px',
                                maxWidth: '100%',
                                flexWrap: 'wrap',
                                borderColor: isCopied
                                  ? 'var(--color-success-border)'
                                  : spec.sensitive
                                    ? 'var(--color-warning-border)'
                                    : undefined,
                                background: isCopied
                                  ? 'var(--color-success-light)'
                                  : spec.sensitive
                                    ? 'var(--color-warning-light)'
                                    : undefined,
                              }}
                            >
                              <span
                                style={{
                                  width: '7px',
                                  height: '7px',
                                  borderRadius: '50%',
                                  background: filled ? 'var(--color-success)' : 'var(--color-border-strong)',
                                  flexShrink: 0,
                                }}
                              />
                              <span style={{ color: 'var(--color-text)' }}>{spec.label}</span>
                              <code
                                style={{
                                  fontFamily: 'var(--font-mono)',
                                  fontSize: '11px',
                                  color: spec.sensitive
                                    ? 'var(--color-warning-hover)'
                                    : 'var(--color-primary)',
                                }}
                              >
                                {spec.token}
                              </code>
                              {isCopied ? (
                                <Check size={12} color="var(--color-success)" />
                              ) : (
                                <Copy size={12} color="var(--color-text-muted)" />
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* 6. 底部保存与删除操作栏 */}
          {canWrite && (
            <section
              className="bm-card bm-card-pad-sm"
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '12px',
                flexWrap: 'wrap',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
                <label
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '7px',
                    fontSize: '13px',
                    color: 'var(--color-text-body)',
                    cursor: 'pointer',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={form.is_default}
                    onChange={(e) => updateField('is_default', e.target.checked)}
                  />
                  <span>设为默认投标企业主体（新建项目导出时自动选用）</span>
                </label>

                {!creatingNew && selectedProfileId && (
                  confirmDelete ? (
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                      <span style={{ fontSize: '12px', color: 'var(--color-danger)', fontWeight: 500 }}>
                        将同步删除该企业全部证照原件，确认删除？
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleDeleteProfile()}
                        disabled={deleting}
                        className="bm-btn bm-btn-danger bm-btn-sm"
                      >
                        {deleting ? '删除中...' : '确认删除'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDelete(false)}
                        disabled={deleting}
                        className="bm-btn bm-btn-secondary bm-btn-sm"
                      >
                        取消
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmDelete(true)}
                      className="bm-btn bm-btn-danger bm-btn-sm"
                    >
                      <Trash2 size={13} />
                      <span>删除此档案</span>
                    </button>
                  )
                )}
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', width: isMobile ? '100%' : undefined }}>
                {creatingNew && profiles.length > 0 && (
                  <button
                    type="button"
                    onClick={handleCancelCreate}
                    disabled={saving}
                    className="bm-btn bm-btn-secondary"
                  >
                    取消
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void handleSave()}
                  disabled={saving || !form.name.trim()}
                  className="bm-btn bm-btn-primary"
                  style={isMobile ? { flex: 1, justifyContent: 'center' } : undefined}
                >
                  {saving ? (
                    <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
                  ) : (
                    <Save size={14} />
                  )}
                  <span>{saving ? '保存中...' : creatingNew || !selectedProfileId ? '创建并保存档案' : '保存档案修改'}</span>
                </button>
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
