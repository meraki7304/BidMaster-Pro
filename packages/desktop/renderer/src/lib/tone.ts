/**
 * 语义色调（tone）词表与对应的工具类。
 *
 * - Tone：状态语义，徽章、提示条、KPI 卡等组件的 variant / tone 直接使用这套词，
 *   与 utils/workflow.ts 的 ProjectBadgeTone 等辅助函数的返回值一一对应，调用点无需映射。
 * - AccentTone：在 Tone 之外再加两个类别色（teal 导出 / 排版环节、violet AI / 图像类），
 *   只用于图标底块、进度条、色条等“按数据取色”的装饰，不表达状态。
 * - CategoryTone：再加三种只在图表色里出现的色相（cyan = chart-3、pink = chart-6、slate = chart-7），
 *   给 6 类以上的业务分类、数据系列配色（色条、圆点、图标）。图表系列色 chart-1…7 依次对应
 *   primary、success、cyan、violet、warning、pink、slate。这三种色相没有浅底 / 描边令牌，
 *   所以只有 toneText、toneSolidBg、toneBorderL 三张表支持 CategoryTone。
 *
 * 下面的类名表必须写成完整的静态字符串（Tailwind 只能扫描到字面量）。
 * 按数据取色时用 toneText[tone] 这样查表，不要拼接 `text-${tone}`。
 * 页面自己的“业务分类 → tone”映射留在页面里，只把 tone 交给这里查类名。
 */
export type Tone = 'neutral' | 'primary' | 'success' | 'warning' | 'danger';
export type AccentTone = Tone | 'teal' | 'violet';
export type CategoryTone = AccentTone | 'cyan' | 'pink' | 'slate';

/**
 * 实色：图标、大号数字（≥ 18.66px 粗体或 ≥ 24px）等对比度 3:1 即可的前景。
 * 正文字号的文字用 toneTextStrong（success / warning 的实色在白底上只有 3.6 / 3.2:1）
 */
export const toneText: Record<CategoryTone, string> = {
  neutral: 'text-muted-foreground',
  primary: 'text-primary',
  success: 'text-success',
  warning: 'text-warning',
  danger: 'text-destructive',
  teal: 'text-teal',
  violet: 'text-violet',
  cyan: 'text-chart-3',
  pink: 'text-chart-6',
  slate: 'text-chart-7',
};

/** 正文字号的状态文字：白底与各自浅底上对比度不低于 4.5:1（success / warning / danger / violet 取加深档） */
export const toneTextStrong: Record<AccentTone, string> = {
  neutral: 'text-muted-foreground',
  primary: 'text-primary',
  success: 'text-success-strong',
  warning: 'text-warning-strong',
  danger: 'text-destructive-strong',
  teal: 'text-teal',
  violet: 'text-violet-strong',
};

/** 浅底 */
export const toneSoftBg: Record<AccentTone, string> = {
  neutral: 'bg-muted',
  primary: 'bg-primary-soft',
  success: 'bg-success-soft',
  warning: 'bg-warning-soft',
  danger: 'bg-destructive-soft',
  teal: 'bg-teal-soft',
  violet: 'bg-violet-soft',
};

/** 实色底（色条、圆点、进度填充、图表系列） */
export const toneSolidBg: Record<CategoryTone, string> = {
  neutral: 'bg-muted-foreground',
  primary: 'bg-primary',
  success: 'bg-success',
  warning: 'bg-warning',
  danger: 'bg-destructive',
  teal: 'bg-teal',
  violet: 'bg-violet',
  cyan: 'bg-chart-3',
  pink: 'bg-chart-6',
  slate: 'bg-chart-7',
};

/**
 * 卡片 / 行左侧的色条（只给颜色，宽度另写 border-l-3 等）。neutral 用输入框描边色（与 Alert、KpiCard 的中性色条一致），
 * 表示“未对比 / 无结论”
 */
export const toneBorderL: Record<CategoryTone, string> = {
  neutral: 'border-l-input',
  primary: 'border-l-primary',
  success: 'border-l-success',
  warning: 'border-l-warning',
  danger: 'border-l-destructive',
  teal: 'border-l-teal',
  violet: 'border-l-violet',
  cyan: 'border-l-chart-3',
  pink: 'border-l-chart-6',
  slate: 'border-l-chart-7',
};

/** 浅底上的描边 */
export const toneBorder: Record<AccentTone, string> = {
  neutral: 'border-border',
  primary: 'border-primary-border',
  success: 'border-success-border',
  warning: 'border-warning-border',
  danger: 'border-destructive-border',
  teal: 'border-teal-border',
  violet: 'border-violet-border',
};
