import { useState, useEffect, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { ShieldCheck, AlertTriangle, CheckCircle2, XCircle, Download, Upload, FolderOpen, Copy, ChevronDown, ChevronRight, Search, ArrowLeftRight, Info, X, ArrowRight } from 'lucide-react';
import { checkApi, getApiErrorMessage } from '../services/api';
import { useAppStore } from '../stores/appStore';

type CheckType = 'fullCheck' | 'compliance' | 'disqualification' | 'qualification' | 'pricing' | 'fitScore' | 'selfcheck' | 'deposit' | 'signature' | 'validity' | 'consistency' | 'duplicate' | 'mandatoryReq' | 'docIntegrity' | 'aiTextCheck' | 'riskScore' | 'crossCheck' | 'sampleReport' | 'jointBid' | 'ebidSubmit' | 'pricingLogic';
type CheckMode = 'project' | 'upload';

interface CheckOption {
  key: CheckType;
  label: string;
  description: string;
  color: string;
}

const CHECK_TYPE_LABELS: Record<string, string> = {
  // consistency
  duration: '工期一致性',
  amount: '金额一致性',
  personnel: '人员一致性',
  commitment: '承诺一致性',
  company_info: '企业信息一致性',
  // qualification / deposit / signature / validity / pricing / docIntegrity / sampleReport / jointBid / ebid / pricingLogic
  validity: '有效期',
  name_match: '名称一致性',
  company_match: '企业名称一致性',
  three_in_one: '三证合一',
  clarity: '清晰度',
  form: '缴纳形式',
  timing: '到账时间',
  guarantee_period: '保函有效期',
  legal_rep_sign: '法人签字',
  authorization: '授权委托书',
  seal: '公章',
  page_seal: '页面盖章',
  counterfoil: '骑缝章',
  ca_cert: 'CA证书',
  ca_certificate: 'CA证书',
  sealing: '密封要求',
  bid_validity: '投标有效期',
  qualification_expiry: '资质有效期',
  ca_expiry: 'CA有效期',
  price_limit: '最高限价',
  upper_lower_case: '大小写金额',
  arithmetic: '算术验算',
  safe_range: '报价安全区间',
  copies: '正副本份数',
  pagination: '页码连续性',
  contents: '目录对应',
  attachments: '附件清单',
  spelling: '拼写纠错',
  punctuation: '标点规范',
  entity: '实体一致性',
  qualification: '资质核查',
  item_correspondence: '检测项对应',
  agreement_content: '协议内容',
  compliance: '合规性',
  format: '文件格式',
  integrity: '文件完整性',
  completeness: '报价完整性',
  person_day: '人天核验',
  cost_allocation: '费用分摊',
};

const DIMENSION_LABELS: Record<string, string> = {
  content_fit: '内容贴合度',
  technical_targeting: '技术方案针对性',
  scoring_coverage: '评分项覆盖率',
  disqualification_response: '废标条款响应率',
  field_overlap: '字段重叠度风险',
  price: '价格风险',
  metadata: '元数据风险',
  structure: '结构完整性风险',
  text: '文本质量风险',
  rare_sequences: '异常字符序列风险',
};

const FIELD_ZH_LABELS: Record<string, string> = {
  total_requirements: '总要求数',
  compliant: '合规项',
  non_compliant: '不合规项',
  partial: '部分响应',
  total_mandatory: '★▲参数总数',
  fully_responded: '完整响应',
  negative_deviation: '负偏离',
  vague_response: '模糊表述',
  total_items: '总项目数',
  answered: '完整响应',
  missing: '缺失/未响应',
  coverage_rate: '覆盖率',
  total_clauses: '废标条款总数',
  total_checks: '检查项总数',
  passed: '通过项',
  failed: '不通过项',
  warning: '警告项',
  passed_items: '通过数',
  all_passed: '全部通过',
  can_submit: '是否可提交',
  fit_score: '综合贴合度得分',
  composite_score: '综合风险评分',
  overall_score: '综合得分',
  duplicate_score: '重复度评分',
  duplicate_rate: '重复率',
  overall_quality: '整体文本质量',
  total_issues: '发现问题总数',
  method: '检测方式',
  disqualification_risk: '废标风险',
  cma_valid: 'CMA资质有效',
  cnas_valid: 'CNAS认可有效',
  is_consortium_bid: '是否联合体投标',
  allowed_by_tender: '招标允许联合体',
  lead_member: '联合体牵头方',
  member_count: '成员数量',
  missing_signatures: '缺失签章成员',
  format_compliant: '格式合规',
  ca_valid: 'CA证书有效',
  seal_complete: '电子签章完整',
  file_integrity: '文件完整无损',
  missing_files: '缺失文件列表',
  total_price: '投标总价',
  price_breakdown_consistent: '总分表汇总一致',
  person_day_verified: '人天单价核验通过',
  cost_allocation_reasonable: '费用分摊合理',
  arithmetic_errors: '算术错误数',
  highest_risk: '最高风险维度',
  lowest_risk: '最低风险维度',
  critical_dimensions: '重点整改维度',
  sequence_matcher: '序列相似度',
  jaccard: 'Jaccard 相似度',
  ngram_overlap: 'N-gram 重叠率',
  generic_phrase_count: '通用套话命中数',
  deterministic_starred_count: '原文★▲条款扫描数',
  budget_display: '招标预算/限价',
  summary: '核查汇总',
};

function strVal(obj: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const v = obj[key];
    if (v !== undefined && v !== null) {
      const s = String(v).trim();
      if (s !== '' && s.toLowerCase() !== 'null' && s.toLowerCase() !== 'undefined') {
        return s;
      }
    }
  }
  return '';
}

function unwrapCheckPayload(raw: unknown): {
  payload: Record<string, unknown>;
  failed: boolean;
  errorMessage: string;
  warnings: string[];
} {
  const rawObj = (raw && typeof raw === 'object' && !Array.isArray(raw))
    ? (raw as Record<string, unknown>)
    : {};
  const failed = rawObj.success === false;
  const errorMessage = typeof rawObj.error === 'string' ? rawObj.error : '';
  const payload = (
    'data' in rawObj &&
    rawObj.data &&
    typeof rawObj.data === 'object' &&
    !Array.isArray(rawObj.data)
  )
    ? (rawObj.data as Record<string, unknown>)
    : rawObj;
  const rawWarnings = Array.isArray(rawObj.warnings)
    ? rawObj.warnings
    : Array.isArray(payload.warnings)
      ? payload.warnings
      : [];
  const warnings = rawWarnings.map((w) => String(w)).filter(Boolean);
  return { payload, failed, errorMessage, warnings };
}

function JsonCopyBox({ data, maxHeight = '420px' }: { data: unknown; maxHeight?: string }) {
  const [copied, setCopied] = useState(false);
  const jsonText = JSON.stringify(data, null, 2);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(jsonText);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = jsonText;
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  return (
    <div style={{ position: 'relative', marginTop: '8px' }}>
      <button
        onClick={handleCopy}
        style={{
          position: 'absolute',
          top: '8px',
          right: '8px',
          zIndex: 1,
          padding: '4px 8px',
          background: copied ? '#ecfdf5' : 'white',
          border: `1px solid ${copied ? '#a7f3d0' : 'var(--color-border)'}`,
          borderRadius: '4px',
          cursor: 'pointer',
          fontSize: '11px',
          display: 'flex',
          alignItems: 'center',
          gap: '4px',
          color: copied ? '#059669' : '#64748b',
        }}
      >
        {copied ? <CheckCircle2 size={12} /> : <Copy size={12} />}
        {copied ? '已复制' : '复制 JSON'}
      </button>
      <pre style={{ background: '#f8fafc', padding: '14px', borderRadius: '8px', fontSize: '11px', overflow: 'auto', maxHeight, paddingRight: '86px', border: '1px solid var(--color-border)' }}>
        {jsonText}
      </pre>
    </div>
  );
}

type StatusBucket = 'fail' | 'partial' | 'pass';

interface NormalizedCompareRow {
  rowKey: string;
  idLabel: string;
  marker: '★' | '▲' | '';
  category: string;
  scoreLabel: string;
  requirement: string;
  requirementSub: string;
  sourceLocation: string;
  response: string;
  responseLocation: string;
  isSelfcheckPending: boolean;
  bucket: StatusBucket;
  statusLabel: string;
  severity: 'critical' | 'major' | 'minor' | '';
  severityLabel: string;
  gapAnalysis: string;
  suggestion: string;
}

function classifyCompareStatus(
  item: Record<string, unknown>,
  sourceKind: 'items' | 'checks' | 'issues' | 'selfcheck',
): { bucket: StatusBucket; statusLabel: string } {
  const statusRaw = strVal(item, 'status', 'response_status').toLowerCase();
  const qualityRaw = strVal(item, 'response_quality');
  const riskRaw = strVal(item, 'risk_level').toLowerCase();
  const sevRaw = strVal(item, 'severity').toLowerCase();
  const responseFound = item.response_found;

  if (sourceKind === 'issues') {
    if (sevRaw === 'high' || sevRaw === 'critical') {
      return { bucket: 'fail', statusLabel: '严重文本问题' };
    }
    if (sevRaw === 'medium') {
      return { bucket: 'partial', statusLabel: '中度问题' };
    }
    return { bucket: 'partial', statusLabel: '轻微建议' };
  }

  if (
    ['compliant', 'pass', 'passed', 'answered', 'consistent', 'ok', 'satisfied', 'matched', 'full'].includes(statusRaw) ||
    (statusRaw.includes('合规') && !statusRaw.includes('不合规')) ||
    statusRaw.includes('完整响应') ||
    (statusRaw.includes('通过') && !statusRaw.includes('不通过'))
  ) {
    const label =
      statusRaw === 'answered' ? '完整响应'
        : statusRaw === 'pass' || statusRaw === 'passed' ? '核查通过'
          : qualityRaw || '合规满足';
    return { bucket: 'pass', statusLabel: label };
  }

  if (
    ['non_compliant', 'fail', 'failed', 'missing', 'inconsistent', 'negative_deviation', 'unanswered', 'error', 'high', 'critical'].includes(statusRaw) ||
    statusRaw.includes('不合规') ||
    statusRaw.includes('未响应') ||
    statusRaw.includes('负偏离') ||
    statusRaw.includes('缺失') ||
    statusRaw.includes('不通过')
  ) {
    const label =
      qualityRaw && (qualityRaw.includes('负偏离') || qualityRaw.includes('未响应') || qualityRaw.includes('缺失'))
        ? qualityRaw
        : statusRaw === 'missing' || statusRaw === 'unanswered' ? '未响应'
          : statusRaw === 'negative_deviation' ? '负偏离'
            : statusRaw === 'fail' || statusRaw === 'failed' ? '不通过'
              : '不合规';
    return { bucket: 'fail', statusLabel: label };
  }

  if (
    ['partial', 'vague', 'warning', 'pending', 'uncertain', 'review'].includes(statusRaw) ||
    statusRaw.includes('部分') ||
    statusRaw.includes('模糊') ||
    statusRaw.includes('警告')
  ) {
    const label =
      statusRaw === 'pending' ? '待自查'
        : statusRaw === 'vague' ? '表述模糊'
          : statusRaw === 'warning' ? '警告/待核实'
            : qualityRaw || '部分响应';
    return { bucket: 'partial', statusLabel: label };
  }

  // 无显式 status 字段时（如 disqualification_check 返回 response_found + response_quality + risk_level）
  if (responseFound === false || qualityRaw.includes('缺失') || qualityRaw.includes('未响应') || qualityRaw.includes('负偏离') || riskRaw === 'high') {
    return { bucket: 'fail', statusLabel: qualityRaw || (riskRaw === 'high' ? '高风险未满足' : '未响应') };
  }
  if (qualityRaw.includes('模糊') || qualityRaw.includes('部分') || riskRaw === 'medium') {
    return { bucket: 'partial', statusLabel: qualityRaw || '表述模糊' };
  }
  if (responseFound === true || qualityRaw.includes('明确') || riskRaw === 'low') {
    return { bucket: 'pass', statusLabel: qualityRaw || '已响应' };
  }
  return { bucket: 'partial', statusLabel: statusRaw || '待核实' };
}

function classifySeverity(item: Record<string, unknown>): { severity: 'critical' | 'major' | 'minor' | ''; severityLabel: string } {
  const raw = strVal(item, 'severity', 'risk_level').toLowerCase();
  if (raw === 'critical' || raw === 'high' || raw.includes('致命')) {
    return { severity: 'critical', severityLabel: '致命' };
  }
  if (raw === 'major' || raw === 'medium' || raw.includes('重要')) {
    return { severity: 'major', severityLabel: '重要' };
  }
  if (raw === 'minor' || raw === 'low' || raw.includes('一般')) {
    return { severity: 'minor', severityLabel: '一般' };
  }
  return { severity: '', severityLabel: '' };
}

