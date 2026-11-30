import { useMemo, useRef, useState } from 'react';
import {
  Compass,
  Send,
  FileSearch,
  ShieldCheck,
  ShieldAlert,
  Lock,
  AlertTriangle,
  EyeOff,
  Database,
  ArrowRight,
  Sparkles,
  X,
  Building2,
  FileImage,
  BookOpen,
  FolderKanban,
  Ban,
  Loader2,
  Info,
  FileText,
} from 'lucide-react';
import {
  companyApi,
  extractLocalFileProbeMeta,
  FALLBACK_ADVISOR_EXAMPLES,
  formatBytes,
  getApiErrorMessage,
  normalizeAdvisorActionRoute,
  type AdvisorExampleItem,
  type LocalFileProbeMeta,
  type PlacementAdviseItem,
  type PlacementAdviseResponse,
} from '../../services/companyApi';

interface PlacementAdvisorPanelProps {
  examples: AdvisorExampleItem[];
  onNavigateRoute: (route: string) => void;
}

type ScannedOverride = 'auto' | 'scanned' | 'text';

const ZONE_VISUAL: Record<
  string,
  {
    icon: typeof Building2;
    accentColor: string;
    softBg: string;
    borderColor: string;
    defaultLabel: string;
  }
> = {
  company_profile: {
    icon: Building2,
    accentColor: '#2563eb',
    softBg: '#eff6ff',
    borderColor: '#bfdbfe',
    defaultLabel: '企业基础档案',
  },
  company_assets: {
    icon: FileImage,
    accentColor: '#0f766e',
    softBg: '#f0fdfa',
    borderColor: '#99f6e4',
    defaultLabel: '企业证照原件库',
  },
  knowledge_base: {
    icon: BookOpen,
    accentColor: '#059669',
    softBg: '#ecfdf5',
    borderColor: '#a7f3d0',
    defaultLabel: '企业文档知识库 (RAG)',
  },
  project_supplement: {
    icon: FolderKanban,
    accentColor: '#4f46e5',
    softBg: '#eef2ff',
    borderColor: '#c7d2fe',
    defaultLabel: '当前项目专属资料',
  },
  forbidden_or_redact: {
    icon: Ban,
    accentColor: '#dc2626',
    softBg: '#fef2f2',
    borderColor: '#fecaca',
    defaultLabel: '禁止直接上传 / 需先脱敏',
  },
};

const RISK_META: Record<string, { label: string; badgeClass: string }> = {
  safe: { label: '常规合规可入库', badgeClass: 'bm-badge-success' },
  sensitive_local: { label: '敏感数据 · 仅存本机隔离', badgeClass: 'bm-badge-warning' },
  warning: { label: '注意使用边界 / 建议核查', badgeClass: 'bm-badge-warning' },
  forbidden: { label: '高危禁传 · 请勿直接上传', badgeClass: 'bm-badge-danger' },
};

const FIVE_ZONE_GUIDE = [
  {
    zone: 'company_profile',
    title: '① 企业基础档案',
    desc: '工商注册信息、开户行、法人/授权代表、身份证号与股东出资结构（本地结构化字段，自动填封面与 {{...}} 占位符）',
    route: '/knowledge?tab=profile',
    cta: '打开企业档案',
  },
  {
    zone: 'company_assets',
    title: '② 企业证照原件库',
    desc: '营业执照、法人/股东身份证扫描件、ISO/CMMI/行业资质证书、审计关键页（纯原件图片，永不向量化，导出自动贴图+水印）',
    route: '/knowledge?tab=assets',
    cta: '打开证照库',
  },
  {
    zone: 'knowledge_base',
    title: '③ 企业文档知识库 (RAG)',
    desc: '历史优秀标书 Word、产品白皮书、技术方案模板、脱敏文字版业绩/人员台账（切片向量化，供 AI 写作检索参考）',
    route: '/knowledge?tab=kb',
    cta: '打开文档知识库',
  },
  {
    zone: 'project_supplement',
    title: '④ 单项目专属材料',
    desc: '本次招标文件/答疑补遗进「招标解读」；仅限本项目的驻场名单、参数偏离补充进「投标生成 → 补充材料」',
    route: '/generate?tab=generate&drawer=supplement',
    cta: '去投标补充材料',
  },
  {
    zone: 'forbidden_or_redact',
    title: '⑤ 严禁上传 / 必须先脱敏',
    desc: '内部成本核算表、报价底价/毛利表、全员身份证与薪资花名册、透明底公章原图、CA 私钥文件',
    route: '',
    cta: '',
  },
];

