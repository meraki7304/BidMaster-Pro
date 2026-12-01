import { useState, useEffect, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { ShieldCheck, AlertTriangle, CheckCircle2, XCircle, Download, Upload, FolderOpen, ChevronDown, ChevronRight, Search, ArrowLeftRight, Info, X, ArrowRight, RefreshCw, ClipboardCheck, Loader2, Lock, Trash2, Eye } from 'lucide-react';
import { checkApi, tasksApi, getApiErrorMessage, type BackgroundTaskResponse } from '../services/api';
import { useAppStore } from '../stores/appStore';
import { useTaskStore } from '../stores/taskStore';
import { getProjectWorkflowState } from '../utils/workflow';
import PageHelpGuide from '../components/common/PageHelpGuide';
import Tooltip from '../components/common/Tooltip';
import { useResponsive } from '../hooks/useResponsive';

type CheckType = 'fullCheck' | 'compliance' | 'disqualification' | 'qualification' | 'pricing' | 'fitScore' | 'selfcheck' | 'deposit' | 'signature' | 'validity' | 'consistency' | 'duplicate' | 'mandatoryReq' | 'docIntegrity' | 'aiTextCheck' | 'riskScore' | 'crossCheck' | 'sampleReport' | 'jointBid' | 'ebidSubmit' | 'pricingLogic';
type CheckMode = 'project' | 'upload';

const CHECK_MODE_STORAGE_KEY = 'bidmaster:check_mode';

function readStoredCheckMode(): CheckMode | null {
  try {
    if (typeof sessionStorage === 'undefined') return null;
    const raw = sessionStorage.getItem(CHECK_MODE_STORAGE_KEY);
    return raw === 'project' || raw === 'upload' ? raw : null;
  } catch {
    return null;
  }
}

function writeStoredCheckMode(mode: CheckMode): void {
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(CHECK_MODE_STORAGE_KEY, mode);
    }
  } catch {
    // 忽略存储限制
  }
}

const REPORT_TYPE_LABELS: Record<string, string> = {
  full_check: '全面检查',
  fullCheck: '全面检查',
  upload_full_check: '全面检查',
  compliance: '合规性检查',
  disqualification: '废标项检查',
  qualification: '资质核查',
  pricing: '报价核查',
  fit_score: '贴合度评分',
  fitScore: '贴合度评分',
  selfcheck: '废标自查',
  deposit: '保证金核查',
  signature: '签章核查',
  validity: '有效期核查',
  consistency: '一致性校验',
  duplicate: '标书查重',
  mandatory: '★▲参数对照',
  mandatoryReq: '★▲参数对照',
  doc_integrity: '文件完整性',
  docIntegrity: '文件完整性',
  ai_text: 'AI文本检查',
  aiTextCheck: 'AI文本检查',
  risk_score: '风险评分',
  riskScore: '风险评分',
  cross_check: '交叉比对',
  crossCheck: '交叉比对',
  sample_report: '样品/检测报告',
  sampleReport: '样品/检测报告',
  joint_bid: '联合投标协议',
  jointBid: '联合投标协议',
  ebid_submit: '电子投标提交',
  ebidSubmit: '电子投标提交',
  pricing_logic: '报价逻辑闭环',
  pricingLogic: '报价逻辑闭环',
  format: '版式格式检查',
};

const BACKEND_TYPE_TO_CHECK_TYPE: Record<string, CheckType> = {
  full_check: 'fullCheck',
  fullCheck: 'fullCheck',
  upload_full_check: 'fullCheck',
  compliance: 'compliance',
  disqualification: 'disqualification',
  qualification: 'qualification',
  pricing: 'pricing',
  fit_score: 'fitScore',
  fitScore: 'fitScore',
  selfcheck: 'selfcheck',
  deposit: 'deposit',
  signature: 'signature',
  validity: 'validity',
  consistency: 'consistency',
  duplicate: 'duplicate',
  mandatory: 'mandatoryReq',
  mandatoryReq: 'mandatoryReq',
  doc_integrity: 'docIntegrity',
  docIntegrity: 'docIntegrity',
  ai_text: 'aiTextCheck',
  aiTextCheck: 'aiTextCheck',
  risk_score: 'riskScore',
  riskScore: 'riskScore',
  cross_check: 'crossCheck',
  crossCheck: 'crossCheck',
  sample_report: 'sampleReport',
  sampleReport: 'sampleReport',
  joint_bid: 'jointBid',
  jointBid: 'jointBid',
  ebid_submit: 'ebidSubmit',
  ebidSubmit: 'ebidSubmit',
  pricing_logic: 'pricingLogic',
  pricingLogic: 'pricingLogic',
};

function getReportTypeLabel(rawType?: string | null): string {
  const key = String(rawType || '').trim();
  if (!key) return '检查报告';
  return REPORT_TYPE_LABELS[key] || REPORT_TYPE_LABELS[key.toLowerCase()] || key;
}

function mapBackendReportTypeToCheckType(rawType?: string | null): CheckType {
  const key = String(rawType || '').trim();
  if (!key) return 'compliance';
  return BACKEND_TYPE_TO_CHECK_TYPE[key] || BACKEND_TYPE_TO_CHECK_TYPE[key.toLowerCase()] || 'compliance';
}

function toProgressPct(raw: unknown): number {
  const n = Number(raw ?? 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(100, Math.round(n <= 1 ? n * 100 : n));
}

function resolveCheckTypeFromTask(
  task: { task_type?: string; meta?: Record<string, any> } | null | undefined,
): CheckType {
  if (!task) return 'fullCheck';
  if (task.task_type === 'selfcheck_rerun') return 'selfcheck';
  if (task.task_type === 'full_check' || task.task_type === 'upload_full_check') return 'fullCheck';
  const metaType = task.meta?.check_type;
  if (typeof metaType === 'string' && metaType.trim()) {
    return mapBackendReportTypeToCheckType(metaType);
  }
  return 'fullCheck';
}

function resolveTaskTitle(
  task: { task_type?: string; meta?: Record<string, any> } | null | undefined,
  fallbackCheckType: CheckType,
): string {
  if (typeof task?.meta?.label === 'string' && task.meta.label.trim()) {
    return task.meta.label.trim();
  }
  if (task?.task_type === 'selfcheck_rerun') return '废标自查补跑';
  return getReportTypeLabel(fallbackCheckType);
}

function normalizeReportDetailToResults(
  detail: Record<string, unknown>,
  checkType: CheckType,
): Record<string, unknown> {
  const rawResults =
    detail.results && typeof detail.results === 'object' && !Array.isArray(detail.results)
      ? (detail.results as Record<string, unknown>)
      : detail.data && typeof detail.data === 'object' && !Array.isArray(detail.data)
        ? (detail.data as Record<string, unknown>)
        : detail;
  if (
    checkType === 'fullCheck' &&
    'data' in rawResults &&
    rawResults.data &&
    typeof rawResults.data === 'object' &&
    !Array.isArray(rawResults.data)
  ) {
    return rawResults;
  }
  return {
    success: true,
    data: rawResults,
  };
}

interface ReportMetaBanner {
  reportId?: string;
  typeLabel?: string;
  createdAt?: string | null;
  source?: 'latest_report' | 'history_click' | 'task_recovery' | 'live';
}

interface CheckPageSnapshot {
  results?: Record<string, unknown> | null;
  resultCheckType?: CheckType;
  activeCheck?: CheckType;
  bidFileName?: string | null;
  tenderFileName?: string | null;
  singleCheckLoading?: boolean;
  singleCheckLabel?: string;
  singleCheckStartedAt?: number;
  reportMeta?: ReportMetaBanner | null;
  error?: string | null;
  bgCompletedAt?: number;
}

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
  // C3 五维综合风控
  disqualification: '废标与资格红线',
  pricing: '报价合规与逻辑',
  consistency: '跨章一致性与查重',
  formality: '签章与形式规范',
  quality: '文本质量与贴合度',
  // 贴合度与旧维度兼容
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
  sequence_matcher: '段落文字相似度',
  jaccard: '词汇重合度',
  ngram_overlap: '短语重复率',
  generic_phrase_count: '通用套话命中数',
  deterministic_starred_count: '原文★▲条款扫描数',
  budget_display: '招标预算/限价',
  summary: '核查汇总',
  veto: '是否触发一票否决',
  veto_reasons: '一票否决原因',
  coverage: '已评估维度覆盖',
  blocking_reasons: '投递阻断原因',
  manual_confirm_required: '待人工确认项',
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

function RiskRadarChart({ entries }: { entries: Array<{ label: string; score: number }> }) {
  if (entries.length < 3) return null;
  const size = 210;
  const cx = size / 2;
  const cy = size / 2;
  const radius = 72;
  const count = entries.length;

  const pointAt = (idx: number, ratio: number) => {
    const angle = -Math.PI / 2 + (idx * 2 * Math.PI) / count;
    return {
      x: cx + Math.cos(angle) * radius * ratio,
      y: cy + Math.sin(angle) * radius * ratio,
    };
  };

  const rings = [0.25, 0.5, 0.75, 1];
  const dataPoints = entries.map((e, i) => pointAt(i, Math.min(1, Math.max(0.05, e.score / 100))));
  const polyPath = dataPoints.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');

  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} style={{ flexShrink: 0 }} aria-label="五维风险雷达图">
      {rings.map((r) => {
        const pts = entries.map((_, i) => pointAt(i, r)).map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
        return (
          <polygon
            key={r}
            points={pts}
            fill="none"
            stroke="var(--color-border)"
            strokeWidth="1"
            strokeDasharray={r < 1 ? '2,2' : undefined}
          />
        );
      })}
      {entries.map((entry, idx) => {
        const end = pointAt(idx, 1);
        const lbl = pointAt(idx, 1.24);
        return (
          <g key={entry.label}>
            <line x1={cx} y1={cy} x2={end.x} y2={end.y} stroke="var(--color-border)" strokeWidth="1" />
            <text
              x={lbl.x}
              y={lbl.y}
              textAnchor="middle"
              dominantBaseline="middle"
              fontSize="10"
              fill="var(--color-text-secondary)"
            >
              {entry.label.slice(0, 6)}
            </text>
          </g>
        );
      })}
      <polygon points={polyPath} fill="rgba(220, 38, 38, 0.16)" stroke="#dc2626" strokeWidth="1.8" />
      {dataPoints.map((p, idx) => (
        <circle key={idx} cx={p.x} cy={p.y} r="3" fill="#dc2626" />
      ))}
    </svg>
  );
}

const MANUAL_SELFCHECK_IDS = new Set(['SC-04', 'SC-11', 'SC-12', 'SC-19']);

interface SelfcheckFlatItem {
  id: string;
  category: string;
  name: string;
  status: 'pass' | 'fail' | 'pending' | 'manual';
  isManualItem: boolean;
  detail: string;
  suggestion: string;
}

function extractSelfcheckItems(payload: Record<string, unknown>): SelfcheckFlatItem[] {
  const out: SelfcheckFlatItem[] = [];
  const pushOne = (raw: Record<string, unknown>, category: string, idx: number) => {
    const id = strVal(raw, 'id', 'code', 'item_id') || `SC-${String(idx + 1).padStart(2, '0')}`;
    const name = strVal(raw, 'name', 'title', 'check_name', 'item', 'requirement', 'content') || id;
    const rawSt = strVal(raw, 'status').toLowerCase();
    const isManualItem =
      MANUAL_SELFCHECK_IDS.has(id) ||
      rawSt === 'manual' ||
      raw.requires_manual === true ||
      raw.manual === true;
    let status: 'pass' | 'fail' | 'pending' | 'manual' = 'pending';
    if (rawSt === 'pass' || rawSt === 'passed' || rawSt === 'ok' || rawSt === 'confirmed') status = 'pass';
    else if (rawSt === 'fail' || rawSt === 'failed' || rawSt === 'error') status = 'fail';
    else if (rawSt === 'manual' || raw.requires_manual === true || raw.manual === true) status = 'manual';
    else status = 'pending';
    out.push({
      id,
      category: category || strVal(raw, 'category'),
      name,
      status,
      isManualItem,
      detail: strVal(raw, 'detail', 'reason', 'evidence', 'message'),
      suggestion: strVal(raw, 'suggestion', 'action'),
    });
  };

  if (Array.isArray(payload.categories)) {
    let idx = 0;
    for (const cat of payload.categories) {
      if (cat && typeof cat === 'object') {
        const catObj = cat as Record<string, unknown>;
        const catName = strVal(catObj, 'category', 'name');
        if (Array.isArray(catObj.items)) {
          for (const sub of catObj.items) {
            if (sub && typeof sub === 'object') {
              pushOne(sub as Record<string, unknown>, catName, idx++);
            }
          }
        }
      }
    }
  } else if (Array.isArray(payload.items)) {
    payload.items.forEach((sub, idx) => {
      if (sub && typeof sub === 'object') {
        pushOne(sub as Record<string, unknown>, '', idx);
      }
    });
  }
  return out;
}