function normalizeCompareRows(payload: Record<string, unknown>, checkType?: string): {
  mode: 'consistency' | 'compare' | 'summary';
  rows: NormalizedCompareRow[];
  consistencyRows: Record<string, unknown>[];
} {
  // 1) 检查是否为跨章节一致性 checks (含 location_a / location_b / value_a / value_b)
  if (Array.isArray(payload.checks)) {
    const objs = payload.checks.filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'));
    const isConsistency = checkType === 'consistency' || objs.some(
      (c) => 'location_a' in c || 'location_b' in c || 'value_a' in c || 'value_b' in c || c.status === 'consistent' || c.status === 'inconsistent'
    );
    if (isConsistency) {
      return { mode: 'consistency', rows: [], consistencyRows: objs };
    }
  }

  // 2) 收集逐条对比列表：items / 非一致性 checks / issues / selfcheck categories
  let rawList: Array<{ item: Record<string, unknown>; extraCategory?: string; kind: 'items' | 'checks' | 'issues' | 'selfcheck' }> = [];

  if (Array.isArray(payload.items)) {
    rawList = payload.items
      .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
      .map((item) => ({ item, kind: 'items' as const }));
  } else if (Array.isArray(payload.checks)) {
    rawList = payload.checks
      .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
      .map((item) => ({ item, kind: 'checks' as const }));
  } else if (Array.isArray(payload.issues)) {
    rawList = payload.issues
      .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
      .map((item) => ({ item, kind: 'issues' as const }));
  } else if (Array.isArray(payload.categories)) {
    for (const cat of payload.categories) {
      if (cat && typeof cat === 'object' && Array.isArray((cat as Record<string, unknown>).items)) {
        const catName = strVal(cat as Record<string, unknown>, 'category', 'name');
        for (const sub of (cat as Record<string, unknown>).items as unknown[]) {
          if (sub && typeof sub === 'object') {
            rawList.push({ item: sub as Record<string, unknown>, extraCategory: catName, kind: 'selfcheck' });
          }
        }
      }
    }
  } else {
    return { mode: 'summary', rows: [], consistencyRows: [] };
  }

  const rows: NormalizedCompareRow[] = rawList.map(({ item, extraCategory, kind }, idx) => {
    const idLabel = strVal(item, 'param_id', 'clause_id', 'id', 'seq') || `#${idx + 1}`;
    const rawCat = extraCategory || strVal(item, 'category', 'check_type', 'type');
    const category = CHECK_TYPE_LABELS[rawCat] || rawCat;

    const reqPrimary = kind === 'issues'
      ? strVal(item, 'description', 'requirement', 'title') || '文本问题'
      : strVal(item, 'requirement', 'scoring_item', 'clause_content', 'check_name', 'content', 'item', 'title') || category || `核查项 ${idx + 1}`;

    const rawMarker = strVal(item, 'marker');
    const marker: '★' | '▲' | '' =
      rawMarker.includes('★') || reqPrimary.startsWith('★') ? '★'
        : rawMarker.includes('▲') || reqPrimary.startsWith('▲') ? '▲'
          : '';

    const reqSubParts: string[] = [];
    const certName = strVal(item, 'certificate_name');
    if (certName && certName !== reqPrimary) reqSubParts.push(`证书：${certName}`);
    const criteria = strVal(item, 'scoring_criteria', 'criteria', 'required', 'required_by_tender', 'required_period', 'tender_requirement', 'expected');
    if (criteria && criteria !== reqPrimary) reqSubParts.push(criteria);
    const requirementSub = reqSubParts.join(' · ');

    const sourceLocation = strVal(item, 'source_location', 'clause_no', 'location');

    let response = strVal(
      item,
      'response',
      'response_content',
      'actual',
      'found_content',
      'found',
      'found_in_bid',
      'actual_period',
      'bid_content',
      'original',
    );
    if (item.response_found === false && !response) {
      response = '';
    }

    const responseLocation = strVal(item, 'response_location');
    const scoreRaw = item.score;
    const scoreLabel = scoreRaw !== undefined && scoreRaw !== null && String(scoreRaw).trim() !== ''
      ? (String(scoreRaw).includes('分') ? String(scoreRaw) : `${scoreRaw}分`)
      : '';

    const { bucket, statusLabel } = classifyCompareStatus(item, kind);
    const { severity, severityLabel } = classifySeverity(item);

    const gapParts: string[] = [];
    const gap = strVal(item, 'gap_analysis');
    const deviation = strVal(item, 'deviation');
    const detail = strVal(item, 'detail');
    if (gap) gapParts.push(gap);
    if (deviation && deviation !== gap) gapParts.push(`偏差：${deviation}`);
    if (detail && detail !== gap && detail !== response && detail !== reqPrimary) gapParts.push(detail);

    const suggestion = strVal(item, 'suggestion');
    const isSelfcheckPending = kind === 'selfcheck' && strVal(item, 'status').toLowerCase() === 'pending';

    return {
      rowKey: `${idLabel}-${idx}`,
      idLabel,
      marker,
      category,
      scoreLabel,
      requirement: reqPrimary,
      requirementSub,
      sourceLocation,
      response,
      responseLocation,
      isSelfcheckPending,
      bucket,
      statusLabel,
      severity,
      severityLabel,
      gapAnalysis: gapParts.join('；'),
      suggestion,
    };
  });

  return { mode: 'compare', rows, consistencyRows: [] };
}

function getBucketStyle(bucket: StatusBucket): { bg: string; color: string; border: string; rowBg: string } {
  if (bucket === 'fail') {
    return { bg: '#fef2f2', color: '#dc2626', border: '#fecaca', rowBg: '#fffafa' };
  }
  if (bucket === 'partial') {
    return { bg: '#fffbeb', color: '#d97706', border: '#fde68a', rowBg: '#fffdf7' };
  }
  return { bg: '#ecfdf5', color: '#059669', border: '#a7f3d0', rowBg: '#ffffff' };
}

function renderScalarValue(val: unknown): string {
  if (val === null || val === undefined) return '-';
  if (typeof val === 'boolean') return val ? '是' : '否';
  if (typeof val === 'number' || typeof val === 'string') return String(val);
  if (Array.isArray(val)) {
    if (val.length === 0) return '无';
    return val.map((v) => (typeof v === 'object' ? JSON.stringify(v) : String(v))).join('、');
  }
  if (typeof val === 'object') {
    return Object.entries(val as Record<string, unknown>)
      .map(([k, v]) => `${FIELD_ZH_LABELS[k] || DIMENSION_LABELS[k] || k}: ${renderScalarValue(v)}`)
      .join('；');
  }
  return String(val);
}

