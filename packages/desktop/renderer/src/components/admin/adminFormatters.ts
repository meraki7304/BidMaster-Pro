export const SCENE_LABELS: Record<string, string> = {
  interpret: '招标解读',
  generate: '投标生成',
  check: '合规审查',
  format: 'Word 排版',
  assistant: 'AI 助手',
  knowledge: '知识库',
  company: '企业档案',
  ai_image: 'AI 配图',
  agent: '智能体流水线',
  news: '资讯中心',
  news_monitor: '资讯自动监控',
  settings_test: '模型测试',
  mcp: 'MCP 服务',
  other: '其他调用',
};

export const CAPABILITY_LABELS: Record<string, { label: string; color: string; bg: string; border: string }> = {
  llm: { label: '对话模型', color: '#1d4ed8', bg: '#eff6ff', border: '#bfdbfe' },
  embedding: { label: '检索模型', color: '#047857', bg: '#ecfdf5', border: '#a7f3d0' },
  image: { label: '配图模型', color: '#6d28d9', bg: '#f5f3ff', border: '#ddd6fe' },
};

export const PROJECT_STATUS_META: Record<
  string,
  { label: string; tone: 'neutral' | 'primary' | 'success' | 'warning' | 'danger'; dot: string }
> = {
  created: { label: '已立项', tone: 'neutral', dot: '#64748b' },
  interpreting: { label: '解读中', tone: 'primary', dot: '#2563eb' },
  analyzing: { label: '分析中', tone: 'primary', dot: '#2563eb' },
  interpreted: { label: '已解读', tone: 'primary', dot: '#2563eb' },
  outlining: { label: '目录编排', tone: 'primary', dot: '#0284c7' },
  generating: { label: '生成中', tone: 'warning', dot: '#d97706' },
  generated: { label: '已生成', tone: 'success', dot: '#059669' },
  checking: { label: '审查中', tone: 'warning', dot: '#d97706' },
  formatting: { label: '排版中', tone: 'warning', dot: '#0891b2' },
  completed: { label: '已完成', tone: 'success', dot: '#059669' },
  archived: { label: '已归档', tone: 'neutral', dot: '#94a3b8' },
};

export const IN_PROGRESS_PROJECT_STATUSES = [
  'interpreting',
  'analyzing',
  'outlining',
  'generating',
  'checking',
  'formatting',
] as const;

export function countInProgressProjects(byStatus?: Record<string, number> | null): number {
  if (!byStatus) return 0;
  return IN_PROGRESS_PROJECT_STATUSES.reduce((sum, key) => sum + (Number(byStatus[key]) || 0), 0);
}

export const RISK_LEVEL_META: Record<
  string,
  { label: string; tone: 'danger' | 'warning' | 'success' | 'neutral'; dot: string }
> = {
  high: { label: '高风险', tone: 'danger', dot: '#dc2626' },
  critical: { label: '高风险', tone: 'danger', dot: '#dc2626' },
  medium: { label: '中风险', tone: 'warning', dot: '#d97706' },
  low: { label: '低风险', tone: 'success', dot: '#059669' },
  none: { label: '未审查', tone: 'neutral', dot: '#94a3b8' },
};

export function getRiskLevelMeta(level?: string | null) {
  const key = String(level || '').trim().toLowerCase();
  if (!key) return RISK_LEVEL_META.none;
  return RISK_LEVEL_META[key] || { label: level || '未审查', tone: 'neutral' as const, dot: '#94a3b8' };
}

export const CHAPTER_STATUS_META: Record<string, { label: string; tone: 'success' | 'warning' | 'neutral' }> = {
  done: { label: '已生成', tone: 'success' },
  completed: { label: '已生成', tone: 'success' },
  generated: { label: '已生成', tone: 'success' },
  partial: { label: '草稿', tone: 'warning' },
  generating: { label: '生成中', tone: 'warning' },
  pending: { label: '待编写', tone: 'neutral' },
};

export function getChapterStatusMeta(status?: string | null) {
  const key = String(status || '').trim().toLowerCase();
  return CHAPTER_STATUS_META[key] || { label: status || '待编写', tone: 'neutral' as const };
}

export const AUDIT_CATEGORY_LABELS: Record<string, string> = {
  auth: '认证登录',
  user: '用户账号',
  rbac: '角色权限',
  session: '会话安全',
  project: '项目管理',
  llm: '模型配置',
  llm_config: '模型配置',
  company: '企业档案',
  knowledge: '知识库',
  news: '资讯中心',
  system: '系统安全',
};