function StructuredCheckView({
  raw,
  checkType,
  compact = false,
  onSaveSelfcheckManual,
  onRerunSelfcheckMissing,
  selfcheckBusy = false,
}: {
  raw: unknown;
  checkType?: string;
  compact?: boolean;
  onSaveSelfcheckManual?: (confirmations: Record<string, boolean>) => Promise<void>;
  onRerunSelfcheckMissing?: () => Promise<void>;
  selfcheckBusy?: boolean;
}) {
  const { isMobile } = useResponsive();
  const [statusFilter, setStatusFilter] = useState<'all' | StatusBucket>('all');
  const [selfcheckFilter, setSelfcheckFilter] = useState<'all' | 'pass' | 'fail' | 'pending' | 'manual'>('all');
  const [manualChecked, setManualChecked] = useState<Record<string, boolean>>({});
  const [searchQuery, setSearchQuery] = useState('');

  const { payload, failed, errorMessage, warnings } = unwrapCheckPayload(raw);
  const normalized = normalizeCompareRows(payload, checkType);
  const isSelfcheckMode =
    checkType === 'selfcheck' ||
    (payload.can_submit !== undefined && (Array.isArray(payload.categories) || Array.isArray(payload.items)));

  // 初始化人工确认项勾选状态：将已转为 pass 或在 manual_confirmed_ids 中的人工项预置勾选，避免保存时丢失历史确认
  useEffect(() => {
    if (!isSelfcheckMode) return;
    const flatItems = extractSelfcheckItems(payload);
    const confirmedFromPayload = new Set<string>(
      Array.isArray(payload.manual_confirmed_ids)
        ? payload.manual_confirmed_ids.map((x) => String(x).trim()).filter(Boolean)
        : [],
    );
    const nextChecked: Record<string, boolean> = {};
    for (const it of flatItems) {
      if (it.isManualItem) {
        nextChecked[it.id] = it.status === 'pass' || confirmedFromPayload.has(it.id);
      }
    }
    setManualChecked(nextChecked);
  }, [raw, isSelfcheckMode]);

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

  const riskCalloutClass =
    riskLevel === 'high' || riskLevel === 'critical'
      ? 'bm-callout-danger'
      : riskLevel === 'medium'
        ? 'bm-callout-warning'
        : 'bm-callout-success';
  const riskLabel = riskLevel === 'high' || riskLevel === 'critical' ? '高风险' : riskLevel === 'medium' ? '中风险' : '低风险';

  const q = searchQuery.trim().toLowerCase();

  // ── 渲染错误态 ──
  if (failed && errorMessage && Object.keys(payload).length === 0) {
    return (
      <div className="bm-callout bm-callout-danger">
        <XCircle size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
        <span>执行失败：{errorMessage}</span>
      </div>
    );
  }

  return (
    <div style={{ minWidth: 0, maxWidth: '100%' }}>
      {failed && errorMessage && (
        <div className="bm-callout bm-callout-danger" style={{ marginBottom: '12px' }}>
          <XCircle size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
          <span>执行告警：{errorMessage}</span>
        </div>
      )}

      {!compact && (
        <div
          className={`bm-callout ${riskCalloutClass}`}
          style={{
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            marginBottom: '14px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            {riskLevel === 'high' || riskLevel === 'critical' ? (
              <XCircle size={17} />
            ) : riskLevel === 'medium' ? (
              <AlertTriangle size={17} />
            ) : (
              <CheckCircle2 size={17} />
            )}
            <span style={{ fontWeight: 600, fontSize: '14px' }}>
              风险判定：{riskLabel}
            </span>
            {payload.has_critical_issues === true && (
              <span className="bm-badge bm-badge-danger">
                存在致命 / 废标隐患
              </span>
            )}
            {typeof payload.overall_quality === 'string' && payload.overall_quality && (
              <span className="bm-badge bm-badge-neutral" style={{ background: 'var(--color-surface)' }}>
                文本质量：{payload.overall_quality}
              </span>
            )}
          </div>
          {payload.can_submit !== undefined && (
            <span className={`bm-badge ${payload.can_submit ? 'bm-badge-success' : 'bm-badge-danger'}`}>
              {payload.can_submit ? '自查通过，可提交' : '存在未过项，暂不建议提交'}
            </span>
          )}
        </div>
      )}

      {warnings.length > 0 && (
        <div className="bm-callout bm-callout-warning" style={{ marginBottom: '12px' }}>
          <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
          <span>{warnings.join('；')}</span>
        </div>
      )}

      {/* ════════════════ 模式 S: 20 项废标自查四态视图 (selfcheck) ════════════════ */}
      {isSelfcheckMode && (() => {
        const items = extractSelfcheckItems(payload);
        const passCnt = items.filter((i) => (i.isManualItem ? Boolean(manualChecked[i.id]) : i.status === 'pass')).length;
        const failCnt = items.filter((i) => i.status === 'fail').length;
        const pendingCnt = items.filter((i) => i.status === 'pending').length;
        const manualCnt = items.filter((i) => i.isManualItem).length;
        const manualUncheckedCnt = items.filter((i) => i.isManualItem && !manualChecked[i.id]).length;

        const canSubmit = Boolean(payload.can_submit) && failCnt === 0;
        const blockingReasons = Array.isArray(payload.blocking_reasons)
          ? payload.blocking_reasons.map((x) => String(x)).filter(Boolean)
          : [];
        const manualRequiredList = Array.isArray(payload.manual_confirm_required)
          ? payload.manual_confirm_required.map((x) => String(x)).filter(Boolean)
          : [];
        const covObj = (payload.coverage && typeof payload.coverage === 'object')
          ? (payload.coverage as Record<string, unknown>)
          : null;

        const filteredItems = items.filter((it) => {
          if (selfcheckFilter === 'manual') {
            if (!it.isManualItem) return false;
          } else if (selfcheckFilter !== 'all' && it.status !== selfcheckFilter) {
            return false;
          }
          if (q) {
            const hay = `${it.id} ${it.category} ${it.name} ${it.detail} ${it.suggestion}`.toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        });

        return (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            {/* 投递就绪结论卡片 */}
            <div
              className={`bm-callout ${canSubmit ? 'bm-callout-success' : 'bm-callout-danger'}`}
              style={{ flexDirection: 'column', gap: '8px' }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px', width: '100%' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 700, fontSize: '14px' }}>
                  {canSubmit ? <CheckCircle2 size={18} /> : <XCircle size={18} />}
                  <span>{canSubmit ? '投递就绪：全部自动核查项已通过，满足投递条件' : '存在阻断项，当前暂不建议投递'}</span>
                </div>
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                  {onRerunSelfcheckMissing && pendingCnt > 0 && (
                    <button
                      type="button"
                      disabled={selfcheckBusy}
                      onClick={() => void onRerunSelfcheckMissing()}
                      className="bm-btn bm-btn-secondary bm-btn-sm"
                    >
                      <RefreshCw size={13} />
                      <span>{selfcheckBusy ? '补跑中...' : `补跑缺失自动项 (${pendingCnt})`}</span>
                    </button>
                  )}
                  {onSaveSelfcheckManual && manualCnt > 0 && (
                    <button
                      type="button"
                      disabled={selfcheckBusy}
                      onClick={() => void onSaveSelfcheckManual(manualChecked)}
                      className="bm-btn bm-btn-primary bm-btn-sm"
                    >
                      <ClipboardCheck size={13} />
                      <span>{selfcheckBusy ? '保存中...' : '保存人工确认状态'}</span>
                    </button>
                  )}
                </div>
              </div>
              {blockingReasons.length > 0 && (
                <div style={{ fontSize: '12.5px', lineHeight: 1.6 }}>
                  <strong>阻断原因：</strong>
                  {blockingReasons.join('；')}
                </div>
              )}
              {(manualRequiredList.length > 0 || manualUncheckedCnt > 0) && (
                <div style={{ fontSize: '12.5px', lineHeight: 1.55 }}>
                  <strong>需人工确认项（线下盖章/密封/原件核验）：</strong>
                  {manualRequiredList.length > 0 ? manualRequiredList.join('、') : `剩余 ${manualUncheckedCnt} 项待勾选确认`}
                </div>
              )}
              {covObj && (
                <div style={{ fontSize: '12px', opacity: 0.9 }}>
                  覆盖度：{renderScalarValue(covObj)}
                </div>
              )}
            </div>

            {/* 四态统计 KPI */}
            <div className="bm-kpi-grid">
              <div className="bm-kpi-card bm-kpi-accent-success">
                <span className="bm-kpi-label">已通过</span>
                <div className="bm-kpi-value" style={{ color: 'var(--color-success)' }}>{passCnt}</div>
              </div>
              <div className={`bm-kpi-card ${failCnt > 0 ? 'bm-kpi-accent-danger' : 'bm-kpi-accent-neutral'}`}>
                <span className="bm-kpi-label">不通过</span>
                <div className="bm-kpi-value" style={{ color: failCnt > 0 ? 'var(--color-danger)' : 'var(--color-text)' }}>{failCnt}</div>
              </div>
              <div className={`bm-kpi-card ${pendingCnt > 0 ? 'bm-kpi-accent-warning' : 'bm-kpi-accent-neutral'}`}>
                <span className="bm-kpi-label">待检测</span>
                <div className="bm-kpi-value" style={{ color: pendingCnt > 0 ? 'var(--color-warning)' : 'var(--color-text)' }}>{pendingCnt}</div>
              </div>
              <div className="bm-kpi-card bm-kpi-accent-primary">
                <span className="bm-kpi-label">人工确认</span>
                <div className="bm-kpi-value" style={{ color: 'var(--color-primary)' }}>{manualCnt}</div>
              </div>
            </div>

            {/* 四态筛选条 */}
            <div className="bm-toolbar">
              <div className={isMobile ? 'bm-segmented bm-scroll-tabs' : 'bm-segmented'} role="tablist" aria-label="自查清单状态筛选">
                {([
                  { key: 'all' as const, label: '全部', count: items.length },
                  { key: 'fail' as const, label: '不通过', count: failCnt },
                  { key: 'pending' as const, label: '待检测', count: pendingCnt },
                  { key: 'manual' as const, label: '人工确认', count: manualCnt },
                  { key: 'pass' as const, label: '通过', count: items.filter((i) => i.status === 'pass').length },
                ]).map((tab) => (
                  <button
                    key={tab.key}
                    type="button"
                    role="tab"
                    aria-selected={selfcheckFilter === tab.key}
                    onClick={() => setSelfcheckFilter(tab.key)}
                    className={`bm-segmented-item${selfcheckFilter === tab.key ? ' is-active' : ''}`}
                    style={{ height: '26px', padding: '0 10px', fontSize: '12px' }}
                  >
                    <span>{tab.label}</span>
                    <span className="bm-tab-count">{tab.count}</span>
                  </button>
                ))}
              </div>
              <div
                className="bm-search-box"
                style={{
                  minWidth: isMobile ? 0 : '210px',
                  flex: isMobile ? '1 1 100%' : '0 1 280px',
                  width: isMobile ? '100%' : undefined,
                }}
              >
                <span className="bm-search-icon"><Search size={13} /></span>
                <input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="搜索编号、自查项或说明..."
                  className="bm-input bm-input-sm"
                />
              </div>
            </div>

            {/* 自查四态明细表 */}
            <div className="bm-table-wrap" style={{ overflowX: 'auto', maxWidth: '100%', WebkitOverflowScrolling: 'touch' }}>
              <table className="bm-table">
                <thead>
                  <tr>
                    <th style={{ width: '92px' }}>编号</th>
                    <th style={{ width: '110px' }}>分类</th>
                    <th>自查项目</th>
                    <th style={{ width: '130px' }}>当前状态</th>
                    <th>详情与处理建议</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredItems.map((it) => {
                    const isManualConfirmed = it.isManualItem && Boolean(manualChecked[it.id]);
                    const badgeCls = it.isManualItem
                      ? (isManualConfirmed ? 'bm-badge-success' : 'bm-badge-primary')
                      : it.status === 'pass'
                        ? 'bm-badge-success'
                        : it.status === 'fail'
                          ? 'bm-badge-danger'
                          : 'bm-badge-warning';
                    const statusText = it.isManualItem
                      ? (isManualConfirmed ? '已人工确认' : '待人工确认')
                      : it.status === 'pass'
                        ? '已通过'
                        : it.status === 'fail'
                          ? '不通过'
                          : '待检测';
                    return (
                      <tr key={it.id} style={it.status === 'fail' ? { background: '#fffafa' } : undefined}>
                        <td style={{ fontFamily: 'var(--font-mono)', fontWeight: 600 }}>{it.id}</td>
                        <td><span className="bm-badge bm-badge-neutral">{it.category || '常规'}</span></td>
                        <td style={{ fontWeight: 500, color: 'var(--color-text)' }}>{it.name}</td>
                        <td>
                          {it.isManualItem ? (
                            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
                              <input
                                type="checkbox"
                                checked={isManualConfirmed}
                                onChange={(e) =>
                                  setManualChecked((prev) => ({ ...prev, [it.id]: e.target.checked }))
                                }
                                style={{ accentColor: 'var(--color-primary)' }}
                              />
                              <span className={`bm-badge ${badgeCls}`}>{statusText}</span>
                            </label>
                          ) : (
                            <span className={`bm-badge ${badgeCls}`}>{statusText}</span>
                          )}
                        </td>
                        <td style={{ fontSize: '12.5px', color: 'var(--color-text-secondary)', lineHeight: 1.55 }}>
                          {it.detail && <div>{it.detail}</div>}
                          {it.suggestion && <div style={{ color: 'var(--color-primary)', marginTop: '3px' }}>建议：{it.suggestion}</div>}
                          {!it.detail && !it.suggestion && '-'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        );
      })()}

      {/* ════════════════ 模式 B: 跨章节一致性对比表 (consistency) ════════════════ */}
      {!isSelfcheckMode && normalized.mode === 'consistency' && (() => {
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
          <div style={{ minWidth: 0, maxWidth: '100%' }}>
            <div className="bm-kpi-grid" style={{ marginBottom: '14px' }}>
              <div className="bm-kpi-card bm-kpi-accent-neutral">
                <span className="bm-kpi-label">跨章节核查数</span>
                <div className="bm-kpi-value">{rows.length}</div>
              </div>
              <div className="bm-kpi-card bm-kpi-accent-success">
                <span className="bm-kpi-label">前后一致</span>
                <div className="bm-kpi-value" style={{ color: passCnt > 0 ? 'var(--color-success)' : 'var(--color-text)' }}>
                  {passCnt}
                </div>
              </div>
              <div className={`bm-kpi-card ${warnCnt > 0 ? 'bm-kpi-accent-warning' : 'bm-kpi-accent-neutral'}`}>
                <span className="bm-kpi-label">警告 / 待核实</span>
                <div className="bm-kpi-value" style={{ color: warnCnt > 0 ? 'var(--color-warning)' : 'var(--color-text)' }}>
                  {warnCnt}
                </div>
              </div>
              <div className={`bm-kpi-card ${failCnt > 0 ? 'bm-kpi-accent-danger' : 'bm-kpi-accent-neutral'}`}>
                <span className="bm-kpi-label">前后矛盾</span>
                <div className="bm-kpi-value" style={{ color: failCnt > 0 ? 'var(--color-danger)' : 'var(--color-text)' }}>
                  {failCnt}
                </div>
              </div>
            </div>

            <div className="bm-toolbar" style={{ marginBottom: '12px' }}>
              <div className={isMobile ? 'bm-segmented bm-scroll-tabs' : 'bm-segmented'} role="tablist" aria-label="一致性状态筛选">
                {([
                  { key: 'all' as const, label: '全部', count: rows.length },
                  { key: 'fail' as const, label: '不一致', count: failCnt },
                  { key: 'partial' as const, label: '警告待核实', count: warnCnt },
                  { key: 'pass' as const, label: '一致', count: passCnt },
                ]).map((tab) => (
                  <button
                    key={tab.key}
                    type="button"
                    role="tab"
                    aria-selected={statusFilter === tab.key}
                    onClick={() => setStatusFilter(tab.key)}
                    className={`bm-segmented-item${statusFilter === tab.key ? ' is-active' : ''}`}
                    style={{ height: '26px', padding: '0 10px', fontSize: '12px' }}
                  >
                    <span>{tab.label}</span>
                    <span className="bm-tab-count">{tab.count}</span>
                  </button>
                ))}
              </div>
              <div
                className="bm-search-box"
                style={{
                  minWidth: isMobile ? 0 : '220px',
                  flex: isMobile ? '1 1 100%' : '0 1 280px',
                  width: isMobile ? '100%' : undefined,
                }}
              >
                <span className="bm-search-icon">
                  <Search size={13} />
                </span>
                <input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="搜索核查项、位置或提取值..."
                  className="bm-input bm-input-sm"
                  style={{ paddingRight: searchQuery ? '28px' : '10px' }}
                />
                {searchQuery && (
                  <button
                    type="button"
                    aria-label="清空搜索"
                    onClick={() => setSearchQuery('')}
                    style={{ position: 'absolute', right: '6px', background: 'none', border: 'none', cursor: 'pointer', color: 'var(--color-text-muted)', padding: '2px', display: 'inline-flex' }}
                  >
                    <X size={12} />
                  </button>
                )}
              </div>
            </div>

            <div className="bm-table-wrap" style={{ overflowX: 'auto', maxWidth: '100%', WebkitOverflowScrolling: 'touch' }}>
              <table className="bm-table">
                <thead>
                  <tr>
                    <th style={{ width: '160px' }}>核查项</th>
                    <th style={{ width: '22%' }}>位置 A 及提取值</th>
                    <th style={{ width: '44px', textAlign: 'center' }}>对比</th>
                    <th style={{ width: '22%' }}>位置 B 及提取值</th>
                    <th style={{ width: '112px' }}>一致性结论</th>
                    <th>修正建议</th>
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
                    const badgeCls = b === 'pass' ? 'bm-badge-success' : b === 'fail' ? 'bm-badge-danger' : 'bm-badge-warning';
                    const sevCls = severity === 'critical' ? 'bm-badge-danger' : severity === 'major' ? 'bm-badge-warning' : 'bm-badge-neutral';

                    return (
                      <tr key={idx} style={{ background: sty.rowBg }}>
                        <td style={{ verticalAlign: 'top' }}>
                          <div style={{ fontWeight: 600, color: 'var(--color-text)' }}>
                            {strVal(c, 'check_name') || checkTypeZh || `核查项 ${idx + 1}`}
                          </div>
                          {checkTypeZh && (
                            <span className="bm-badge bm-badge-neutral" style={{ marginTop: '6px', height: '20px', fontSize: '11.5px' }}>
                              {checkTypeZh}
                            </span>
                          )}
                        </td>
                        <td style={{ verticalAlign: 'top', lineHeight: 1.55 }}>
                          <div style={{ fontWeight: 600, color: 'var(--color-text)' }}>
                            {strVal(c, 'value_a') || <span style={{ color: 'var(--color-text-muted)' }}>-</span>}
                          </div>
                          {strVal(c, 'location_a') && (
                            <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '4px' }}>
                              位置：{strVal(c, 'location_a')}
                            </div>
                          )}
                        </td>
                        <td style={{ textAlign: 'center', verticalAlign: 'middle', padding: '10px 6px' }}>
                          <span
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              width: '26px',
                              height: '26px',
                              borderRadius: '50%',
                              background: sty.bg,
                              color: sty.color,
                              border: `1px solid ${sty.border}`,
                              fontWeight: 700,
                              fontSize: '12.5px',
                            }}
                          >
                            {b === 'pass' ? '=' : b === 'fail' ? '≠' : <ArrowLeftRight size={12} />}
                          </span>
                        </td>
                        <td style={{ verticalAlign: 'top', lineHeight: 1.55 }}>
                          <div style={{ fontWeight: 600, color: b === 'fail' ? 'var(--color-danger)' : 'var(--color-text)' }}>
                            {strVal(c, 'value_b') || <span style={{ color: 'var(--color-text-muted)' }}>-</span>}
                          </div>
                          {strVal(c, 'location_b') && (
                            <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '4px' }}>
                              位置：{strVal(c, 'location_b')}
                            </div>
                          )}
                        </td>
                        <td style={{ verticalAlign: 'top' }}>
                          <span className={`bm-badge ${badgeCls}`}>
                            {b === 'pass' ? '前后一致' : b === 'fail' ? '存在矛盾' : '待核实'}
                          </span>
                          {severityLabel && (
                            <div style={{ marginTop: '6px' }}>
                              <span className={`bm-badge ${sevCls}`} style={{ height: '20px', fontSize: '11.5px' }}>
                                {severityLabel}
                              </span>
                            </div>
                          )}
                        </td>
                        <td style={{ color: 'var(--color-text-body)', lineHeight: 1.6, verticalAlign: 'top' }}>
                          {strVal(c, 'suggestion') || <span style={{ color: 'var(--color-text-muted)' }}>-</span>}
                        </td>
                      </tr>
                    );
                  }) : (
                    <tr>
                      <td colSpan={6} style={{ padding: '28px', textAlign: 'center', color: 'var(--color-text-secondary)' }}>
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
      {!isSelfcheckMode && normalized.mode === 'compare' && (() => {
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
          <div style={{ minWidth: 0, maxWidth: '100%' }}>
            {/* 顶部 4 格纯白人因汇总指标卡 */}
            <div className="bm-kpi-grid" style={{ marginBottom: '14px' }}>
              <div className="bm-kpi-card bm-kpi-accent-neutral">
                <span className="bm-kpi-label">总核查点数</span>
                <div className="bm-kpi-value">{allRows.length}</div>
              </div>
              <div className="bm-kpi-card bm-kpi-accent-success">
                <span className="bm-kpi-label">满足 / 已响应</span>
                <div className="bm-kpi-value" style={{ color: passCnt > 0 ? 'var(--color-success)' : 'var(--color-text)' }}>
                  {passCnt}
                </div>
              </div>
              <div className={`bm-kpi-card ${partialCnt > 0 ? 'bm-kpi-accent-warning' : 'bm-kpi-accent-neutral'}`}>
                <span className="bm-kpi-label">部分响应 / 模糊 / 警告</span>
                <div className="bm-kpi-value" style={{ color: partialCnt > 0 ? 'var(--color-warning)' : 'var(--color-text)' }}>
                  {partialCnt}
                </div>
              </div>
              <div className={`bm-kpi-card ${failCnt > 0 ? 'bm-kpi-accent-danger' : 'bm-kpi-accent-neutral'}`}>
                <span className="bm-kpi-label">不满足 / 未响应 / 负偏离</span>
                <div className="bm-kpi-value" style={{ color: failCnt > 0 ? 'var(--color-danger)' : 'var(--color-text)' }}>
                  {failCnt}
                </div>
              </div>
            </div>

            {/* 交叉比对预计失分风险 & 覆盖率汇总条 */}
            {(riskAssessment || coverageRate) && (
              <div
                style={{
                  display: 'flex',
                  gap: '10px',
                  flexWrap: 'wrap',
                  marginBottom: '12px',
                  padding: '10px 14px',
                  background: 'var(--color-surface-subtle)',
                  border: '1px solid var(--color-border)',
                  borderRadius: '10px',
                  alignItems: 'center',
                }}
              >
                {coverageRate && (
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', padding: '5px 11px', background: 'var(--color-surface)', borderRadius: '7px', border: '1px solid var(--color-border)' }}>
                    <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>评分项响应覆盖率</span>
                    <span style={{ fontSize: '14px', fontWeight: 700, color: 'var(--color-primary)', fontVariantNumeric: 'tabular-nums' }}>
                      {coverageRate.includes('%') ? coverageRate : `${coverageRate}%`}
                    </span>
                  </div>
                )}
                {riskAssessment && riskAssessment.missing_score !== undefined && (
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', padding: '5px 11px', background: 'var(--color-surface)', borderRadius: '7px', border: '1px solid var(--color-danger-border)' }}>
                    <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>缺失项预计失分</span>
                    <span style={{ fontSize: '14px', fontWeight: 700, color: 'var(--color-danger)', fontVariantNumeric: 'tabular-nums' }}>
                      -{String(riskAssessment.missing_score)} 分
                    </span>
                  </div>
                )}
                {riskAssessment && riskAssessment.partial_score !== undefined && (
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', padding: '5px 11px', background: 'var(--color-surface)', borderRadius: '7px', border: '1px solid var(--color-warning-border)' }}>
                    <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>不完整项扣分风险</span>
                    <span style={{ fontSize: '14px', fontWeight: 700, color: 'var(--color-warning)', fontVariantNumeric: 'tabular-nums' }}>
                      -{String(riskAssessment.partial_score)} 分
                    </span>
                  </div>
                )}
                {riskAssessment && riskAssessment.max_obtainable_score !== undefined && (
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', padding: '5px 11px', background: 'var(--color-surface)', borderRadius: '7px', border: '1px solid var(--color-success-border)' }}>
                    <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>最高预估可得</span>
                    <span style={{ fontSize: '14px', fontWeight: 700, color: 'var(--color-success)', fontVariantNumeric: 'tabular-nums' }}>
                      {String(riskAssessment.max_obtainable_score)} 分
                    </span>
                  </div>
                )}
              </div>
            )}

            {/* 专项附加摘要条 */}
            {extraSummaryEntries.length > 0 && (
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '12px' }}>
                {extraSummaryEntries.map((entry, idx) => (
                  <div
                    key={idx}
                    style={{
                      padding: '4px 10px',
                      background: 'var(--color-surface-subtle)',
                      border: '1px solid var(--color-border)',
                      borderRadius: '6px',
                      fontSize: '12px',
                      color: 'var(--color-text-body)',
                    }}
                  >
                    <span style={{ color: 'var(--color-text-secondary)' }}>{entry.label}：</span>
                    <span style={{ fontWeight: 600 }}>{entry.value}</span>
                  </div>
                ))}
              </div>
            )}

            {/* 筛选分段 + 关键词搜索栏 */}
            <div className="bm-toolbar" style={{ marginBottom: '12px' }}>
              <div className={isMobile ? 'bm-segmented bm-scroll-tabs' : 'bm-segmented'} role="tablist" aria-label="对比状态筛选">
                {([
                  { key: 'all' as const, label: '全部', count: allRows.length },
                  { key: 'fail' as const, label: '不满足 / 负偏离', count: failCnt },
                  { key: 'partial' as const, label: '部分 / 待核实', count: partialCnt },
                  { key: 'pass' as const, label: '已满足', count: passCnt },
                ]).map((tab) => (
                  <button
                    key={tab.key}
                    type="button"
                    role="tab"
                    aria-selected={statusFilter === tab.key}
                    onClick={() => setStatusFilter(tab.key)}
                    className={`bm-segmented-item${statusFilter === tab.key ? ' is-active' : ''}`}
                    style={{ height: '26px', padding: '0 10px', fontSize: '12px' }}
                  >
                    <span>{tab.label}</span>
                    <span className="bm-tab-count">{tab.count}</span>
                  </button>
                ))}
              </div>

              <div
                className="bm-search-box"
                style={{
                  minWidth: isMobile ? 0 : '220px',
                  flex: isMobile ? '1 1 100%' : '0 1 300px',
                  width: isMobile ? '100%' : undefined,
                }}
              >
                <span className="bm-search-icon">
                  <Search size={13} />
                </span>
                <input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="搜索要求、响应内容、位置或建议..."
                  className="bm-input bm-input-sm"
                  style={{ paddingRight: searchQuery ? '28px' : '10px' }}
                />
                {searchQuery && (
                  <button
                    type="button"
                    aria-label="清空搜索"
                    onClick={() => setSearchQuery('')}
                    style={{ position: 'absolute', right: '6px', background: 'none', border: 'none', cursor: 'pointer', color: 'var(--color-text-muted)', padding: '2px', display: 'inline-flex' }}
                  >
                    <X size={12} />
                  </button>
                )}
              </div>
            </div>

            {/* 5 列招投标逐点对比明细表 */}
            <div className="bm-table-wrap" style={{ overflowX: 'auto', maxWidth: '100%', WebkitOverflowScrolling: 'touch' }}>
              <table className="bm-table" style={{ tableLayout: 'fixed', minWidth: '820px' }}>
                <thead>
                  <tr>
                    <th style={{ width: '126px' }}>序号 / 标识</th>
                    <th style={{ width: '27%' }}>招标文件具体要求</th>
                    <th style={{ width: '24%' }}>投标文件响应内容</th>
                    <th style={{ width: '116px' }}>对比判定</th>
                    <th>偏离差距与修改建议</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredRows.length > 0 ? filteredRows.map((row) => {
                    const sty = getBucketStyle(row.bucket);
                    const badgeCls = row.bucket === 'pass' ? 'bm-badge-success' : row.bucket === 'fail' ? 'bm-badge-danger' : 'bm-badge-warning';
                    const sevCls = row.severity === 'critical' ? 'bm-badge-danger' : row.severity === 'major' ? 'bm-badge-warning' : 'bm-badge-neutral';

                    return (
                      <tr key={row.rowKey} style={{ background: sty.rowBg }}>
                        {/* 列1：序号/标识 */}
                        <td style={{ verticalAlign: 'top', wordBreak: 'break-word' }}>
                          <div style={{ fontFamily: 'var(--font-mono)', fontWeight: 600, color: 'var(--color-text-body)', fontSize: '12.5px' }}>
                            {row.idLabel}
                          </div>
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', marginTop: '6px' }}>
                            {row.marker === '★' && (
                              <span className="bm-badge bm-badge-danger" style={{ height: '20px', fontSize: '11.5px' }}>
                                ★ 强制
                              </span>
                            )}
                            {row.marker === '▲' && (
                              <span className="bm-badge bm-badge-warning" style={{ height: '20px', fontSize: '11.5px' }}>
                                ▲ 重要
                              </span>
                            )}
                            {row.category && (
                              <span className="bm-badge bm-badge-neutral" style={{ height: '20px', fontSize: '11.5px' }}>
                                {row.category}
                              </span>
                            )}
                            {row.scoreLabel && (
                              <span className="bm-badge bm-badge-primary" style={{ height: '20px', fontSize: '11.5px' }}>
                                {row.scoreLabel}
                              </span>
                            )}
                          </div>
                        </td>

                        {/* 列2：招标文件具体要求 */}
                        <td style={{ verticalAlign: 'top', lineHeight: 1.6, wordBreak: 'break-word' }}>
                          <div style={{ fontWeight: 600, color: 'var(--color-text)' }}>{row.requirement}</div>
                          {row.requirementSub && (
                            <div style={{ marginTop: '6px', padding: '6px 9px', background: 'var(--color-surface-subtle)', borderRadius: '6px', border: '1px solid var(--color-border)', fontSize: '12px', color: 'var(--color-text-body)', lineHeight: 1.55 }}>
                              {row.requirementSub}
                            </div>
                          )}
                          {row.sourceLocation && (
                            <div style={{ marginTop: '6px', fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                              来源位置：{row.sourceLocation}
                            </div>
                          )}
                        </td>

                        {/* 列3：投标文件响应内容 */}
                        <td style={{ verticalAlign: 'top', lineHeight: 1.6, wordBreak: 'break-word' }}>
                          {row.response ? (
                            <div style={{ color: 'var(--color-text-body)' }}>{row.response}</div>
                          ) : row.isSelfcheckPending ? (
                            <div style={{ color: 'var(--color-warning-hover)', fontStyle: 'italic' }}>待核查（需运行对应专项检查）</div>
                          ) : (
                            <div style={{ color: 'var(--color-danger)', fontStyle: 'italic', fontWeight: 500 }}>未找到明确响应内容</div>
                          )}
                          {row.responseLocation && (
                            <div style={{ marginTop: '6px', fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                              响应位置：{row.responseLocation}
                            </div>
                          )}
                        </td>

                        {/* 列4：对比判定 */}
                        <td style={{ verticalAlign: 'top' }}>
                          <span className={`bm-badge ${badgeCls}`}>
                            {row.statusLabel}
                          </span>
                          {row.severityLabel && (
                            <div style={{ marginTop: '6px' }}>
                              <span className={`bm-badge ${sevCls}`} style={{ height: '20px', fontSize: '11.5px' }}>
                                严重度：{row.severityLabel}
                              </span>
                            </div>
                          )}
                        </td>

                        {/* 列5：偏离差距与修改建议 */}
                        <td style={{ verticalAlign: 'top', lineHeight: 1.6, wordBreak: 'break-word' }}>
                          {row.gapAnalysis && (
                            <div style={{ color: 'var(--color-text-body)', marginBottom: row.suggestion ? '8px' : 0 }}>
                              <span style={{ fontWeight: 600, color: 'var(--color-text)' }}>差距分析：</span>
                              {row.gapAnalysis}
                            </div>
                          )}
                          {row.suggestion && (
                            <div style={{ color: '#1e40af', background: 'var(--color-primary-light)', padding: '6px 9px', borderRadius: '6px', border: '1px solid var(--color-primary-border)', fontSize: '12.5px', lineHeight: 1.55 }}>
                              <span style={{ fontWeight: 600 }}>修改建议：</span>
                              {row.suggestion}
                            </div>
                          )}
                          {!row.gapAnalysis && !row.suggestion && (
                            <span style={{ color: 'var(--color-text-muted)' }}>-</span>
                          )}
                        </td>
                      </tr>
                    );
                  }) : (
                    <tr>
                      <td colSpan={5} style={{ padding: '28px', textAlign: 'center', color: 'var(--color-text-secondary)' }}>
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
      {!isSelfcheckMode && normalized.mode === 'summary' && (() => {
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
          scoreTitle = '5 维度加权综合风险分';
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
        const isVetoTriggered = Boolean(payload.veto);
        const vetoReasons = Array.isArray(payload.veto_reasons)
          ? payload.veto_reasons.map((x) => String(x)).filter(Boolean)
          : [];
        const evalCoverage = payload.coverage;
        const radarEntries = dimensions
          ? Object.entries(dimensions)
              .map(([dk, dv]) => {
                const obj = (dv && typeof dv === 'object' && !Array.isArray(dv))
                  ? (dv as Record<string, unknown>)
                  : { score: dv };
                const statusStr = String(obj.status || '').toLowerCase();
                const isNotAssessed =
                  statusStr === 'not_assessed' ||
                  obj.score === null ||
                  obj.score === undefined ||
                  Number.isNaN(Number(obj.score));
                if (isNotAssessed) return null;
                return {
                  label: DIMENSION_LABELS[dk] || dk,
                  score: Number(obj.score),
                };
              })
              .filter((item): item is { label: string; score: number } => item !== null)
          : [];

        return (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', minWidth: 0, maxWidth: '100%' }}>
            {/* 一票否决红色警示横幅 */}
            {isRiskScoreType && isVetoTriggered && (
              <div
                className="bm-callout bm-callout-danger"
                style={{
                  borderWidth: '1.5px',
                  flexDirection: 'column',
                  gap: '6px',
                  background: '#fef2f2',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 700, fontSize: '14.5px', color: '#b91c1c' }}>
                  <XCircle size={18} />
                  <span>触发废标一票否决 —— 综合风险分已锁定 ≥ 80 分</span>
                </div>
                {vetoReasons.length > 0 && (
                  <ul style={{ margin: '2px 0 0 18px', padding: 0, fontSize: '13px', color: '#991b1b', lineHeight: 1.6 }}>
                    {vetoReasons.map((r, i) => (
                      <li key={i}>{r}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {/* 综合得分纯白人因卡片 */}
            {scoreNum !== null && !Number.isNaN(scoreNum) && (() => {
              const sColor = getScoreColor(scoreNum, higherIsBetter);
              const badgeCls = sColor === '#dc2626' ? 'bm-badge-danger' : sColor === '#d97706' ? 'bm-badge-warning' : 'bm-badge-success';
              return (
                <div
                  className="bm-card"
                  style={{
                    position: 'relative',
                    overflow: 'hidden',
                    padding: isMobile ? '14px' : '18px 20px',
                    display: 'flex',
                    alignItems: 'center',
                    gap: isMobile ? '12px' : '20px',
                    flexWrap: 'wrap',
                  }}
                >
                  <div
                    aria-hidden="true"
                    style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: '3px', background: sColor }}
                  />
                  <div
                    style={{
                      minWidth: '108px',
                      textAlign: 'center',
                      padding: '10px 14px',
                      background: 'var(--color-surface-subtle)',
                      borderRadius: '10px',
                      border: '1px solid var(--color-border)',
                    }}
                  >
                    <div style={{ fontSize: '28px', fontWeight: 700, color: sColor, lineHeight: 1.15, fontVariantNumeric: 'tabular-nums' }}>
                      {scoreNum}
                      <span style={{ fontSize: '13px', fontWeight: 600, marginLeft: '2px' }}>{scoreSuffix}</span>
                    </div>
                    <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '4px' }}>
                      {higherIsBetter ? '满分 100' : '越低越安全'}
                    </div>
                  </div>
                  <div style={{ flex: 1, minWidth: isMobile ? 0 : '200px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '10px', flexWrap: 'wrap' }}>
                      <span style={{ fontSize: '15px', fontWeight: 600, color: 'var(--color-text)' }}>{scoreTitle}</span>
                      <span className={`bm-badge ${badgeCls}`}>{riskLabel}</span>
                      {evalCoverage !== undefined && evalCoverage !== null && (
                        <span className="bm-badge bm-badge-primary">
                          已评估覆盖度：{typeof evalCoverage === 'object' ? renderScalarValue(evalCoverage) : String(evalCoverage)}
                        </span>
                      )}
                      {typeof payload.method === 'string' && (
                        <span className="bm-badge bm-badge-neutral">
                          核查方式：
                          {payload.method.toLowerCase() === 'llm'
                            ? 'AI 深度核查'
                            : payload.method.toLowerCase() === 'rule'
                              ? '规则核查'
                              : payload.method.toLowerCase() === 'hybrid'
                                ? '规则 + AI 联合核查'
                                : payload.method}
                        </span>
                      )}
                    </div>
                    <div style={{ height: '8px', background: 'var(--color-surface-muted)', borderRadius: '999px', overflow: 'hidden' }}>
                      <div style={{ width: `${Math.min(100, Math.max(0, scoreNum))}%`, height: '100%', background: sColor, transition: 'width 0.3s' }} />
                    </div>
                    {algoScores && Object.keys(algoScores).length > 0 && (
                      <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '10px', fontSize: '12px', color: 'var(--color-text-body)' }}>
                        {Object.entries(algoScores).map(([ak, av]) => (
                          <span key={ak} style={{ background: 'var(--color-surface-subtle)', padding: '3px 9px', borderRadius: '6px', border: '1px solid var(--color-border)' }}>
                            {FIELD_ZH_LABELS[ak] || ak}：<strong>{typeof av === 'number' ? `${Math.round(av * 100)}%` : String(av)}</strong>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                  {isRiskScoreType && radarEntries.length >= 3 && (
                    <RiskRadarChart entries={radarEntries} />
                  )}
                </div>
              );
            })()}

            {/* 分维度进度条明细 */}
            {dimensions && Object.keys(dimensions).length > 0 && (
              <div>
                <div style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '10px' }}>分维度评分明细</div>
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: isMobile ? '1fr' : 'repeat(auto-fill, minmax(min(100%, 260px), 1fr))',
                    gap: '10px',
                  }}
                >
                  {Object.entries(dimensions).map(([dimKey, dimVal]) => {
                    const obj = (dimVal && typeof dimVal === 'object' && !Array.isArray(dimVal))
                      ? (dimVal as Record<string, unknown>)
                      : { score: dimVal };
                    const dimStatus = String(obj.status || '').toLowerCase();
                    const isNotAssessed =
                      dimStatus === 'not_assessed' ||
                      obj.score === null ||
                      obj.score === undefined ||
                      Number.isNaN(Number(obj.score));
                    const dimScore = isNotAssessed ? 0 : Number(obj.score);
                    const dimWeight = typeof obj.weight === 'number' ? `${Math.round(obj.weight * 100)}%` : '';
                    const dimColor = isNotAssessed ? '#94a3b8' : getScoreColor(dimScore, !isRiskScoreType);
                    const dimTitle = DIMENSION_LABELS[dimKey] || dimKey;
                    const dimDetail =
                      strVal(obj, 'detail', 'description') ||
                      (isNotAssessed ? '尚未运行对应专项检查，未计入综合风险分' : '');

                    return (
                      <div
                        key={dimKey}
                        className="bm-card"
                        style={{
                          padding: '12px 14px',
                          background: isNotAssessed ? 'var(--color-surface-subtle)' : 'var(--color-surface)',
                          opacity: isNotAssessed ? 0.85 : 1,
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                          <span style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text)' }}>
                            {dimTitle}
                            {dimWeight && <span style={{ fontSize: '12px', color: 'var(--color-text-muted)', fontWeight: 400, marginLeft: '6px' }}>权重 {dimWeight}</span>}
                          </span>
                          {isNotAssessed ? (
                            <span className="bm-badge bm-badge-neutral">未评估</span>
                          ) : (
                            <span style={{ fontSize: '14px', fontWeight: 700, color: dimColor, fontVariantNumeric: 'tabular-nums' }}>{dimScore} 分</span>
                          )}
                        </div>
                        <div style={{ height: '6px', background: 'var(--color-surface-muted)', borderRadius: '999px', overflow: 'hidden', marginBottom: dimDetail ? '8px' : 0 }}>
                          <div style={{ width: isNotAssessed ? '0%' : `${Math.min(100, Math.max(0, dimScore))}%`, height: '100%', background: dimColor }} />
                        </div>
                        {dimDetail && (
                          <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', lineHeight: 1.55 }}>{dimDetail}</div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* 命中通用套话标签 */}
            {genericPhrases.length > 0 && (
              <div className="bm-callout bm-callout-warning" style={{ flexDirection: 'column', gap: '8px' }}>
                <div style={{ fontSize: '13px', fontWeight: 600 }}>
                  命中通用套话警告（{genericPhrases.length} 处，建议替换为项目定制表述）
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                  {genericPhrases.map((phrase, idx) => (
                    <span
                      key={idx}
                      style={{
                        padding: '3px 10px',
                        borderRadius: '999px',
                        fontSize: '12px',
                        background: 'var(--color-surface)',
                        color: 'var(--color-warning-hover)',
                        border: '1px solid var(--color-warning-border)',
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
                <div style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--color-danger)', marginBottom: '8px' }}>
                  内部重复片段（{internalSections.length} 处）
                </div>
                <div className="bm-table-wrap" style={{ overflowX: 'auto', maxWidth: '100%', WebkitOverflowScrolling: 'touch' }}>
                  <table className="bm-table">
                    <thead>
                      <tr>
                        <th style={{ width: '130px' }}>位置 A</th>
                        <th style={{ width: '130px' }}>位置 B</th>
                        <th style={{ width: '88px' }}>相似度</th>
                        <th>重复内容预览</th>
                      </tr>
                    </thead>
                    <tbody>
                      {internalSections.map((sec, idx) => {
                        const sim = Number(sec.similarity ?? 0);
                        const pct = sim <= 1 ? Math.round(sim * 100) : Math.round(sim);
                        return (
                          <tr key={idx} style={{ background: pct >= 70 ? '#fffafa' : undefined }}>
                            <td style={{ fontWeight: 600 }}>{strVal(sec, 'section_a') || '-'}</td>
                            <td style={{ fontWeight: 600 }}>{strVal(sec, 'section_b') || '-'}</td>
                            <td>
                              <span className={`bm-badge ${pct >= 70 ? 'bm-badge-danger' : 'bm-badge-warning'}`}>
                                {pct}%
                              </span>
                            </td>
                            <td style={{ color: 'var(--color-text-body)', lineHeight: 1.55 }}>{strVal(sec, 'content_preview', 'preview') || '-'}</td>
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
                <div style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--color-warning-hover)', marginBottom: '8px' }}>
                  外部参考相似片段（{externalSections.length} 处）
                </div>
                <div className="bm-table-wrap" style={{ overflowX: 'auto', maxWidth: '100%', WebkitOverflowScrolling: 'touch' }}>
                  <table className="bm-table">
                    <thead>
                      <tr>
                        <th style={{ width: '160px' }}>投标文件位置</th>
                        <th style={{ width: '92px' }}>相似度</th>
                        <th>相似内容预览</th>
                      </tr>
                    </thead>
                    <tbody>
                      {externalSections.map((sec, idx) => {
                        const sim = Number(sec.similarity ?? 0);
                        const pct = sim <= 1 ? Math.round(sim * 100) : Math.round(sim);
                        return (
                          <tr key={idx}>
                            <td style={{ fontWeight: 600 }}>{strVal(sec, 'bid_section') || '-'}</td>
                            <td>
                              <span className={`bm-badge ${pct >= 70 ? 'bm-badge-danger' : 'bm-badge-warning'}`}>
                                {pct}%
                              </span>
                            </td>
                            <td style={{ color: 'var(--color-text-body)', lineHeight: 1.55 }}>{strVal(sec, 'content_preview', 'preview') || '-'}</td>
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
                <div style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--color-warning-hover)', marginBottom: '8px' }}>
                  模板痕迹检测（{templateItems.length} 处）
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  {templateItems.map((it, idx) => (
                    <div
                      key={idx}
                      style={{
                        padding: '10px 14px',
                        background: 'var(--color-surface)',
                        border: '1px solid var(--color-border)',
                        borderLeft: '3px solid var(--color-warning)',
                        borderRadius: '8px',
                        fontSize: '13px',
                      }}
                    >
                      <div style={{ fontWeight: 600, color: 'var(--color-text)' }}>{strVal(it, 'content') || '-'}</div>
                      <div style={{ marginTop: '4px', fontSize: '12px', color: 'var(--color-text-secondary)', display: 'flex', gap: '12px', flexWrap: 'wrap' }}>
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
                <div style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--color-danger)', marginBottom: '8px' }}>
                  改写抄袭嫌疑（{paraphraseItems.length} 处）
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  {paraphraseItems.map((it, idx) => (
                    <div
                      key={idx}
                      style={{
                        padding: '10px 14px',
                        background: 'var(--color-surface)',
                        border: '1px solid var(--color-border)',
                        borderLeft: '3px solid var(--color-danger)',
                        borderRadius: '8px',
                        fontSize: '13px',
                        lineHeight: 1.6,
                      }}
                    >
                      <div><strong>原文：</strong>{strVal(it, 'original') || '-'}</div>
                      <div style={{ marginTop: '4px', color: 'var(--color-danger)' }}><strong>改写：</strong>{strVal(it, 'paraphrased') || '-'}</div>
                      {strVal(it, 'location') && <div style={{ marginTop: '4px', fontSize: '12px', color: 'var(--color-text-secondary)' }}>位置：{strVal(it, 'location')}</div>}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* 无重复时的清晰正面反馈 */}
            {internalDup && internalSections.length === 0 && externalSections.length === 0 && templateItems.length === 0 && paraphraseItems.length === 0 && (
              <div className="bm-callout bm-callout-success">
                <CheckCircle2 size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
                <span>未检出高相似度的内部大段重复或明显模板抄袭痕迹。</span>
              </div>
            )}

            {/* 改进建议清单 */}
            {suggestions.length > 0 && (
              <div className="bm-callout bm-callout-info" style={{ flexDirection: 'column', gap: '8px' }}>
                <div style={{ fontSize: '13px', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <Info size={14} /> 改进建议清单（{suggestions.length} 条）
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  {suggestions.map((sug, idx) => (
                    <div key={idx} style={{ display: 'flex', gap: '8px', fontSize: '13px', color: 'var(--color-text-body)', lineHeight: 1.6 }}>
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          width: '20px',
                          height: '20px',
                          borderRadius: '50%',
                          background: 'var(--color-primary)',
                          color: '#ffffff',
                          fontSize: '11.5px',
                          fontWeight: 700,
                          flexShrink: 0,
                          marginTop: '1px',
                        }}
                      >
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
              <div className="bm-table-wrap" style={{ overflowX: 'auto', maxWidth: '100%', WebkitOverflowScrolling: 'touch' }}>
                <table className="bm-table">
                  <thead>
                    <tr>
                      <th style={{ width: '210px' }}>核查指标</th>
                      <th>结果详情</th>
                    </tr>
                  </thead>
                  <tbody>
                    {remainingEntries.map(([k, v]) => (
                      <tr key={k}>
                        <td style={{ fontWeight: 600, color: 'var(--color-text)', verticalAlign: 'top' }}>
                          {FIELD_ZH_LABELS[k] || DIMENSION_LABELS[k] || CHECK_TYPE_LABELS[k] || k}
                        </td>
                        <td style={{ color: 'var(--color-text-body)', lineHeight: 1.6, wordBreak: 'break-word' }}>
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
    </div>
  );
}

export default function CheckPage() {
  const { isMobile } = useResponsive();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();

  const { currentProjectId, projects, setCurrentProject, refreshProjects } = useAppStore();
  const selectedProjectId = currentProjectId || '';
  const selectedProjectIdRef = useRef(selectedProjectId);
  selectedProjectIdRef.current = selectedProjectId;
  const selectedProject = projects.find((p) => p.id === selectedProjectId) || null;
  const exportStepAccess = getProjectWorkflowState(selectedProject).getStep(3);

  const initialMode: CheckMode = (() => {
    const urlMode = searchParams.get('mode');
    if (urlMode === 'project' || urlMode === 'upload') return urlMode;
    if (searchParams.get('projectId')) return 'project';
    const stored = readStoredCheckMode();
    if (stored) return stored;
    return selectedProjectId ? 'project' : 'upload';
  })();

  const [checkMode, setCheckMode] = useState<CheckMode>(initialMode);
  const userPickedUploadRef = useRef(searchParams.get('mode') === 'upload');
  const [loading, setLoading] = useState(false);
  const [taskProgress, setTaskProgress] = useState<{
    taskId: string;
    taskType?: string;
    checkType?: CheckType;
    title: string;
    progress: number;
    message: string;
    elapsed: number;
  } | null>(null);
  const [cancellingTask, setCancellingTask] = useState(false);
  const pollRunTokenRef = useRef(0);
  const reportsSeqRef = useRef(0);
  const resultsSectionRef = useRef<HTMLElement>(null);
  const [selfcheckBusy, setSelfcheckBusy] = useState(false);
  const [reportExportMsg, setReportExportMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [results, setResults] = useState<Record<string, unknown> | null>(null);
  const [resultCheckType, setResultCheckType] = useState<CheckType>('fullCheck');
  const [reportMeta, setReportMeta] = useState<ReportMetaBanner | null>(null);
  const [loadingReportId, setLoadingReportId] = useState<string | null>(null);
  const [fullCheckFilter, setFullCheckFilter] = useState<'all' | 'risk'>('all');
  const [expandedChecks, setExpandedChecks] = useState<Record<string, boolean>>({});
  const [showSpecialistGrid, setShowSpecialistGrid] = useState(false);
  const [setupCollapsed, setSetupCollapsed] = useState(false);
  const [showHistoryTable, setShowHistoryTable] = useState(false);
  const [error, setError] = useState<string>('');
  const [activeCheck, setActiveCheck] = useState<CheckType>('fullCheck');
  const [reports, setReports] = useState<Array<{ id: string; type: string; risk_level: string; created_at: string }>>([]);

  const [bidFile, setBidFile] = useState<File | null>(null);
  const [tenderFile, setTenderFile] = useState<File | null>(null);
  const [uploadFileHints, setUploadFileHints] = useState<{ bidFileName?: string | null; tenderFileName?: string | null }>({});
  const bidFileRef = useRef<HTMLInputElement>(null);
  const tenderFileRef = useRef<HTMLInputElement>(null);

  // 项目模式：上传外部成稿的投标文件（type=bid 落库）
  const [projectBidFile, setProjectBidFile] = useState<File | null>(null);
  const [bidUploading, setBidUploading] = useState(false);
  const [bidClearing, setBidClearing] = useState(false);
  const [bidUploadMsg, setBidUploadMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const projectBidFileRef = useRef<HTMLInputElement>(null);

  const snapshotKey =
    checkMode === 'project'
      ? (selectedProjectId ? `check:project:${selectedProjectId}` : '')
      : 'check:upload';
  const currentSnapshot = useTaskStore((s) =>
    snapshotKey ? (s.pageSnapshots[snapshotKey] as CheckPageSnapshot | undefined) : undefined,
  );
  const lastSyncedBgCompletedRef = useRef<number>(0);

  const isBgSingleCheckRunning = Boolean(
    currentSnapshot?.singleCheckLoading &&
    Date.now() - (currentSnapshot.singleCheckStartedAt || 0) < 310_000,
  );

  const isProjectContextStale = (reqProjectId: string, runToken: number): boolean =>
    pollRunTokenRef.current !== runToken || selectedProjectIdRef.current !== reqProjectId;

  const persistSnapshot = (key: string, patch: Partial<CheckPageSnapshot>) => {
    if (!key) return;
    useTaskStore.getState().setPageSnapshot(key, patch);
  };

  const handleSelectActiveCheck = (nextCheck: CheckType) => {
    setActiveCheck(nextCheck);
    if (snapshotKey) {
      persistSnapshot(snapshotKey, { activeCheck: nextCheck });
    }
  };

  const handleSetBidFile = (f: File | null) => {
    setBidFile(f);
    const nextName = f ? f.name : null;
    setUploadFileHints((prev) => ({ ...prev, bidFileName: nextName }));
    persistSnapshot('check:upload', { bidFileName: nextName });
  };

  const handleSetTenderFile = (f: File | null) => {
    setTenderFile(f);
    const nextName = f ? f.name : null;
    setUploadFileHints((prev) => ({ ...prev, tenderFileName: nextName }));
    persistSnapshot('check:upload', { tenderFileName: nextName });
  };

  useEffect(() => {
    const urlMode = searchParams.get('mode');
    const urlProjectId = searchParams.get('projectId');
    if (urlMode === 'project' || urlMode === 'upload') {
      userPickedUploadRef.current = urlMode === 'upload';
      setCheckMode(urlMode);
      writeStoredCheckMode(urlMode);
    } else if (urlProjectId) {
      userPickedUploadRef.current = false;
      setCheckMode('project');
      writeStoredCheckMode('project');
    }
    const urlCheckType = searchParams.get('checkType');
    const validCheckTypes = new Set<string>([
      'fullCheck',
      'compliance',
      'disqualification',
      'qualification',
      'pricing',
      'fitScore',
      'selfcheck',
      'deposit',
      'signature',
      'validity',
      'consistency',
      'duplicate',
      'mandatoryReq',
      'docIntegrity',
      'aiTextCheck',
      'riskScore',
      'crossCheck',
      'sampleReport',
      'jointBid',
      'ebidSubmit',
      'pricingLogic',
    ]);
    if (urlCheckType && validCheckTypes.has(urlCheckType)) {
      setActiveCheck(urlCheckType as CheckType);
    }
    if (urlProjectId) {
      setCurrentProject(urlProjectId);
      const cleaned = new URLSearchParams(searchParams);
      cleaned.delete('projectId');
      setSearchParams(cleaned, { replace: true });
    }
  }, [searchParams, setCurrentProject, setSearchParams]);

  const handleSelectMode = (nextMode: CheckMode) => {
    userPickedUploadRef.current = nextMode === 'upload';
    writeStoredCheckMode(nextMode);
    setCheckMode(nextMode);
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
    { key: 'crossCheck', label: '交叉比对', description: '打分标准↔标书正文逐项核对', color: '#1a56db' },
    { key: 'aiTextCheck', label: '文本质量检查', description: '错别字/标点/名称前后一致', color: '#059669' },
    { key: 'riskScore', label: '综合风险评分', description: '5大方面综合打分与一票否决排查', color: '#dc2626' },
    { key: 'sampleReport', label: '样品/检测报告', description: '检测机构资质与报告缺漏核查', color: '#d97706' },
    { key: 'jointBid', label: '联合投标协议', description: '联合体分工与各方签章核查', color: '#475569' },
    { key: 'ebidSubmit', label: '电子投标提交', description: '电子标格式与电子签章核查', color: '#0f766e' },
    { key: 'pricingLogic', label: '报价逻辑闭环', description: '单价×数量算术与成本合理性', color: '#be185d' },
  ];

  useEffect(() => {
    return () => {
      pollRunTokenRef.current += 1;
      reportsSeqRef.current += 1;
    };
  }, []);

  // 当切回页面后，在后台继续运行的单项同步检查完成或失败并写入 snapshot 时，实时回显结果或报错
  useEffect(() => {
    const bgTs = currentSnapshot?.bgCompletedAt || 0;
    if (!bgTs || bgTs === lastSyncedBgCompletedRef.current) return;
    lastSyncedBgCompletedRef.current = bgTs;
    if (currentSnapshot?.results) {
      setError('');
      setResultCheckType(currentSnapshot.resultCheckType || 'fullCheck');
      setResults(currentSnapshot.results);
      setReportMeta(currentSnapshot.reportMeta || null);
      if (checkMode === 'project' && selectedProjectId) {
        void loadReports(selectedProjectId);
      }
    } else if (currentSnapshot?.error) {
      setResults(null);
      setReportMeta(null);
      setError(currentSnapshot.error);
      if (snapshotKey) {
        persistSnapshot(snapshotKey, { error: null });
      }
    }
  }, [currentSnapshot?.bgCompletedAt]);

  const handleCancelCheckTask = async () => {
    if (!taskProgress?.taskId || cancellingTask) return;
    const cancelId = taskProgress.taskId;
    const cancelTitle = taskProgress.title || '检查任务';
    const reqProjectId = checkMode === 'project' ? selectedProjectId : '';
    setCancellingTask(true);
    try {
      await tasksApi.cancel(cancelId);
      useTaskStore.getState().markTaskConsumed(cancelId);
      pollRunTokenRef.current += 1;
      setTaskProgress(null);
      setLoading(false);
      setSelfcheckBusy(false);
      setError(`${cancelTitle}已取消`);
      void useTaskStore.getState().syncTasks(reqProjectId || undefined).catch(() => undefined);
    } catch (e: unknown) {
      setError(getApiErrorMessage(e, '取消检查任务失败'));
    } finally {
      setCancellingTask(false);
    }
  };

  const pollCheckTask = async (
    taskId: string,
    checkType: CheckType,
    runToken: number,
    reqProjectId: string,
    options?: {
      initialTask?: BackgroundTaskResponse | null;
      immediateFirstPoll?: boolean;
      taskType?: string;
      title?: string;
    },
  ): Promise<void> => {
    const initialTask = options?.initialTask;
    const resolvedTitle = options?.title || resolveTaskTitle(initialTask, checkType);
    const resolvedTaskType = options?.taskType || initialTask?.task_type;
    if (initialTask) {
      setTaskProgress({
        taskId,
        taskType: resolvedTaskType,
        checkType,
        title: resolvedTitle,
        progress: toProgressPct(initialTask.progress),
        message: String(initialTask.progress_message || `正在执行${resolvedTitle}...`),
        elapsed: Math.round(Number(initialTask.elapsed_seconds ?? 0)),
      });
    } else {
      setTaskProgress({
        taskId,
        taskType: resolvedTaskType,
        checkType,
        title: resolvedTitle,
        progress: 5,
        message: `${resolvedTitle}后台任务已启动...`,
        elapsed: 0,
      });
    }

    const targetSnapshotKey = reqProjectId ? `check:project:${reqProjectId}` : 'check:upload';
    const maxPolls = 450;
    for (let i = 0; i < maxPolls; i++) {
      if (pollRunTokenRef.current !== runToken) return;
      if (reqProjectId && selectedProjectIdRef.current !== reqProjectId) return;
      if (i > 0 || !options?.immediateFirstPoll) {
        await new Promise((r) => setTimeout(r, 1500));
      }
      if (pollRunTokenRef.current !== runToken) return;
      if (reqProjectId && selectedProjectIdRef.current !== reqProjectId) return;
      try {
        const statusRes = await checkApi.getTask(taskId);
        if (pollRunTokenRef.current !== runToken) return;
        if (reqProjectId && selectedProjectIdRef.current !== reqProjectId) return;
        const t = statusRes.data;
        const liveTitle = resolveTaskTitle(t, checkType) || resolvedTitle;
        setTaskProgress({
          taskId,
          taskType: t.task_type || resolvedTaskType,
          checkType,
          title: liveTitle,
          progress: toProgressPct(t.progress),
          message: String(t.progress_message || `正在执行${liveTitle}...`),
          elapsed: Math.round(Number(t.elapsed_seconds ?? 0)),
        });
        if (t.status === 'completed') {
          useTaskStore.getState().markTaskConsumed(taskId);
          const resultObj = (t.result as Record<string, unknown>) || {};
          setTaskProgress(null);
          if (resultObj.cancelled === true) {
            setError(`${liveTitle}已取消`);
            void useTaskStore.getState().syncTasks(reqProjectId || undefined).catch(() => undefined);
            return;
          }
          const metaBanner: ReportMetaBanner = {
            reportId: typeof resultObj.report_id === 'string' ? resultObj.report_id : undefined,
            typeLabel: getReportTypeLabel(checkType),
            createdAt: new Date().toISOString(),
            source: 'live',
          };
          setResultCheckType(checkType);
          setResults(resultObj);
          setReportMeta(metaBanner);
          const uploadPatch: Partial<CheckPageSnapshot> = reqProjectId
            ? {}
            : {
                bidFileName:
                  typeof resultObj.bid_filename === 'string'
                    ? resultObj.bid_filename
                    : typeof t.meta?.bid_filename === 'string'
                      ? t.meta.bid_filename
                      : undefined,
                tenderFileName:
                  typeof resultObj.tender_filename === 'string'
                    ? resultObj.tender_filename
                    : typeof t.meta?.tender_filename === 'string'
                      ? t.meta.tender_filename
                      : undefined,
              };
          if (!reqProjectId && (uploadPatch.bidFileName || uploadPatch.tenderFileName)) {
            setUploadFileHints((prev) => ({
              bidFileName: uploadPatch.bidFileName ?? prev.bidFileName,
              tenderFileName: uploadPatch.tenderFileName ?? prev.tenderFileName,
            }));
          }
          persistSnapshot(targetSnapshotKey, {
            results: resultObj,
            resultCheckType: checkType,
            activeCheck: checkType,
            reportMeta: metaBanner,
            singleCheckLoading: false,
            error: null,
            ...uploadPatch,
          });
          if (reqProjectId) {
            void loadReports(reqProjectId);
            void refreshProjects().catch(() => undefined);
          }
          void useTaskStore.getState().syncTasks(reqProjectId || undefined).catch(() => undefined);
          return;
        }
        if (t.status === 'failed' || t.status === 'cancelled') {
          useTaskStore.getState().markTaskConsumed(taskId);
          setTaskProgress(null);
          setError(t.error || (t.status === 'cancelled' ? `${liveTitle}已取消` : `${liveTitle}执行失败`));
          void useTaskStore.getState().syncTasks(reqProjectId || undefined).catch(() => undefined);
          return;
        }
      } catch {
        // 轮询瞬时错误继续重试
      }
    }
    if (pollRunTokenRef.current === runToken && (!reqProjectId || selectedProjectIdRef.current === reqProjectId)) {
      setTaskProgress(null);
      setError(`${resolvedTitle}等待超时，请稍后刷新报告列表查看结果`);
    }
  };

  const handleProjectCheck = async () => {
    if (!selectedProjectId) return;
    const runToken = ++pollRunTokenRef.current;
    const reqProjectId = selectedProjectId;
    const reqCheckType = activeCheck;
    const targetSnapshotKey = `check:project:${reqProjectId}`;
    const checkLabel = checkOptions.find((o) => o.key === reqCheckType)?.label || getReportTypeLabel(reqCheckType);

    setLoading(true);
    setError('');
    setResults(null);
    setReportMeta(null);
    setTaskProgress(null);
    setExpandedChecks({});
    setFullCheckFilter('all');
    persistSnapshot(targetSnapshotKey, {
      activeCheck: reqCheckType,
      results: null,
      reportMeta: null,
      error: null,
      singleCheckLoading: false,
    });

    try {
      const asyncOpt = { asyncMode: true };
      let res;
      switch (reqCheckType) {
        case 'compliance': res = await checkApi.compliance(reqProjectId, asyncOpt); break;
        case 'disqualification': res = await checkApi.disqualification(reqProjectId, asyncOpt); break;
        case 'qualification': res = await checkApi.qualification(reqProjectId, asyncOpt); break;
        case 'pricing': res = await checkApi.pricing(reqProjectId, asyncOpt); break;
        case 'fitScore': res = await checkApi.fitScore(reqProjectId, asyncOpt); break;
        case 'selfcheck': res = await checkApi.selfcheck(reqProjectId, {}, asyncOpt); break;
        case 'deposit': res = await checkApi.deposit(reqProjectId, asyncOpt); break;
        case 'signature': res = await checkApi.signature(reqProjectId, asyncOpt); break;
        case 'validity': res = await checkApi.validity(reqProjectId, asyncOpt); break;
        case 'consistency': res = await checkApi.consistency(reqProjectId, asyncOpt); break;
        case 'duplicate': res = await checkApi.duplicate(reqProjectId, asyncOpt); break;
        case 'mandatoryReq': res = await checkApi.mandatoryReq(reqProjectId, asyncOpt); break;
        case 'docIntegrity': res = await checkApi.docIntegrity(reqProjectId, asyncOpt); break;
        case 'aiTextCheck': res = await checkApi.aiTextCheck(reqProjectId, asyncOpt); break;
        case 'riskScore': res = await checkApi.riskScore(reqProjectId, asyncOpt); break;
        case 'crossCheck': res = await checkApi.crossCheck(reqProjectId, asyncOpt); break;
        case 'sampleReport': res = await checkApi.sampleReport(reqProjectId, asyncOpt); break;
        case 'jointBid': res = await checkApi.jointBid(reqProjectId, asyncOpt); break;
        case 'ebidSubmit': res = await checkApi.ebidSubmit(reqProjectId, asyncOpt); break;
        case 'pricingLogic': res = await checkApi.pricingLogic(reqProjectId, asyncOpt); break;
        case 'fullCheck':
        default: res = await checkApi.fullCheck(reqProjectId); break;
      }
      const dataObj = res.data as Record<string, unknown>;
      if (dataObj && typeof dataObj.task_id === 'string' && dataObj.task_id) {
        const resolvedTaskType =
          typeof dataObj.task_type === 'string' && dataObj.task_type
            ? dataObj.task_type
            : reqCheckType === 'fullCheck'
              ? 'full_check'
              : 'single_check';
        useTaskStore.getState().notifyTaskStarted({
          task_id: dataObj.task_id,
          task_type: resolvedTaskType,
          status: (dataObj.status as BackgroundTaskResponse['status']) || 'pending',
          project_id: reqProjectId,
          meta: { mode: 'project', check_type: reqCheckType, label: checkLabel },
        });
        if (isProjectContextStale(reqProjectId, runToken)) return;
        await pollCheckTask(dataObj.task_id, reqCheckType, runToken, reqProjectId, {
          immediateFirstPoll: Boolean(dataObj.already_running),
          taskType: resolvedTaskType,
          title: checkLabel,
        });
      } else {
        const metaBanner: ReportMetaBanner = {
          typeLabel: checkLabel,
          createdAt: new Date().toISOString(),
          source: 'live',
        };
        const stale = isProjectContextStale(reqProjectId, runToken);
        persistSnapshot(targetSnapshotKey, {
          results: dataObj,
          resultCheckType: reqCheckType,
          activeCheck: reqCheckType,
          reportMeta: metaBanner,
          error: null,
          singleCheckLoading: false,
          ...(stale ? { bgCompletedAt: Date.now() } : {}),
        });
        void refreshProjects().catch(() => undefined);
        if (!stale) {
          setResultCheckType(reqCheckType);
          setResults(dataObj);
          setReportMeta(metaBanner);
          void loadReports(reqProjectId);
        }
      }
    } catch (e: unknown) {
      const errMsg = getApiErrorMessage(e, '检查失败');
      const stale = isProjectContextStale(reqProjectId, runToken);
      if (stale) {
        persistSnapshot(targetSnapshotKey, {
          singleCheckLoading: false,
          results: null,
          reportMeta: null,
          error: errMsg,
          bgCompletedAt: Date.now(),
        });
      } else {
        setError(errMsg);
      }
    } finally {
      if (!isProjectContextStale(reqProjectId, runToken)) {
        setLoading(false);
      }
    }
  };

  const handleUploadCheck = async () => {
    if (!bidFile) {
      setError('请先上传投标文件');
      return;
    }
    const runToken = ++pollRunTokenRef.current;
    const reqCheckType = activeCheck;
    const reqBidFile = bidFile;
    const reqTenderFile = tenderFile;
    const checkLabel = checkOptions.find((o) => o.key === reqCheckType)?.label || getReportTypeLabel(reqCheckType);

    setLoading(true);
    setError('');
    setResults(null);
    setReportMeta(null);
    setTaskProgress(null);
    setExpandedChecks({});
    setFullCheckFilter('all');
    persistSnapshot('check:upload', {
      activeCheck: reqCheckType,
      results: null,
      reportMeta: null,
      error: null,
      singleCheckLoading: false,
      bidFileName: reqBidFile.name,
      tenderFileName: reqTenderFile?.name || null,
    });

    try {
      // 外部标书对比模式与站内项目严格隔离，固定传 undefined，防止污染当前项目的 bid 文档与检查报告
      const res = await checkApi.uploadCheck(reqBidFile, reqTenderFile, reqCheckType, undefined, { asyncMode: true });
      const dataObj = res.data as Record<string, unknown>;
      if (dataObj && typeof dataObj.task_id === 'string' && dataObj.task_id) {
        const resolvedTaskType =
          typeof dataObj.task_type === 'string' && dataObj.task_type
            ? dataObj.task_type
            : reqCheckType === 'fullCheck'
              ? 'upload_full_check'
              : 'upload_single_check';
        useTaskStore.getState().notifyTaskStarted({
          task_id: dataObj.task_id,
          task_type: resolvedTaskType,
          status: (dataObj.status as BackgroundTaskResponse['status']) || 'pending',
          project_id: null,
          meta: {
            mode: 'upload',
            check_type: reqCheckType,
            label: checkLabel,
            bid_filename:
              typeof dataObj.bid_filename === 'string' ? dataObj.bid_filename : reqBidFile.name,
            tender_filename:
              typeof dataObj.tender_filename === 'string'
                ? dataObj.tender_filename
                : reqTenderFile?.name || null,
          },
        });
        if (pollRunTokenRef.current !== runToken) return;
        await pollCheckTask(dataObj.task_id, reqCheckType, runToken, '', {
          immediateFirstPoll: Boolean(dataObj.already_running),
          taskType: resolvedTaskType,
          title: checkLabel,
        });
      } else {
        const metaBanner: ReportMetaBanner = {
          typeLabel: checkLabel,
          createdAt: new Date().toISOString(),
          source: 'live',
        };
        const stale = pollRunTokenRef.current !== runToken;
        persistSnapshot('check:upload', {
          results: dataObj,
          resultCheckType: reqCheckType,
          activeCheck: reqCheckType,
          reportMeta: metaBanner,
          error: null,
          bidFileName:
            typeof dataObj?.bid_filename === 'string' ? dataObj.bid_filename : reqBidFile.name,
          tenderFileName:
            typeof dataObj?.tender_filename === 'string'
              ? dataObj.tender_filename
              : reqTenderFile?.name || null,
          singleCheckLoading: false,
          ...(stale ? { bgCompletedAt: Date.now() } : {}),
        });
        if (!stale) {
          setResultCheckType(reqCheckType);
          setResults(dataObj);
          setReportMeta(metaBanner);
        }
      }
    } catch (e: unknown) {
      const errMsg = getApiErrorMessage(e, '检查失败');
      const stale = pollRunTokenRef.current !== runToken;
      if (stale) {
        persistSnapshot('check:upload', {
          singleCheckLoading: false,
          results: null,
          reportMeta: null,
          error: errMsg,
          bgCompletedAt: Date.now(),
        });
      } else {
        setError(errMsg);
      }
    } finally {
      if (pollRunTokenRef.current === runToken) {
        setLoading(false);
      }
    }
  };

  const handleSaveSelfcheckManual = async (confirmations: Record<string, boolean>) => {
    const reqProjectId = selectedProjectId;
    if (!reqProjectId) return;
    const runToken = pollRunTokenRef.current;
    setSelfcheckBusy(true);
    setError('');
    try {
      const manualConfirmedIds = Object.entries(confirmations)
        .filter(([, checked]) => checked)
        .map(([id]) => id);
      const res = await checkApi.selfcheck(reqProjectId, {
        rerun_missing: false,
        manual_confirmed_ids: manualConfirmedIds,
      });
      const metaBanner: ReportMetaBanner = {
        typeLabel: '废标自查',
        createdAt: new Date().toISOString(),
        source: 'live',
      };
      const stale = isProjectContextStale(reqProjectId, runToken);
      persistSnapshot(`check:project:${reqProjectId}`, {
        results: res.data,
        resultCheckType: 'selfcheck',
        reportMeta: metaBanner,
        ...(stale ? { bgCompletedAt: Date.now() } : {}),
      });
      void refreshProjects().catch(() => undefined);
      if (stale) return;
      setResultCheckType('selfcheck');
      setResults(res.data);
      setReportMeta(metaBanner);
      void loadReports(reqProjectId);
    } catch (e: unknown) {
      if (!isProjectContextStale(reqProjectId, runToken)) {
        setError(getApiErrorMessage(e, '保存人工确认状态失败'));
      }
    } finally {
      if (!isProjectContextStale(reqProjectId, runToken)) {
        setSelfcheckBusy(false);
      }
    }
  };

  const handleRerunSelfcheckMissing = async () => {
    const reqProjectId = selectedProjectId;
    if (!reqProjectId) return;
    const runToken = ++pollRunTokenRef.current;
    setSelfcheckBusy(true);
    setLoading(true);
    setError('');
    try {
      const res = await checkApi.selfcheck(reqProjectId, { rerun_missing: true }, { asyncMode: true });
      const dataObj = res.data as Record<string, unknown>;
      if (dataObj && typeof dataObj.task_id === 'string' && dataObj.task_id) {
        useTaskStore.getState().notifyTaskStarted({
          task_id: dataObj.task_id,
          task_type: 'selfcheck_rerun',
          status: (dataObj.status as BackgroundTaskResponse['status']) || 'pending',
          project_id: reqProjectId,
          meta: { mode: 'project', check_type: 'selfcheck', label: '废标自查补跑' },
        });
        if (isProjectContextStale(reqProjectId, runToken)) return;
        await pollCheckTask(dataObj.task_id, 'selfcheck', runToken, reqProjectId, {
          immediateFirstPoll: Boolean(dataObj.already_running),
          taskType: 'selfcheck_rerun',
          title: '废标自查补跑',
        });
      } else {
        const metaBanner: ReportMetaBanner = {
          typeLabel: '废标自查',
          createdAt: new Date().toISOString(),
          source: 'live',
        };
        const stale = isProjectContextStale(reqProjectId, runToken);
        persistSnapshot(`check:project:${reqProjectId}`, {
          results: dataObj,
          resultCheckType: 'selfcheck',
          reportMeta: metaBanner,
          error: null,
          ...(stale ? { bgCompletedAt: Date.now() } : {}),
        });
        void refreshProjects().catch(() => undefined);
        if (stale) return;
        setResultCheckType('selfcheck');
        setResults(dataObj);
        setReportMeta(metaBanner);
        void loadReports(reqProjectId);
      }
    } catch (e: unknown) {
      if (!isProjectContextStale(reqProjectId, runToken)) {
        setError(getApiErrorMessage(e, '补跑缺失自查项失败'));
      }
    } finally {
      if (!isProjectContextStale(reqProjectId, runToken)) {
        setSelfcheckBusy(false);
        setLoading(false);
      }
    }
  };

  const handleUploadBid = async () => {
    const reqProjectId = selectedProjectId;
    const fileToUpload = projectBidFile;
    if (!reqProjectId || !fileToUpload) return;
    const runToken = pollRunTokenRef.current;
    setBidUploading(true);
    setBidUploadMsg(null);
    try {
      const res = await checkApi.uploadBid(reqProjectId, fileToUpload);
      if (isProjectContextStale(reqProjectId, runToken)) return;
      const textLength = (res.data as { text_length?: number })?.text_length ?? 0;
      setBidUploadMsg({ type: 'success', text: `已入库（解析 ${textLength} 字符），检查将以该文件为准` });
      setProjectBidFile(null);
      if (projectBidFileRef.current) {
        projectBidFileRef.current.value = '';
      }
    } catch (e) {
      if (!isProjectContextStale(reqProjectId, runToken)) {
        setBidUploadMsg({ type: 'error', text: getApiErrorMessage(e, '上传失败') });
      }
    } finally {
      if (!isProjectContextStale(reqProjectId, runToken)) {
        setBidUploading(false);
      }
    }
  };

  const handleClearBidDocuments = async () => {
    const reqProjectId = selectedProjectId;
    if (!reqProjectId || bidClearing) return;
    const runToken = pollRunTokenRef.current;
    setBidClearing(true);
    setBidUploadMsg(null);
    try {
      const res = await checkApi.clearBidDocuments(reqProjectId);
      if (isProjectContextStale(reqProjectId, runToken)) return;
      const deleted = res.data?.deleted ?? 0;
      setProjectBidFile(null);
      if (projectBidFileRef.current) {
        projectBidFileRef.current.value = '';
      }
      setBidUploadMsg({
        type: 'success',
        text:
          deleted > 0
            ? `已清除 ${deleted} 份外部成稿，后续审查将恢复以站内生成的章节正文为准`
            : '当前项目暂无已上传的外部成稿，审查默认以站内生成的章节正文为准',
      });
    } catch (e) {
      if (!isProjectContextStale(reqProjectId, runToken)) {
        setBidUploadMsg({ type: 'error', text: getApiErrorMessage(e, '清除外部成稿失败') });
      }
    } finally {
      if (!isProjectContextStale(reqProjectId, runToken)) {
        setBidClearing(false);
      }
    }
  };

  const handleCheck = () => {
    if (checkMode === 'upload') {
      handleUploadCheck();
    } else {
      handleProjectCheck();
    }
  };

  const getRiskBadgeClass = (level: string) => {
    switch (level) {
      case 'high': return 'bm-badge-danger';
      case 'medium': return 'bm-badge-warning';
      case 'low': return 'bm-badge-success';
      default: return 'bm-badge-neutral';
    }
  };

  const loadReports = async (targetProjectId: string) => {
    const pid = targetProjectId.trim();
    if (!pid) return;
    const seq = ++reportsSeqRef.current;
    try {
      const res = await checkApi.listReports(pid);
      if (reportsSeqRef.current !== seq || selectedProjectIdRef.current !== pid) return;
      setReports(res.data.reports || []);
    } catch (e) {
      if (reportsSeqRef.current !== seq || selectedProjectIdRef.current !== pid) return;
      console.error('加载报告列表失败', e);
    }
  };

  const handleViewReportDetail = async (reportId: string) => {
    const reqProjectId = selectedProjectId;
    if (!reqProjectId || !reportId) return;
    const runToken = pollRunTokenRef.current;
    setLoadingReportId(reportId);
    setError('');
    try {
      const res = await checkApi.getReportDetail(reqProjectId, reportId);
      if (isProjectContextStale(reqProjectId, runToken)) return;
      const detail = (res.data && typeof res.data === 'object' ? res.data : {}) as Record<string, unknown>;
      const rawType = String(detail.route_key || detail.type || '');
      const mappedType = mapBackendReportTypeToCheckType(rawType);
      const normalizedResults = normalizeReportDetailToResults(detail, mappedType);
      const metaBanner: ReportMetaBanner = {
        reportId: String(detail.id || reportId),
        typeLabel: getReportTypeLabel(String(detail.type || rawType)),
        createdAt: typeof detail.created_at === 'string' ? detail.created_at : null,
        source: 'history_click',
      };
      setResultCheckType(mappedType);
      setResults(normalizedResults);
      setReportMeta(metaBanner);
      setExpandedChecks({});
      persistSnapshot(`check:project:${reqProjectId}`, {
        results: normalizedResults,
        resultCheckType: mappedType,
        reportMeta: metaBanner,
      });
      requestAnimationFrame(() => {
        resultsSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    } catch (e: unknown) {
      if (!isProjectContextStale(reqProjectId, runToken)) {
        setError(getApiErrorMessage(e, '加载历史报告详情失败'));
      }
    } finally {
      if (!isProjectContextStale(reqProjectId, runToken)) {
        setLoadingReportId(null);
      }
    }
  };

  const handleExportReport = async (reportId: string, format: 'markdown' | 'html' | 'pdf' = 'markdown') => {
    const reqProjectId = selectedProjectId;
    if (!reqProjectId) return;
    const runToken = pollRunTokenRef.current;
    setReportExportMsg(null);
    try {
      const res = await checkApi.exportReport(reqProjectId, reportId, format);
      const mimeMap: Record<string, string> = {
        markdown: 'text/markdown;charset=utf-8',
        html: 'text/html;charset=utf-8',
        pdf: 'application/pdf',
      };
      const extMap: Record<string, string> = {
        markdown: 'md',
        html: 'html',
        pdf: 'pdf',
      };
      const blob = new Blob([res.data as unknown as BlobPart], { type: mimeMap[format] || 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `check_report_${reportId.slice(0, 8)}.${extMap[format] || format}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 3000);
      if (!isProjectContextStale(reqProjectId, runToken)) {
        setReportExportMsg({ type: 'success', text: `检查报告（${format.toUpperCase()}）已开始下载` });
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
            msg = text.slice(0, 200) || `导出失败（HTTP ${err.response?.status ?? '未知'}）`;
          }
        } catch {
          msg = `导出失败（HTTP ${err.response?.status ?? '未知'}）`;
        }
      } else {
        msg = getApiErrorMessage(e, `导出 ${format.toUpperCase()} 报告失败`);
      }
      if (!isProjectContextStale(reqProjectId, runToken)) {
        setReportExportMsg({ type: 'error', text: msg });
      }
    }
  };

  useEffect(() => {
    const runToken = ++pollRunTokenRef.current;
    const reportsSeq = ++reportsSeqRef.current;
    setLoading(false);
    setTaskProgress(null);
    setError('');
    setSelfcheckBusy(false);
    setBidUploading(false);
    setBidClearing(false);
    setLoadingReportId(null);
    setReportExportMsg(null);
    setBidUploadMsg(null);
    setProjectBidFile(null);

    if (checkMode === 'project') {
      if (!selectedProjectId) {
        setReports([]);
        setResults(null);
        setReportMeta(null);
        return;
      }

      const targetProjectId = selectedProjectId;
      const snapKey = `check:project:${targetProjectId}`;
      const snap = useTaskStore.getState().getPageSnapshot<CheckPageSnapshot>(snapKey);
      lastSyncedBgCompletedRef.current = snap?.bgCompletedAt || 0;
      const hasCachedResults = Boolean(snap?.results);
      const isSingleCheckInFlight = Boolean(
        snap?.singleCheckLoading && Date.now() - (snap.singleCheckStartedAt || 0) < 310_000,
      );
      const hadSnapshotError = Boolean(snap?.error);

      if (snap?.activeCheck) {
        setActiveCheck(snap.activeCheck);
      }
      if (snap?.results) {
        setResultCheckType(snap.resultCheckType || 'fullCheck');
        setResults(snap.results);
        setReportMeta(snap.reportMeta || null);
      } else {
        setResults(null);
        setReportMeta(null);
      }
      if (snap?.error) {
        setError(snap.error);
        persistSnapshot(snapKey, { error: null });
      }

      const recoverProject = async () => {
        const [tasksOutcome, reportsOutcome] = await Promise.allSettled([
          tasksApi.list({
            project_id: targetProjectId,
            task_types: ['full_check', 'single_check', 'selfcheck_rerun'],
          }),
          checkApi.listReports(targetProjectId, true),
        ]);
        if (isProjectContextStale(targetProjectId, runToken)) return;

        let latestDetail: Record<string, unknown> | null = null;
        if (reportsOutcome.status === 'fulfilled') {
          const repData = reportsOutcome.value.data as {
            reports?: Array<{ id: string; type: string; risk_level: string; created_at: string }>;
            latest_report_detail?: Record<string, unknown> | null;
            latest_detail?: Record<string, unknown> | null;
          };
          if (reportsSeqRef.current === reportsSeq && selectedProjectIdRef.current === targetProjectId) {
            setReports(repData.reports || []);
          }
          latestDetail = repData.latest_report_detail ?? repData.latest_detail ?? null;
        }

        const taskData = tasksOutcome.status === 'fulfilled' ? tasksOutcome.value.data : null;
        const activeTask = taskData?.active_task ?? null;
        const latestTask = taskData?.latest_task ?? null;

        if (activeTask && activeTask.task_id) {
          const recoveredType = resolveCheckTypeFromTask(activeTask);
          const recoveredTitle = resolveTaskTitle(activeTask, recoveredType);
          setActiveCheck(recoveredType);
          setLoading(true);
          if (activeTask.task_type === 'selfcheck_rerun') {
            setSelfcheckBusy(true);
          }
          setError('');
          setTaskProgress({
            taskId: activeTask.task_id,
            taskType: activeTask.task_type,
            checkType: recoveredType,
            title: recoveredTitle,
            progress: toProgressPct(activeTask.progress),
            message: String(activeTask.progress_message || `正在执行${recoveredTitle}...`),
            elapsed: Math.round(Number(activeTask.elapsed_seconds ?? 0)),
          });
          try {
            await pollCheckTask(activeTask.task_id, recoveredType, runToken, targetProjectId, {
              initialTask: activeTask,
              taskType: activeTask.task_type,
              title: recoveredTitle,
            });
          } finally {
            if (!isProjectContextStale(targetProjectId, runToken)) {
              setLoading(false);
              setSelfcheckBusy(false);
            }
          }
          return;
        }

        let restoredFromTask = false;
        let hadTaskError = false;
        if (latestTask && !useTaskStore.getState().isTaskConsumed(latestTask.task_id)) {
          const recoveredType = resolveCheckTypeFromTask(latestTask);
          const recoveredTitle = resolveTaskTitle(latestTask, recoveredType);
          if (
            latestTask.status === 'failed' ||
            latestTask.status === 'cancelled' ||
            (latestTask.status === 'completed' && latestTask.success === false)
          ) {
            useTaskStore.getState().markTaskConsumed(latestTask.task_id);
            hadTaskError = true;
            setError(
              latestTask.error ||
                (latestTask.status === 'cancelled'
                  ? `${recoveredTitle}已取消`
                  : `后台${recoveredTitle}执行失败`),
            );
          } else if (latestTask.status === 'completed') {
            try {
              const fullRes = await tasksApi.get(latestTask.task_id);
              if (isProjectContextStale(targetProjectId, runToken)) return;
              useTaskStore.getState().markTaskConsumed(latestTask.task_id);
              const fullTask = fullRes.data;
              if (fullTask?.result && typeof fullTask.result === 'object') {
                const resultObj = fullTask.result as Record<string, unknown>;
                const metaBanner: ReportMetaBanner = {
                  reportId:
                    typeof resultObj.report_id === 'string'
                      ? resultObj.report_id
                      : latestTask.report_id || undefined,
                  typeLabel: recoveredTitle,
                  createdAt: fullTask.created_at
                    ? new Date(fullTask.created_at * 1000).toISOString()
                    : new Date().toISOString(),
                  source: 'task_recovery',
                };
                setResultCheckType(recoveredType);
                setResults(resultObj);
                setReportMeta(metaBanner);
                persistSnapshot(snapKey, {
                  results: resultObj,
                  resultCheckType: recoveredType,
                  activeCheck: recoveredType,
                  reportMeta: metaBanner,
                  error: null,
                });
                void refreshProjects().catch(() => undefined);
                restoredFromTask = true;
              }
            } catch {
              // 若任务详情已过期，降级回显最新持久化报告
            }
          }
        }

        if (
          !restoredFromTask &&
          !hadTaskError &&
          !hasCachedResults &&
          !isSingleCheckInFlight &&
          !hadSnapshotError &&
          latestDetail &&
          typeof latestDetail === 'object'
        ) {
          const rawType = String(latestDetail.route_key || latestDetail.type || '');
          const mappedType = mapBackendReportTypeToCheckType(rawType);
          const normalizedResults = normalizeReportDetailToResults(latestDetail, mappedType);
          const metaBanner: ReportMetaBanner = {
            reportId: typeof latestDetail.id === 'string' ? latestDetail.id : undefined,
            typeLabel: getReportTypeLabel(String(latestDetail.type || rawType)),
            createdAt: typeof latestDetail.created_at === 'string' ? latestDetail.created_at : null,
            source: 'latest_report',
          };
          setResultCheckType(mappedType);
          setResults(normalizedResults);
          setReportMeta(metaBanner);
          persistSnapshot(snapKey, {
            results: normalizedResults,
            resultCheckType: mappedType,
            reportMeta: metaBanner,
          });
        }
      };

      void recoverProject();
      return;
    }

    // 外部上传模式（checkMode === 'upload'）：恢复快照并检测后台上传任务 / 项目活跃任务
    const uploadSnap = useTaskStore.getState().getPageSnapshot<CheckPageSnapshot>('check:upload');
    lastSyncedBgCompletedRef.current = uploadSnap?.bgCompletedAt || 0;
    if (uploadSnap?.activeCheck) {
      setActiveCheck(uploadSnap.activeCheck);
    }
    if (uploadSnap?.results) {
      setResultCheckType(uploadSnap.resultCheckType || 'fullCheck');
      setResults(uploadSnap.results);
      setReportMeta(uploadSnap.reportMeta || null);
    } else {
      setResults(null);
      setReportMeta(null);
    }
    if (uploadSnap?.error) {
      setError(uploadSnap.error);
      persistSnapshot('check:upload', { error: null });
    }
    if (uploadSnap?.bidFileName || uploadSnap?.tenderFileName) {
      setUploadFileHints((prev) => ({
        bidFileName: prev.bidFileName ?? uploadSnap.bidFileName ?? null,
        tenderFileName: prev.tenderFileName ?? uploadSnap.tenderFileName ?? null,
      }));
    }

    const recoverUpload = async () => {
      const shouldProbeProjectActive =
        !userPickedUploadRef.current &&
        searchParams.get('mode') !== 'upload' &&
        Boolean(selectedProjectId);

      const [uploadTasksOutcome, projectTasksOutcome] = await Promise.allSettled([
        tasksApi.list({
          task_types: ['upload_full_check', 'upload_single_check', 'full_check'],
          projectless_only: true,
        }),
        shouldProbeProjectActive
          ? tasksApi.list({
              project_id: selectedProjectId,
              task_types: ['full_check', 'single_check', 'selfcheck_rerun'],
            })
          : Promise.resolve(null),
      ]);
      if (pollRunTokenRef.current !== runToken) return;

      const uploadData = uploadTasksOutcome.status === 'fulfilled' ? uploadTasksOutcome.value.data : null;
      const uploadActive = uploadData?.active_task ?? null;
      const uploadLatest = uploadData?.latest_task ?? null;

      if (
        !uploadActive &&
        shouldProbeProjectActive &&
        projectTasksOutcome.status === 'fulfilled' &&
        projectTasksOutcome.value?.data?.active_task
      ) {
        writeStoredCheckMode('project');
        setCheckMode('project');
        return;
      }

      if (uploadActive && uploadActive.task_id) {
        const recoveredType = resolveCheckTypeFromTask(uploadActive);
        const recoveredTitle = resolveTaskTitle(uploadActive, recoveredType);
        const metaBid = typeof uploadActive.meta?.bid_filename === 'string' ? uploadActive.meta.bid_filename : null;
        const metaTender =
          typeof uploadActive.meta?.tender_filename === 'string' ? uploadActive.meta.tender_filename : null;
        if (metaBid || metaTender) {
          setUploadFileHints((prev) => ({
            bidFileName: metaBid ?? prev.bidFileName,
            tenderFileName: metaTender ?? prev.tenderFileName,
          }));
          persistSnapshot('check:upload', {
            bidFileName: metaBid ?? uploadSnap?.bidFileName ?? null,
            tenderFileName: metaTender ?? uploadSnap?.tenderFileName ?? null,
          });
        }
        setActiveCheck(recoveredType);
        setLoading(true);
        setError('');
        setTaskProgress({
          taskId: uploadActive.task_id,
          taskType: uploadActive.task_type,
          checkType: recoveredType,
          title: recoveredTitle,
          progress: toProgressPct(uploadActive.progress),
          message: String(uploadActive.progress_message || `正在执行${recoveredTitle}...`),
          elapsed: Math.round(Number(uploadActive.elapsed_seconds ?? 0)),
        });
        try {
          await pollCheckTask(uploadActive.task_id, recoveredType, runToken, '', {
            initialTask: uploadActive,
            taskType: uploadActive.task_type,
            title: recoveredTitle,
          });
        } finally {
          if (pollRunTokenRef.current === runToken) {
            setLoading(false);
          }
        }
        return;
      }

      if (uploadLatest && !useTaskStore.getState().isTaskConsumed(uploadLatest.task_id)) {
        const recoveredType = resolveCheckTypeFromTask(uploadLatest);
        const recoveredTitle = resolveTaskTitle(uploadLatest, recoveredType);
        if (
          uploadLatest.status === 'failed' ||
          uploadLatest.status === 'cancelled' ||
          (uploadLatest.status === 'completed' && uploadLatest.success === false)
        ) {
          useTaskStore.getState().markTaskConsumed(uploadLatest.task_id);
          setError(
            uploadLatest.error ||
              (uploadLatest.status === 'cancelled'
                ? `外部标书${recoveredTitle}已取消`
                : `外部标书${recoveredTitle}失败`),
          );
        } else if (uploadLatest.status === 'completed') {
          try {
            const fullRes = await tasksApi.get(uploadLatest.task_id);
            if (pollRunTokenRef.current !== runToken) return;
            useTaskStore.getState().markTaskConsumed(uploadLatest.task_id);
            const fullTask = fullRes.data;
            if (fullTask?.result && typeof fullTask.result === 'object') {
              const resultObj = fullTask.result as Record<string, unknown>;
              const metaBid =
                typeof resultObj.bid_filename === 'string'
                  ? resultObj.bid_filename
                  : typeof fullTask.meta?.bid_filename === 'string'
                    ? fullTask.meta.bid_filename
                    : null;
              const metaTender =
                typeof resultObj.tender_filename === 'string'
                  ? resultObj.tender_filename
                  : typeof fullTask.meta?.tender_filename === 'string'
                    ? fullTask.meta.tender_filename
                    : null;
              const metaBanner: ReportMetaBanner = {
                typeLabel: recoveredTitle,
                createdAt: fullTask.created_at
                  ? new Date(fullTask.created_at * 1000).toISOString()
                  : new Date().toISOString(),
                source: 'task_recovery',
              };
              setResultCheckType(recoveredType);
              setResults(resultObj);
              setReportMeta(metaBanner);
              if (metaBid || metaTender) {
                setUploadFileHints((prev) => ({
                  bidFileName: metaBid ?? prev.bidFileName,
                  tenderFileName: metaTender ?? prev.tenderFileName,
                }));
              }
              persistSnapshot('check:upload', {
                results: resultObj,
                resultCheckType: recoveredType,
                activeCheck: recoveredType,
                reportMeta: metaBanner,
                error: null,
                ...(metaBid ? { bidFileName: metaBid } : {}),
                ...(metaTender ? { tenderFileName: metaTender } : {}),
              });
            }
          } catch {
            // 忽略已过期任务
          }
        }
      }
    };

    void recoverUpload();
  }, [selectedProjectId, checkMode]);

  const checkGroups: Array<{ key: string; title: string; subtitle: string; keys: CheckType[] }> = [
    {
      key: 'core',
      title: '核心合规与招投标对照',
      subtitle: '硬性响应、废标红线与评分覆盖',
      keys: ['fullCheck', 'compliance', 'disqualification', 'mandatoryReq', 'crossCheck', 'fitScore'],
    },
    {
      key: 'qualification',
      title: '资质、商务与程序合规',
      subtitle: '证书有效期、保证金、签章与电子标规范',
      keys: ['qualification', 'deposit', 'signature', 'validity', 'sampleReport', 'jointBid', 'ebidSubmit'],
    },
    {
      key: 'quality',
      title: '报价与内容质量风控',
      subtitle: '报价逻辑、跨章一致性、查重与文本质检',
      keys: ['pricing', 'pricingLogic', 'consistency', 'duplicate', 'docIntegrity', 'aiTextCheck', 'selfcheck', 'riskScore'],
    },
  ];

  const needsTenderCheck = (key: CheckType): boolean =>
    ['compliance', 'disqualification', 'mandatoryReq', 'crossCheck', 'fitScore'].includes(key);

  const renderUploadZone = (
    label: string,
    file: File | null,
    setFileFn: (f: File | null) => void,
    ref: React.RefObject<HTMLInputElement | null>,
    accept: string,
    required: boolean,
  ) => (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
        <label className="bm-label" style={{ marginBottom: 0 }}>
          {label} {required && <span style={{ color: 'var(--color-danger)' }}>*</span>}
        </label>
        {file && (
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); setFileFn(null); }}
            className="bm-btn bm-btn-ghost bm-btn-sm"
            style={{ height: '24px', padding: '0 6px', color: 'var(--color-danger)' }}
          >
            移除文件
          </button>
        )}
      </div>
      <div
        onClick={() => ref.current?.click()}
        style={{
          border: file ? '1.5px solid var(--color-success-border)' : '1.5px dashed var(--color-border-strong)',
          borderRadius: '10px',
          padding: '20px 16px',
          textAlign: 'center',
          cursor: 'pointer',
          background: file ? '#f7fdf9' : 'var(--color-surface-subtle)',
          transition: 'all var(--transition-fast)',
        }}
      >
        <Upload size={22} color={file ? 'var(--color-success)' : 'var(--color-text-muted)'} style={{ margin: '0 auto 8px' }} />
        <div style={{ fontSize: '13.5px', fontWeight: 500, color: 'var(--color-text)', wordBreak: 'break-all' }}>
          {file ? file.name : '点击上传文件'}
        </div>
        <div style={{ fontSize: '12px', color: file ? 'var(--color-success)' : 'var(--color-text-secondary)', marginTop: '4px' }}>
          {file ? `${(file.size / 1024).toFixed(1)} KB · 点击可替换` : '支持 .docx .doc .wps .pdf .txt .md 格式'}
        </div>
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

    const attachedRisk = (fullRaw.risk_score && typeof fullRaw.risk_score === 'object')
      ? (fullRaw.risk_score as Record<string, unknown>)
      : null;
    const attachedSelfcheck = (fullRaw.selfcheck && typeof fullRaw.selfcheck === 'object')
      ? (fullRaw.selfcheck as Record<string, unknown>)
      : null;

    return (
      <div style={{ minWidth: 0, maxWidth: '100%' }}>
        {/* 全面检查末尾附带的综合风险评分与自查门禁摘要 */}
        {(attachedRisk || attachedSelfcheck) && (
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: isMobile ? '1fr' : 'repeat(auto-fit, minmax(min(100%, 280px), 1fr))',
              gap: '12px',
              marginBottom: '16px',
            }}
          >
            {attachedRisk && (
              <div className={`bm-callout ${attachedRisk.veto ? 'bm-callout-danger' : 'bm-callout-info'}`} style={{ margin: 0, flexDirection: 'column', gap: '4px' }}>
                <div style={{ fontWeight: 700, fontSize: '13.5px' }}>
                  综合风险分：{String(attachedRisk.composite_score ?? '-')} 分
                  {attachedRisk.veto ? ' · 已触发一票否决' : ''}
                </div>
                {Array.isArray(attachedRisk.veto_reasons) && attachedRisk.veto_reasons.length > 0 && (
                  <div style={{ fontSize: '12px' }}>否决原因：{attachedRisk.veto_reasons.map(String).join('；')}</div>
                )}
              </div>
            )}
            {attachedSelfcheck && (
              <div className={`bm-callout ${attachedSelfcheck.can_submit ? 'bm-callout-success' : 'bm-callout-warning'}`} style={{ margin: 0, flexDirection: 'column', gap: '4px' }}>
                <div style={{ fontWeight: 700, fontSize: '13.5px' }}>
                  20 项废标自查：{attachedSelfcheck.can_submit ? '自动项全部通过，可准备投递' : '存在阻断项，暂不建议直接投递'}
                </div>
                {Array.isArray(attachedSelfcheck.blocking_reasons) && attachedSelfcheck.blocking_reasons.length > 0 && (
                  <div style={{ fontSize: '12px' }}>
                    阻断原因：{attachedSelfcheck.blocking_reasons.slice(0, 3).map(String).join('；')}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* 纯白人因汇总 KPI 卡（仅风险数字 > 0 时语义着色） */}
        <div className="bm-kpi-grid" style={{ marginBottom: '16px' }}>
          <div className="bm-kpi-card bm-kpi-accent-success">
            <div className="bm-kpi-head">
              <span className="bm-kpi-label">通过项</span>
              <span className="bm-kpi-icon" style={{ background: 'var(--color-success-light)', color: 'var(--color-success)' }}>
                <CheckCircle2 size={15} />
              </span>
            </div>
            <div className="bm-kpi-value" style={{ color: passCount > 0 ? 'var(--color-success)' : 'var(--color-text)' }}>
              {passCount}
            </div>
            <span className="bm-kpi-meta">符合合规要求</span>
          </div>
          <div className={`bm-kpi-card ${mediumCount > 0 ? 'bm-kpi-accent-warning' : 'bm-kpi-accent-neutral'}`}>
            <div className="bm-kpi-head">
              <span className="bm-kpi-label">中风险 / 警告</span>
              <span
                className="bm-kpi-icon"
                style={{
                  background: mediumCount > 0 ? 'var(--color-warning-light)' : 'var(--color-surface-muted)',
                  color: mediumCount > 0 ? 'var(--color-warning)' : 'var(--color-text-muted)',
                }}
              >
                <AlertTriangle size={15} />
              </span>
            </div>
            <div className="bm-kpi-value" style={{ color: mediumCount > 0 ? 'var(--color-warning)' : 'var(--color-text)' }}>
              {mediumCount}
            </div>
            <span className="bm-kpi-meta">{mediumCount > 0 ? '建议人工复核完善' : '无警告项'}</span>
          </div>
          <div className={`bm-kpi-card ${failCount > 0 ? 'bm-kpi-accent-danger' : 'bm-kpi-accent-neutral'}`}>
            <div className="bm-kpi-head">
              <span className="bm-kpi-label">高风险 / 存在问题</span>
              <span
                className="bm-kpi-icon"
                style={{
                  background: failCount > 0 ? 'var(--color-danger-light)' : 'var(--color-surface-muted)',
                  color: failCount > 0 ? 'var(--color-danger)' : 'var(--color-text-muted)',
                }}
              >
                <XCircle size={15} />
              </span>
            </div>
            <div className="bm-kpi-value" style={{ color: failCount > 0 ? 'var(--color-danger)' : 'var(--color-text)' }}>
              {failCount}
            </div>
            <span className="bm-kpi-meta">{failCount > 0 ? '需重点排查整改' : '未检出高风险'}</span>
          </div>
          <div className="bm-kpi-card bm-kpi-accent-neutral">
            <div className="bm-kpi-head">
              <span className="bm-kpi-label">执行异常</span>
              <span className="bm-kpi-icon" style={{ background: 'var(--color-surface-muted)', color: 'var(--color-text-secondary)' }}>
                <Info size={15} />
              </span>
            </div>
            <div className="bm-kpi-value" style={{ color: errorCount > 0 ? 'var(--color-warning)' : 'var(--color-text)' }}>
              {errorCount}
            </div>
            <span className="bm-kpi-meta">{errorCount > 0 ? '部分子项未能完成' : '全部正常执行'}</span>
          </div>
        </div>

        {/* 顶部筛选与展开控制栏 */}
        <div className="bm-toolbar" style={{ marginBottom: '10px' }}>
          <div className={isMobile ? 'bm-segmented bm-scroll-tabs' : 'bm-segmented'} role="tablist" aria-label="审查项风险筛选">
            <button
              type="button"
              role="tab"
              aria-selected={fullCheckFilter === 'all'}
              onClick={() => setFullCheckFilter('all')}
              className={`bm-segmented-item${fullCheckFilter === 'all' ? ' is-active' : ''}`}
              style={{ height: '28px', fontSize: '12.5px' }}
            >
              <span>全部检查项</span>
              <span className="bm-tab-count">{checkItems.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={fullCheckFilter === 'risk'}
              onClick={() => setFullCheckFilter('risk')}
              className={`bm-segmented-item${fullCheckFilter === 'risk' ? ' is-active' : ''}`}
              style={{ height: '28px', fontSize: '12.5px' }}
            >
              <span>仅看风险 / 异常项</span>
              <span className="bm-tab-count">{abnormalItems.length}</span>
            </button>
          </div>
          <div className="bm-filter-bar">
            {abnormalItems.length > 0 && (
              <button
                type="button"
                onClick={expandAllAbnormal}
                className="bm-btn bm-btn-secondary bm-btn-sm"
              >
                展开全部异常项
              </button>
            )}
            {Object.values(expandedChecks).some(Boolean) && (
              <button
                type="button"
                onClick={collapseAll}
                className="bm-btn bm-btn-ghost bm-btn-sm"
              >
                全部收起
              </button>
            )}
          </div>
        </div>

        <div style={{ fontSize: '12.5px', color: 'var(--color-text-secondary)', marginBottom: '12px' }}>
          点击任意检查项即可内联展开逐点对比明细表，无需切换重跑单项。
        </div>

        {/* 可展开的检查项列表（左侧 3px 严重度色条） */}
        {visibleItems.length > 0 ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            {visibleItems.map((item) => {
              const isExpanded = Boolean(expandedChecks[item.key]);
              const accentColor = !item.success
                ? 'var(--color-warning)'
                : item.isHigh
                  ? 'var(--color-danger)'
                  : item.isMedium
                    ? 'var(--color-warning)'
                    : 'var(--color-success)';
              const badgeCls = !item.success
                ? 'bm-badge-warning'
                : item.isHigh
                  ? 'bm-badge-danger'
                  : item.isMedium
                    ? 'bm-badge-warning'
                    : 'bm-badge-success';
              const badgeText = !item.success ? '执行异常' : item.isHigh ? '高风险' : item.isMedium ? '中风险 / 警告' : '通过';

              return (
                <div
                  key={item.key}
                  style={{
                    border: '1px solid var(--color-border)',
                    borderRadius: '10px',
                    borderLeft: `3px solid ${accentColor}`,
                    overflow: 'hidden',
                    background: 'var(--color-surface)',
                    boxShadow: 'var(--shadow-xs)',
                  }}
                >
                  <div
                    onClick={() => toggleExpand(item.key)}
                    style={{
                      padding: isMobile ? '12px' : '13px 16px',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      flexWrap: isMobile ? 'wrap' : undefined,
                      gap: isMobile ? '8px' : '12px',
                      cursor: 'pointer',
                      background: isExpanded ? 'var(--color-surface-subtle)' : 'var(--color-surface)',
                      transition: 'background-color var(--transition-fast)',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0, flex: 1 }}>
                      {isExpanded ? <ChevronDown size={16} color="var(--color-text-secondary)" style={{ flexShrink: 0 }} /> : <ChevronRight size={16} color="var(--color-text-secondary)" style={{ flexShrink: 0 }} />}
                      {!item.success ? (
                        <AlertTriangle size={16} color="var(--color-warning)" style={{ flexShrink: 0 }} />
                      ) : item.isHigh ? (
                        <XCircle size={16} color="var(--color-danger)" style={{ flexShrink: 0 }} />
                      ) : item.isMedium ? (
                        <AlertTriangle size={16} color="var(--color-warning)" style={{ flexShrink: 0 }} />
                      ) : (
                        <CheckCircle2 size={16} color="var(--color-success)" style={{ flexShrink: 0 }} />
                      )}
                      <span style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--color-text)', flexShrink: isMobile ? 1 : 0 }}>
                        {item.label}
                      </span>
                      {item.brief && (
                        <span style={{ fontSize: '12.5px', color: 'var(--color-text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {item.brief}
                        </span>
                      )}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexShrink: 0 }}>
                      <span className={`bm-badge ${badgeCls}`}>
                        {badgeText}
                      </span>
                      <span style={{ fontSize: '12px', fontWeight: 500, color: 'var(--color-primary)' }}>
                        {isExpanded ? '收起' : '查看明细'}
                      </span>
                    </div>
                  </div>

                  {isExpanded && (
                    <div style={{ padding: isMobile ? '12px' : '16px 18px', borderTop: '1px solid var(--color-border)', background: '#fcfcfd', minWidth: 0, maxWidth: '100%' }}>
                      <StructuredCheckView raw={item.rawEntry} checkType={item.key} compact />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <div className="bm-callout bm-callout-success">
            <CheckCircle2 size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
            <span>当前没有高风险或异常检查项，全部检查均已通过！</span>
          </div>
        )}
      </div>
    );
  };

  const renderSingleCheckResult = (raw: Record<string, unknown>, checkType: CheckType) => (
    <StructuredCheckView
      key={checkType}
      raw={raw}
      checkType={checkType}
      onSaveSelfcheckManual={checkMode === 'project' ? handleSaveSelfcheckManual : undefined}
      onRerunSelfcheckMissing={checkMode === 'project' ? handleRerunSelfcheckMissing : undefined}
      selfcheckBusy={selfcheckBusy}
    />
  );

  const activeCheckOption = checkOptions.find((o) => o.key === activeCheck);
  const effectiveLoading = loading || isBgSingleCheckRunning;
  const runDisabled =
    effectiveLoading ||
    (checkMode === 'project' && !selectedProjectId) ||
    (checkMode === 'upload' && !bidFile) ||
    (checkMode === 'upload' && needsTenderCheck(activeCheck) && !tenderFile);

  const quickPresets: Array<{ key: CheckType; label: string }> = [
    { key: 'disqualification', label: '废标红线' },
    { key: 'mandatoryReq', label: '★▲强制参数' },
    { key: 'pricing', label: '报价核查' },
    { key: 'duplicate', label: '标书查重' },
  ];

  const prevHasResultsRef = useRef(false);
  useEffect(() => {
    const hasNow = Boolean(results);
    if (hasNow && !prevHasResultsRef.current) {
      setSetupCollapsed(true);
    } else if (!hasNow && prevHasResultsRef.current) {
      setSetupCollapsed(false);
    }
    prevHasResultsRef.current = hasNow;
  }, [results]);

  const showCompactSetupBar = Boolean(results && setupCollapsed && !effectiveLoading);

  return (
    <div className="bm-page">
      {/* 统一独立工具页头 */}
      <div className="bm-page-header">
        <div className="bm-page-header-main">
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <h2 className="bm-page-title">标书合规审查</h2>
            <span className="bm-badge bm-badge-neutral">独立工具</span>
          </div>
          <p className="bm-page-subtitle">
            21 项合规、废标红线、参数偏离与交叉审查
          </p>
        </div>
        <div className="bm-page-header-actions" style={{ flexWrap: 'wrap' }}>
          {checkMode === 'project' && (
            <Tooltip
              title="前往标书导出"
              content={
                exportStepAccess.unlocked
                  ? '审查完成后导出正式 Word / PDF 标书'
                  : exportStepAccess.disabledReason
              }
            >
              <button
                type="button"
                disabled={!exportStepAccess.unlocked}
                onClick={() => {
                  if (!exportStepAccess.unlocked) return;
                  if (selectedProjectId) setCurrentProject(selectedProjectId);
                  navigate('/export');
                }}
                className="bm-btn bm-btn-secondary"
                style={{ cursor: exportStepAccess.unlocked ? 'pointer' : 'not-allowed' }}
              >
                <span>前往标书导出</span>
                {exportStepAccess.unlocked ? <ArrowRight size={14} /> : <Lock size={13} />}
              </button>
            </Tooltip>
          )}
        </div>
      </div>

      {/* 统一分段模式切换栏 */}
      <PageHelpGuide id="check-help-guide" moduleKey="check" />

      <div className="bm-toolbar">
        <div className={isMobile ? 'bm-segmented bm-scroll-tabs' : 'bm-segmented'} role="tablist" aria-label="标书审查模式">
          <Tooltip
            title="外部标书对比"
            content="上传线下投标与招标文件直接审查"
          >
            <button
              type="button"
              role="tab"
              aria-selected={checkMode === 'upload'}
              onClick={() => handleSelectMode('upload')}
              className={`bm-segmented-item${checkMode === 'upload' ? ' is-active' : ''}`}
            >
              <Upload size={14} />
              <span>外部标书对比</span>
            </button>
          </Tooltip>
          <Tooltip
            title="站内项目体检"
            content="直接读取当前项目的招标解读与生成章节"
          >
            <button
              type="button"
              role="tab"
              aria-selected={checkMode === 'project'}
              onClick={() => handleSelectMode('project')}
              className={`bm-segmented-item${checkMode === 'project' ? ' is-active' : ''}`}
            >
              <FolderOpen size={14} />
              <span>站内项目体检</span>
            </button>
          </Tooltip>
        </div>
      </div>

      {/* 已有审查结果时支持将配置区折叠为单行摘要条，让审查报告直接呈现于首屏 */}
      {showCompactSetupBar ? (
        <section
          aria-label="审查配置摘要"
          className="bm-card bm-card-pad-sm"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', fontSize: '12.5px' }}>
            <ShieldCheck size={15} color="var(--color-primary)" />
            <span style={{ color: 'var(--color-text-secondary)' }}>审查对象：</span>
            <strong style={{ color: 'var(--color-text)' }}>
              {checkMode === 'project'
                ? selectedProject?.name || '当前项目标书'
                : bidFile?.name || uploadFileHints.bidFileName || '本地上传文件'}
            </strong>
            <span className="bm-badge bm-badge-primary">
              {activeCheckOption?.label || activeCheck}
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <button
              type="button"
              onClick={() => setSetupCollapsed(false)}
              className="bm-btn bm-btn-secondary bm-btn-sm"
            >
              <ChevronRight size={13} />
              <span>展开修改范围 / 文件</span>
            </button>
            <button
              type="button"
              disabled={runDisabled}
              onClick={() => void handleCheck()}
              className="bm-btn bm-btn-primary bm-btn-sm"
            >
              <ShieldCheck size={13} />
              <span>重新执行检查</span>
            </button>
          </div>
        </section>
      ) : (
      <>
      {/* 审查对象上下文 / 文件上传区 */}
      {checkMode === 'upload' && (
        <section aria-label="上传待审查标书文件" className="bm-card bm-card-pad">
          <div className="bm-card-header">
            <h3 className="bm-section-title">
              <Upload size={16} color="var(--color-primary)" />
              <span>上传标书文件</span>
            </h3>
            <span className="bm-section-meta">
              {bidFile && tenderFile
                ? '双文件就绪（支持全部 21 项审查）'
                : bidFile
                  ? '已上传投标文件'
                  : (uploadFileHints.bidFileName || uploadFileHints.tenderFileName)
                    ? `上次审查：${uploadFileHints.bidFileName || '未记录'}${uploadFileHints.tenderFileName ? ` / ${uploadFileHints.tenderFileName}` : ''}（重跑请重新选择文件）`
                    : '请上传投标文件'}
            </span>
          </div>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: isMobile ? '1fr' : 'repeat(2, minmax(0, 1fr))',
              gap: isMobile ? '12px' : '16px',
            }}
          >
            {renderUploadZone('投标文件（必填）', bidFile, handleSetBidFile, bidFileRef, '.docx,.doc,.wps,.pdf,.txt,.md', true)}
            {renderUploadZone('招标文件（可选）', tenderFile, handleSetTenderFile, tenderFileRef, '.docx,.doc,.wps,.pdf,.txt,.md', false)}
          </div>
        </section>
      )}

      {checkMode === 'project' && (
        <section aria-label="当前检查的投标项目" className="bm-card bm-card-pad">
          <div className="bm-card-header" style={{ marginBottom: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', minWidth: 0, maxWidth: '100%' }}>
              <h3 className="bm-section-title">
                <FolderOpen size={16} color="var(--color-primary)" />
                <span>当前检查的投标项目</span>
              </h3>
              {selectedProject ? (
                <span
                  className="bm-badge bm-badge-success"
                  style={{ maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis' }}
                >
                  当前项目：{selectedProject.name}
                </span>
              ) : (
                <span className="bm-badge bm-badge-warning">
                  未选择项目（请在顶部导航栏选择）
                </span>
              )}
            </div>
          </div>

          <details style={{ marginTop: '12px', paddingTop: '12px', borderTop: '1px dashed var(--color-border)' }}>
            <summary style={{ fontSize: '12.5px', fontWeight: 600, color: 'var(--color-text-secondary)', cursor: 'pointer', userSelect: 'none' }}>
              上传外部成稿覆盖项目正文（高级可选）
            </summary>
            <div style={{ marginTop: '12px' }}>
              <div className="bm-filter-bar">
                <input
                  ref={projectBidFileRef}
                  type="file"
                  accept=".docx,.doc,.wps,.pdf,.txt,.md"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    if (e.target.files && e.target.files[0]) setProjectBidFile(e.target.files[0]);
                  }}
                />
                <button
                  type="button"
                  onClick={() => projectBidFileRef.current?.click()}
                  disabled={!selectedProjectId || bidUploading}
                  className="bm-btn bm-btn-secondary bm-btn-sm"
                >
                  <Upload size={13} />
                  <span>{bidUploading ? '上传中...' : '选择投标文件'}</span>
                </button>
                {projectBidFile && (
                  <span style={{ fontSize: '12.5px', color: 'var(--color-text-body)', fontWeight: 500 }}>
                    {projectBidFile.name}
                  </span>
                )}
                {projectBidFile && (
                  <button
                    type="button"
                    onClick={() => void handleUploadBid()}
                    disabled={bidUploading || bidClearing}
                    className="bm-btn bm-btn-soft bm-btn-sm"
                  >
                    上传到项目
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void handleClearBidDocuments()}
                  disabled={!selectedProjectId || bidUploading || bidClearing}
                  className="bm-btn bm-btn-secondary bm-btn-sm"
                >
                  <Trash2 size={13} />
                  <span>{bidClearing ? '清除中...' : '清除外部成稿（恢复检查站内生成章节）'}</span>
                </button>
              </div>
              <div style={{ marginTop: '8px', fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                {bidUploadMsg ? (
                  <span style={{ color: bidUploadMsg.type === 'success' ? 'var(--color-success)' : 'var(--color-danger)', fontWeight: 500 }}>
                    {bidUploadMsg.text}
                  </span>
                ) : (
                  '上传线下定稿以替代站内章节参与审查（一般无需上传）'
                )}
              </div>
            </div>
          </details>
        </section>
      )}

      {/* 审查范围选择器：突出「全面检查（推荐）」+ 快捷预设，20 项专项默认折叠 */}
      <section aria-label="审查范围选择器" className="bm-card bm-card-pad">
        <div className="bm-card-header" style={{ marginBottom: '12px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <h3 className="bm-section-title">
              <ShieldCheck size={16} color="var(--color-primary)" />
              <span>选择审查范围</span>
            </h3>
            {results && !effectiveLoading && (
              <button
                type="button"
                onClick={() => setSetupCollapsed(true)}
                className="bm-btn bm-btn-ghost bm-btn-sm"
                style={{ height: '24px', padding: '0 8px', fontSize: '12px' }}
              >
                <ChevronDown size={12} />
                <span>收起配置区</span>
              </button>
            )}
          </div>
          <div className="bm-filter-bar">
            <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>常用单项：</span>
            {quickPresets.map((preset) => {
              const presetDisabled = checkMode === 'upload' && needsTenderCheck(preset.key) && !tenderFile;
              const isCurrent = activeCheck === preset.key;
              return (
                <button
                  key={preset.key}
                  type="button"
                  disabled={presetDisabled}
                  onClick={() => handleSelectActiveCheck(preset.key)}
                  className={`bm-btn bm-btn-sm ${isCurrent ? 'bm-btn-soft' : 'bm-btn-secondary'}`}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* 推荐入口卡片：全面检查 */}
        {(() => {
          const fullOpt = checkOptions.find((o) => o.key === 'fullCheck');
          const isFullSelected = activeCheck === 'fullCheck';
          return (
            <button
              type="button"
              onClick={() => handleSelectActiveCheck('fullCheck')}
              style={{
                width: '100%',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '14px',
                padding: '13px 16px',
                borderRadius: '10px',
                border: isFullSelected ? '1.5px solid var(--color-primary)' : '1px solid var(--color-border)',
                background: isFullSelected ? '#f8fbff' : 'var(--color-surface)',
                boxShadow: isFullSelected ? '0 0 0 3px rgba(37, 99, 235, 0.10)' : 'none',
                cursor: 'pointer',
                textAlign: 'left',
                marginBottom: '12px',
              }}
            >
              <div style={{ display: 'flex', flexDirection: 'column', gap: '3px', minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <span style={{ fontSize: '14px', fontWeight: 700, color: isFullSelected ? 'var(--color-primary)' : 'var(--color-text)' }}>
                    全面检查（推荐）
                  </span>
                  <span className="bm-badge bm-badge-primary">交标前必做</span>
                </div>
                <span style={{ fontSize: '12.5px', color: 'var(--color-text-secondary)', lineHeight: 1.5 }}>
                  {fullOpt?.description || '一次扫描 15 项核心废标红线、资质、保证金、签章、报价与一致性问题'}
                </span>
              </div>
              <span
                aria-hidden="true"
                style={{
                  width: '15px',
                  height: '15px',
                  borderRadius: '50%',
                  border: isFullSelected ? '4.5px solid var(--color-primary)' : '1.5px solid var(--color-border-strong)',
                  background: 'var(--color-surface)',
                  flexShrink: 0,
                }}
              />
            </button>
          );
        })()}

        {/* 20 项专项检查默认折叠，按需展开 */}
        <div
          style={{
            border: '1px solid var(--color-border)',
            borderRadius: '10px',
            background: 'var(--color-surface-subtle)',
            overflow: 'hidden',
          }}
        >
          <button
            type="button"
            onClick={() => setShowSpecialistGrid((prev) => !prev)}
            aria-expanded={showSpecialistGrid}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '10px',
              padding: '10px 14px',
              border: 'none',
              background: 'transparent',
              cursor: 'pointer',
              textAlign: 'left',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              {showSpecialistGrid ? (
                <ChevronDown size={14} color="var(--color-primary)" />
              ) : (
                <ChevronRight size={14} color="var(--color-text-secondary)" />
              )}
              <span style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text)' }}>
                按专项单独勾选检查（共 20 项，可选展开）
              </span>
              {activeCheck !== 'fullCheck' && activeCheckOption && (
                <span className="bm-badge bm-badge-primary">
                  当前已选：{activeCheckOption.label}
                </span>
              )}
            </div>
            <span style={{ fontSize: '12px', color: 'var(--color-primary)', fontWeight: 500, flexShrink: 0 }}>
              {showSpecialistGrid ? '收起列表' : '展开选择'}
            </span>
          </button>

          {showSpecialistGrid && (
            <div
              style={{
                padding: '14px',
                borderTop: '1px solid var(--color-border)',
                background: 'var(--color-surface)',
                display: 'flex',
                flexDirection: 'column',
                gap: '16px',
              }}
            >
              {checkGroups.map((group) => {
                const groupOptions = group.keys
                  .filter((k) => k !== 'fullCheck')
                  .map((k) => checkOptions.find((o) => o.key === k))
                  .filter((o): o is CheckOption => Boolean(o));

                return (
                  <div key={group.key}>
                    <div style={{ display: 'flex', alignItems: 'baseline', gap: '8px', flexWrap: 'wrap', marginBottom: '10px' }}>
                      <span style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text)' }}>
                        {group.title}
                      </span>
                      <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                        {group.subtitle}（{groupOptions.length} 项）
                      </span>
                    </div>

                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns: isMobile ? '1fr' : 'repeat(auto-fill, minmax(min(100%, 212px), 1fr))',
                        gap: '10px',
                      }}
                    >
                      {groupOptions.map((opt) => {
                        const disabled = checkMode === 'upload' && needsTenderCheck(opt.key) && !tenderFile;
                        const isSelected = activeCheck === opt.key;

                        return (
                          <button
                            key={opt.key}
                            type="button"
                            disabled={disabled}
                            onClick={() => { if (!disabled) handleSelectActiveCheck(opt.key); }}
                            style={{
                              width: '100%',
                              height: '100%',
                              display: 'flex',
                              flexDirection: 'column',
                              alignItems: 'flex-start',
                              gap: '4px',
                              padding: '11px 13px',
                              borderRadius: '9px',
                              border: isSelected
                                ? '1.5px solid var(--color-primary)'
                                : '1px solid var(--color-border)',
                              background: isSelected
                                ? '#f8fbff'
                                : disabled
                                  ? 'var(--color-surface-subtle)'
                                  : 'var(--color-surface)',
                              boxShadow: isSelected ? '0 0 0 3px rgba(37, 99, 235, 0.10)' : 'none',
                              cursor: disabled ? 'not-allowed' : 'pointer',
                              textAlign: 'left',
                              opacity: disabled ? 0.58 : 1,
                              transition: 'all var(--transition-fast)',
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', width: '100%' }}>
                              <span
                                style={{
                                  fontSize: '13px',
                                  fontWeight: 600,
                                  color: isSelected
                                    ? 'var(--color-primary)'
                                    : disabled
                                      ? 'var(--color-text-muted)'
                                      : 'var(--color-text)',
                                }}
                              >
                                {opt.label}
                              </span>
                              <span
                                aria-hidden="true"
                                style={{
                                  width: '13px',
                                  height: '13px',
                                  borderRadius: '50%',
                                  border: isSelected ? '4px solid var(--color-primary)' : '1.5px solid var(--color-border-strong)',
                                  background: 'var(--color-surface)',
                                  flexShrink: 0,
                                }}
                              />
                            </div>
                            <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', lineHeight: 1.45 }}>
                              {opt.description}
                            </div>
                            {disabled && (
                              <div style={{ fontSize: '11.5px', color: 'var(--color-warning-hover)', fontWeight: 500, marginTop: '2px' }}>
                                需先上传招标文件
                              </div>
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
        </div>

        {/* 底部统一主行动栏（全页唯一 .bm-btn-primary） */}
        <div
          className="bm-toolbar"
          style={{
            marginTop: '14px',
            paddingTop: '14px',
            borderTop: '1px solid var(--color-border)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', fontSize: '13px', color: 'var(--color-text-secondary)' }}>
            <span>已选审查项：</span>
            <span className="bm-badge bm-badge-primary">{activeCheckOption?.label || activeCheck}</span>
          </div>
          <button
            type="button"
            onClick={() => {
              setShowSpecialistGrid(false);
              void handleCheck();
            }}
            disabled={runDisabled}
            className="bm-btn bm-btn-primary bm-btn-lg"
            style={isMobile ? { width: '100%', justifyContent: 'center' } : undefined}
          >
            <ShieldCheck size={16} />
            <span>
              {effectiveLoading
                ? '审查执行中...'
                : activeCheck === 'fullCheck'
                  ? '开始全面合规审查'
                  : `执行单项审查 · ${activeCheckOption?.label || '检查'}`}
            </span>
          </button>
        </div>
      </section>
      </>
      )}

      {!taskProgress && isBgSingleCheckRunning && (
        <section aria-label="单项审查后台执行中" className="bm-card bm-card-pad">
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 600, fontSize: '14px', color: 'var(--color-text)' }}>
            <Loader2 size={16} className="animate-spin" color="var(--color-primary)" />
            <span>
              单项审查「{currentSnapshot?.singleCheckLabel || activeCheckOption?.label || '合规检查'}」正在后台执行，完成后将自动回显结果...
            </span>
          </div>
        </section>
      )}

      {taskProgress && (
        <section aria-label="检查任务进度" className="bm-card bm-card-pad">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', marginBottom: '10px', flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 600, fontSize: '14px' }}>
              <Loader2 size={16} className="animate-spin" color="var(--color-primary)" />
              <span>{taskProgress.title}后台执行中...</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <span className="bm-badge bm-badge-primary">
                {taskProgress.progress}% · 已耗时 {taskProgress.elapsed}s
              </span>
              <button
                type="button"
                disabled={cancellingTask}
                onClick={() => void handleCancelCheckTask()}
                className="bm-btn bm-btn-secondary bm-btn-sm"
                style={{ color: 'var(--color-danger)' }}
              >
                <X size={13} />
                <span>{cancellingTask ? '取消中...' : '取消检查'}</span>
              </button>
            </div>
          </div>
          <div style={{ height: '8px', background: 'var(--color-surface-muted)', borderRadius: '999px', overflow: 'hidden', marginBottom: '8px' }}>
            <div
              style={{
                width: `${Math.min(100, Math.max(5, taskProgress.progress))}%`,
                height: '100%',
                background: 'var(--color-primary)',
                transition: 'width 0.35s ease',
              }}
            />
          </div>
          <div style={{ fontSize: '12.5px', color: 'var(--color-text-secondary)' }}>
            {taskProgress.message}
          </div>
        </section>
      )}

      {error && (
        <div className="bm-callout bm-callout-danger">
          <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
          <span>{error}</span>
        </div>
      )}

      {results && (
        <section ref={resultsSectionRef} aria-label="审查结果详情" className="bm-card bm-card-pad" style={{ minWidth: 0, maxWidth: '100%' }}>
          <div className="bm-card-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', minWidth: 0, maxWidth: '100%' }}>
              <h3 className="bm-section-title">
                <span>
                  检查结果 · {reportMeta?.typeLabel || checkOptions.find(o => o.key === resultCheckType)?.label || getReportTypeLabel(resultCheckType)}
                </span>
              </h3>
              {reportMeta && reportMeta.source !== 'live' && (
                <span
                  className="bm-badge bm-badge-primary"
                  style={{ maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis' }}
                >
                  {reportMeta.source === 'latest_report'
                    ? '最新历史报告'
                    : reportMeta.source === 'history_click'
                      ? '历史报告回显'
                      : '后台任务完成回显'}
                  {reportMeta.createdAt ? ` · ${new Date(reportMeta.createdAt).toLocaleString()}` : ''}
                </span>
              )}
              {(results as Record<string, unknown>).source === 'upload' && (
                <span
                  className="bm-badge bm-badge-neutral"
                  style={{ maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis' }}
                >
                  上传文件
                  {typeof (results as Record<string, unknown>).bid_filename === 'string' && ` · ${String((results as Record<string, unknown>).bid_filename)}`}
                </span>
              )}
            </div>
            {checkMode === 'project' && reportMeta?.reportId && (
              <details style={{ position: 'relative' }}>
                <summary
                  className="bm-btn bm-btn-secondary bm-btn-sm"
                  style={{ listStyle: 'none', cursor: 'pointer', userSelect: 'none' }}
                >
                  <Download size={12} />
                  <span>导出当前报告</span>
                  <ChevronDown size={12} />
                </summary>
                <div
                  className="bm-popover"
                  style={{
                    position: 'absolute',
                    right: 0,
                    top: 'calc(100% + 6px)',
                    minWidth: '150px',
                    padding: '6px',
                    zIndex: 40,
                  }}
                >
                  <button
                    type="button"
                    onClick={() => void handleExportReport(reportMeta.reportId!, 'pdf')}
                    className="bm-menu-item"
                  >
                    <Download size={12} />
                    <span>PDF 报告</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleExportReport(reportMeta.reportId!, 'html')}
                    className="bm-menu-item"
                  >
                    <Download size={12} />
                    <span>HTML 网页报告</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleExportReport(reportMeta.reportId!, 'markdown')}
                    className="bm-menu-item"
                  >
                    <Download size={12} />
                    <span>Markdown 报告</span>
                  </button>
                </div>
              </details>
            )}
          </div>

          {resultCheckType === 'fullCheck' && typeof results === 'object' && results !== null && 'data' in results && results.data && typeof results.data === 'object' && !Array.isArray(results.data)
            ? renderFullCheckSummary(results.data as Record<string, unknown>, results as Record<string, unknown>)
            : renderSingleCheckResult(results as Record<string, unknown>, resultCheckType)}
        </section>
      )}

      {checkMode === 'project' && reports.length > 0 && (() => {
        const isHistoryOpen = showHistoryTable || !results;
        return (
        <section aria-label="历史检查报告" className="bm-card bm-card-pad" style={{ minWidth: 0, maxWidth: '100%' }}>
          <div className="bm-card-header" style={{ marginBottom: isHistoryOpen ? '12px' : 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <h3 className="bm-section-title">历史检查报告</h3>
              <span className="bm-badge bm-badge-neutral">{reports.length} 份</span>
            </div>
            {results && (
              <button
                type="button"
                onClick={() => setShowHistoryTable((prev) => !prev)}
                className="bm-btn bm-btn-secondary bm-btn-sm"
              >
                {isHistoryOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                <span>{isHistoryOpen ? '收起历史列表' : '展开历史报告'}</span>
              </button>
            )}
          </div>
          {isHistoryOpen && (
          <>
          {reportExportMsg && (
            <div
              className={`bm-callout ${reportExportMsg.type === 'success' ? 'bm-callout-success' : 'bm-callout-danger'}`}
              style={{ marginBottom: '12px' }}
            >
              {reportExportMsg.type === 'success' ? <CheckCircle2 size={15} /> : <AlertTriangle size={15} />}
              <span>{reportExportMsg.text}</span>
            </div>
          )}
          <div
            className="bm-table-wrap"
            style={
              isMobile
                ? { overflowX: 'auto', maxWidth: '100%', WebkitOverflowScrolling: 'touch' }
                : { overflow: 'visible' }
            }
          >
            <table className="bm-table">
              <thead>
                <tr>
                  <th>检查类型</th>
                  <th style={{ width: '110px' }}>风险等级</th>
                  <th style={{ width: '190px' }}>生成时间</th>
                  <th style={{ width: '210px', textAlign: 'right' }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {reports.map(report => {
                  const isCurrentViewed = reportMeta?.reportId === report.id;
                  const isRowLoading = loadingReportId === report.id;
                  return (
                    <tr
                      key={report.id}
                      style={isCurrentViewed ? { background: '#f8fbff' } : undefined}
                    >
                      <td style={{ fontWeight: 500, color: 'var(--color-text)' }}>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                          <span>{getReportTypeLabel(report.type)}</span>
                          {isCurrentViewed && (
                            <span className="bm-badge bm-badge-primary">当前展示</span>
                          )}
                        </div>
                      </td>
                      <td>
                        <span className={`bm-badge ${getRiskBadgeClass(report.risk_level)}`}>
                          {report.risk_level === 'high' ? '高风险' : report.risk_level === 'medium' ? '中风险' : '低风险'}
                        </span>
                      </td>
                      <td style={{ color: 'var(--color-text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
                        {report.created_at ? new Date(report.created_at).toLocaleString() : '-'}
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        <div style={{ display: 'inline-flex', gap: '6px', alignItems: 'center', justifyContent: 'flex-end' }}>
                          <button
                            type="button"
                            disabled={isRowLoading}
                            onClick={() => void handleViewReportDetail(report.id)}
                            className={`bm-btn bm-btn-sm ${isCurrentViewed ? 'bm-btn-soft' : 'bm-btn-secondary'}`}
                          >
                            {isRowLoading ? <Loader2 size={12} className="animate-spin" /> : <Eye size={12} />}
                            <span>{isRowLoading ? '加载中...' : '查看'}</span>
                          </button>
                          {isMobile ? (
                            <>
                              <button
                                type="button"
                                onClick={() => void handleExportReport(report.id, 'pdf')}
                                className="bm-btn bm-btn-secondary bm-btn-sm"
                              >
                                <Download size={12} />
                                <span>PDF</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleExportReport(report.id, 'html')}
                                className="bm-btn bm-btn-secondary bm-btn-sm"
                              >
                                <span>HTML</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleExportReport(report.id, 'markdown')}
                                className="bm-btn bm-btn-secondary bm-btn-sm"
                              >
                                <span>MD</span>
                              </button>
                            </>
                          ) : (
                          <details style={{ position: 'relative' }}>
                            <summary
                              className="bm-btn bm-btn-secondary bm-btn-sm"
                              style={{ listStyle: 'none', cursor: 'pointer', userSelect: 'none' }}
                            >
                              <Download size={12} />
                              <span>导出</span>
                              <ChevronDown size={11} />
                            </summary>
                            <div
                              className="bm-popover"
                              style={{
                                position: 'absolute',
                                right: 0,
                                top: 'calc(100% + 4px)',
                                minWidth: '132px',
                                padding: '5px',
                                zIndex: 40,
                                textAlign: 'left',
                              }}
                            >
                              <button
                                type="button"
                                onClick={() => void handleExportReport(report.id, 'pdf')}
                                className="bm-menu-item"
                              >
                                <Download size={12} />
                                <span>PDF</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleExportReport(report.id, 'html')}
                                className="bm-menu-item"
                              >
                                <Download size={12} />
                                <span>HTML</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleExportReport(report.id, 'markdown')}
                                className="bm-menu-item"
                              >
                                <Download size={12} />
                                <span>Markdown</span>
                              </button>
                            </div>
                          </details>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          </>
          )}
        </section>
        );
      })()}
    </div>
  );
}