export default function PlacementAdvisorPanel({
  examples,
  onNavigateRoute,
}: PlacementAdvisorPanelProps) {
  const [query, setQuery] = useState('');
  const [probeMeta, setProbeMeta] = useState<LocalFileProbeMeta | null>(null);
  const [scannedOverride, setScannedOverride] = useState<ScannedOverride>('auto');
  const [useLlm, setUseLlm] = useState(true);
  const [isDragging, setIsDragging] = useState(false);

  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [result, setResult] = useState<PlacementAdviseResponse | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const quickExamples = useMemo(
    () => (examples.length > 0 ? examples : FALLBACK_ADVISOR_EXAMPLES),
    [examples],
  );

  const resolveScannedHint = (
    meta: LocalFileProbeMeta | null,
    override: ScannedOverride,
  ): boolean | null => {
    if (override === 'scanned') return true;
    if (override === 'text') return false;
    return meta ? meta.is_scanned_hint : null;
  };

  const runAdvise = async (options?: {
    overrideQuery?: string;
    overrideProbe?: LocalFileProbeMeta | null;
    overrideScanned?: ScannedOverride;
  }) => {
    const effectiveQuery = (options?.overrideQuery ?? query).trim();
    const effectiveProbe = options?.overrideProbe !== undefined ? options.overrideProbe : probeMeta;
    const effectiveScanned = options?.overrideScanned ?? scannedOverride;

    if (!effectiveQuery && !effectiveProbe) {
      setErrorMsg('请输入想存放的文件描述，或拖入本地文件检测（仅读取文件名与大小，绝不上传原文件）');
      return;
    }

    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await companyApi.advisePlacement({
        query: effectiveQuery,
        filename: effectiveProbe?.filename || '',
        file_ext: effectiveProbe?.file_ext || '',
        file_size: effectiveProbe ? effectiveProbe.file_size : null,
        is_scanned_hint: resolveScannedHint(effectiveProbe, effectiveScanned),
        use_llm: useLlm,
      });
      setResult(res.data);
    } catch (err: unknown) {
      setErrorMsg(getApiErrorMessage(err, '获取文件归类建议失败'));
    } finally {
      setLoading(false);
    }
  };

  // 严格只读取本地 File 对象的 name 与 size 元数据，绝不读取或上传文件字节！
  const handleLocalProbeFile = (file: File | null | undefined) => {
    if (!file) return;
    const meta = extractLocalFileProbeMeta({
      name: file.name,
      size: file.size,
      type: file.type,
    });
    setProbeMeta(meta);
    setScannedOverride('auto');
    setErrorMsg(null);
    void runAdvise({
      overrideQuery: query,
      overrideProbe: meta,
      overrideScanned: 'auto',
    });
  };

  const handleQuickExample = (example: AdvisorExampleItem) => {
    setQuery(example.query);
    setProbeMeta(null);
    setScannedOverride('auto');
    void runAdvise({
      overrideQuery: example.query,
      overrideProbe: null,
      overrideScanned: 'auto',
    });
  };

  const renderVerdictCard = (item: PlacementAdviseItem, idx: number) => {
    const visual = ZONE_VISUAL[item.target_zone] || ZONE_VISUAL.knowledge_base;
    const ZoneIcon = visual.icon;
    const risk = RISK_META[item.risk_level] || RISK_META.safe;
    const actionRoute = normalizeAdvisorActionRoute(item.action_route, item);
    const isForbidden = item.target_zone === 'forbidden_or_redact' || item.risk_level === 'forbidden';

    return (
      <article
        key={`${idx}-${item.subject}-${item.target_zone}`}
        className="bm-card bm-card-pad"
        style={{
          borderColor: isForbidden ? 'var(--color-danger-border)' : visual.borderColor,
          borderLeft: `4px solid ${visual.accentColor}`,
        }}
      >
        {/* 头部：文件对象 + 归类结论 + 风险标签 + 一键直达按钮 */}
        <div
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            justifyContent: 'space-between',
            gap: '14px',
            flexWrap: 'wrap',
            marginBottom: '12px',
          }}
        >
          <div style={{ minWidth: 0, flex: '1 1 300px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <span
                style={{
                  width: '28px',
                  height: '28px',
                  borderRadius: '8px',
                  background: visual.softBg,
                  color: visual.accentColor,
                  border: `1px solid ${visual.borderColor}`,
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                <ZoneIcon size={15} />
              </span>
              <h4 style={{ fontSize: '15px', fontWeight: 700, color: 'var(--color-text)', margin: 0 }}>
                {item.subject}
              </h4>
              <span className={`bm-badge ${risk.badgeClass}`}>
                {item.risk_level === 'sensitive_local' && <Lock size={11} />}
                {item.risk_level === 'forbidden' && <ShieldAlert size={11} />}
                {item.risk_level === 'warning' && <AlertTriangle size={11} />}
                {item.risk_level === 'safe' && <ShieldCheck size={11} />}
                <span>{risk.label}</span>
              </span>
            </div>

            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                flexWrap: 'wrap',
                marginTop: '8px',
              }}
            >
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '5px',
                  padding: '3px 10px',
                  borderRadius: '999px',
                  fontSize: '12.5px',
                  fontWeight: 600,
                  background: visual.softBg,
                  color: visual.accentColor,
                  border: `1px solid ${visual.borderColor}`,
                }}
              >
                <span>建议归类：{item.target_label || visual.defaultLabel}</span>
              </span>

              {item.slot_key && (
                <span className="bm-badge bm-badge-neutral">
                  推荐槽位：{item.slot_label || item.slot_key}（<code>{item.slot_key}</code>）
                </span>
              )}

              {item.recommended_kb_name && (
                <span className="bm-badge bm-badge-primary">
                  建议知识库：{item.recommended_kb_name}
                </span>
              )}
            </div>
          </div>

          {actionRoute && !isForbidden && (
            <button
              type="button"
              onClick={() => onNavigateRoute(actionRoute)}
              className="bm-btn bm-btn-primary"
              style={{ flexShrink: 0 }}
            >
              <span>{item.action_label || '一键前往处理'}</span>
              <ArrowRight size={14} />
            </button>
          )}
        </div>

        {/* 三维原理解析卡片：OCR/向量化、隐私边界、暗标防护 */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
            gap: '10px',
          }}
        >
          <div
            style={{
              padding: '10px 12px',
              borderRadius: 'var(--radius-md)',
              background: 'var(--color-surface-subtle)',
              border: '1px solid var(--color-border)',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
                fontSize: '12px',
                fontWeight: 600,
                color: 'var(--color-text)',
                marginBottom: '4px',
              }}
            >
              <Database size={13} color="var(--color-primary)" />
              <span>解析与向量检索方式</span>
            </div>
            <p style={{ fontSize: '12.5px', color: 'var(--color-text-body)', lineHeight: 1.55, margin: 0 }}>
              {item.reasons?.ocr_embedding || '按目标区域的默认解析策略处理。'}
            </p>
          </div>

          <div
            style={{
              padding: '10px 12px',
              borderRadius: 'var(--radius-md)',
              background: 'var(--color-surface-subtle)',
              border: '1px solid var(--color-border)',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
                fontSize: '12px',
                fontWeight: 600,
                color: 'var(--color-text)',
                marginBottom: '4px',
              }}
            >
              <ShieldCheck size={13} color={isForbidden ? 'var(--color-danger)' : 'var(--color-success)'} />
              <span>隐私与外发安全边界</span>
            </div>
            <p style={{ fontSize: '12.5px', color: 'var(--color-text-body)', lineHeight: 1.55, margin: 0 }}>
              {item.reasons?.privacy || '严格遵循本地存储与外发最小化边界。'}
            </p>
          </div>

          <div
            style={{
              padding: '10px 12px',
              borderRadius: 'var(--radius-md)',
              background: 'var(--color-surface-subtle)',
              border: '1px solid var(--color-border)',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
                fontSize: '12px',
                fontWeight: 600,
                color: 'var(--color-text)',
                marginBottom: '4px',
              }}
            >
              <EyeOff size={13} color="var(--color-warning-hover)" />
              <span>技术标暗标防护说明</span>
            </div>
            <p style={{ fontSize: '12.5px', color: 'var(--color-text-body)', lineHeight: 1.55, margin: 0 }}>
              {item.reasons?.dark_bid || '导出技术标暗标模板时自动屏蔽企业标识信息。'}
            </p>
          </div>
        </div>

        {/* 双轨存放补充提示 */}
        {item.dual_track_tip && (
          <div className="bm-callout bm-callout-info" style={{ marginTop: '10px', padding: '9px 12px', fontSize: '12.5px' }}>
            <Info size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
            <div>
              <strong>双轨存放建议：</strong>
              {item.dual_track_tip}
            </div>
          </div>
        )}

        {/* 高危禁止文件额外行动提示 */}
        {isForbidden && actionRoute && (
          <div style={{ marginTop: '10px', display: 'flex', justifyContent: 'flex-end' }}>
            <button
              type="button"
              onClick={() => onNavigateRoute(actionRoute)}
              className="bm-btn bm-btn-secondary bm-btn-sm"
            >
              <span>{item.action_label || '查看脱敏后的可用位置'}</span>
              <ArrowRight size={13} />
            </button>
          </div>
        )}
      </article>
    );
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      {/* 主提问与本地文件元信息探测卡片 */}
      <section className="bm-card bm-card-pad">
        <div className="bm-card-header">
          <div>
            <h3 className="bm-section-title" style={{ fontSize: '16px' }}>
              <Compass size={17} color="var(--color-primary)" />
              <span>「文件放哪儿？」智能归类问答助手</span>
            </h3>
            <p style={{ fontSize: '12.5px', color: 'var(--color-text-secondary)', marginTop: '4px' }}>
              拿不准资料该进企业档案、证照原件库、文档知识库还是单项目补充材料？直接用自然语言提问，或把本地文件拖进来秒测。
            </p>
          </div>
          <span className="bm-badge bm-badge-success">
            <Lock size={11} />
            仅读取本地文件名/大小 · 绝不上传原文件字节
          </span>
        </div>

        {/* 自然语言输入框 */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <textarea
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              if (errorMsg) setErrorMsg(null);
            }}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault();
                void runAdvise();
              }
            }}
            placeholder="例如：我们有股东身份证扫描件、营业执照副本、ISO9001证书、一份去年中标的技术标 Word 和一份内部报价底价表，分别应该放在哪里？（支持一次问多个文件，Ctrl/Cmd + Enter 提交）"
            className="bm-textarea"
            rows={3}
          />

          {/* 本地文件元信息探测区（严禁上传文件字节） */}
          <input
            ref={fileInputRef}
            type="file"
            onChange={(e) => {
              handleLocalProbeFile(e.target.files?.[0]);
              e.target.value = '';
            }}
            style={{ display: 'none' }}
          />

          <div
            onClick={() => !loading && fileInputRef.current?.click()}
            onDragOver={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setIsDragging(true);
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
              handleLocalProbeFile(e.dataTransfer.files?.[0]);
            }}
            style={{
              border: `1.5px dashed ${isDragging ? 'var(--color-primary)' : 'var(--color-border-strong)'}`,
              borderRadius: 'var(--radius-md)',
              padding: '12px 14px',
              background: isDragging ? 'var(--color-primary-light)' : 'var(--color-surface-subtle)',
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '12px',
              flexWrap: 'wrap',
              transition: 'all var(--transition-fast)',
            }}
          >
            {probeMeta ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', flex: 1, minWidth: 0 }}>
                <FileText size={16} color="var(--color-primary)" style={{ flexShrink: 0 }} />
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text)', wordBreak: 'break-all' }}>
                    已探测本地文件：{probeMeta.filename}
                  </div>
                  <div style={{ fontSize: '11.5px', color: 'var(--color-text-secondary)' }}>
                    后缀：{probeMeta.file_ext || '无'} · 大小：{formatBytes(probeMeta.file_size)} · 仅提取元数据，未上传原文件字节
                  </div>
                </div>
              </div>
            ) : (
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <FileSearch size={17} color="var(--color-text-secondary)" style={{ flexShrink: 0 }} />
                <div>
                  <div style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text)' }}>
                    拖拽或选择任意本地文件检测「该放哪里」（零字节上传）
                  </div>
                  <div style={{ fontSize: '11.5px', color: 'var(--color-text-secondary)' }}>
                    支持 PDF / Word / Excel / 图片 / 证书私钥等任意文件，系统只在浏览器本地查看文件名与大小
                  </div>
                </div>
              </div>
            )}

            <div
              onClick={(e) => e.stopPropagation()}
              style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}
            >
              {probeMeta && (
                <>
                  <select
                    aria-label="是否扫描件提示"
                    value={scannedOverride}
                    onChange={(e) => {
                      const next = e.target.value as ScannedOverride;
                      setScannedOverride(next);
                      void runAdvise({ overrideScanned: next });
                    }}
                    className="bm-select bm-select-sm"
                    style={{ width: 'auto' }}
                  >
                    <option value="auto">
                      自动判断（{probeMeta.is_scanned_hint === true ? '扫描/图片' : probeMeta.is_scanned_hint === false ? '可编辑文本' : '按文件名识别'}）
                    </option>
                    <option value="scanned">这是扫描件 / 拍照图片</option>
                    <option value="text">这是可复制文字版文档</option>
                  </select>
                  <button
                    type="button"
                    onClick={() => {
                      setProbeMeta(null);
                      setScannedOverride('auto');
                    }}
                    title="清除已探测文件"
                    className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                  >
                    <X size={13} />
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="bm-btn bm-btn-secondary bm-btn-sm"
              >
                <FileSearch size={13} />
                <span>{probeMeta ? '换个文件测' : '选择文件测一测'}</span>
              </button>
            </div>
          </div>

          {/* 快捷示例提问筹码 */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
            <span style={{ fontSize: '12px', color: 'var(--color-text-muted)' }}>常见文件一键问：</span>
            {quickExamples.map((ex) => (
              <button
                key={ex.label}
                type="button"
                disabled={loading}
                onClick={() => handleQuickExample(ex)}
                className="bm-quick-chip"
                style={{ fontSize: '12px', padding: '4px 10px' }}
              >
                {ex.label}
              </button>
            ))}
          </div>

          {/* 底部提交栏 */}
          <div className="bm-toolbar" style={{ paddingTop: '4px' }}>
            <label
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                fontSize: '12.5px',
                color: 'var(--color-text-secondary)',
                cursor: 'pointer',
              }}
            >
              <input
                type="checkbox"
                checked={useLlm}
                onChange={(e) => setUseLlm(e.target.checked)}
              />
              <span>已配置对话模型时启用混合理解（自动本地脱敏身份证号/手机号/信用代码，无模型时毫秒级走本地规则）</span>
            </label>

            <button
              type="button"
              onClick={() => void runAdvise()}
              disabled={loading || (!query.trim() && !probeMeta)}
              className="bm-btn bm-btn-primary"
            >
              {loading ? (
                <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
              ) : (
                <Send size={14} />
              )}
              <span>{loading ? '正在分析归类...' : '立即判定存放位置'}</span>
            </button>
          </div>
        </div>
      </section>

      {errorMsg && (
        <div className="bm-callout bm-callout-danger">
          <ShieldAlert size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* 归类判定结果列表 */}
      {result && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <section
            className="bm-card bm-card-pad-sm"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '12px',
              flexWrap: 'wrap',
              background: 'var(--color-surface-subtle)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', flex: 1 }}>
              <Sparkles size={15} color="var(--color-primary)" style={{ flexShrink: 0 }} />
              <span style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--color-text)' }}>
                {result.summary || `已为您判定 ${result.items?.length || 0} 项资料的推荐存放位置`}
              </span>
            </div>
            <span
              className={`bm-badge ${result.llm_used ? 'bm-badge-primary' : 'bm-badge-success'}`}
            >
              {result.llm_used
                ? '规则 + AI 混合归类（已本地脱敏）'
                : '本地确定性规则引擎 · 零外传秒回'}
            </span>
          </section>

          {(result.items || []).map((item, idx) => renderVerdictCard(item, idx))}
        </div>
      )}

      {/* 五大存放分区速查表 */}
      <section className="bm-card bm-card-pad">
        <div className="bm-card-header">
          <h3 className="bm-section-title" style={{ fontSize: '14.5px' }}>
            <Info size={15} color="var(--color-primary)" />
            <span>BidMaster Pro 资料存放五大分区速查</span>
          </h3>
          <span className="bm-section-meta">不同资料放对位置，才能兼顾写作质量、原件贴图、隐私安全与暗标合规</span>
        </div>

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
            gap: '10px',
          }}
        >
          {FIVE_ZONE_GUIDE.map((card) => {
            const visual = ZONE_VISUAL[card.zone];
            const IconComp = visual.icon;
            return (
              <div
                key={card.zone}
                style={{
                  padding: '12px',
                  borderRadius: 'var(--radius-md)',
                  border: `1px solid ${visual.borderColor}`,
                  background: 'var(--color-surface)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '8px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '7px' }}>
                  <span
                    style={{
                      width: '24px',
                      height: '24px',
                      borderRadius: '6px',
                      background: visual.softBg,
                      color: visual.accentColor,
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexShrink: 0,
                    }}
                  >
                    <IconComp size={13} />
                  </span>
                  <span style={{ fontSize: '13px', fontWeight: 700, color: 'var(--color-text)' }}>
                    {card.title}
                  </span>
                </div>
                <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)', lineHeight: 1.55, margin: 0, flex: 1 }}>
                  {card.desc}
                </p>
                {card.route && (
                  <button
                    type="button"
                    onClick={() => onNavigateRoute(card.route)}
                    className="bm-btn bm-btn-ghost bm-btn-sm"
                    style={{ alignSelf: 'flex-start', padding: '0 4px', color: visual.accentColor }}
                  >
                    <span>{card.cta}</span>
                    <ArrowRight size={12} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}