function StructuredCheckView({
  raw,
  checkType,
  compact = false,
}: {
  raw: unknown;
  checkType?: string;
  compact?: boolean;
}) {
  const [statusFilter, setStatusFilter] = useState<'all' | StatusBucket>('all');
  const [searchQuery, setSearchQuery] = useState('');

  const { payload, failed, errorMessage, warnings } = unwrapCheckPayload(raw);
  const normalized = normalizeCompareRows(payload, checkType);

  // 推断风险等级
  let riskLevel = strVal(payload, 'risk_level', 'overall_risk').toLowerCase();
  if (!riskLevel) {
    if (payload.has_critical_issues === true || payload.disqualification_risk === true || payload.can_submit === false) {
      riskLevel = 'high';
    } else if (normalized.mode === 'compare') {
      if (normalized.rows.some((r) => r.bucket === 'fail')) riskLevel = 'high';
      else if (normalized.rows.some((r) => r.bucket === 'partial')) riskLevel = 'medium';
      else riskLevel = 'low';
    } else if (normalized.mode === 'consistency') {
      if (normalized.consistencyRows.some((c) => strVal(c, 'status').toLowerCase() === 'inconsistent')) riskLevel = 'high';
      else if (normalized.consistencyRows.some((c) => strVal(c, 'status').toLowerCase() === 'warning')) riskLevel = 'medium';
      else riskLevel = 'low';
    } else if (typeof payload.fit_score === 'number') {
      riskLevel = payload.fit_score < 60 ? 'high' : payload.fit_score < 80 ? 'medium' : 'low';
    } else {
      riskLevel = 'low';
    }
  }

  const riskColor = riskLevel === 'high' || riskLevel === 'critical' ? '#dc2626' : riskLevel === 'medium' ? '#d97706' : '#059669';
  const riskLabel = riskLevel === 'high' || riskLevel === 'critical' ? '高风险' : riskLevel === 'medium' ? '中风险' : '低风险';

  const q = searchQuery.trim().toLowerCase();

  // ── 渲染错误态 ──
  if (failed && errorMessage && Object.keys(payload).length === 0) {
    return (
      <div>
        <div style={{ padding: '12px 14px', background: '#fef2f2', border: '1px solid #fecaca', borderRadius: '8px', color: '#dc2626', fontSize: '13px', display: 'flex', alignItems: 'center', gap: '8px' }}>
          <XCircle size={16} /> 执行失败：{errorMessage}
        </div>
        <details style={{ marginTop: '12px' }}>
          <summary style={{ fontSize: '12px', color: 'var(--color-text-secondary)', cursor: 'pointer', userSelect: 'none' }}>查看原始 JSON 数据</summary>
          <JsonCopyBox data={raw} />
        </details>
      </div>
    );
  }

  return (
    <div>
      {failed && errorMessage && (
        <div style={{ marginBottom: '12px', padding: '10px 12px', background: '#fef2f2', border: '1px solid #fecaca', borderRadius: '8px', color: '#dc2626', fontSize: '12px', display: 'flex', alignItems: 'center', gap: '6px' }}>
          <XCircle size={15} /> 执行告警：{errorMessage}
        </div>
      )}

      {!compact && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: '8px',
            padding: '10px 14px',
            borderRadius: '8px',
            marginBottom: '14px',
            background: `${riskColor}12`,
            border: `1px solid ${riskColor}33`,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            {riskLevel === 'high' || riskLevel === 'critical' ? (
              <XCircle size={18} color="#dc2626" />
            ) : riskLevel === 'medium' ? (
              <AlertTriangle size={18} color="#d97706" />
            ) : (
              <CheckCircle2 size={18} color="#059669" />
            )}
            <span style={{ fontWeight: 600, fontSize: '14px', color: riskColor }}>
              风险判定：{riskLabel}
            </span>
            {payload.has_critical_issues === true && (
              <span style={{ fontSize: '11px', padding: '2px 7px', borderRadius: '999px', background: '#dc2626', color: 'white', fontWeight: 600 }}>
                存在致命/废标隐患
              </span>
            )}
            {typeof payload.overall_quality === 'string' && payload.overall_quality && (
              <span style={{ fontSize: '11px', padding: '2px 7px', borderRadius: '999px', background: 'white', color: '#475569', border: '1px solid var(--color-border)' }}>
                文本质量：{payload.overall_quality}
              </span>
            )}
          </div>
          {payload.can_submit !== undefined && (
            <span
              style={{
                fontSize: '12px',
                fontWeight: 600,
                padding: '3px 10px',
                borderRadius: '999px',
                background: payload.can_submit ? '#ecfdf5' : '#fef2f2',
                color: payload.can_submit ? '#059669' : '#dc2626',
                border: `1px solid ${payload.can_submit ? '#a7f3d0' : '#fecaca'}`,
              }}
            >
              {payload.can_submit ? '✓ 自查通过，可提交' : '✗ 存在未过项，暂不建议提交'}
            </span>
          )}
        </div>
      )}

      {warnings.length > 0 && (
        <div style={{ marginBottom: '12px', padding: '8px 12px', background: '#fffbeb', border: '1px solid #fde68a', borderRadius: '8px', fontSize: '12px', color: '#92400e', display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
          <AlertTriangle size={14} color="#d97706" />
          <span>{warnings.join('；')}</span>
        </div>
      )}

      {/* ════════════════ 模式 B: 跨章节一致性对比表 (consistency) ════════════════ */}
      {normalized.mode === 'consistency' && (() => {
        const rows = normalized.consistencyRows;
        const passCnt = rows.filter((c) => strVal(c, 'status').toLowerCase() === 'consistent').length;
        const failCnt = rows.filter((c) => strVal(c, 'status').toLowerCase() === 'inconsistent').length;
        const warnCnt = rows.length - passCnt - failCnt;

        const filtered = rows.filter((c) => {
          const st = strVal(c, 'status').toLowerCase();
          const b: StatusBucket = st === 'consistent' ? 'pass' : st === 'inconsistent' ? 'fail' : 'partial';
          if (statusFilter !== 'all' && b !== statusFilter) return false;
          if (q) {
            const hay = `${strVal(c, 'check_name', 'check_type')} ${strVal(c, 'location_a')} ${strVal(c, 'value_a')} ${strVal(c, 'location_b')} ${strVal(c, 'value_b')} ${strVal(c, 'suggestion')}`.toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        });

        return (
          <div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '10px', marginBottom: '14px' }}>
              <div style={{ padding: '10px 12px', background: '#f8fafc', border: '1px solid var(--color-border)', borderRadius: '8px', textAlign: 'center' }}>
                <div style={{ fontSize: '20px', fontWeight: 700, color: '#1e293b' }}>{rows.length}</div>
                <div style={{ fontSize: '11px', color: '#64748b' }}>跨章节核查数</div>
              </div>
              <div style={{ padding: '10px 12px', background: '#ecfdf5', border: '1px solid #a7f3d0', borderRadius: '8px', textAlign: 'center' }}>
                <div style={{ fontSize: '20px', fontWeight: 700, color: '#059669' }}>{passCnt}</div>
                <div style={{ fontSize: '11px', color: '#059669' }}>前后一致</div>
              </div>
              <div style={{ padding: '10px 12px', background: '#fffbeb', border: '1px solid #fde68a', borderRadius: '8px', textAlign: 'center' }}>
                <div style={{ fontSize: '20px', fontWeight: 700, color: '#d97706' }}>{warnCnt}</div>
                <div style={{ fontSize: '11px', color: '#b45309' }}>警告/待核实</div>
              </div>
              <div style={{ padding: '10px 12px', background: '#fef2f2', border: '1px solid #fecaca', borderRadius: '8px', textAlign: 'center' }}>
                <div style={{ fontSize: '20px', fontWeight: 700, color: '#dc2626' }}>{failCnt}</div>
                <div style={{ fontSize: '11px', color: '#dc2626' }}>前后矛盾</div>
              </div>
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap', marginBottom: '12px' }}>
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                {([
                  { key: 'all' as const, label: `全部 (${rows.length})`, bg: '#1e293b' },
                  { key: 'fail' as const, label: `不一致·矛盾 (${failCnt})`, bg: '#dc2626' },
                  { key: 'partial' as const, label: `警告·待核实 (${warnCnt})`, bg: '#d97706' },
                  { key: 'pass' as const, label: `一致 (${passCnt})`, bg: '#059669' },
                ]).map((tab) => (
                  <button
                    key={tab.key}
                    onClick={() => setStatusFilter(tab.key)}
                    style={{
                      padding: '4px 10px',
                      borderRadius: '999px',
                      fontSize: '12px',
                      fontWeight: 500,
                      cursor: 'pointer',
                      border: statusFilter === tab.key ? `1px solid ${tab.bg}` : '1px solid var(--color-border)',
                      background: statusFilter === tab.key ? tab.bg : 'white',
                      color: statusFilter === tab.key ? 'white' : '#475569',
                    }}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
              <div style={{ position: 'relative', minWidth: '220px', flex: '0 1 280px' }}>
                <Search size={13} color="#94a3b8" style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)' }} />
                <input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="搜索核查项、位置或提取值..."
                  style={{ width: '100%', padding: '5px 28px 5px 28px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '12px', outline: 'none' }}
                />
                {searchQuery && (
                  <button
                    onClick={() => setSearchQuery('')}
                    style={{ position: 'absolute', right: '6px', top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', cursor: 'pointer', color: '#94a3b8', padding: '2px' }}
                  >
                    <X size={12} />
                  </button>
                )}
              </div>
            </div>

            <div style={{ overflowX: 'auto', border: '1px solid var(--color-border)', borderRadius: '8px' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
                <thead>
                  <tr style={{ background: '#f8fafc', borderBottom: '1px solid var(--color-border)', textAlign: 'left', color: '#475569' }}>
                    <th style={{ padding: '9px 10px', width: '150px', fontWeight: 600 }}>核查项</th>
                    <th style={{ padding: '9px 10px', width: '22%', fontWeight: 600 }}>位置 A 及提取值</th>
                    <th style={{ padding: '9px 6px', width: '36px', textAlign: 'center', fontWeight: 600 }}>↔</th>
                    <th style={{ padding: '9px 10px', width: '22%', fontWeight: 600 }}>位置 B 及提取值</th>
                    <th style={{ padding: '9px 10px', width: '105px', fontWeight: 600 }}>一致性结论</th>
                    <th style={{ padding: '9px 10px', fontWeight: 600 }}>修正建议</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.length > 0 ? filtered.map((c, idx) => {
                    const st = strVal(c, 'status').toLowerCase();
                    const b: StatusBucket = st === 'consistent' ? 'pass' : st === 'inconsistent' ? 'fail' : 'partial';
                    const sty = getBucketStyle(b);
                    const { severity, severityLabel } = classifySeverity(c);
                    const checkTypeKey = strVal(c, 'check_type');
                    const checkTypeZh = CHECK_TYPE_LABELS[checkTypeKey] || checkTypeKey;

                    return (
                      <tr key={idx} style={{ borderBottom: '1px solid #f1f5f9', background: sty.rowBg }}>
                        <td style={{ padding: '10px', verticalAlign: 'top' }}>
                          <div style={{ fontWeight: 600, color: 'var(--color-text)' }}>
                            {strVal(c, 'check_name') || checkTypeZh || `核查项 ${idx + 1}`}
                          </div>
                          {checkTypeZh && (
                            <span style={{ display: 'inline-block', marginTop: '4px', padding: '1px 6px', borderRadius: '4px', fontSize: '10px', background: '#f1f5f9', color: '#475569' }}>
                              {checkTypeZh}
                            </span>
                          )}
                        </td>
                        <td style={{ padding: '10px', verticalAlign: 'top', lineHeight: 1.5 }}>
                          <div style={{ fontWeight: 600, color: '#0f172a' }}>{strVal(c, 'value_a') || <span style={{ color: '#94a3b8' }}>-</span>}</div>
                          {strVal(c, 'location_a') && (
                            <div style={{ fontSize: '11px', color: '#64748b', marginTop: '3px' }}>位置：{strVal(c, 'location_a')}</div>
                          )}
                        </td>
                        <td style={{ padding: '10px 6px', textAlign: 'center', verticalAlign: 'middle' }}>
                          <span
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              width: '24px',
                              height: '24px',
                              borderRadius: '50%',
                              background: sty.bg,
                              color: sty.color,
                              border: `1px solid ${sty.border}`,
                              fontWeight: 700,
                              fontSize: '12px',
                            }}
                          >
                            {b === 'pass' ? '=' : b === 'fail' ? '≠' : <ArrowLeftRight size={12} />}
                          </span>
                        </td>
                        <td style={{ padding: '10px', verticalAlign: 'top', lineHeight: 1.5 }}>
                          <div style={{ fontWeight: 600, color: b === 'fail' ? '#dc2626' : '#0f172a' }}>
                            {strVal(c, 'value_b') || <span style={{ color: '#94a3b8' }}>-</span>}
                          </div>
                          {strVal(c, 'location_b') && (
                            <div style={{ fontSize: '11px', color: '#64748b', marginTop: '3px' }}>位置：{strVal(c, 'location_b')}</div>
                          )}
                        </td>
                        <td style={{ padding: '10px', verticalAlign: 'top' }}>
                          <span style={{ display: 'inline-block', padding: '2px 8px', borderRadius: '999px', fontSize: '11px', fontWeight: 600, background: sty.bg, color: sty.color, border: `1px solid ${sty.border}`, whiteSpace: 'nowrap' }}>
                            {b === 'pass' ? '前后一致' : b === 'fail' ? '存在矛盾' : '待核实'}
                          </span>
                          {severityLabel && (
                            <div style={{ marginTop: '4px' }}>
                              <span
                                style={{
                                  display: 'inline-block',
                                  padding: '1px 6px',
                                  borderRadius: '4px',
                                  fontSize: '10px',
                                  fontWeight: 600,
                                  background: severity === 'critical' ? '#fee2e2' : severity === 'major' ? '#fef3c7' : '#f1f5f9',
                                  color: severity === 'critical' ? '#b91c1c' : severity === 'major' ? '#b45309' : '#64748b',
                                }}
                              >
                                {severityLabel}
                              </span>
                            </div>
                          )}
                        </td>
                        <td style={{ padding: '10px', color: '#334155', lineHeight: 1.55, verticalAlign: 'top' }}>
                          {strVal(c, 'suggestion') || <span style={{ color: '#94a3b8' }}>-</span>}
                        </td>
                      </tr>
                    );
                  }) : (
                    <tr>
                      <td colSpan={6} style={{ padding: '24px', textAlign: 'center', color: '#64748b' }}>
                        当前筛选条件下无匹配记录
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        );
      })()}

      {/* ════════════════ 模式 A: 招投标逐点对比明细表 ════════════════ */}
      {normalized.mode === 'compare' && (() => {
        const allRows = normalized.rows;
        const passCnt = allRows.filter((r) => r.bucket === 'pass').length;
        const partialCnt = allRows.filter((r) => r.bucket === 'partial').length;
        const failCnt = allRows.filter((r) => r.bucket === 'fail').length;

        const filteredRows = allRows.filter((r) => {
          if (statusFilter !== 'all' && r.bucket !== statusFilter) return false;
          if (q) {
            const hay = `${r.idLabel} ${r.category} ${r.requirement} ${r.requirementSub} ${r.sourceLocation} ${r.response} ${r.responseLocation} ${r.gapAnalysis} ${r.suggestion}`.toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        });

        const riskAssessment = (
          payload.risk_assessment &&
          typeof payload.risk_assessment === 'object' &&
          !Array.isArray(payload.risk_assessment)
        )
          ? (payload.risk_assessment as Record<string, unknown>)
          : null;

        const coverageRate = payload.coverage_rate !== undefined && payload.coverage_rate !== null
          ? String(payload.coverage_rate)
          : '';

        // 附加专项摘要块（qualification_summary / consortium_info / ebid_summary / pricing_summary / by_type）
        const extraSummaryKeys = ['qualification_summary', 'consortium_info', 'ebid_summary', 'pricing_summary', 'by_type'] as const;
        const extraSummaryEntries: Array<{ label: string; value: string }> = [];
        for (const sk of extraSummaryKeys) {
          const obj = payload[sk];
          if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
            for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
              extraSummaryEntries.push({
                label: FIELD_ZH_LABELS[k] || CHECK_TYPE_LABELS[k] || k,
                value: renderScalarValue(v),
              });
            }
          }
        }

        return (
          <div>
            {/* 顶部 4 格汇总指标卡 */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '10px', marginBottom: '12px' }}>
              <div style={{ padding: '10px 12px', background: '#f8fafc', border: '1px solid var(--color-border)', borderRadius: '8px', textAlign: 'center' }}>
                <div style={{ fontSize: '20px', fontWeight: 700, color: '#1e293b' }}>{allRows.length}</div>
                <div style={{ fontSize: '11px', color: '#64748b' }}>总核查点数</div>
              </div>
              <div style={{ padding: '10px 12px', background: '#ecfdf5', border: '1px solid #a7f3d0', borderRadius: '8px', textAlign: 'center' }}>
                <div style={{ fontSize: '20px', fontWeight: 700, color: '#059669' }}>{passCnt}</div>
                <div style={{ fontSize: '11px', color: '#059669' }}>满足 / 已响应</div>
              </div>
              <div style={{ padding: '10px 12px', background: '#fffbeb', border: '1px solid #fde68a', borderRadius: '8px', textAlign: 'center' }}>
                <div style={{ fontSize: '20px', fontWeight: 700, color: '#d97706' }}>{partialCnt}</div>
                <div style={{ fontSize: '11px', color: '#b45309' }}>部分响应 / 模糊 / 警告</div>
              </div>
              <div style={{ padding: '10px 12px', background: '#fef2f2', border: '1px solid #fecaca', borderRadius: '8px', textAlign: 'center' }}>
                <div style={{ fontSize: '20px', fontWeight: 700, color: '#dc2626' }}>{failCnt}</div>
                <div style={{ fontSize: '11px', color: '#dc2626' }}>不满足 / 未响应 / 负偏离</div>
              </div>
            </div>

            {/* 交叉比对预计失分风险 & 覆盖率高亮区 */}
            {(riskAssessment || coverageRate) && (
              <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', marginBottom: '12px', padding: '10px 14px', background: '#f0f9ff', border: '1px solid #bae6fd', borderRadius: '8px', alignItems: 'center' }}>
                {coverageRate && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', padding: '4px 10px', background: 'white', borderRadius: '6px', border: '1px solid #bae6fd' }}>
                    <span style={{ fontSize: '11px', color: '#0369a1' }}>评分项响应覆盖率</span>
                    <span style={{ fontSize: '14px', fontWeight: 700, color: '#1d4ed8' }}>
                      {coverageRate.includes('%') ? coverageRate : `${coverageRate}%`}
                    </span>
                  </div>
                )}
                {riskAssessment && riskAssessment.missing_score !== undefined && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', padding: '4px 10px', background: '#fef2f2', borderRadius: '6px', border: '1px solid #fecaca' }}>
                    <span style={{ fontSize: '11px', color: '#991b1b' }}>缺失项预计失分</span>
                    <span style={{ fontSize: '14px', fontWeight: 700, color: '#dc2626' }}>
                      -{String(riskAssessment.missing_score)} 分
                    </span>
                  </div>
                )}
                {riskAssessment && riskAssessment.partial_score !== undefined && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', padding: '4px 10px', background: '#fffbeb', borderRadius: '6px', border: '1px solid #fde68a' }}>
                    <span style={{ fontSize: '11px', color: '#92400e' }}>不完整项扣分风险</span>
                    <span style={{ fontSize: '14px', fontWeight: 700, color: '#d97706' }}>
                      -{String(riskAssessment.partial_score)} 分
                    </span>
                  </div>
                )}
                {riskAssessment && riskAssessment.max_obtainable_score !== undefined && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', padding: '4px 10px', background: '#ecfdf5', borderRadius: '6px', border: '1px solid #a7f3d0' }}>
                    <span style={{ fontSize: '11px', color: '#065f46' }}>最高预估可得</span>
                    <span style={{ fontSize: '14px', fontWeight: 700, color: '#059669' }}>
                      {String(riskAssessment.max_obtainable_score)} 分
                    </span>
                  </div>
                )}
              </div>
            )}

            {/* 专项附加摘要胶囊条 */}
            {extraSummaryEntries.length > 0 && (
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '12px' }}>
                {extraSummaryEntries.map((entry, idx) => (
                  <div
                    key={idx}
                    style={{
                      padding: '4px 10px',
                      background: '#f8fafc',
                      border: '1px solid var(--color-border)',
                      borderRadius: '6px',
                      fontSize: '11px',
                      color: '#334155',
                    }}
                  >
                    <span style={{ color: '#64748b' }}>{entry.label}：</span>
                    <span style={{ fontWeight: 600 }}>{entry.value}</span>
                  </div>
                ))}
              </div>
            )}

            {/* 筛选胶囊 + 关键词搜索栏 */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap', marginBottom: '12px' }}>
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                {([
                  { key: 'all' as const, label: `全部 (${allRows.length})`, bg: '#1e293b' },
                  { key: 'fail' as const, label: `不满足·未响应·负偏离 (${failCnt})`, bg: '#dc2626' },
                  { key: 'partial' as const, label: `部分响应·模糊·待核实 (${partialCnt})`, bg: '#d97706' },
                  { key: 'pass' as const, label: `已满足·合规 (${passCnt})`, bg: '#059669' },
                ]).map((tab) => (
                  <button
                    key={tab.key}
                    onClick={() => setStatusFilter(tab.key)}
                    style={{
                      padding: '4px 10px',
                      borderRadius: '999px',
                      fontSize: '12px',
                      fontWeight: 500,
                      cursor: 'pointer',
                      border: statusFilter === tab.key ? `1px solid ${tab.bg}` : '1px solid var(--color-border)',
                      background: statusFilter === tab.key ? tab.bg : 'white',
                      color: statusFilter === tab.key ? 'white' : '#475569',
                    }}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              <div style={{ position: 'relative', minWidth: '220px', flex: '0 1 300px' }}>
                <Search size={13} color="#94a3b8" style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)' }} />
                <input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="搜索要求、响应内容、位置或建议..."
                  style={{ width: '100%', padding: '5px 28px 5px 28px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '12px', outline: 'none' }}
                />
                {searchQuery && (
                  <button
                    onClick={() => setSearchQuery('')}
                    style={{ position: 'absolute', right: '6px', top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', cursor: 'pointer', color: '#94a3b8', padding: '2px' }}
                  >
                    <X size={12} />
                  </button>
                )}
              </div>
            </div>

            {/* 5 列招投标逐点对比明细表 */}
            <div style={{ overflowX: 'auto', border: '1px solid var(--color-border)', borderRadius: '8px' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px', tableLayout: 'fixed', minWidth: '780px' }}>
                <thead>
                  <tr style={{ background: '#f8fafc', borderBottom: '1px solid var(--color-border)', textAlign: 'left', color: '#475569' }}>
                    <th style={{ padding: '9px 10px', width: '115px', fontWeight: 600 }}>序号/标识</th>
                    <th style={{ padding: '9px 10px', width: '27%', fontWeight: 600 }}>招标文件具体要求</th>
                    <th style={{ padding: '9px 10px', width: '24%', fontWeight: 600 }}>投标文件响应内容</th>
                    <th style={{ padding: '9px 10px', width: '112px', fontWeight: 600 }}>对比判定</th>
                    <th style={{ padding: '9px 10px', fontWeight: 600 }}>偏离差距与修改建议</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredRows.length > 0 ? filteredRows.map((row) => {
                    const sty = getBucketStyle(row.bucket);
                    return (
                      <tr key={row.rowKey} style={{ borderBottom: '1px solid #f1f5f9', background: sty.rowBg }}>
                        {/* 列1：序号/标识 */}
                        <td style={{ padding: '10px', verticalAlign: 'top', wordBreak: 'break-word' }}>
                          <div style={{ fontFamily: 'monospace', fontWeight: 600, color: '#334155', fontSize: '12px' }}>
                            {row.idLabel}
                          </div>
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', marginTop: '5px' }}>
                            {row.marker === '★' && (
                              <span style={{ padding: '1px 6px', borderRadius: '999px', fontSize: '10px', fontWeight: 700, background: '#fef2f2', color: '#dc2626', border: '1px solid #fecaca' }}>
                                ★ 强制
                              </span>
                            )}
                            {row.marker === '▲' && (
                              <span style={{ padding: '1px 6px', borderRadius: '999px', fontSize: '10px', fontWeight: 700, background: '#fffbeb', color: '#d97706', border: '1px solid #fde68a' }}>
                                ▲ 重要
                              </span>
                            )}
                            {row.category && (
                              <span style={{ padding: '1px 6px', borderRadius: '4px', fontSize: '10px', background: '#f1f5f9', color: '#475569' }}>
                                {row.category}
                              </span>
                            )}
                            {row.scoreLabel && (
                              <span style={{ padding: '1px 6px', borderRadius: '4px', fontSize: '10px', fontWeight: 700, background: '#eff6ff', color: '#1d4ed8' }}>
                                {row.scoreLabel}
                              </span>
                            )}
                          </div>
                        </td>

                        {/* 列2：招标文件具体要求 */}
                        <td style={{ padding: '10px', verticalAlign: 'top', lineHeight: 1.55, wordBreak: 'break-word' }}>
                          <div style={{ fontWeight: 600, color: '#0f172a' }}>{row.requirement}</div>
                          {row.requirementSub && (
                            <div style={{ marginTop: '5px', padding: '5px 8px', background: '#f8fafc', borderRadius: '5px', border: '1px solid #e2e8f0', fontSize: '11px', color: '#475569', lineHeight: 1.5 }}>
                              {row.requirementSub}
                            </div>
                          )}
                          {row.sourceLocation && (
                            <div style={{ marginTop: '5px', fontSize: '11px', color: '#64748b' }}>
                              来源位置：{row.sourceLocation}
                            </div>
                          )}
                        </td>

                        {/* 列3：投标文件响应内容 */}
                        <td style={{ padding: '10px', verticalAlign: 'top', lineHeight: 1.55, wordBreak: 'break-word' }}>
                          {row.response ? (
                            <div style={{ color: '#1e293b' }}>{row.response}</div>
                          ) : row.isSelfcheckPending ? (
                            <div style={{ color: '#d97706', fontStyle: 'italic' }}>待核查（需运行对应专项检查）</div>
                          ) : (
                            <div style={{ color: '#dc2626', fontStyle: 'italic', fontWeight: 500 }}>未找到明确响应内容</div>
                          )}
                          {row.responseLocation && (
                            <div style={{ marginTop: '5px', fontSize: '11px', color: '#64748b' }}>
                              响应位置：{row.responseLocation}
                            </div>
                          )}
                        </td>

                        {/* 列4：对比判定 */}
                        <td style={{ padding: '10px', verticalAlign: 'top' }}>
                          <span
                            style={{
                              display: 'inline-block',
                              padding: '2px 8px',
                              borderRadius: '999px',
                              fontSize: '11px',
                              fontWeight: 600,
                              background: sty.bg,
                              color: sty.color,
                              border: `1px solid ${sty.border}`,
                            }}
                          >
                            {row.statusLabel}
                          </span>
                          {row.severityLabel && (
                            <div style={{ marginTop: '5px' }}>
                              <span
                                style={{
                                  display: 'inline-block',
                                  padding: '1px 6px',
                                  borderRadius: '4px',
                                  fontSize: '10px',
                                  fontWeight: 600,
                                  background: row.severity === 'critical' ? '#fee2e2' : row.severity === 'major' ? '#fef3c7' : '#f1f5f9',
                                  color: row.severity === 'critical' ? '#b91c1c' : row.severity === 'major' ? '#b45309' : '#64748b',
                                }}
                              >
                                严重度：{row.severityLabel}
                              </span>
                            </div>
                          )}
                        </td>

                        {/* 列5：偏离差距与修改建议 */}
                        <td style={{ padding: '10px', verticalAlign: 'top', lineHeight: 1.55, wordBreak: 'break-word' }}>
                          {row.gapAnalysis && (
                            <div style={{ color: '#475569', marginBottom: row.suggestion ? '6px' : 0 }}>
                              <span style={{ fontWeight: 600, color: '#334155' }}>差距分析：</span>
                              {row.gapAnalysis}
                            </div>
                          )}
                          {row.suggestion && (
                            <div style={{ color: '#1e40af', background: '#eff6ff', padding: '5px 8px', borderRadius: '5px', border: '1px solid #dbeafe' }}>
                              <span style={{ fontWeight: 600 }}>修改建议：</span>
                              {row.suggestion}
                            </div>
                          )}
                          {!row.gapAnalysis && !row.suggestion && (
                            <span style={{ color: '#94a3b8' }}>-</span>
                          )}
                        </td>
                      </tr>
                    );
                  }) : (
                    <tr>
                      <td colSpan={5} style={{ padding: '24px', textAlign: 'center', color: '#64748b' }}>
                        {allRows.length === 0 ? '未检出明细条目' : '当前筛选或搜索条件下无匹配项'}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        );
      })()}

      {/* ════════════════ 模式 C: 评分 / 查重 / 综合评估类结果 ════════════════ */}
      {normalized.mode === 'summary' && (() => {
        // 识别综合得分字段
        let scoreTitle = '';
        let scoreNum: number | null = null;
        let scoreSuffix = '分';
        let higherIsBetter = true;

        if (payload.fit_score !== undefined && payload.fit_score !== null) {
          scoreTitle = '投标内容综合贴合度';
          scoreNum = Number(payload.fit_score);
          higherIsBetter = true;
        } else if (payload.composite_score !== undefined && payload.composite_score !== null) {
          scoreTitle = '6维度加权综合风险分';
          scoreNum = Number(payload.composite_score);
          higherIsBetter = false;
        } else if (payload.overall_score !== undefined && payload.overall_score !== null) {
          scoreTitle = '综合评估得分';
          scoreNum = Number(payload.overall_score);
          higherIsBetter = true;
        } else if (payload.duplicate_score !== undefined && payload.duplicate_score !== null) {
          scoreTitle = '标书综合重复度';
          scoreNum = Number(payload.duplicate_score);
          scoreSuffix = '%';
          higherIsBetter = false;
        } else if (payload.duplicate_rate !== undefined && payload.duplicate_rate !== null) {
          scoreTitle = '标书重复率';
          scoreNum = Number(String(payload.duplicate_rate).replace('%', ''));
          scoreSuffix = '%';
          higherIsBetter = false;
        }

        const getScoreColor = (val: number, highGood: boolean): string => {
          if (highGood) return val >= 80 ? '#059669' : val >= 60 ? '#d97706' : '#dc2626';
          return val >= 70 ? '#dc2626' : val >= 40 ? '#d97706' : '#059669';
        };

        const dimensions = (
          payload.dimensions &&
          typeof payload.dimensions === 'object' &&
          !Array.isArray(payload.dimensions)
        )
          ? (payload.dimensions as Record<string, unknown>)
          : null;

        const genericPhrases = Array.isArray(payload.generic_phrases_found)
          ? payload.generic_phrases_found.map((x) => String(x)).filter(Boolean)
          : [];

        const suggestions = [
          ...(Array.isArray(payload.suggestions) ? payload.suggestions : []),
          ...(Array.isArray(payload.recommendations) ? payload.recommendations : []),
        ].map((x) => String(x)).filter(Boolean);

        // 查重专项结构
        const internalDup = (payload.internal_duplicate && typeof payload.internal_duplicate === 'object')
          ? (payload.internal_duplicate as Record<string, unknown>)
          : null;
        const internalSections = Array.isArray(internalDup?.sections)
          ? (internalDup.sections as Record<string, unknown>[])
          : [];

        const externalSim = (payload.external_similarity && typeof payload.external_similarity === 'object')
          ? (payload.external_similarity as Record<string, unknown>)
          : null;
        const externalSections = Array.isArray(externalSim?.similar_sections)
          ? (externalSim.similar_sections as Record<string, unknown>[])
          : [];

        const templateTraces = (payload.template_traces && typeof payload.template_traces === 'object')
          ? (payload.template_traces as Record<string, unknown>)
          : null;
        const templateItems = Array.isArray(templateTraces?.items)
          ? (templateTraces.items as Record<string, unknown>[])
          : [];

        const paraphrase = (payload.paraphrase_detected && typeof payload.paraphrase_detected === 'object')
          ? (payload.paraphrase_detected as Record<string, unknown>)
          : null;
        const paraphraseItems = Array.isArray(paraphrase?.items)
          ? (paraphrase.items as Record<string, unknown>[])
          : [];

        const algoScores = (payload.algorithm_scores && typeof payload.algorithm_scores === 'object')
          ? (payload.algorithm_scores as Record<string, unknown>)
          : null;

        // 其余未消费键名，以美观中文字段键值表展示
        const consumedKeys = new Set([
          'fit_score', 'composite_score', 'overall_score', 'duplicate_score', 'duplicate_rate',
          'dimensions', 'generic_phrases_found', 'suggestions', 'recommendations',
          'internal_duplicate', 'external_similarity', 'template_traces', 'paraphrase_detected', 'algorithm_scores',
          'risk_level', 'overall_risk', 'has_critical_issues', 'warnings', 'success', 'error',
          'source', 'project_id', 'bid_filename', 'tender_filename',
        ]);
        const remainingEntries = Object.entries(payload).filter(([k, v]) => !consumedKeys.has(k) && v !== undefined && v !== null && v !== '');

        const isRiskScoreType = checkType === 'riskScore' || payload.composite_score !== undefined;

        return (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            {/* 综合得分大卡片 */}
            {scoreNum !== null && !Number.isNaN(scoreNum) && (() => {
              const sColor = getScoreColor(scoreNum, higherIsBetter);
              return (
                <div style={{ padding: '18px 20px', background: '#f8fafc', borderRadius: '10px', border: `1px solid ${sColor}33`, display: 'flex', alignItems: 'center', gap: '20px', flexWrap: 'wrap' }}>
                  <div style={{ minWidth: '104px', textAlign: 'center', padding: '10px 14px', background: 'white', borderRadius: '10px', border: `2px solid ${sColor}` }}>
                    <div style={{ fontSize: '30px', fontWeight: 800, color: sColor, lineHeight: 1.1 }}>
                      {scoreNum}<span style={{ fontSize: '13px', fontWeight: 600, marginLeft: '2px' }}>{scoreSuffix}</span>
                    </div>
                    <div style={{ fontSize: '11px', color: '#64748b', marginTop: '4px' }}>{higherIsBetter ? '满分 100' : '越低越安全'}</div>
                  </div>
                  <div style={{ flex: 1, minWidth: '200px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px', flexWrap: 'wrap' }}>
                      <span style={{ fontSize: '15px', fontWeight: 700, color: 'var(--color-text)' }}>{scoreTitle}</span>
                      <span style={{ fontSize: '11px', padding: '2px 8px', borderRadius: '999px', background: `${sColor}18`, color: sColor, fontWeight: 600 }}>
                        {riskLabel}
                      </span>
                      {typeof payload.method === 'string' && (
                        <span style={{ fontSize: '11px', padding: '2px 8px', borderRadius: '999px', background: '#e2e8f0', color: '#475569' }}>
                          检测模式：{payload.method}
                        </span>
                      )}
                    </div>
                    <div style={{ height: '10px', background: '#e2e8f0', borderRadius: '999px', overflow: 'hidden' }}>
                      <div style={{ width: `${Math.min(100, Math.max(0, scoreNum))}%`, height: '100%', background: sColor, transition: 'width 0.3s' }} />
                    </div>
                    {algoScores && Object.keys(algoScores).length > 0 && (
                      <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', marginTop: '8px', fontSize: '11px', color: '#475569' }}>
                        {Object.entries(algoScores).map(([ak, av]) => (
                          <span key={ak} style={{ background: 'white', padding: '2px 8px', borderRadius: '4px', border: '1px solid var(--color-border)' }}>
                            {FIELD_ZH_LABELS[ak] || ak}：<strong>{typeof av === 'number' ? `${Math.round(av * 100)}%` : String(av)}</strong>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              );
            })()}

            {/* 分维度进度条明细 */}
            {dimensions && Object.keys(dimensions).length > 0 && (
              <div>
                <div style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '8px' }}>分维度评分明细</div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: '10px' }}>
                  {Object.entries(dimensions).map(([dimKey, dimVal]) => {
                    const obj = (dimVal && typeof dimVal === 'object' && !Array.isArray(dimVal))
                      ? (dimVal as Record<string, unknown>)
                      : { score: dimVal };
                    const dimScore = Number(obj.score ?? 0);
                    const dimWeight = typeof obj.weight === 'number' ? `${Math.round(obj.weight * 100)}%` : '';
                    const dimColor = getScoreColor(dimScore, !isRiskScoreType);
                    const dimTitle = DIMENSION_LABELS[dimKey] || dimKey;
                    const dimDetail = strVal(obj, 'detail', 'description');

                    return (
                      <div key={dimKey} style={{ padding: '12px', background: 'white', border: '1px solid var(--color-border)', borderRadius: '8px' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                          <span style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text)' }}>
                            {dimTitle}
                            {dimWeight && <span style={{ fontSize: '11px', color: '#94a3b8', fontWeight: 400, marginLeft: '6px' }}>权重 {dimWeight}</span>}
                          </span>
                          <span style={{ fontSize: '14px', fontWeight: 700, color: dimColor }}>{dimScore} 分</span>
                        </div>
                        <div style={{ height: '6px', background: '#f1f5f9', borderRadius: '999px', overflow: 'hidden', marginBottom: '6px' }}>
                          <div style={{ width: `${Math.min(100, Math.max(0, dimScore))}%`, height: '100%', background: dimColor }} />
                        </div>
                        {dimDetail && (
                          <div style={{ fontSize: '11px', color: '#64748b', lineHeight: 1.5 }}>{dimDetail}</div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* 命中通用套话标签 */}
            {genericPhrases.length > 0 && (
              <div style={{ padding: '12px 14px', background: '#fffbeb', border: '1px solid #fde68a', borderRadius: '8px' }}>
                <div style={{ fontSize: '13px', fontWeight: 600, color: '#92400e', marginBottom: '8px' }}>
                  命中通用套话警告（{genericPhrases.length} 处，建议替换为项目定制表述）
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                  {genericPhrases.map((phrase, idx) => (
                    <span
                      key={idx}
                      style={{
                        padding: '3px 9px',
                        borderRadius: '999px',
                        fontSize: '12px',
                        background: 'white',
                        color: '#b45309',
                        border: '1px solid #fcd34d',
                      }}
                    >
                      “{phrase}”
                    </span>
                  ))}
                </div>
              </div>
            )}

            {/* 内部重复片段列表 */}
            {internalSections.length > 0 && (
              <div>
                <div style={{ fontSize: '13px', fontWeight: 600, color: '#dc2626', marginBottom: '8px' }}>
                  内部重复片段（{internalSections.length} 处）
                </div>
                <div style={{ overflowX: 'auto', border: '1px solid var(--color-border)', borderRadius: '8px' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
                    <thead>
                      <tr style={{ background: '#f8fafc', borderBottom: '1px solid var(--color-border)', textAlign: 'left', color: '#475569' }}>
                        <th style={{ padding: '8px 10px', width: '120px' }}>位置 A</th>
                        <th style={{ padding: '8px 10px', width: '120px' }}>位置 B</th>
                        <th style={{ padding: '8px 10px', width: '80px' }}>相似度</th>
                        <th style={{ padding: '8px 10px' }}>重复内容预览</th>
                      </tr>
                    </thead>
                    <tbody>
                      {internalSections.map((sec, idx) => {
                        const sim = Number(sec.similarity ?? 0);
                        const pct = sim <= 1 ? Math.round(sim * 100) : Math.round(sim);
                        return (
                          <tr key={idx} style={{ borderBottom: '1px solid #f1f5f9', background: pct >= 70 ? '#fffafa' : 'white' }}>
                            <td style={{ padding: '8px 10px', fontWeight: 600 }}>{strVal(sec, 'section_a') || '-'}</td>
                            <td style={{ padding: '8px 10px', fontWeight: 600 }}>{strVal(sec, 'section_b') || '-'}</td>
                            <td style={{ padding: '8px 10px' }}>
                              <span style={{ padding: '2px 7px', borderRadius: '999px', fontSize: '11px', fontWeight: 700, background: pct >= 70 ? '#fef2f2' : '#fffbeb', color: pct >= 70 ? '#dc2626' : '#d97706' }}>
                                {pct}%
                              </span>
                            </td>
                            <td style={{ padding: '8px 10px', color: '#475569', lineHeight: 1.5 }}>{strVal(sec, 'content_preview', 'preview') || '-'}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* 外部相似片段列表 */}
            {externalSections.length > 0 && (
              <div>
                <div style={{ fontSize: '13px', fontWeight: 600, color: '#b45309', marginBottom: '8px' }}>
                  外部参考相似片段（{externalSections.length} 处）
                </div>
                <div style={{ overflowX: 'auto', border: '1px solid var(--color-border)', borderRadius: '8px' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
                    <thead>
                      <tr style={{ background: '#f8fafc', borderBottom: '1px solid var(--color-border)', textAlign: 'left', color: '#475569' }}>
                        <th style={{ padding: '8px 10px', width: '150px' }}>投标文件位置</th>
                        <th style={{ padding: '8px 10px', width: '90px' }}>相似度</th>
                        <th style={{ padding: '8px 10px' }}>相似内容预览</th>
                      </tr>
                    </thead>
                    <tbody>
                      {externalSections.map((sec, idx) => {
                        const sim = Number(sec.similarity ?? 0);
                        const pct = sim <= 1 ? Math.round(sim * 100) : Math.round(sim);
                        return (
                          <tr key={idx} style={{ borderBottom: '1px solid #f1f5f9' }}>
                            <td style={{ padding: '8px 10px', fontWeight: 600 }}>{strVal(sec, 'bid_section') || '-'}</td>
                            <td style={{ padding: '8px 10px' }}>
                              <span style={{ padding: '2px 7px', borderRadius: '999px', fontSize: '11px', fontWeight: 700, background: pct >= 70 ? '#fef2f2' : '#fffbeb', color: pct >= 70 ? '#dc2626' : '#d97706' }}>
                                {pct}%
                              </span>
                            </td>
                            <td style={{ padding: '8px 10px', color: '#475569', lineHeight: 1.5 }}>{strVal(sec, 'content_preview', 'preview') || '-'}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* 模板痕迹 & 改写检测 */}
            {templateItems.length > 0 && (
              <div>
                <div style={{ fontSize: '13px', fontWeight: 600, color: '#b45309', marginBottom: '8px' }}>
                  模板痕迹检测（{templateItems.length} 处）
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  {templateItems.map((it, idx) => (
                    <div key={idx} style={{ padding: '10px 12px', background: '#fffbeb', border: '1px solid #fde68a', borderRadius: '8px', fontSize: '12px' }}>
                      <div style={{ fontWeight: 600, color: '#78350f' }}>{strVal(it, 'content') || '-'}</div>
                      <div style={{ marginTop: '4px', fontSize: '11px', color: '#92400e', display: 'flex', gap: '12px', flexWrap: 'wrap' }}>
                        {strVal(it, 'location') && <span>位置：{strVal(it, 'location')}</span>}
                        {strVal(it, 'suggestion') && <span>建议：{strVal(it, 'suggestion')}</span>}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {paraphraseItems.length > 0 && (
              <div>
                <div style={{ fontSize: '13px', fontWeight: 600, color: '#dc2626', marginBottom: '8px' }}>
                  改写抄袭嫌疑（{paraphraseItems.length} 处）
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  {paraphraseItems.map((it, idx) => (
                    <div key={idx} style={{ padding: '10px 12px', background: '#fef2f2', border: '1px solid #fecaca', borderRadius: '8px', fontSize: '12px', lineHeight: 1.55 }}>
                      <div><strong>原文：</strong>{strVal(it, 'original') || '-'}</div>
                      <div style={{ marginTop: '3px', color: '#b91c1c' }}><strong>改写：</strong>{strVal(it, 'paraphrased') || '-'}</div>
                      {strVal(it, 'location') && <div style={{ marginTop: '3px', fontSize: '11px', color: '#64748b' }}>位置：{strVal(it, 'location')}</div>}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* 无重复时的清晰正面反馈 */}
            {internalDup && internalSections.length === 0 && externalSections.length === 0 && templateItems.length === 0 && paraphraseItems.length === 0 && (
              <div style={{ padding: '12px 14px', background: '#ecfdf5', border: '1px solid #a7f3d0', borderRadius: '8px', fontSize: '12px', color: '#065f46', display: 'flex', alignItems: 'center', gap: '8px' }}>
                <CheckCircle2 size={15} color="#059669" /> 未检出高相似度的内部大段重复或明显模板抄袭痕迹。
              </div>
            )}

            {/* 改进建议清单 */}
            {suggestions.length > 0 && (
              <div style={{ padding: '12px 14px', background: '#f0f9ff', border: '1px solid #bae6fd', borderRadius: '8px' }}>
                <div style={{ fontSize: '13px', fontWeight: 600, color: '#0369a1', marginBottom: '8px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <Info size={14} color="#0284c7" /> 改进建议清单（{suggestions.length} 条）
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  {suggestions.map((sug, idx) => (
                    <div key={idx} style={{ display: 'flex', gap: '8px', fontSize: '12px', color: '#1e293b', lineHeight: 1.55 }}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: '18px', height: '18px', borderRadius: '50%', background: '#0284c7', color: 'white', fontSize: '10px', fontWeight: 700, flexShrink: 0, marginTop: '2px' }}>
                        {idx + 1}
                      </span>
                      <span>{sug}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* 其余未知键值美化表 */}
            {remainingEntries.length > 0 && (
              <div style={{ overflowX: 'auto', border: '1px solid var(--color-border)', borderRadius: '8px' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
                  <thead>
                    <tr style={{ background: '#f8fafc', borderBottom: '1px solid var(--color-border)', textAlign: 'left', color: '#475569' }}>
                      <th style={{ padding: '8px 12px', width: '200px', fontWeight: 600 }}>核查指标</th>
                      <th style={{ padding: '8px 12px', fontWeight: 600 }}>结果详情</th>
                    </tr>
                  </thead>
                  <tbody>
                    {remainingEntries.map(([k, v]) => (
                      <tr key={k} style={{ borderBottom: '1px solid #f1f5f9' }}>
                        <td style={{ padding: '8px 12px', fontWeight: 600, color: '#334155', verticalAlign: 'top' }}>
                          {FIELD_ZH_LABELS[k] || DIMENSION_LABELS[k] || CHECK_TYPE_LABELS[k] || k}
                        </td>
                        <td style={{ padding: '8px 12px', color: '#475569', lineHeight: 1.55, wordBreak: 'break-word' }}>
                          {renderScalarValue(v)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        );
      })()}

      {/* 统一折叠原始 JSON */}
      <details style={{ marginTop: '14px' }}>
        <summary style={{ fontSize: '12px', color: 'var(--color-text-secondary)', cursor: 'pointer', userSelect: 'none' }}>
          查看原始 JSON 数据
        </summary>
        <JsonCopyBox data={raw} />
      </details>
    </div>
  );
}

export default function CheckPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();

  const initialMode: CheckMode = searchParams.get('mode') === 'project' ? 'project' : 'upload';

  const [checkMode, setCheckMode] = useState<CheckMode>(initialMode);
  const [loading, setLoading] = useState(false);
  const [results, setResults] = useState<Record<string, unknown> | null>(null);
  const [resultCheckType, setResultCheckType] = useState<CheckType>('fullCheck');
  const [fullCheckFilter, setFullCheckFilter] = useState<'all' | 'risk'>('all');
  const [expandedChecks, setExpandedChecks] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string>('');
  const [activeCheck, setActiveCheck] = useState<CheckType>('fullCheck');
  const [reports, setReports] = useState<Array<{ id: string; type: string; risk_level: string; created_at: string }>>([]);

  const [bidFile, setBidFile] = useState<File | null>(null);
  const [tenderFile, setTenderFile] = useState<File | null>(null);
  const bidFileRef = useRef<HTMLInputElement>(null);
  const tenderFileRef = useRef<HTMLInputElement>(null);

  // 项目模式：上传外部成稿的投标文件（type=bid 落库）
  const [projectBidFile, setProjectBidFile] = useState<File | null>(null);
  const [bidUploading, setBidUploading] = useState(false);
  const [bidUploadMsg, setBidUploadMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const projectBidFileRef = useRef<HTMLInputElement>(null);

  const { currentProjectId, projects, setCurrentProject } = useAppStore();
  const selectedProjectId = currentProjectId || '';
  const selectedProject = projects.find((p) => p.id === selectedProjectId) || null;

  useEffect(() => {
    const urlMode = searchParams.get('mode');
    if (urlMode === 'project' || urlMode === 'upload') {
      setCheckMode(urlMode);
    }
    const urlProjectId = searchParams.get('projectId');
    if (urlProjectId) {
      setCurrentProject(urlProjectId);
      const cleaned = new URLSearchParams(searchParams);
      cleaned.delete('projectId');
      setSearchParams(cleaned, { replace: true });
    }
  }, [searchParams, setCurrentProject, setSearchParams]);

  const handleSelectMode = (nextMode: CheckMode) => {
    setCheckMode(nextMode);
    setResults(null);
    setError('');
    const nextParams = new URLSearchParams(searchParams);
    nextParams.set('mode', nextMode);
    nextParams.delete('projectId');
    setSearchParams(nextParams, { replace: true });
  };

  const checkOptions: CheckOption[] = [
    { key: 'fullCheck', label: '全面检查', description: '15项核心检查(不含自查/风险评分等)', color: '#1a56db' },
    { key: 'compliance', label: '合规性检查', description: '逐条检查硬性要求响应', color: '#059669' },
    { key: 'disqualification', label: '废标项检查', description: '检查废标条款响应', color: '#dc2626' },
    { key: 'mandatoryReq', label: '★▲参数对照', description: '强制性参数逐条响应', color: '#dc2626' },
    { key: 'qualification', label: '资质核查', description: '证书有效期/名称/三证合一', color: '#d97706' },
    { key: 'deposit', label: '保证金核查', description: '金额/形式/到账/保函有效期', color: '#d97706' },
    { key: 'signature', label: '签章核查', description: '法人签字/公章/骑缝章/CA', color: '#d97706' },
    { key: 'validity', label: '有效期核查', description: '投标有效期/保函/资质/CA', color: '#475569' },
    { key: 'pricing', label: '报价核查', description: '限价/算术/大小写/安全区间', color: '#475569' },
    { key: 'consistency', label: '一致性校验', description: '跨章节数据一致性', color: '#0f766e' },
    { key: 'duplicate', label: '标书查重', description: '内部重复/模板痕迹检测', color: '#0f766e' },
    { key: 'docIntegrity', label: '文件完整性', description: '正副本/密封/页码/附件', color: '#be185d' },
    { key: 'fitScore', label: '贴合度评分', description: '内容贴合/针对性/通用套话', color: '#be185d' },
    { key: 'selfcheck', label: '废标自查', description: '20项自查清单', color: '#be185d' },
    { key: 'crossCheck', label: '交叉比对', description: '评分标准↔投标内容逐项对照', color: '#1a56db' },
    { key: 'aiTextCheck', label: 'AI文本检查', description: '拼写/标点/实体识别', color: '#059669' },
    { key: 'riskScore', label: '风险评分', description: '6维度加权综合风险评分', color: '#dc2626' },
    { key: 'sampleReport', label: '样品/检测报告', description: 'CMA/CNAS/检测项核查', color: '#d97706' },
    { key: 'jointBid', label: '联合投标协议', description: '联合体协议完整性核查', color: '#475569' },
    { key: 'ebidSubmit', label: '电子投标提交', description: 'OFD/PDF/CA签章核查', color: '#0f766e' },
    { key: 'pricingLogic', label: '报价逻辑闭环', description: '人天×单价/成本分配验证', color: '#be185d' },
  ];

  const handleProjectCheck = async () => {
    if (!selectedProjectId) return;
    setLoading(true);
    setError('');
    setResults(null);
    setExpandedChecks({});
    setFullCheckFilter('all');
    try {
      let res;
      switch (activeCheck) {
        case 'compliance': res = await checkApi.compliance(selectedProjectId); break;
        case 'disqualification': res = await checkApi.disqualification(selectedProjectId); break;
        case 'qualification': res = await checkApi.qualification(selectedProjectId); break;
        case 'pricing': res = await checkApi.pricing(selectedProjectId); break;
        case 'fitScore': res = await checkApi.fitScore(selectedProjectId); break;
        case 'selfcheck': res = await checkApi.selfcheck(selectedProjectId); break;
        case 'deposit': res = await checkApi.deposit(selectedProjectId); break;
        case 'signature': res = await checkApi.signature(selectedProjectId); break;
        case 'validity': res = await checkApi.validity(selectedProjectId); break;
        case 'consistency': res = await checkApi.consistency(selectedProjectId); break;
        case 'duplicate': res = await checkApi.duplicate(selectedProjectId); break;
        case 'mandatoryReq': res = await checkApi.mandatoryReq(selectedProjectId); break;
        case 'docIntegrity': res = await checkApi.docIntegrity(selectedProjectId); break;
        case 'aiTextCheck': res = await checkApi.aiTextCheck(selectedProjectId); break;
        case 'riskScore': res = await checkApi.riskScore(selectedProjectId); break;
        case 'crossCheck': res = await checkApi.crossCheck(selectedProjectId); break;
        case 'sampleReport': res = await checkApi.sampleReport(selectedProjectId); break;
        case 'jointBid': res = await checkApi.jointBid(selectedProjectId); break;
        case 'ebidSubmit': res = await checkApi.ebidSubmit(selectedProjectId); break;
        case 'pricingLogic': res = await checkApi.pricingLogic(selectedProjectId); break;
        case 'fullCheck':
        default: res = await checkApi.fullCheck(selectedProjectId); break;
      }
      setResultCheckType(activeCheck);
      setResults(res.data);
    } catch (e: unknown) {
      setError(getApiErrorMessage(e, '检查失败'));
    } finally {
      setLoading(false);
    }
  };

  const handleUploadCheck = async () => {
    if (!bidFile) {
      setError('请先上传投标文件');
      return;
    }
    setLoading(true);
    setError('');
    setResults(null);
    setExpandedChecks({});
    setFullCheckFilter('all');
    try {
      const res = await checkApi.uploadCheck(bidFile, tenderFile, activeCheck, selectedProjectId || currentProjectId || undefined);
      setResultCheckType(activeCheck);
      setResults(res.data);
    } catch (e: unknown) {
      setError(getApiErrorMessage(e, '检查失败'));
    } finally {
      setLoading(false);
    }
  };

  const handleUploadBid = async () => {
    if (!selectedProjectId || !projectBidFile) return;
    setBidUploading(true);
    setBidUploadMsg(null);
    try {
      const res = await checkApi.uploadBid(selectedProjectId, projectBidFile);
      const textLength = (res.data as { text_length?: number })?.text_length ?? 0;
      setBidUploadMsg({ type: 'success', text: `已入库（解析 ${textLength} 字符），检查将以该文件为准` });
      setProjectBidFile(null);
    } catch (e) {
      setBidUploadMsg({ type: 'error', text: getApiErrorMessage(e, '上传失败') });
    } finally {
      setBidUploading(false);
    }
  };

  const handleCheck = () => {
    if (checkMode === 'upload') {
      handleUploadCheck();
    } else {
      handleProjectCheck();
    }
  };

  const getRiskColor = (level: string) => {
    switch (level) {
      case 'high': return '#dc2626';
      case 'medium': return '#d97706';
      case 'low': return '#059669';
      default: return '#6b7280';
    }
  };

  const loadReports = async () => {
    if (!selectedProjectId) return;
    try {
      const res = await checkApi.listReports(selectedProjectId);
      setReports(res.data.reports || []);
    } catch (e) {
      console.error('加载报告列表失败', e);
    }
  };

  const handleExportReport = async (reportId: string, format: string = 'markdown') => {
    if (!selectedProjectId) return;
    try {
      const res = await checkApi.exportReport(selectedProjectId, reportId, format);
      const blob = new Blob([res.data as unknown as BlobPart], { type: 'text/markdown' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `check_report_${reportId.slice(0, 8)}.${format === 'markdown' ? 'md' : format === 'html' ? 'html' : 'json'}`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      console.error('导出报告失败', e);
    }
  };

  useEffect(() => {
    if (checkMode !== 'project') return;
    setResults(null);
    setError('');
    setBidUploadMsg(null);
    setProjectBidFile(null);
    if (selectedProjectId) {
      void loadReports();
    } else {
      setReports([]);
    }
  }, [selectedProjectId, checkMode]);

  const renderUploadZone = (
    label: string,
    file: File | null,
    setFileFn: (f: File | null) => void,
    ref: React.RefObject<HTMLInputElement | null>,
    accept: string,
    required: boolean,
  ) => (
    <div>
      <label style={{ fontSize: '13px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '6px' }}>
        {label} {required && <span style={{ color: '#dc2626' }}>*</span>}
      </label>
      <div
        onClick={() => ref.current?.click()}
        style={{
          border: `2px dashed ${file ? '#059669' : 'var(--color-border)'}`,
          borderRadius: '10px',
          padding: '20px',
          textAlign: 'center',
          cursor: 'pointer',
          background: file ? '#ecfdf5' : '#f8fafc',
          transition: 'all 0.2s',
        }}
      >
        <Upload size={24} color={file ? '#059669' : '#94a3b8'} style={{ margin: '0 auto 8px' }} />
        <div style={{ fontSize: '13px', fontWeight: 500 }}>
          {file ? file.name : '点击上传文件'}
        </div>
        {file && (
          <div style={{ fontSize: '11px', color: '#059669', marginTop: '4px' }}>
            {(file.size / 1024).toFixed(1)} KB
          </div>
        )}
        {!file && (
          <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', marginTop: '4px' }}>
            支持 .docx .pdf .txt .md 格式
          </div>
        )}
      </div>
      <input
        ref={ref}
        type="file"
        accept={accept}
        onChange={(e) => {
          if (e.target.files && e.target.files[0]) {
            setFileFn(e.target.files[0]);
          }
        }}
        style={{ display: 'none' }}
      />
      {file && (
        <button
          onClick={(e) => { e.stopPropagation(); setFileFn(null); }}
          style={{ marginTop: '4px', background: 'none', border: 'none', cursor: 'pointer', fontSize: '12px', color: '#dc2626' }}
        >
          移除文件
        </button>
      )}
    </div>
  );

  const renderFullCheckSummary = (data: Record<string, unknown>, fullRaw: Record<string, unknown>) => {
    const checks = Object.entries(data);
    let passCount = 0;
    let mediumCount = 0;
    let failCount = 0;
    let errorCount = 0;

    const checkItems = checks.map(([key, val]) => {
      const rawEntry = (val && typeof val === 'object' && !Array.isArray(val))
        ? (val as Record<string, unknown>)
        : { success: false, error: '返回格式异常' };
      const d = (rawEntry.data && typeof rawEntry.data === 'object' && !Array.isArray(rawEntry.data))
        ? (rawEntry.data as Record<string, unknown>)
        : {};
      const success = rawEntry.success !== false;
      const errText = typeof rawEntry.error === 'string' ? rawEntry.error : '';

      const normalized = normalizeCompareRows(d, key);
      let rowFailCnt = 0;
      let rowPartialCnt = 0;
      let rowTotalCnt = 0;
      if (normalized.mode === 'compare') {
        rowTotalCnt = normalized.rows.length;
        rowFailCnt = normalized.rows.filter((r) => r.bucket === 'fail').length;
        rowPartialCnt = normalized.rows.filter((r) => r.bucket === 'partial').length;
      } else if (normalized.mode === 'consistency') {
        rowTotalCnt = normalized.consistencyRows.length;
        rowFailCnt = normalized.consistencyRows.filter((c) => strVal(c, 'status').toLowerCase() === 'inconsistent').length;
        rowPartialCnt = normalized.consistencyRows.filter((c) => strVal(c, 'status').toLowerCase() === 'warning').length;
      }

      const riskLevel = strVal(d, 'risk_level', 'overall_risk').toLowerCase();
      const hasCritical = Boolean(d.has_critical_issues || d.disqualification_risk);
      const isHigh = success && (riskLevel === 'high' || riskLevel === 'critical' || hasCritical || rowFailCnt > 0);
      const isMedium = success && !isHigh && (riskLevel === 'medium' || rowPartialCnt > 0);

      if (!success) errorCount++;
      else if (isHigh) failCount++;
      else if (isMedium) mediumCount++;
      else passCount++;

      // 生成每行一行式摘要，方便用户不展开也能掌握关键信息
      let brief = '';
      if (!success) {
        brief = errText ? `失败：${errText}` : '检查执行异常';
      } else if (rowTotalCnt > 0) {
        const parts = [`共 ${rowTotalCnt} 项`];
        if (rowFailCnt > 0) parts.push(`${rowFailCnt} 项不满足`);
        if (rowPartialCnt > 0) parts.push(`${rowPartialCnt} 项待核实`);
        if (rowFailCnt === 0 && rowPartialCnt === 0) parts.push('全部通过');
        brief = parts.join(' · ');
      } else if (d.fit_score !== undefined) {
        brief = `贴合度得分：${String(d.fit_score)} 分`;
      } else if (d.duplicate_score !== undefined) {
        brief = `重复度：${String(d.duplicate_score)}%`;
      } else if (d.composite_score !== undefined) {
        brief = `综合风险分：${String(d.composite_score)} 分`;
      }

      const label = checkOptions.find((o) => o.key === key)?.label || key;
      const isAbnormal = !success || isHigh || isMedium;

      return { key, label, success, riskLevel, isHigh, isMedium, isAbnormal, brief, rawEntry };
    });

    const abnormalItems = checkItems.filter((item) => item.isAbnormal);
    const visibleItems = fullCheckFilter === 'risk' ? abnormalItems : checkItems;

    const toggleExpand = (key: string) => {
      setExpandedChecks((prev) => ({ ...prev, [key]: !prev[key] }));
    };

    const expandAllAbnormal = () => {
      const next: Record<string, boolean> = {};
      for (const item of abnormalItems) {
        next[item.key] = true;
      }
      setExpandedChecks(next);
    };

    const collapseAll = () => setExpandedChecks({});

    return (
      <div>
        {/* 汇总指标卡 */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '10px', marginBottom: '14px' }}>
          <div style={{ padding: '12px', background: '#ecfdf5', border: '1px solid #a7f3d0', borderRadius: '8px', textAlign: 'center' }}>
            <div style={{ fontSize: '24px', fontWeight: 700, color: '#059669' }}>{passCount}</div>
            <div style={{ fontSize: '11px', color: '#059669', fontWeight: 500 }}>通过</div>
          </div>
          <div style={{ padding: '12px', background: '#fffbeb', border: '1px solid #fde68a', borderRadius: '8px', textAlign: 'center' }}>
            <div style={{ fontSize: '24px', fontWeight: 700, color: '#d97706' }}>{mediumCount}</div>
            <div style={{ fontSize: '11px', color: '#b45309', fontWeight: 500 }}>中风险 / 警告</div>
          </div>
          <div style={{ padding: '12px', background: '#fef2f2', border: '1px solid #fecaca', borderRadius: '8px', textAlign: 'center' }}>
            <div style={{ fontSize: '24px', fontWeight: 700, color: '#dc2626' }}>{failCount}</div>
            <div style={{ fontSize: '11px', color: '#dc2626', fontWeight: 500 }}>高风险 / 存在问题</div>
          </div>
          <div style={{ padding: '12px', background: '#f8fafc', border: '1px solid var(--color-border)', borderRadius: '8px', textAlign: 'center' }}>
            <div style={{ fontSize: '24px', fontWeight: 700, color: '#64748b' }}>{errorCount}</div>
            <div style={{ fontSize: '11px', color: '#64748b', fontWeight: 500 }}>执行异常</div>
          </div>
        </div>

        {/* 顶部筛选与展开控制栏 */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px', flexWrap: 'wrap', gap: '8px' }}>
          <div style={{ display: 'flex', gap: '6px' }}>
            <button
              onClick={() => setFullCheckFilter('all')}
              style={{
                padding: '5px 12px',
                borderRadius: '999px',
                fontSize: '12px',
                fontWeight: 500,
                cursor: 'pointer',
                border: fullCheckFilter === 'all' ? '1px solid #1e293b' : '1px solid var(--color-border)',
                background: fullCheckFilter === 'all' ? '#1e293b' : 'white',
                color: fullCheckFilter === 'all' ? 'white' : '#475569',
              }}
            >
              全部检查项 ({checkItems.length})
            </button>
            <button
              onClick={() => setFullCheckFilter('risk')}
              style={{
                padding: '5px 12px',
                borderRadius: '999px',
                fontSize: '12px',
                fontWeight: 500,
                cursor: 'pointer',
                border: fullCheckFilter === 'risk' ? '1px solid #dc2626' : '1px solid var(--color-border)',
                background: fullCheckFilter === 'risk' ? '#dc2626' : 'white',
                color: fullCheckFilter === 'risk' ? 'white' : '#dc2626',
              }}
            >
              仅看高风险/异常项 ({abnormalItems.length})
            </button>
          </div>
          <div style={{ display: 'flex', gap: '6px' }}>
            {abnormalItems.length > 0 && (
              <button
                onClick={expandAllAbnormal}
                style={{ padding: '4px 10px', borderRadius: '6px', border: '1px solid var(--color-border)', background: 'white', color: '#334155', fontSize: '11px', cursor: 'pointer' }}
              >
                展开全部异常项
              </button>
            )}
            {Object.values(expandedChecks).some(Boolean) && (
              <button
                onClick={collapseAll}
                style={{ padding: '4px 10px', borderRadius: '6px', border: '1px solid var(--color-border)', background: 'white', color: '#64748b', fontSize: '11px', cursor: 'pointer' }}
              >
                全部收起
              </button>
            )}
          </div>
        </div>

        <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', marginBottom: '8px' }}>
          点击任意检查项即可内联展开逐点对比明细表，无需切换重跑单项。
        </div>

        {/* 可展开的检查项列表 */}
        {visibleItems.length > 0 ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            {visibleItems.map((item) => {
              const isExpanded = Boolean(expandedChecks[item.key]);
              const accentColor = !item.success ? '#d97706' : item.isHigh ? '#dc2626' : item.isMedium ? '#d97706' : '#059669';
              const badgeBg = !item.success ? '#fffbeb' : item.isHigh ? '#fef2f2' : item.isMedium ? '#fffbeb' : '#ecfdf5';
              const badgeText = !item.success ? '执行异常' : item.isHigh ? '高风险' : item.isMedium ? '中风险/警告' : '通过';

              return (
                <div
                  key={item.key}
                  style={{
                    border: '1px solid var(--color-border)',
                    borderRadius: '8px',
                    borderLeft: `4px solid ${accentColor}`,
                    overflow: 'hidden',
                    background: 'white',
                  }}
                >
                  <div
                    onClick={() => toggleExpand(item.key)}
                    style={{
                      padding: '11px 14px',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: '12px',
                      cursor: 'pointer',
                      background: isExpanded ? '#f8fafc' : 'white',
                      transition: 'background 0.15s',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0, flex: 1 }}>
                      {isExpanded ? <ChevronDown size={16} color="#64748b" /> : <ChevronRight size={16} color="#64748b" />}
                      {!item.success ? (
                        <AlertTriangle size={16} color="#d97706" style={{ flexShrink: 0 }} />
                      ) : item.isHigh ? (
                        <XCircle size={16} color="#dc2626" style={{ flexShrink: 0 }} />
                      ) : item.isMedium ? (
                        <AlertTriangle size={16} color="#d97706" style={{ flexShrink: 0 }} />
                      ) : (
                        <CheckCircle2 size={16} color="#059669" style={{ flexShrink: 0 }} />
                      )}
                      <span style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text)' }}>{item.label}</span>
                      {item.brief && (
                        <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {item.brief}
                        </span>
                      )}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
                      <span
                        style={{
                          fontSize: '11px',
                          fontWeight: 600,
                          padding: '2px 9px',
                          borderRadius: '999px',
                          background: badgeBg,
                          color: accentColor,
                        }}
                      >
                        {badgeText}
                      </span>
                      <span style={{ fontSize: '11px', color: '#2563eb' }}>
                        {isExpanded ? '收起' : '查看明细'}
                      </span>
                    </div>
                  </div>

                  {isExpanded && (
                    <div style={{ padding: '14px 16px', borderTop: '1px solid var(--color-border)', background: '#fcfcfd' }}>
                      <StructuredCheckView raw={item.rawEntry} checkType={item.key} compact />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <div style={{ padding: '28px', textAlign: 'center', color: '#059669', fontSize: '13px', background: '#ecfdf5', borderRadius: '8px', border: '1px solid #a7f3d0' }}>
            当前没有高风险或异常检查项，全部检查均已通过！
          </div>
        )}

        <details style={{ marginTop: '14px' }}>
          <summary style={{ fontSize: '12px', color: 'var(--color-text-secondary)', cursor: 'pointer', userSelect: 'none' }}>
            查看全面检查完整原始 JSON 数据
          </summary>
          <JsonCopyBox data={fullRaw} />
        </details>
      </div>
    );
  };

  const renderSingleCheckResult = (raw: Record<string, unknown>, checkType: CheckType) => (
    <StructuredCheckView key={checkType} raw={raw} checkType={checkType} />
  );

  return (
    <div className="page-fade-in">
      {/* 独立工具头部卡片 */}
      <div
        className="step-slide-in"
        style={{
          background: 'var(--color-surface)',
          borderRadius: '14px',
          padding: '20px 24px',
          border: '1px solid var(--color-border)',
          marginBottom: '20px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '16px',
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '16px', flex: 1 }}>
          <div
            style={{
              width: '44px',
              height: '44px',
              borderRadius: '12px',
              background: 'linear-gradient(135deg, #d97706, #b45309)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
              boxShadow: '0 4px 12px rgba(217,119,6,0.25)',
            }}
          >
            <ShieldCheck size={22} color="white" />
          </div>
          <div style={{ flex: 1 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '4px' }}>
              <h2 style={{ fontSize: '17px', fontWeight: 700, color: 'var(--color-text)', margin: 0 }}>标书合规审查</h2>
              <span
                style={{
                  fontSize: '11px',
                  padding: '2px 8px',
                  borderRadius: '6px',
                  background: '#fffbeb',
                  color: '#d97706',
                  border: '1px solid #fde68a',
                  fontWeight: 600,
                }}
              >
                独立工具
              </span>
            </div>
            <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', margin: 0 }}>
              面向外部已有标书或站内生成项目，提供 21 项合规性、废标红线、★▲ 参数偏离与交叉比对审查
            </p>
          </div>
        </div>
        {checkMode === 'project' && (
          <button
            onClick={() => {
              if (selectedProjectId) setCurrentProject(selectedProjectId);
              navigate('/export');
            }}
            style={{
              padding: '8px 14px',
              background: '#f0fdfa',
              color: '#0f766e',
              border: '1px solid #99f6e4',
              borderRadius: '8px',
              cursor: 'pointer',
              fontSize: '12px',
              fontWeight: 600,
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              flexShrink: 0,
            }}
          >
            检查无误？前往「标书导出」 <ArrowRight size={13} />
          </button>
        )}
      </div>

      {/* 两个自解释场景模式卡片 */}
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '14px', marginBottom: '20px' }}>
        <div
          onClick={() => handleSelectMode('upload')}
          style={{
            padding: '16px 18px',
            borderRadius: '12px',
            border: `2px solid ${checkMode === 'upload' ? '#d97706' : 'var(--color-border)'}`,
            background: checkMode === 'upload' ? '#fffbeb' : 'var(--color-surface)',
            cursor: 'pointer',
            transition: 'all 0.15s ease',
            boxShadow: checkMode === 'upload' ? '0 2px 10px rgba(217,119,6,0.12)' : 'none',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <div
                style={{
                  width: '30px',
                  height: '30px',
                  borderRadius: '8px',
                  background: checkMode === 'upload' ? '#d97706' : '#f1f5f9',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <Upload size={15} color={checkMode === 'upload' ? 'white' : '#64748b'} />
              </div>
              <span style={{ fontSize: '14px', fontWeight: 700, color: checkMode === 'upload' ? '#92400e' : 'var(--color-text)' }}>
                模式一：外部标书招投标对比
              </span>
            </div>
            {checkMode === 'upload' && (
              <span style={{ fontSize: '11px', padding: '2px 8px', borderRadius: '999px', background: '#d97706', color: 'white', fontWeight: 600 }}>
                当前模式
              </span>
            )}
          </div>
          <p style={{ fontSize: '12px', color: checkMode === 'upload' ? '#78350f' : 'var(--color-text-secondary)', margin: 0, lineHeight: 1.6 }}>
            适合审查您自己在线下编写好的标书。上传『投标文件 + 招标文件』逐条核查合规性、废标红线与 ★▲ 参数偏离；仅上传投标文件可做查重、报价核验与 AI 文本检查。
          </p>
        </div>

        <div
          onClick={() => handleSelectMode('project')}
          style={{
            padding: '16px 18px',
            borderRadius: '12px',
            border: `2px solid ${checkMode === 'project' ? '#059669' : 'var(--color-border)'}`,
            background: checkMode === 'project' ? '#ecfdf5' : 'var(--color-surface)',
            cursor: 'pointer',
            transition: 'all 0.15s ease',
            boxShadow: checkMode === 'project' ? '0 2px 10px rgba(5,150,105,0.12)' : 'none',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <div
                style={{
                  width: '30px',
                  height: '30px',
                  borderRadius: '8px',
                  background: checkMode === 'project' ? '#059669' : '#f1f5f9',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <FolderOpen size={15} color={checkMode === 'project' ? 'white' : '#64748b'} />
              </div>
              <span style={{ fontSize: '14px', fontWeight: 700, color: checkMode === 'project' ? '#065f46' : 'var(--color-text)' }}>
                模式二：站内项目生成标书自检
              </span>
            </div>
            {checkMode === 'project' && (
              <span style={{ fontSize: '11px', padding: '2px 8px', borderRadius: '999px', background: '#059669', color: 'white', fontWeight: 600 }}>
                当前模式
              </span>
            )}
          </div>
          <p style={{ fontSize: '12px', color: checkMode === 'project' ? '#065f46' : 'var(--color-text-secondary)', margin: 0, lineHeight: 1.6 }}>
            适合检查站内『Step 1 招标解读 + Step 2 投标生成』产出的标书。系统自动读取已解析的招标要求与已生成的各章正文进行对比审核（无需重复上传文件）。
          </p>
        </div>
      </div>

      {checkMode === 'upload' && (
        <div style={{ background: 'var(--color-surface)', borderRadius: '12px', padding: '24px', border: '1px solid var(--color-border)', marginBottom: '20px' }}>
          <h3 style={{ fontSize: '16px', fontWeight: 600, marginBottom: '16px' }}>上传标书文件</h3>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '20px' }}>
            {renderUploadZone('投标文件（必填）', bidFile, setBidFile, bidFileRef, '.docx,.pdf,.txt,.md', true)}
            {renderUploadZone('招标文件（可选）', tenderFile, setTenderFile, tenderFileRef, '.docx,.pdf,.txt,.md', false)}
          </div>
          <div style={{ marginTop: '12px', padding: '10px', background: '#f0f9ff', borderRadius: '6px', fontSize: '12px', color: '#1e40af' }}>
            💡 上传招标文件后可进行合规性检查、废标项检查、★▲参数对照等需要对照招标文件的检查项。仅上传投标文件时，可进行标书查重、AI文本检查、报价核查等。
          </div>
        </div>
      )}

      {checkMode === 'project' && (
        <div style={{ background: 'var(--color-surface)', borderRadius: '12px', padding: '20px 24px', border: '1px solid var(--color-border)', marginBottom: '20px' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' }}>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <h3 style={{ fontSize: '14px', fontWeight: 600, margin: 0 }}>站内项目自检上下文</h3>
                {selectedProject ? (
                  <span
                    style={{
                      fontSize: '12px',
                      padding: '2px 10px',
                      borderRadius: '999px',
                      background: '#ecfdf5',
                      color: '#047857',
                      border: '1px solid #a7f3d0',
                      fontWeight: 600,
                    }}
                  >
                    当前项目：{selectedProject.name}
                  </span>
                ) : (
                  <span
                    style={{
                      fontSize: '12px',
                      padding: '2px 10px',
                      borderRadius: '999px',
                      background: '#fffbeb',
                      color: '#b45309',
                      border: '1px solid #fde68a',
                      fontWeight: 600,
                    }}
                  >
                    未选择项目（请在顶部导航栏选择）
                  </span>
                )}
              </div>
              <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)', margin: '5px 0 0' }}>
                直接跟随顶部导航栏所选项目，自动关联该项目已解析的招标文件与「投标生成」已产出的正文内容，无需重复上传。
              </p>
            </div>
            <button
              onClick={() => navigate('/export')}
              style={{
                padding: '6px 12px',
                background: 'white',
                color: '#0f766e',
                border: '1px solid #99f6e4',
                borderRadius: '6px',
                cursor: 'pointer',
                fontSize: '12px',
                fontWeight: 600,
                display: 'inline-flex',
                alignItems: 'center',
                gap: '4px',
              }}
            >
              检查无误？前往「标书导出」 →
            </button>
          </div>

          <details style={{ marginTop: '14px', paddingTop: '12px', borderTop: '1px dashed var(--color-border)' }}>
            <summary style={{ fontSize: '12px', fontWeight: 600, color: 'var(--color-text-secondary)', cursor: 'pointer', userSelect: 'none' }}>
              上传外部成稿覆盖项目正文（高级可选）
            </summary>
            <div style={{ marginTop: '12px' }}>
              <div style={{ display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' }}>
                <input
                  ref={projectBidFileRef}
                  type="file"
                  accept=".docx,.pdf,.txt,.md"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    if (e.target.files && e.target.files[0]) setProjectBidFile(e.target.files[0]);
                  }}
                />
                <button
                  onClick={() => projectBidFileRef.current?.click()}
                  disabled={!selectedProjectId || bidUploading}
                  style={{
                    padding: '6px 14px',
                    background: selectedProjectId ? '#2563eb' : '#94a3b8',
                    color: 'white',
                    border: 'none',
                    borderRadius: '6px',
                    cursor: selectedProjectId && !bidUploading ? 'pointer' : 'not-allowed',
                    fontSize: '13px',
                  }}
                >
                  {bidUploading ? '上传中...' : '选择投标文件'}
                </button>
                {projectBidFile && <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>{projectBidFile.name}</span>}
                {projectBidFile && (
                  <button
                    onClick={handleUploadBid}
                    disabled={bidUploading}
                    style={{
                      padding: '6px 14px',
                      background: '#059669',
                      color: 'white',
                      border: 'none',
                      borderRadius: '6px',
                      cursor: bidUploading ? 'not-allowed' : 'pointer',
                      fontSize: '13px',
                    }}
                  >
                    上传到项目
                  </button>
                )}
              </div>
              <div style={{ marginTop: '8px', fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                {bidUploadMsg ? (
                  <span style={{ color: bidUploadMsg.type === 'success' ? '#059669' : '#dc2626' }}>{bidUploadMsg.text}</span>
                ) : (
                  '仅在您已线下修改定稿并希望以该文件替代站内章节正文参与本项目审查时使用；一般场景请直接跳过。'
                )}
              </div>
            </div>
          </details>
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: '10px', marginBottom: '20px' }}>
        {checkOptions.map(opt => {
          const needsTender = ['compliance', 'disqualification', 'mandatoryReq', 'crossCheck', 'fitScore'].includes(opt.key);
          const disabled = checkMode === 'upload' && needsTender && !tenderFile;

          return (
            <div
              key={opt.key}
              onClick={() => { if (!disabled) setActiveCheck(opt.key); }}
              style={{
                padding: '12px',
                borderRadius: '8px',
                border: `2px solid ${activeCheck === opt.key ? opt.color : 'var(--color-border)'}`,
                background: activeCheck === opt.key ? `${opt.color}10` : disabled ? '#f9fafb' : 'var(--color-surface)',
                cursor: disabled ? 'not-allowed' : 'pointer',
                transition: 'all 0.15s',
                opacity: disabled ? 0.5 : 1,
              }}
            >
              <div style={{ fontSize: '13px', fontWeight: 600, color: activeCheck === opt.key ? opt.color : disabled ? '#9ca3af' : 'var(--color-text)' }}>
                {opt.label}
              </div>
              <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', marginTop: '4px' }}>
                {opt.description}
              </div>
              {disabled && (
                <div style={{ fontSize: '10px', color: '#d97706', marginTop: '2px' }}>需上传招标文件</div>
              )}
            </div>
          );
        })}
      </div>

      <button
        onClick={handleCheck}
        disabled={loading || (checkMode === 'project' && !selectedProjectId) || (checkMode === 'upload' && !bidFile)}
        style={{
          width: '100%',
          padding: '12px',
          background: checkOptions.find(o => o.key === activeCheck)?.color || 'var(--color-primary)',
          color: 'white',
          border: 'none',
          borderRadius: '8px',
          cursor: loading || (checkMode === 'project' && !selectedProjectId) || (checkMode === 'upload' && !bidFile) ? 'not-allowed' : 'pointer',
          fontSize: '14px',
          fontWeight: 600,
          opacity: (checkMode === 'project' && !selectedProjectId) || (checkMode === 'upload' && !bidFile) ? 0.5 : 1,
          marginBottom: '20px',
        }}
      >
        {loading ? '检查中...' : `运行${checkOptions.find(o => o.key === activeCheck)?.label || '检查'}`}
      </button>

      {results && (
        <div style={{ background: 'var(--color-surface)', borderRadius: '12px', padding: '24px', border: '1px solid var(--color-border)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px', flexWrap: 'wrap', gap: '8px' }}>
            <h3 style={{ fontSize: '16px', fontWeight: 600 }}>
              检查结果 · {checkOptions.find(o => o.key === resultCheckType)?.label || resultCheckType}
              {(results as Record<string, unknown>).source === 'upload' && (
                <span style={{ fontSize: '12px', fontWeight: 400, color: 'var(--color-text-secondary)', marginLeft: '8px' }}>
                  来源：上传文件
                  {typeof (results as Record<string, unknown>).bid_filename === 'string' && `（${String((results as Record<string, unknown>).bid_filename)}）`}
                </span>
              )}
            </h3>
          </div>

          {resultCheckType === 'fullCheck' && typeof results === 'object' && results !== null && 'data' in results && results.data && typeof results.data === 'object' && !Array.isArray(results.data)
            ? renderFullCheckSummary(results.data as Record<string, unknown>, results as Record<string, unknown>)
            : renderSingleCheckResult(results as Record<string, unknown>, resultCheckType)}
        </div>
      )}

      {error && (
        <div style={{ marginTop: '16px', padding: '12px', background: '#fef2f2', borderRadius: '8px', color: '#dc2626', fontSize: '13px', display: 'flex', alignItems: 'center', gap: '8px' }}>
          <AlertTriangle size={16} /> {error}
        </div>
      )}

      {checkMode === 'project' && reports.length > 0 && (
        <div style={{ marginTop: '20px', background: 'var(--color-surface)', borderRadius: '12px', padding: '24px', border: '1px solid var(--color-border)' }}>
          <h3 style={{ fontSize: '16px', fontWeight: 600, marginBottom: '12px' }}>检查报告</h3>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            {reports.map(report => (
              <div key={report.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '12px', border: '1px solid var(--color-border)', borderRadius: '8px' }}>
                <div>
                  <span style={{ fontSize: '13px', fontWeight: 500 }}>{report.type}</span>
                  <span style={{ fontSize: '12px', color: getRiskColor(report.risk_level), marginLeft: '8px' }}>
                    {report.risk_level === 'high' ? '高风险' : report.risk_level === 'medium' ? '中风险' : '低风险'}
                  </span>
                  <span style={{ fontSize: '11px', color: 'var(--color-text-secondary)', marginLeft: '8px' }}>
                    {report.created_at ? new Date(report.created_at).toLocaleString() : ''}
                  </span>
                </div>
                <div style={{ display: 'flex', gap: '6px' }}>
                  <button onClick={() => handleExportReport(report.id, 'markdown')} style={{ padding: '4px 10px', background: '#059669', color: 'white', border: 'none', borderRadius: '4px', cursor: 'pointer', fontSize: '11px', display: 'flex', alignItems: 'center', gap: '4px' }}>
                    <Download size={10} /> Markdown
                  </button>
                  <button onClick={() => handleExportReport(report.id, 'html')} style={{ padding: '4px 10px', background: '#2563eb', color: 'white', border: 'none', borderRadius: '4px', cursor: 'pointer', fontSize: '11px', display: 'flex', alignItems: 'center', gap: '4px' }}>
                    <Download size={10} /> HTML
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