export const AUDIT_RESULT_META: Record<string, { label: string; tone: 'success' | 'danger' | 'warning' | 'neutral' }> = {
  success: { label: '成功', tone: 'success' },
  failure: { label: '失败', tone: 'danger' },
  denied: { label: '越权拒绝', tone: 'warning' },
};

// 前端统一叫法优先；后端返回的 label 只用于前端未收录的新场景
export function getSceneLabel(scene?: string | null, serverLabel?: string | null): string {
  const key = String(scene || '').trim().toLowerCase();
  return SCENE_LABELS[key] || serverLabel || scene || '其他';
}

export function getProjectStatusMeta(status?: string | null) {
  const key = String(status || '').trim().toLowerCase();
  return (
    PROJECT_STATUS_META[key] || {
      label: status || '未知',
      tone: 'neutral' as const,
      dot: '#64748b',
    }
  );
}

export function getAuditCategoryLabel(category?: string | null): string {
  const key = String(category || '').trim().toLowerCase();
  return AUDIT_CATEGORY_LABELS[key] || category || '其他';
}

export function formatCompactNumber(value?: number | null): string {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : 0;
  if (Math.abs(n) >= 100_000_000) return `${(n / 100_000_000).toFixed(2)} 亿`;
  if (Math.abs(n) >= 10_000) return `${(n / 10_000).toFixed(n >= 100_000 ? 1 : 2)} 万`;
  return Math.round(n).toLocaleString('zh-CN');
}

export function formatExactNumber(value?: number | null): string {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : 0;
  return Math.round(n).toLocaleString('zh-CN');
}

export function formatTokens(tokens?: number | null): string {
  return formatCompactNumber(tokens);
}

export function formatCost(cost?: number | null, fallback = '未定价'): string {
  if (typeof cost !== 'number' || !Number.isFinite(cost)) return fallback;
  if (cost === 0) return '¥0.00';
  if (cost > 0 && cost < 0.01) return `¥${cost.toFixed(4)}`;
  if (cost >= 10_000) return `¥${(cost / 10_000).toFixed(2)} 万`;
  return `¥${cost.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function formatWords(words?: number | null): string {
  const n = typeof words === 'number' && Number.isFinite(words) ? words : 0;
  if (n >= 10_000) return `${(n / 10_000).toFixed(2)} 万字`;
  return `${Math.round(n).toLocaleString('zh-CN')} 字`;
}

export function formatDeadlineCountdown(daysLeft?: number | null): {
  label: string;
  tone: 'danger' | 'warning' | 'primary' | 'neutral';
} | null {
  if (typeof daysLeft !== 'number' || !Number.isFinite(daysLeft)) return null;
  if (daysLeft < 0) {
    return { label: `已截止 ${Math.abs(daysLeft)} 天`, tone: 'neutral' };
  }
  if (daysLeft === 0) {
    return { label: '今日截标', tone: 'danger' };
  }
  if (daysLeft <= 3) {
    return { label: `剩 ${daysLeft} 天`, tone: 'danger' };
  }
  if (daysLeft <= 7) {
    return { label: `剩 ${daysLeft} 天`, tone: 'warning' };
  }
  return { label: `剩 ${daysLeft} 天`, tone: 'primary' };
}

export function formatLatencyMs(ms?: number | null): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '—';
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  return `${Math.round(ms)} ms`;
}

export function formatPercent(ratio?: number | null, digits = 0): string {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return '—';
  return `${(ratio * 100).toFixed(digits)}%`;
}

export function formatDateTime(iso?: string | null, compact = false): string {
  if (!iso) return '—';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return String(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  const y = dt.getFullYear();
  const m = pad(dt.getMonth() + 1);
  const d = pad(dt.getDate());
  const hh = pad(dt.getHours());
  const mm = pad(dt.getMinutes());
  const ss = pad(dt.getSeconds());
  return compact ? `${m}-${d} ${hh}:${mm}` : `${y}-${m}-${d} ${hh}:${mm}:${ss}`;
}

export function formatDateOnly(iso?: string | null): string {
  if (!iso) return '—';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return String(iso).slice(0, 10);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
}

export function formatRelativeTime(iso?: string | null): string {
  if (!iso) return '从未';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return String(iso);
  const diffSec = Math.floor((Date.now() - dt.getTime()) / 1000);
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  if (diffSec < 86400 * 30) return `${Math.floor(diffSec / 86400)} 天前`;
  return formatDateOnly(iso);
}

export function getDateRangeStrings(days: number): { from: string; to: string } {
  const now = new Date();
  const start = new Date(now.getTime() - Math.max(0, days - 1) * 86400_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  const fmt = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return { from: fmt(start), to: fmt(now) };
}

export function downloadBlobAsFile(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
