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
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Alert, AlertAction, AlertDescription } from '@/components/ui/alert';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Field, FieldLabel } from '@/components/ui/field';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { TabsCount } from '@/components/ui/tabs';
import SectionHeader from '@/components/common/SectionHeader';
import Tooltip from '@/components/common/Tooltip';
import { cn } from '@/lib/utils';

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
      setSuccessMsg('已设为默认企业档案');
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
      { id: 'sensitive' as const, label: '敏感字段' },
    ],
    [],
  );

  const isEmptyState = !loadingProfiles && profiles.length === 0 && !creatingNew;
  const legalIdMasked = isMaskedSensitiveValue(form.legal_rep_id_no);
  const authIdMasked = isMaskedSensitiveValue(form.authorized_rep_id_no);

  return (
    <div className="flex flex-col gap-4">
      {/* 顶部吸顶主体切换与快捷保存栏 */}
      <Card
        asChild
        size="sm"
        className={cn('static z-sticky md:sticky md:top-2', isDirty && 'shadow-md shadow-primary/10')}
      >
        <section>
          <CardContent className="flex flex-col">
            <div className="flex flex-wrap items-center justify-between gap-2.5 md:gap-3">
              <div className="flex min-w-0 flex-wrap flex-[1_1_100%] items-center gap-2.5 md:flex-[1_1_320px]">
                <div className="inline-flex items-center gap-2">
                  <Building2 className="size-4 text-primary" />
                  <span className="text-base font-semibold text-foreground">
                    企业档案
                  </span>
                </div>

                {profiles.length > 0 && !creatingNew && (
                  <Select value={selectedProfileId} onValueChange={handleRequestSelectProfile}>
                    <SelectTrigger
                      size="sm"
                      aria-label="选择企业档案"
                      className="w-full min-w-0 max-w-full font-semibold md:w-auto md:min-w-55 md:max-w-90"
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
                )}

                {creatingNew && (
                  <Badge variant="primary">正在新建企业档案</Badge>
                )}

                {canWrite && isDirty && !isEmptyState && (
                  <Badge variant="warning">有未保存修改</Badge>
                )}

                {activeProfile && !creatingNew && activeProfile.is_default && (
                  <Badge variant="success">
                    <Star />
                    默认
                  </Badge>
                )}
              </div>

              {/* 手机端按钮两列等宽排布，个数为奇数时最后一个占满整行，不会有单独掉到下一行的按钮 */}
              <div className="flex flex-wrap items-center gap-2 max-md:grid max-md:w-full max-md:grid-cols-2 max-md:[&>*]:w-full max-md:[&>*:last-child:nth-child(odd)]:col-span-2">
                {canWrite && !isEmptyState && (
                  <Button
                    variant="primary"
                    size="sm"
                    type="button"
                    onClick={() => void handleSave()}
                    disabled={saving || !form.name.trim()}
                  >
                    {saving ? (
                      <Spinner className="size-3.5" aria-hidden="true" />
                    ) : (
                      <Save />
                    )}
                    <span>{saving ? '保存中...' : creatingNew || !selectedProfileId ? '创建并保存' : '保存档案'}</span>
                  </Button>
                )}
                {onSwitchToAssets && (
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    onClick={onSwitchToAssets}
                  >
                    <FileImage />
                    <span>{canWrite ? '管理证照原件' : '查看证照原件'}</span>
                  </Button>
                )}
                {onOpenAdvisor && (
                  <Button
                    variant="ghost"
                    size="sm"
                    type="button"
                    onClick={onOpenAdvisor}
                  >
                    <HelpCircle />
                    <span>不确定放哪儿？</span>
                  </Button>
                )}
                {canWrite && activeProfile && !creatingNew && !activeProfile.is_default && (
                  <Button
                    variant="soft"
                    size="sm"
                    type="button"
                    onClick={() => void handleSetDefault()}
                    disabled={settingDefault}
                  >
                    {settingDefault ? (
                      <Spinner className="size-3" aria-hidden="true" />
                    ) : (
                      <Star />
                    )}
                    <span>设为默认</span>
                  </Button>
                )}
                {canWrite && !creatingNew && (
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    onClick={handleStartCreate}
                  >
                    <Plus />
                    <span>新建企业档案</span>
                  </Button>
                )}
                {creatingNew && profiles.length > 0 && (
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    onClick={handleCancelCreate}
                  >
                    <X />
                    <span>取消新建</span>
                  </Button>
                )}
              </div>
            </div>

            {pendingSwitchAction && (
              <Alert variant="warning" className="mt-2.5">
                <ShieldAlert />
                <AlertDescription>当前企业档案有未保存的修改，切换将放弃这些改动。是否继续？</AlertDescription>
                <AlertAction className="gap-1.5">
                  <Button
                    variant="danger"
                    size="sm"
                    type="button"
                    onClick={handleConfirmDiscardAndSwitch}
                  >
                    放弃修改并切换
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    onClick={() => setPendingSwitchAction(null)}
                  >
                    留下继续编辑
                  </Button>
                </AlertAction>
              </Alert>
            )}

            {/* 保存/删除等操作反馈放在吸顶栏内，底部保存按钮触发时也能看到 */}
            {errorMsg && (
              <Alert variant="danger" className="mt-2.5">
                <ShieldAlert />
                <AlertDescription>{errorMsg}</AlertDescription>
              </Alert>
            )}

            {successMsg && (
              <Alert variant="success" className="mt-2.5">
                <ShieldCheck />
                <AlertDescription>{successMsg}</AlertDescription>
              </Alert>
            )}

            {!canWrite && (
              <div className="text-xs text-muted-foreground mt-2">
                只读，如需修改请联系管理员
              </div>
            )}
          </CardContent>
        </section>
      </Card>

      {isEmptyState ? (
        <Card asChild>
          <section>
            <Empty>
              <EmptyHeader className="max-w-130">
                <EmptyMedia>
                  <Building2 className="size-10.5 text-muted-foreground/50" />
                </EmptyMedia>
                <EmptyTitle>尚未建立企业基础档案</EmptyTitle>
                <EmptyDescription>
                  录入后，导出标书时自动填充封面与商务表格；银行账号、证件号和股东信息不会发送给外部 AI。
                </EmptyDescription>
              </EmptyHeader>
              {canWrite && (
                <EmptyContent>
                  <Button variant="primary" type="button" onClick={handleStartCreate}>
                    <Plus />
                    <span>立即创建第一份企业档案</span>
                  </Button>
                </EmptyContent>
              )}
            </Empty>
          </section>
        </Card>
      ) : (
        <div className={cn('flex flex-col gap-4', detailLoading ? 'opacity-72' : 'opacity-100')}>
          {/* 1. 基础工商与联系信息 */}
          <Card asChild>
            <section>
              <CardHeader>
                <h3 className="m-0 inline-flex items-center gap-2 text-base leading-snug font-semibold text-foreground">
                  <Building2 className="size-4 text-primary" />
                  <span>企业基础工商信息</span>
                </h3>
              </CardHeader>

              <CardContent
                className="grid grid-cols-1 gap-3.5 md:grid-cols-[repeat(auto-fit,minmax(min(100%,230px),1fr))]"
              >
                <Field className="col-span-full md:col-span-2">
                  <FieldLabel htmlFor="company-profile-name">
                    企业全称 <span className="text-destructive">*</span>
                  </FieldLabel>
                  <Input
                    id="company-profile-name"
                    type="text"
                    value={form.name}
                    disabled={!canWrite}
                    onChange={(e) => updateField('name', e.target.value)}
                    placeholder="如：中科智联信息技术有限公司"
                  />
                </Field>

                <Field>
                  <FieldLabel htmlFor="company-profile-short-name">企业简称</FieldLabel>
                  <Input
                    id="company-profile-short-name"
                    type="text"
                    value={form.short_name}
                    disabled={!canWrite}
                    onChange={(e) => updateField('short_name', e.target.value)}
                    placeholder="如：中科智联"
                  />
                </Field>

                <Field>
                  <FieldLabel htmlFor="company-profile-credit-code">统一社会信用代码</FieldLabel>
                  <Input
                    id="company-profile-credit-code"
                    type="text"
                    value={form.credit_code}
                    disabled={!canWrite}
                    onChange={(e) => updateField('credit_code', e.target.value)}
                    placeholder="18 位统一社会信用代码"
                    className="font-mono"
                  />
                </Field>

                <Field>
                  <FieldLabel htmlFor="company-profile-company-type">企业类型</FieldLabel>
                  <Input
                    id="company-profile-company-type"
                    type="text"
                    value={form.company_type}
                    disabled={!canWrite}
                    onChange={(e) => updateField('company_type', e.target.value)}
                    placeholder="如：有限责任公司（自然人投资或控股）"
                  />
                </Field>

                <Field>
                  <FieldLabel htmlFor="company-profile-registered-capital">注册资本</FieldLabel>
                  <Input
                    id="company-profile-registered-capital"
                    type="text"
                    value={form.registered_capital}
                    disabled={!canWrite}
                    onChange={(e) => updateField('registered_capital', e.target.value)}
                    placeholder="如：5000万元人民币"
                  />
                </Field>

                <Field>
                  <FieldLabel htmlFor="company-profile-established-date">成立日期</FieldLabel>
                  <Input
                    id="company-profile-established-date"
                    type="text"
                    value={form.established_date}
                    disabled={!canWrite}
                    onChange={(e) => updateField('established_date', e.target.value)}
                    placeholder="YYYY-MM-DD，如 2016-05-18"
                  />
                </Field>

                <Field>
                  <FieldLabel htmlFor="company-profile-postal-code">邮政编码</FieldLabel>
                  <Input
                    id="company-profile-postal-code"
                    type="text"
                    value={form.postal_code}
                    disabled={!canWrite}
                    onChange={(e) => updateField('postal_code', e.target.value)}
                    placeholder="如：100080"
                  />
                </Field>

                <Field>
                  <FieldLabel htmlFor="company-profile-phone">公司联系电话</FieldLabel>
                  <Input
                    id="company-profile-phone"
                    type="text"
                    value={form.phone}
                    disabled={!canWrite}
                    onChange={(e) => updateField('phone', e.target.value)}
                    placeholder="如：010-88886666"
                  />
                </Field>

                <Field>
                  <FieldLabel htmlFor="company-profile-email">联系邮箱</FieldLabel>
                  <Input
                    id="company-profile-email"
                    type="email"
                    value={form.email}
                    disabled={!canWrite}
                    onChange={(e) => updateField('email', e.target.value)}
                    placeholder="如：bid@company.com"
                  />
                </Field>

                <Field>
                  <FieldLabel htmlFor="company-profile-website">企业官网</FieldLabel>
                  <Input
                    id="company-profile-website"
                    type="text"
                    value={form.website}
                    disabled={!canWrite}
                    onChange={(e) => updateField('website', e.target.value)}
                    placeholder="如：https://www.company.com"
                  />
                </Field>

                <Field className="col-span-full">
                  <FieldLabel htmlFor="company-profile-registered-address">注册地址 / 办公地址</FieldLabel>
                  <Input
                    id="company-profile-registered-address"
                    type="text"
                    value={form.registered_address}
                    disabled={!canWrite}
                    onChange={(e) => updateField('registered_address', e.target.value)}
                    placeholder="按营业执照填写完整注册地址"
                  />
                </Field>

                <Field className="col-span-full">
                  <FieldLabel htmlFor="company-profile-business-scope">经营范围</FieldLabel>
                  <Textarea
                    id="company-profile-business-scope"
                    value={form.business_scope}
                    disabled={!canWrite}
                    onChange={(e) => updateField('business_scope', e.target.value)}
                    placeholder="按营业执照摘要填写经营范围"
                    rows={3}
                  />
                </Field>
              </CardContent>
            </section>
          </Card>

          {/* 2. 开户银行与法人/授权代表 */}
          <div
            className="grid grid-cols-1 gap-4 md:grid-cols-[repeat(auto-fit,minmax(min(100%,280px),1fr))]"
          >
            <Card asChild className="min-w-0">
              <section>
                <CardHeader>
                  <h3 className="m-0 inline-flex items-center gap-2 text-base leading-snug font-semibold text-foreground">
                    <Landmark className="size-4 text-primary" />
                    <span>开户银行与基本户信息</span>
                  </h3>
                </CardHeader>
                <CardContent className="flex flex-col gap-3">
                  <Field>
                    <FieldLabel htmlFor="company-profile-bank-name">开户银行全称</FieldLabel>
                    <Input
                      id="company-profile-bank-name"
                      type="text"
                      value={form.bank_name}
                      disabled={!canWrite}
                      onChange={(e) => updateField('bank_name', e.target.value)}
                      placeholder="如：中国工商银行北京中关村支行"
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="company-profile-bank-account">基本户银行账号</FieldLabel>
                    <Input
                      id="company-profile-bank-account"
                      type="text"
                      value={form.bank_account}
                      disabled={!canWrite || !canSensitive}
                      onChange={(e) => updateField('bank_account', e.target.value)}
                      placeholder={canSensitive ? '如：1100 1016 5000 5300 1234' : '无权限查看'}
                      className="font-mono"
                    />
                  </Field>
                </CardContent>
              </section>
            </Card>

            <Card asChild className="min-w-0">
              <section>
                <CardHeader className="flex flex-wrap items-center justify-between gap-3">
                  <h3 className="m-0 inline-flex items-center gap-2 text-base leading-snug font-semibold text-foreground">
                    <UserCheck className="size-4 text-primary" />
                    <span>法定代表人与授权代表</span>
                  </h3>
                  <span className="text-xs text-muted-foreground">用于自动填充标书封面与授权委托书</span>
                </CardHeader>
                <CardContent
                  className="grid grid-cols-1 gap-2.5 md:grid-cols-[repeat(auto-fit,minmax(min(100%,140px),1fr))]"
                >
                  <Field>
                    <FieldLabel htmlFor="company-profile-legal-rep-name">法定代表人姓名</FieldLabel>
                    <Input
                      id="company-profile-legal-rep-name"
                      type="text"
                      value={form.legal_rep_name}
                      disabled={!canWrite}
                      onChange={(e) => updateField('legal_rep_name', e.target.value)}
                      placeholder="如：张三"
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="company-profile-legal-rep-title">法人职务</FieldLabel>
                    <Input
                      id="company-profile-legal-rep-title"
                      type="text"
                      value={form.legal_rep_title}
                      disabled={!canWrite}
                      onChange={(e) => updateField('legal_rep_title', e.target.value)}
                      placeholder="法定代表人"
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="company-profile-legal-rep-phone">法人联系电话</FieldLabel>
                    <Input
                      id="company-profile-legal-rep-phone"
                      type="text"
                      value={form.legal_rep_phone}
                      disabled={!canWrite}
                      onChange={(e) => updateField('legal_rep_phone', e.target.value)}
                      placeholder="选填"
                    />
                  </Field>

                  <Field>
                    <FieldLabel htmlFor="company-profile-authorized-rep-name">授权代表姓名</FieldLabel>
                    <Input
                      id="company-profile-authorized-rep-name"
                      type="text"
                      value={form.authorized_rep_name}
                      disabled={!canWrite}
                      onChange={(e) => updateField('authorized_rep_name', e.target.value)}
                      placeholder="如：李四"
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="company-profile-authorized-rep-title">授权代表职务</FieldLabel>
                    <Input
                      id="company-profile-authorized-rep-title"
                      type="text"
                      value={form.authorized_rep_title}
                      disabled={!canWrite}
                      onChange={(e) => updateField('authorized_rep_title', e.target.value)}
                      placeholder="如：投标经理 / 销售总监"
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="company-profile-authorized-rep-phone">授权代表电话</FieldLabel>
                    <Input
                      id="company-profile-authorized-rep-phone"
                      type="text"
                      value={form.authorized_rep_phone}
                      disabled={!canWrite}
                      onChange={(e) => updateField('authorized_rep_phone', e.target.value)}
                      placeholder="选填"
                    />
                  </Field>
                </CardContent>
              </section>
            </Card>
          </div>

          {/* 3. 本地敏感身份信息专区 */}
          <Card
            asChild
            className={cn(
              'transition-[border-color,box-shadow] duration-240 ease-in-out',
              highlightSensitive ? 'border-warning ring-4 ring-warning/16' : 'border-warning-border',
            )}
          >
            <section ref={sensitiveSectionRef}>
              <CardHeader>
                <SectionHeader icon={<Lock />} iconTone="warning" title="隐私身份信息专区（证件号与股东结构）" />
              </CardHeader>

              <CardContent>
                {/* 本页唯一的隐私说明：数据与普通档案字段同库保存，并无独立加密，故只陈述外发与回填规则 */}
                <div
                  className="mb-3.5 flex items-start gap-1.5 text-xs leading-normal text-muted-foreground"
                >
                  <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-warning-strong" />
                  <span>银行账号、证件号和股东信息不会发送给外部 AI，导出时自动回填（暗标导出不填）。</span>
                </div>

                <div
                  className="mb-5 grid grid-cols-1 gap-3.5 md:grid-cols-[repeat(auto-fit,minmax(min(100%,260px),1fr))]"
                >
                  <Field className="min-w-0">
                    <FieldLabel htmlFor="company-profile-legal-rep-id-no">法定代表人身份证号</FieldLabel>
                    <div className="flex gap-1.5">
                      <Input
                        id="company-profile-legal-rep-id-no"
                        type={showLegalId || legalIdMasked ? 'text' : 'password'}
                        value={form.legal_rep_id_no}
                        disabled={!canWrite || !canSensitive}
                        onChange={(e) => updateField('legal_rep_id_no', e.target.value)}
                        placeholder={canSensitive ? '18 位居民身份证号' : '无权限查看'}
                        className="font-mono"
                      />
                      {canSensitive && !legalIdMasked && (
                        <Tooltip content={showLegalId ? '隐藏证件号' : '显示证件号'}>
                          <Button
                            variant="secondary"
                            size="icon"
                            type="button"
                            onClick={() => setShowLegalId((v) => !v)}
                            aria-label={showLegalId ? '隐藏法定代表人证件号' : '显示法定代表人证件号'}
                          >
                            {showLegalId ? <EyeOff /> : <Eye />}
                          </Button>
                        </Tooltip>
                      )}
                    </div>
                  </Field>

                  <Field className="min-w-0">
                    <FieldLabel htmlFor="company-profile-authorized-rep-id-no">授权代表身份证号</FieldLabel>
                    <div className="flex gap-1.5">
                      <Input
                        id="company-profile-authorized-rep-id-no"
                        type={showAuthId || authIdMasked ? 'text' : 'password'}
                        value={form.authorized_rep_id_no}
                        disabled={!canWrite || !canSensitive}
                        onChange={(e) => updateField('authorized_rep_id_no', e.target.value)}
                        placeholder={canSensitive ? '18 位居民身份证号' : '无权限查看'}
                        className="font-mono"
                      />
                      {canSensitive && !authIdMasked && (
                        <Tooltip content={showAuthId ? '隐藏证件号' : '显示证件号'}>
                          <Button
                            variant="secondary"
                            size="icon"
                            type="button"
                            onClick={() => setShowAuthId((v) => !v)}
                            aria-label={showAuthId ? '隐藏授权代表证件号' : '显示授权代表证件号'}
                          >
                            {showAuthId ? <EyeOff /> : <Eye />}
                          </Button>
                        </Tooltip>
                      )}
                    </div>
                  </Field>
                </div>

                {/* 股东及出资结构表 */}
                <div className="border-t border-t-border pt-3.5">
                  <div
                    className="mb-2.5 flex flex-wrap items-center justify-between gap-2.5"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <Users className="size-4 text-warning-strong" />
                      <span className="text-sm font-semibold text-foreground">
                        股东名单及出资结构
                      </span>
                      <TabsCount>{form.shareholders.length}</TabsCount>
                    </div>

                    {canWrite && canSensitive && (
                      <Button
                        variant="soft"
                        size="sm"
                        type="button"
                        onClick={handleAddShareholder}
                      >
                        <Plus />
                        <span>新增股东</span>
                      </Button>
                    )}
                  </div>

                  {form.shareholders.length === 0 ? (
                    <div
                      className="rounded-md border border-dashed border-input bg-muted/50 px-3.5 py-5 text-center text-xs text-muted-foreground"
                    >
                      暂无股东信息。填写后，导出标书时将在股东结构章节自动生成规范的 Word 表格。
                    </div>
                  ) : isMobile ? (
                    <div className="flex flex-col gap-2.5">
                      {form.shareholders.map((sh, idx) => (
                        <div
                          className="flex flex-col gap-2 rounded-md border bg-muted/50 p-3"
                          key={idx}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-foreground">
                              股东 #{idx + 1}
                            </span>
                            {canWrite && canSensitive && (
                              <Tooltip content="移除该股东">
                                <Button
                                  variant="ghost"
                                  size="icon-sm"
                                  type="button"
                                  onClick={() => handleRemoveShareholder(idx)}
                                  aria-label="移除该股东"
                                >
                                  <Trash2 className="text-destructive" />
                                </Button>
                              </Tooltip>
                            )}
                          </div>
                          <Field>
                            <FieldLabel htmlFor={`company-profile-shareholder-${idx}-name`}>股东名称 / 姓名</FieldLabel>
                            <Input
                              id={`company-profile-shareholder-${idx}-name`}
                              size="sm"
                              type="text"
                              value={sh.name}
                              disabled={!canWrite || !canSensitive}
                              onChange={(e) => handleUpdateShareholder(idx, 'name', e.target.value)}
                              placeholder="姓名或机构全称"
                            />
                          </Field>
                          <Field>
                            <FieldLabel htmlFor={`company-profile-shareholder-${idx}-type`}>股东类型</FieldLabel>
                            <Select
                              value={sh.shareholder_type || '自然人'}
                              disabled={!canWrite || !canSensitive}
                              onValueChange={(value) => handleUpdateShareholder(idx, 'shareholder_type', value)}
                            >
                              <SelectTrigger id={`company-profile-shareholder-${idx}-type`} size="sm">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                {SHAREHOLDER_TYPES.map((t) => (
                                  <SelectItem key={t} value={t}>
                                    {t}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </Field>
                          <Field>
                            <FieldLabel htmlFor={`company-profile-shareholder-${idx}-id-no`}>证件号码 / 信用代码</FieldLabel>
                            <Input
                              id={`company-profile-shareholder-${idx}-id-no`}
                              size="sm"
                              type="text"
                              value={sh.id_no}
                              disabled={!canWrite || !canSensitive}
                              onChange={(e) => handleUpdateShareholder(idx, 'id_no', e.target.value)}
                              placeholder="身份证号或统一信用代码"
                              className="font-mono"
                            />
                          </Field>
                          <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-2">
                            <Field>
                              <FieldLabel htmlFor={`company-profile-shareholder-${idx}-ratio`}>持股比例</FieldLabel>
                              <Input
                                id={`company-profile-shareholder-${idx}-ratio`}
                                size="sm"
                                type="text"
                                value={sh.ratio}
                                disabled={!canWrite || !canSensitive}
                                onChange={(e) => handleUpdateShareholder(idx, 'ratio', e.target.value)}
                                placeholder="如 60%"
                              />
                            </Field>
                            <Field>
                              <FieldLabel htmlFor={`company-profile-shareholder-${idx}-capital`}>认缴出资额</FieldLabel>
                              <Input
                                id={`company-profile-shareholder-${idx}-capital`}
                                size="sm"
                                type="text"
                                value={sh.capital}
                                disabled={!canWrite || !canSensitive}
                                onChange={(e) => handleUpdateShareholder(idx, 'capital', e.target.value)}
                                placeholder="如 3000万元"
                              />
                            </Field>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <Table containerClassName="max-w-full overflow-x-auto">
                      <TableHeader>
                        <TableRow>
                          <TableHead className="w-12">序号</TableHead>
                          <TableHead>股东名称 / 姓名</TableHead>
                          <TableHead className="w-34">股东类型</TableHead>
                          <TableHead>证件号码 / 信用代码</TableHead>
                          <TableHead className="w-27.5">持股比例</TableHead>
                          <TableHead className="w-32.5">认缴出资额</TableHead>
                          {canWrite && canSensitive && <TableHead className="w-14">操作</TableHead>}
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {form.shareholders.map((sh, idx) => (
                          <TableRow key={idx}>
                            <TableCell className="text-muted-foreground tabular-nums">
                              {idx + 1}
                            </TableCell>
                            <TableCell>
                              <Input
                                size="sm"
                                type="text"
                                aria-label={`股东 #${idx + 1} 股东名称 / 姓名`}
                                value={sh.name}
                                disabled={!canWrite || !canSensitive}
                                onChange={(e) => handleUpdateShareholder(idx, 'name', e.target.value)}
                                placeholder="姓名或机构全称"
                              />
                            </TableCell>
                            <TableCell>
                              <Select
                                value={sh.shareholder_type || '自然人'}
                                disabled={!canWrite || !canSensitive}
                                onValueChange={(value) => handleUpdateShareholder(idx, 'shareholder_type', value)}
                              >
                                <SelectTrigger size="sm" aria-label={`股东 #${idx + 1} 股东类型`}>
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  {SHAREHOLDER_TYPES.map((t) => (
                                    <SelectItem key={t} value={t}>
                                      {t}
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            </TableCell>
                            <TableCell>
                              <Input
                                size="sm"
                                type="text"
                                aria-label={`股东 #${idx + 1} 证件号码 / 信用代码`}
                                value={sh.id_no}
                                disabled={!canWrite || !canSensitive}
                                onChange={(e) => handleUpdateShareholder(idx, 'id_no', e.target.value)}
                                placeholder="身份证号或统一信用代码"
                                className="font-mono"
                              />
                            </TableCell>
                            <TableCell>
                              <Input
                                size="sm"
                                type="text"
                                aria-label={`股东 #${idx + 1} 持股比例`}
                                value={sh.ratio}
                                disabled={!canWrite || !canSensitive}
                                onChange={(e) => handleUpdateShareholder(idx, 'ratio', e.target.value)}
                                placeholder="如 60%"
                              />
                            </TableCell>
                            <TableCell>
                              <Input
                                size="sm"
                                type="text"
                                aria-label={`股东 #${idx + 1} 认缴出资额`}
                                value={sh.capital}
                                disabled={!canWrite || !canSensitive}
                                onChange={(e) => handleUpdateShareholder(idx, 'capital', e.target.value)}
                                placeholder="如 3000万元"
                              />
                            </TableCell>
                            {canWrite && canSensitive && (
                              <TableCell>
                                <Tooltip content="移除该股东">
                                  <Button
                                    variant="ghost"
                                    size="icon-sm"
                                    type="button"
                                    onClick={() => handleRemoveShareholder(idx)}
                                    aria-label="移除该股东"
                                  >
                                    <Trash2 className="text-destructive" />
                                  </Button>
                                </Tooltip>
                              </TableCell>
                            )}
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  )}
                </div>
              </CardContent>
            </section>
          </Card>

          {/* 4. 扩展自定义字段（可折叠） */}
          <Collapsible asChild open={showExtraFields} onOpenChange={setShowExtraFields}>
            <Card asChild size="sm">
              <section>
                <CardHeader className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <span className="text-base font-semibold text-foreground">
                      扩展自定义字段（可选）
                    </span>
                    <TabsCount>{form.extraFields.length}</TabsCount>
                  </div>
                  <div className="flex items-center gap-2">
                    {canWrite && (
                      <Button
                        variant="soft"
                        size="sm"
                        type="button"
                        onClick={handleAddExtraField}
                      >
                        <Plus />
                        <span>添加字段</span>
                      </Button>
                    )}
                    <CollapsibleTrigger asChild>
                      <Button variant="ghost" size="sm" type="button">
                        {showExtraFields ? <ChevronUp /> : <ChevronDown />}
                        <span>{showExtraFields ? '收起' : '展开'}</span>
                      </Button>
                    </CollapsibleTrigger>
                  </div>
                </CardHeader>

                <CollapsibleContent asChild>
                  <CardContent className="flex flex-col gap-2">
                    {form.extraFields.length === 0 ? (
                      <div className="text-xs text-muted-foreground">
                        可补充如「安全生产许可证号」「资质等级」「传真」等扩展信息。
                      </div>
                    ) : (
                      form.extraFields.map((row, idx) => (
                        // 手机端：字段名独占一行，字段值与删除按钮在下一行，整组带浅底描边；桌面端三列同一行
                        <div
                          className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 max-md:rounded-md max-md:border max-md:bg-muted/50 max-md:p-2.5 md:grid-cols-[minmax(140px,220px)_minmax(0,1fr)_auto]"
                          key={idx}
                        >
                          <Input
                            size="sm"
                            type="text"
                            aria-label={`扩展字段 #${idx + 1} 字段名`}
                            value={row.key}
                            disabled={!canWrite}
                            onChange={(e) => handleUpdateExtraField(idx, 'key', e.target.value)}
                            placeholder="字段名，如：资质等级"
                            className="max-md:col-span-2"
                          />
                          <Input
                            size="sm"
                            type="text"
                            aria-label={`扩展字段 #${idx + 1} 字段值`}
                            value={row.value}
                            disabled={!canWrite}
                            onChange={(e) => handleUpdateExtraField(idx, 'value', e.target.value)}
                            placeholder="字段值"
                          />
                          {canWrite && (
                            <Tooltip content="删除字段">
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                type="button"
                                onClick={() => handleRemoveExtraField(idx)}
                                aria-label="删除字段"
                              >
                                <Trash2 className="text-destructive" />
                              </Button>
                            </Tooltip>
                          )}
                        </div>
                      ))
                    )}
                  </CardContent>
                </CollapsibleContent>
              </section>
            </Card>
          </Collapsible>

          {/* 5. 高级：手动复制引用标签（默认折叠） */}
          <Collapsible asChild open={showPlaceholders} onOpenChange={setShowPlaceholders}>
            <Card asChild size={showPlaceholders ? 'default' : 'sm'}>
              <section>
                <CardHeader className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex min-w-0 flex-wrap flex-[1_1_240px] items-center gap-2">
                    <h3 className="m-0 inline-flex items-center gap-2 text-base leading-snug font-semibold text-foreground">
                      <Sparkles className="size-3.5 text-primary" />
                      <span>高级：手动复制引用标签</span>
                    </h3>
                    <span className="text-xs text-muted-foreground">
                      AI 写标书和导出时会自动套用，一般无需手动复制
                    </span>
                  </div>
                  <CollapsibleTrigger asChild>
                    <Button variant="ghost" size="sm" type="button">
                      {showPlaceholders ? <ChevronUp /> : <ChevronDown />}
                      <span>{showPlaceholders ? '收起' : '展开标签'}</span>
                    </Button>
                  </CollapsibleTrigger>
                </CardHeader>

                <CollapsibleContent asChild>
                  <CardContent className="flex flex-col gap-3">
                    <div className="text-xs leading-normal text-muted-foreground">
                      如需在「第 2 步 投标生成」正文编辑器中手动插入某项企业信息，点击下方标签复制并粘贴到目标位置即可（绿点表示当前档案已填值）。
                    </div>
                    {copyErrorMsg && (
                      <Alert variant="warning" size="sm">
                        <AlertDescription>{copyErrorMsg}</AlertDescription>
                      </Alert>
                    )}
                    {placeholderGroups.map((group) => {
                      const items = effectivePlaceholders.filter((p) => p.group === group.id);
                      if (items.length === 0) return null;
                      return (
                        <div key={group.id}>
                          <div
                            className={cn('mb-1.5 text-xs font-semibold', group.id === 'sensitive' ? 'text-warning-strong' : 'text-muted-foreground')}
                          >
                            {group.label}
                          </div>
                          <div className="flex flex-wrap gap-2">
                            {items.map((spec) => {
                              const filled = isPlaceholderFilled(spec, form);
                              const isCopied = copiedToken === spec.token;
                              return (
                                <Tooltip
                                  key={spec.token}
                                  content={`${spec.label} — 点击复制 ${spec.token}`}
                                  wrapperClassName="max-w-full"
                                >
                                  <Button
                                    variant="chip"
                                    size="sm"
                                    type="button"
                                    onClick={() => void handleCopyToken(spec.token)}
                                    className={cn(
                                      'h-auto min-h-7.5 max-w-full flex-wrap gap-1.5 py-1.5 text-left text-xs whitespace-normal',
                                      isCopied
                                        ? 'border-success-border bg-success-soft hover:not-disabled:border-success-border hover:not-disabled:bg-success-soft'
                                        : spec.sensitive &&
                                            'border-warning-border bg-warning-soft hover:not-disabled:border-warning-border hover:not-disabled:bg-warning-soft',
                                    )}
                                  >
                                    <span
                                      className={cn('size-1.75 shrink-0 rounded-full', filled ? 'bg-success' : 'bg-input')}
                                    />
                                    <span className="text-foreground">{spec.label}</span>
                                    <code
                                      className={cn('font-mono text-2xs', spec.sensitive ? 'text-warning-strong' : 'text-primary')}
                                    >
                                      {spec.token}
                                    </code>
                                    {isCopied ? (
                                      <Check className="size-3 text-success" />
                                    ) : (
                                      <Copy className="size-3 text-muted-foreground/70" />
                                    )}
                                  </Button>
                                </Tooltip>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })}
                  </CardContent>
                </CollapsibleContent>
              </section>
            </Card>
          </Collapsible>

          {/* 6. 底部保存与删除操作栏 */}
          {canWrite && (
            <Card asChild size="sm">
              <section>
                <CardContent className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-3">
                    <div className="inline-flex items-center gap-2">
                      <Checkbox
                        id="company-profile-is-default"
                        checked={form.is_default}
                        onCheckedChange={(value) => updateField('is_default', value === true)}
                      />
                      <Label htmlFor="company-profile-is-default" className="cursor-pointer font-normal">
                        设为默认投标企业主体（新建项目导出时自动选用）
                      </Label>
                    </div>

                    {!creatingNew && selectedProfileId && (
                      confirmDelete ? (
                        <div className="inline-flex flex-wrap items-center gap-1.5">
                          <span className="text-xs font-medium text-destructive">
                            将同步删除该企业全部证照原件，确认删除？
                          </span>
                          {/* 两个按钮作为一组整体换行，不会把“取消”单独挤到下一行 */}
                          <div className="flex shrink-0 flex-nowrap items-center gap-1.5">
                            <Button
                              variant="danger"
                              size="sm"
                              type="button"
                              onClick={() => void handleDeleteProfile()}
                              disabled={deleting}
                            >
                              {deleting ? '删除中...' : '确认删除'}
                            </Button>
                            <Button
                              variant="secondary"
                              size="sm"
                              type="button"
                              onClick={() => setConfirmDelete(false)}
                              disabled={deleting}
                            >
                              取消
                            </Button>
                          </div>
                        </div>
                      ) : (
                        <Button
                          variant="danger"
                          size="sm"
                          type="button"
                          onClick={() => setConfirmDelete(true)}
                        >
                          <Trash2 />
                          <span>删除此档案</span>
                        </Button>
                      )
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 max-md:w-full">
                    {creatingNew && profiles.length > 0 && (
                      <Button
                        variant="secondary"
                        type="button"
                        onClick={handleCancelCreate}
                        disabled={saving}
                      >
                        取消
                      </Button>
                    )}
                    <Button
                      variant="primary"
                      type="button"
                      onClick={() => void handleSave()}
                      disabled={saving || !form.name.trim()}
                      className="max-md:flex-1 max-md:justify-center"
                    >
                      {saving ? (
                        <Spinner className="size-3.5" aria-hidden="true" />
                      ) : (
                        <Save />
                      )}
                      <span>{saving ? '保存中...' : creatingNew || !selectedProfileId ? '创建并保存档案' : '保存档案修改'}</span>
                    </Button>
                  </div>
                </CardContent>
              </section>
            </Card>
          )}
        </div>
      )}
    </div>
  );
}
