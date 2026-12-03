# BidMaster Pro 桌面端界面规范

本文档规定桌面端渲染层的界面写法：颜色和尺寸从哪里取、常见界面需求用哪个组件、手机端怎么处理、哪些写法不允许。新增或修改界面时照此执行；本文没写到的细节，以组件源码顶部的用法注释和样板页为准。

- 适用范围：`packages/desktop/renderer/src`。下文路径如无特别说明，都相对这个目录。
- 技术栈：Vite 8、React 19、Tailwind CSS v4（经 `@tailwindcss/vite` 插件接入，没有 PostCSS 配置）、shadcn/ui（new-york 风格，底层是 `radix-ui` 统一包，可搜索列表用 `cmdk`，通知用 `sonner`），图标用 `lucide-react`。
- 只有浅色主题：`dark:` 变体绑定在一个永远不会出现的 `.dark` 祖先上，写了也不生效。

## 1. 总览与分层

界面代码分四层，上层只使用下层提供的东西：

1. **设计令牌**：`styles/globals.css`。颜色、字号、圆角、阴影、层级（z-index）的唯一来源，经 Tailwind 主题映射成工具类（`bg-primary`、`text-muted-foreground`、`z-modal` 等）。页面只用这些工具类。
2. **基础组件**：`components/ui/*.tsx`。用 shadcn CLI 生成、再按本项目变体改写的组件（按钮、输入框、弹窗、表格……），全部具名导出。每个文件顶部有中文用法注释。
3. **组合组件**：`components/common/*.tsx`。用基础组件拼好的常用块：页面容器、页头、区块标题、指标卡、图标底块、分页条、确认框、悬浮提示等。除 `ConfirmDialog.tsx`（具名导出 `confirmDialog`）外都是默认导出，`Tooltip.tsx` 另有具名导出 `InfoTip`。
4. **页面**：`pages/*.tsx`，以及 `components/admin`、`components/company`、`components/layout`、`components/settings` 里的业务组件。只组合上面三层，用工具类处理布局。

配套代码：`lib/tone.ts`（tone 词表和按 tone 查类名的表，见 2.4）；`lib/utils.ts`（`cn()` 合并类名，以及焦点环常量 `focusRing`、`focusRingInset`、`focusField`）；`hooks/useResponsive.ts`（`useResponsive`、`useViewportBelow`）、`hooks/useCanHover.ts`、`hooks/useScrollFade.ts` 供页面使用；`hooks/useReturnFocus.tsx`、`hooks/useOpeningKeyGuard.ts` 已内置在弹层组件里，页面不直接调用。导入一律用 `@/` 别名（指向 `renderer/src`）。

**新增界面的顺序**：先在第 4 节、`components/common`、`components/ui` 里找现成组件；差一点时先看已有的变体、属性或 `className` 覆盖（6.3）能否满足，确实缺一种通用外观再到组件文件里加变体；最后才新建组件（第 12 节）。不要在页面里另起一套颜色、尺寸或交互。

**样板页**是 `pages/DashboardPage.tsx`（工作台）：页头、提示条、卡片区块、分段筛选、搜索框、列表行、空状态 / 加载中 / 加载失败、按数据取色、禁用原因提示都在里面，写新页面时对照它。

## 2. 设计令牌

页面只用令牌生成的工具类。Tailwind 自带的调色板已被清空：`bg-white`、`text-white`、`bg-blue-50`、`text-slate-500` 这类类名**不会生成任何样式**——构建不报错，只是静默失效。

### 2.1 中性色与文字

| 令牌 | 工具类 | 值 | 用途 |
|---|---|---|---|
| `--background` | `bg-background` | `#f8fafc` | 页面底色 |
| `--foreground` | `text-foreground` | `#0f172a` | 标题、关键数值、强调文字 |
| `--body` | `text-body` | `#334155` | 正文、表格内容、表单标签、次要按钮文字 |
| `--muted-foreground` | `text-muted-foreground` | `#64748b` | 次要说明、时间、计数（白底对比度 4.8:1） |
| `--card` / `--popover` | `bg-card` / `bg-popover` | `#ffffff` | 卡片、输入框、弹窗底 / 浮层底 |
| `--muted` | `bg-muted` | `#f1f5f9` | 中性浅底：分段控件槽、悬停底、禁用底、中性徽章底 |
| `--accent` | `bg-accent` | `#f1f5f9` | 菜单项、下拉选项的高亮底 |
| `--border` | `border-border` | `#e2e8f0` | 卡片、分割线；所有元素的默认边框色，写 `border` 即可 |
| `--input` | `border-input` | `#cbd5e1` | 输入框、次要按钮的描边（比 `border` 深一级） |
| `--ring` | `outline-ring` | 同 `--primary` | 焦点环 |
| `--overlay` | `bg-overlay` | slate 色 45% 不透明 | 弹窗、抽屉的遮罩（组件已内置） |

可读文字只用三级：`text-foreground` > `text-body` > `text-muted-foreground`。比 `bg-muted` 更浅的底用 `bg-muted/50`（弹窗页头页脚、表头都是它）。纯装饰的图标、分隔符用 `text-muted-foreground/70`，更淡的装饰（如流程箭头）用 `text-muted-foreground/50`。`text-muted` 是把浅灰底色当文字色，几乎看不见，不要用。

### 2.2 主色与状态色（tone）

**tone**（色调）是本项目给语义颜色起的统一名字，共五个：`neutral`、`primary`、`success`、`warning`、`danger`。徽章、提示条、指标卡、表格行、进度条等组件的 `variant` / `tone` 属性直接接受这套词，业务辅助函数（如 `utils/workflow.ts` 的 `getProjectDisplayStatus`）也返回 tone，调用时不用再映射。

每个色调有一组令牌：实色 `X`、实色上的文字 `X-foreground`、浅底 `X-soft`、浅底上的描边 `X-border`、加深 `X-strong`（悬停态、浅底上的文字）。

| tone | 工具类前缀 | 实色 | 浅底 `-soft` | 描边 `-border` | 加深 `-strong` |
|---|---|---|---|---|---|
| `primary`（兼作 info） | `primary` | `#2563eb` | `#eff6ff` | `#bfdbfe` | `#1d4ed8` |
| `success` | `success` | `#059669` | `#ecfdf5` | `#a7f3d0` | `#047857` |
| `warning` | `warning` | `#d97706` | `#fffbeb` | `#fde68a` | `#b45309` |
| `danger` | `destructive` | `#dc2626` | `#fef2f2` | `#fecaca` | `#b91c1c` |
| `neutral` | 借用中性色 | `muted-foreground` | `muted` | `border` | `body` |

- danger 的颜色类沿用 shadcn 的 `destructive`（`text-destructive`、`bg-destructive-soft`、`border-destructive-border`），tone 的值仍写 `'danger'`。
- `warning` 没有 `-foreground`；`primary`、`success`、`destructive` 的 `-foreground` 都是白色，白字写 `text-primary-foreground`。
- **文字用哪一档**（对比度不低于 4.5:1）：正文字号（常规字重小于 24px、粗体小于 18.66px）的状态文字用加深档 `text-success-strong`、`text-warning-strong`、`text-destructive-strong`（`text-primary`、`text-destructive` 在白底上也达标）；实色 `text-success`、`text-warning` 只用于图标和大号数字；浅灰底上的中性文字（中性徽章、计数角标、分段控件未选中项）用 `text-body`。

### 2.3 类别色与图表色

不表达状态，只区分类别：

| 令牌 | 工具类 | 用途 |
|---|---|---|
| `--teal`、`--teal-soft`、`--teal-border` | `text-teal`、`bg-teal-soft`、`border-teal-border` | 标书导出 / 排版环节（没有 `-strong`） |
| `--violet`、`--violet-soft`、`--violet-border`、`--violet-strong` | `text-violet`、`bg-violet-soft`、`border-violet-border`、`text-violet-strong` | AI / 图像类能力 |
| `--chart-1` … `--chart-7` | `bg-chart-1` … `bg-chart-7` | 数据系列，按顺序取用 |

图表色依次是：1 主色、2 绿（同 success）、3 青 `#0891b2`、4 紫（同 violet）、5 琥珀（同 warning）、6 粉 `#db2777`、7 石板 `#475569`。

### 2.4 按数据取色：`lib/tone.ts`

颜色由数据决定时（任务类型、业务分类、状态），在常量里存 tone，用 `lib/tone.ts` 的表查完整类名。类型有三个：`Tone`（五个状态色调）、`AccentTone`（再加 `teal`、`violet`）、`CategoryTone`（再加 `cyan` = chart-3、`pink` = chart-6、`slate` = chart-7，给 6 类以上的分类配色）。

| 表 | 内容 | 接受的类型 |
|---|---|---|
| `toneText` | 实色文字：图标、大号数字 | `CategoryTone` |
| `toneSolidBg` | 实色底：色条、圆点、进度填充 | `CategoryTone` |
| `toneBorderL` | 左侧色条颜色（宽度另写，如 `border-l-3`） | `CategoryTone` |
| `toneTextStrong` | 正文字号的状态文字 | `AccentTone` |
| `toneSoftBg` / `toneBorder` | 浅底 / 浅底上的描边 | `AccentTone` |

```tsx
import { toneSoftBg, toneTextStrong, type AccentTone } from '@/lib/tone';
// “业务分类 → tone”的映射留在页面里，只把 tone 交给 lib/tone.ts 查类名
const CATEGORY_TONE: Record<string, AccentTone> = { qualification: 'primary', delivery: 'teal' };
const tone = CATEGORY_TONE[item.category] ?? 'neutral';
<span className={cn('rounded-sm px-1.5 text-xs font-medium', toneSoftBg[tone], toneTextStrong[tone])}>{item.label}</span>
```

表里没有的组合（例如带悬停态的整套样式），在文件里写一张**每项都是完整字面量**的类名表，参照样板页的 `TASK_PILL_CLASS`。Tailwind 只扫描源码里完整的类名，`` `bg-${tone}` `` 这样拼出来的类不会生成样式。

### 2.5 透明度与运行时颜色

- 半透明用 `/NN` 修饰：`bg-primary/10`、`border-warning/20`、`bg-primary-soft/50`。
- 只能在运行时得到、无法枚举的颜色（后端返回的色值、`getProjectDisplayStatus()` 返回的 `dotColor`）写进 `style`：`style={{ background: value }}`。引用令牌写令牌名 `var(--primary)`，不是 `var(--color-primary)`（`--color-*` 不会输出成 CSS 变量）。
- 运行时颜色要半透明时用 `` `color-mix(in srgb, ${value} 33%, transparent)` ``，不要在色值后拼接十六进制透明度。

## 3. 刻度

### 3.1 字号

`text-*` 已按本项目重新定义，Tailwind 默认字号全部移除，只有下面 8 档（没有 `text-4xl` 及以上）。整体比 Tailwind 默认小一档：`text-base` 是 14px，16px 是 `text-lg`。

| 类 | 字号 / 行高 | 典型用途 |
|---|---|---|
| `text-2xs` | 11px / 16px | 计数角标、小号徽章、行内次级信息 |
| `text-xs` | 12px / 18px | 次要说明、小按钮、徽章、表头、提示文字 |
| `text-sm` | 13px / 20px | **控件与正文的默认字号**：按钮、输入框、表格、提示条 |
| `text-base` | 14px / 22px | 页面基准字号；卡片 / 区块标题、列表行标题 |
| `text-lg` | 16px / 24px | 桌面端弹窗 / 抽屉标题、当前项目名；手机端输入框 |
| `text-xl` | 18px / 26px | 手机端页面标题、桌面端 `StepHeader` 标题 |
| `text-2xl` | 20px / 28px | 桌面端页面标题 |
| `text-3xl` | 22px / 28px | 大数字：KPI 主数值、评分 |

字重只用 `font-medium`（500）、`font-semibold`（600）、`font-bold`（700），常规字重不写。改行高用 `leading-tight`、`leading-snug`、`leading-normal`、`leading-relaxed`，不写数值。输入类控件不要用 `className` 改字号（见 6.2）。

### 3.2 间距与尺寸

间距单位是 4px（`p-1` = 4px）。页面里的内边距、外边距、间隙优先取这些档：`0.5`（2px）· `1`（4px）· `1.5`（6px）· `2`（8px）· `2.5`（10px）· `3`（12px）· `3.5`（14px）· `4`（16px）· `5`（20px）· `6`（24px）· `8`（32px）· `10`（40px）· `12`（48px）。

尺寸类（`size-*`、`w-*`、`h-*`、`max-w-*`、`top-*` 等）复刻固定形状时，整数像素写成“像素 ÷ 4”：`w-0.75` = 3px、`size-6.5` = 26px、`w-67` = 268px、`max-w-105` = 420px。只有小数像素或依赖视口的值才用任意值：`border-[1.5px]`、`w-[min(420px,calc(100vw-1.5rem))]`、`max-h-[70vh]`。

这些间距由组件提供：页面区块之间由 `PageContainer` 负责（手机 14px、桌面 20px）；卡片由 `Card` 提供上下内边距、`CardHeader` / `CardContent` / `CardFooter` 提供左右内边距（都是手机 16px、桌面 20px）。兄弟块之间的距离优先由父级 `flex flex-col gap-*` 负责，不在子元素上写 `mb-*` 来隔开。`globals.css` 另有布局变量 `--sidebar-width`（244px）、`--header-height`（54px）、`--content-max-width`（1480px），需要时在 `calc()` 里引用。

### 3.3 图标尺寸

下列容器会自动设置里面图标的大小，**里面的图标不要再写尺寸**：`Button` 的 `default`、`lg`、`icon`、`icon-lg` 为 16px，`sm`、`icon-sm`、`icon-xs` 为 14px；`Badge` 12px；菜单项、下拉选项、`Alert` 16px（`Alert size="sm"` 为 14px）；`IconTile` 随 `size` 从 13px 到 20px。

独立图标用类设置大小和颜色：`size-3`（12px）、`size-3.5`（14px）、`size-4`（16px）、`size-5`（20px）、`size-6`（24px），如 `<Lock className="size-3.5 text-muted-foreground" />`。不用 lucide 的 `size={…}`、`color="…"` 属性。要改容器给的默认尺寸，在图标上写 `size-*` 即可（组件只给没有 `size-` 类的图标设尺寸；`Alert` 的直接子图标例外，固定为上面的尺寸）。

### 3.4 圆角与阴影

- 圆角：`rounded-xs` 4px（复选框、小标记）· `rounded-sm` 6px（小按钮、菜单项）· `rounded-md` 8px（控件、内嵌块）· `rounded-lg` 12px（卡片、弹窗、浮层）· `rounded-xl` 16px（底部 / 顶部抽屉）· `rounded-full`（圆点、胶囊、进度条）。
- 阴影：`shadow-xs` 卡片 · `shadow-sm` 悬停抬起 · `shadow-md` 浮起的面板 · `shadow-lg` 下拉、浮层 · `shadow-xl` 弹窗、抽屉。
- 两者都只有这些档，Tailwind 默认的其他档已移除。

### 3.5 层级（z-index）

**层级刻度**是一组命名的 z-index，只用这些名字，不写数字：

| 类 | 值 | 用途 | 谁来写 |
|---|---|---|---|
| `z-raised` | 10 | 卡片内局部叠放（角标、粘性表头、固定列） | 页面 |
| `z-sticky` | 20 | 页面内吸顶的工具条 | 页面 |
| `z-floating` | 100 | 常驻的悬浮挂件（AI 助手入口与面板、全局错误条） | 页面 |
| `z-modal` | 1300 | 弹窗、抽屉、确认框及遮罩 | 组件内置 |
| `z-popover` | 1400 | 弹出层、下拉选择、下拉菜单 | 组件内置 |
| `z-toast` | 1500 | 通知 | 组件内置 |
| `z-tooltip` | 1600 | 悬浮提示 | 组件内置 |

`popover` 高于 `modal`，弹窗里的下拉才不会被盖住。页面一般不需要写层级，确实需要时只用前三档。`cn()` 认识这七个名字，`cn('z-raised', 'z-sticky')` 只保留后者。

## 4. 组件速查

每小节先给最小可用示例，再列要点。示例只写本小节新出现的导入，省略了前面小节已出现的，以及这几处通用导入：`Button`（`@/components/ui/button`）、`Badge` / `BadgeDot` / `BadgeButton`（`@/components/ui/badge`）、`Tooltip` / `InfoTip`（`@/components/common/Tooltip`，前者默认导出）、`cn` / `focusRing`（`@/lib/utils`）、图标（`lucide-react`）。

### 4.1 页面骨架、页头与卡片

```tsx
import { Card, CardContent } from '@/components/ui/card';
import { TabsCount } from '@/components/ui/tabs';
import PageContainer from '@/components/common/PageContainer';
import PageHeader from '@/components/common/PageHeader';
import PageHelpGuide from '@/components/common/PageHelpGuide';
import SectionHeader from '@/components/common/SectionHeader';

<PageContainer>
  <PageHeader title="工作台" description="管理投标项目与实时进度" actions={<PageHelpGuide moduleKey="dashboard" />} />
  <Card asChild>
    <section aria-label="项目列表">
      <CardContent className="flex flex-col gap-4">
        <SectionHeader icon={<FolderOpen />} title="项目列表" titleExtra={<TabsCount>{projects.length}</TabsCount>} />
        {/* 区块内容 */}
      </CardContent>
    </section>
  </Card>
</PageContainer>
```

- `PageContainer`：页面根元素，纵向排列各区块，带进入动画，接受 `div` 的全部属性。
- `PageHeader`（`title`、`description?`、`actions?`、`className?`）：标题是 `h2`，手机 18px、桌面 20px；操作区放不下时整组换到标题下方。流程三步页（解读、生成、导出）改用 `StepHeader`（`@/components/common/StepHeader`；属性 `step`、`title`、`subtitle?`、`nextPath?`、`nextLabel?`、`helpKey?`）。
- `PageHelpGuide`（`moduleKey`）：桌面端是弹出层，手机端是底部抽屉；各页步骤在同文件的 `MODULE_HELP_STEPS` 里维护。
- `Card`：`size="sm"` 为紧凑卡片；需要语义标签时用 `asChild` 包 `<section aria-label="…">`。内容放进 `CardContent`，或在 `Card` 上写 `px-4 md:px-5`；不要在 `Card` 上写 `p-5`，会盖掉它自带的上下内边距。也可用 `CardHeader` + `CardTitle` + `CardDescription` + `CardAction` 组标题。分割线用 `<Separator />`（`@/components/ui/separator`），竖线加 `orientation="vertical"`。
- `SectionHeader`：`icon` 默认主色，`iconTone` 取 `AccentTone`（敏感专区用 `warning`、结论区用 `success`）；`titleExtra` 紧跟标题（计数、筛选）；`actions` 在右侧，放不下时整组换行；`meta` 是标题下方一行状态徽章；`description` 是副标题；`as` 默认 `h3`。
- `KpiCard`（`@/components/common/KpiCard`）：`label`、`value`、`unit?`、`meta?`、`icon?`；`tone?` 是左侧色条（取 `Tone`），`iconTone?` 默认同 `tone`，`valueTone?` 是主数值颜色（取 `AccentTone`，如费用用 `teal`）；`size="sm"` 时主数值 18px（抽屉、窄栏），默认 22px；传 `onClick` 后整卡可点击，Enter / 空格同样触发。多张并排用 5.1 的指标卡网格。

### 4.2 按钮

| `variant` | 外观 | 用途 |
|---|---|---|
| `primary`（默认） | 实心主色 | 页面或区块里唯一的主操作 |
| `secondary` | 白底描边 | 常规操作，最常用 |
| `soft` | 主色浅底 | 与主色相关的次级操作 |
| `ghost` | 无底色、次要文字色 | 工具栏、行内的弱操作、图标按钮 |
| `chip` | 浅描边芯片 | 快捷填入的小标签、快捷入口、引用标签 |
| `danger` | 白底红字红描边 | 删除等危险操作的入口 |
| `destructive` | 实心红 | 危险操作的最终确认（“确认删除”） |
| `link` | 文字链接 | 行内链接（自动去掉高度和内边距） |

| `size` | 桌面端 | 手机与触屏 |
|---|---|---|
| `sm` | 高 30px | 不低于 36px |
| `default` / `lg` | 高 36px / 40px（`lg` 为 14px 粗体字） | 同桌面 |
| `icon` / `icon-lg` | 36px / 40px 方形 | 同桌面 |
| `icon-sm` | 30px 方形 | 不低于 36×36px |
| `icon-xs` | 20px 圆形，紧贴文字 | 透明外扩把点击区域补到约 36px |

- **必须写 `type`**：普通按钮 `type="button"`，表单提交按钮 `type="submit"`。漏写时在 `<form>` 里会变成提交按钮。
- 纯图标按钮**必须有 `aria-label`**，需要可见说明时外面包 `Tooltip`（4.15）。
- 加载中：按钮 `disabled`，图标位置放 `<Spinner aria-hidden="true" />`，文字换成“保存中...”这类进行时文案。
- 用 `className` 覆盖悬停样式要写成 `hover:not-disabled:…`，和内置类同一前缀才盖得住。
- 多行文字的按钮：`size="sm"` 加 `h-auto min-h-7.5 whitespace-normal text-left`；默认尺寸加 `h-auto min-h-9 md:min-h-7.5 whitespace-normal text-left`。
- 芯片式快捷入口：`<Button type="button" variant="chip" className="gap-2 px-3">`，里面放 `<IconTile size="xs">` 和文字（样板页“快捷入口”）。

### 4.3 徽章

```tsx
import { getProjectDisplayStatus } from '@/utils/workflow';

const st = getProjectDisplayStatus(project); // { label, tone, dotColor }
<Badge variant={st.tone}><BadgeDot color={st.dotColor} />{st.label}</Badge>
```

- `variant`：`neutral`（默认）、`primary`、`success`、`warning`、`danger`，以及类别色 `teal`、`violet`。`size`：`default`（高 22px、12px 字）、`sm`（高 20px、11px 字）。
- `BadgeDot`：6px 状态圆点，默认跟随文字色，数据自带颜色时传 `color`。
- 长度不定的文字用 `<span className="truncate">` 包住即可单行省略，这时可给徽章加 `title` 写出完整值。
- 可点击的徽章（跳到某个页签、筛选入口）用 `BadgeButton`：原生按钮（`type` 默认 `button`），外观同普通徽章，带焦点环，手机与触屏上有透明点击外扩。不要用 `Badge asChild` 套按钮。
- 页签、分段按钮上的计数以及区块标题旁的条数用 `TabsCount`（`@/components/ui/tabs`），在选中项里自动变成主色。

### 4.4 提示条

```tsx
import { Alert, AlertAction, AlertDescription } from '@/components/ui/alert'; // AlertTitle、AlertHeader、AlertClose 也从这里导入

<Alert variant="danger">
  <AlertCircle />
  <AlertDescription>刷新项目列表失败：{error}</AlertDescription>
  <AlertAction>
    <Button type="button" variant="secondary" size="sm" onClick={reload} disabled={loading}><RefreshCw /><span>重新加载</span></Button>
  </AlertAction>
</Alert>
```

- 结构：可选的图标（第一个子元素）→ `AlertTitle` / `AlertDescription` → 可选的 `AlertAction`（按钮区）→ 可选的 `AlertClose`（关闭按钮）。间距由父级 `gap` 负责，提示条上不写外边距。和某块内容相关的结果（保存成功、某个面板加载失败）用内联 `Alert`；与具体位置无关的全局反馈才用通知（4.14）。
- `variant`：`info`（默认，与 `primary` 同色，语义是“说明”）、`neutral`、`primary`、`success`、`warning`、`danger`，可直接传 tone。
- `AlertAction`：提示条宽度不小于 32rem 时排在右侧并垂直居中，更窄时自动换到文字下方。只有标题没有描述时只放 `AlertTitle`。
- 可关闭：`<AlertClose onClick={dismiss} aria-label="关闭导出提示" />`，读屏名称默认“关闭提示”，`tooltip` 属性给桌面端悬停说明（如“暂时收起”）。它固定在右上、与文字同一行。
- `size="sm"`：紧凑提示条（12px 字、14px 图标），用于表单、卡片内部的保存或测试结果反馈。
- 复合提示条（标题行带按钮，下面还有明细、复选框等多块内容）用 `layout="stacked"`：子块自上而下排列，默认间隔 8px。第一块写 `<AlertHeader><AlertTitle><ShieldAlert /><span>标题</span></AlertTitle><Button …>前往修改</Button></AlertHeader>`，标题占满左侧，按钮放不下时整组换到标题下方。
- `role` 默认不带。动态出现的错误加 `role="alert"`，动态出现的成功或进度结果加 `role="status"`。

### 4.5 表单

```tsx
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';

<FieldGroup>
  <Field data-invalid={error ? true : undefined}>
    <FieldLabel htmlFor="project-name">项目名称</FieldLabel>
    <Input id="project-name" value={name} onChange={(e) => setName(e.target.value)} aria-invalid={error ? true : undefined} />
    <FieldDescription>用于列表展示</FieldDescription>
    <FieldError>{error}</FieldError>
  </Field>
</FieldGroup>
```

- `Field` 的 `orientation`：`vertical`（默认，标签在上）、`horizontal`（复选、开关与标签同行，控件在前、`FieldLabel` 在后）、`responsive`（所在 `FieldGroup` 宽度不小于 28rem 时同行，否则上下排）。另有 `FieldSet`、`FieldLegend`、`FieldContent`、`FieldTitle`、`FieldSeparator`；表单外的单个标签用 `Label`。
- 标签必须关联控件：`FieldLabel htmlFor` 对应控件的 `id`。`FieldError` 没有内容时不渲染，有内容时带 `role="alert"`。
- 字段旁的名词解释 `InfoTip` 放在标签**外面**并排：`<div className="flex items-center gap-1.5"><FieldLabel htmlFor="scoring">评分细则</FieldLabel><InfoTip content="…" /></div>`。放进 `<label>` 会把“查看通俗解释”拼进输入框的可访问名称。

| 控件 | 写法 | 说明 |
|---|---|---|
| 单行输入 | `<Input size="sm" />` | `size`：`default` 36px、`sm` 桌面 30px（手机 36px）、`lg` 38px；只读照常传 `readOnly` |
| 多行输入 | `<Textarea rows={4} />` | 最小高 84px，可纵向拖拽 |
| 带图标、清除按钮、单位的输入框 | `InputGroup` + `InputGroupAddon` + `InputGroupInput` / `InputGroupTextarea` + `InputGroupButton` / `InputGroupText` | `InputGroup` 的 `size`：`default`、`sm` |
| 复选框 | `<Checkbox checked={v} onCheckedChange={(next) => setV(next === true)} />` | 回调值是 `boolean` 或 `'indeterminate'`；半选传 `checked="indeterminate"` |
| 单选 | `<RadioGroup value={v} onValueChange={setV}>` + `<RadioGroupItem value="a" id="opt-a" />` | 每项配 `FieldLabel` 或 `Label` |
| 开关 | `<Switch checked={v} onCheckedChange={setV} />` | `size`：`default` 40×22px、`sm` 32×18px |
| 滑块 | `<Slider value={[n]} onValueChange={([next]) => setN(next)} aria-label="温度" />` | 值是数组；拖完才提交的用 `onValueCommit` |
| 选择文件 | 隐藏的 `<input type="file" className="hidden" />` + 触发用的 `Button` | 页面里唯一允许的原生 `input` |

这些控件都从 `@/components/ui/` 下的同名文件导入：`textarea`、`input-group`、`checkbox`、`radio-group`、`switch`、`slider`；表单外的 `Label` 来自 `label`。

搜索框照样板页“项目列表”的写法：`<InputGroup size="sm">` 里依次放 `<InputGroupAddon><Search /></InputGroupAddon>`、`<InputGroupInput … />`，有内容时再放 `<InputGroupAddon align="inline-end">` 包住的 `<InputGroupButton size="icon-xs" aria-label="清空搜索">`。

### 4.6 下拉选择、空值哨兵、菜单与弹出层

```tsx
import { SELECT_EMPTY_VALUE, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue, toSelectValue } from '@/components/ui/select';

<Select value={toSelectValue(roleFilter)} onValueChange={(v) => setRoleFilter(fromSelectValue(v))}>
  <SelectTrigger size="sm" className="w-auto" aria-label="角色筛选"><SelectValue /></SelectTrigger>
  <SelectContent>
    <SelectItem value={SELECT_EMPTY_VALUE}>全部角色</SelectItem>
    <SelectItem value="admin">管理员</SelectItem>
  </SelectContent>
</Select>
```

**空值哨兵**：`SelectItem` 不能用空字符串作值（会直接报错），而业务里常用 `''` 表示“全部 / 不限 / 跟随默认”。约定用哨兵值 `SELECT_EMPTY_VALUE`（即 `'__empty__'`）代表这个空选项：业务状态里仍存 `''`，只在 `Select` 两侧用 `toSelectValue` / `fromSelectValue` 转换。

- 只是占位、不该被选回去的空项（“请选择接收成员...”）：不渲染哨兵项，`value` 直接传 `''`（不经过 `toSelectValue`），用 `<SelectValue placeholder="请选择接收成员..." />` 显示占位。
- 数字值：`value={String(n)}`、`onValueChange={(v) => setN(Number(v))}`。
- `SelectTrigger` 默认 `w-full`，行内筛选写 `className="w-auto"` 或固定宽度；`size`：`default`、`sm`。`id`、`aria-label` 写在 `SelectTrigger` 上，`FieldLabel htmlFor` 指向它的 `id`。
- 在 `<form>` 里要随表单提交时给 `Select` 传 `name`。分组与分隔用 `SelectGroup`、`SelectLabel`、`SelectSeparator`。

**可搜索下拉**：选模型用 `SearchableModelSelect`（`@/components/common/SearchableModelSelect`）。其他“可搜索、可分组”的下拉照它的结构写：`Popover` + `PopoverTrigger asChild`（包 `Button`）+ `PopoverContent`（`@/components/ui/popover`）里放 `Command`（`@/components/ui/command`）（要保留业务自己的过滤规则时传 `shouldFilter={false}`）+ `CommandInput` + `CommandList` + `CommandGroup` + `CommandItem`。`CommandItem` 的 `value` 必须唯一，选择用 `onSelect`。

**菜单**（更多操作、导出菜单、用户菜单）：

```tsx
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';

<DropdownMenu>
  <DropdownMenuTrigger asChild><Button type="button" variant="ghost" size="icon-sm" aria-label="更多操作"><MoreHorizontal /></Button></DropdownMenuTrigger>
  <DropdownMenuContent align="end">
    <DropdownMenuItem onSelect={rename}>重命名</DropdownMenuItem>
    <DropdownMenuItem variant="danger" onSelect={remove}>删除</DropdownMenuItem>
  </DropdownMenuContent>
</DropdownMenu>
```

菜单项用 `onSelect`（键盘 Enter 同样触发），不用 `onClick`。危险项 `variant="danger"`，分隔线 `DropdownMenuSeparator`；带选中态的项用 `DropdownMenuCheckboxItem`，或 `DropdownMenuRadioGroup` + `DropdownMenuRadioItem`。外部点击关闭、Esc 关闭、定位和层级都由组件处理。

**弹出面板**（筛选面板、说明面板等非菜单内容）：`Popover` + `PopoverTrigger asChild` + `PopoverContent`，默认宽 18rem、内边距 16px，改宽度写 `className="w-80"` 等；标题可用 `PopoverHeader`、`PopoverTitle`、`PopoverDescription`。浮层经门户挂到 `body`，不会被父级 `overflow: hidden` 裁切，空间不足时自动翻转。

### 4.7 页签与分段

切换后下面换成另一块内容（各有自己的面板）→ `Tabs`；只是改变同一块内容的筛选条件、视角或模式 → `ToggleGroup variant="segmented"`。两者外观相同。

```tsx
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';

<Tabs value={tab} onValueChange={(v) => setTab(v as TabKey)}>
  <TabsList aria-label="解读结果">
    <TabsTrigger value="overview">总览<TabsCount>{overviewCount}</TabsCount></TabsTrigger>
    <TabsTrigger value="risk">风险与澄清建议</TabsTrigger>
  </TabsList>
  <TabsContent value="overview">{/* … */}</TabsContent>
  <TabsContent value="risk">{/* … */}</TabsContent>
</Tabs>

<ToggleGroup type="single" variant="segmented" size="sm" rovingFocus={false} aria-label="项目状态筛选"
  value={statusFilter} onValueChange={(next) => { if (next) setStatusFilter(next as StatusFilter); }}>
  <ToggleGroupItem value="all">全部</ToggleGroupItem>
  <ToggleGroupItem value="in_progress">进行中</ToggleGroupItem>
</ToggleGroup>
```

- `TabsList` 的 `variant`：`segmented`（默认，灰色槽里的分段按钮）、`underline`（底部描线，用于页面级二级导航）；`size`：`default`（桌面 30px）、`sm`（桌面 26px），手机与触屏上都不低于 36px。
- `ToggleGroup` 的 `variant` 默认是 `default`（普通开关按钮组），分段外观**必须写 `variant="segmented"`**。`variant`、`size` 只写在 `ToggleGroup` 上，`ToggleGroupItem` 没有这两个属性。另有 `outline` 变体和 `lg` 尺寸；单个开关按钮用 `Toggle`（`@/components/ui/toggle`）。
- 单选 `ToggleGroup` 再次点击已选中项会回调空字符串。筛选类忽略空值；原处理函数在“点了当前项”时有副作用的（样板页的视角切换会在未加载时重新拉取），用 `next || current` 调用。
- 键盘：默认整组只有一个 Tab 停靠点、用方向键移动；分段按钮要“每项都能 Tab 到”时传 `rovingFocus={false}`。切换前会弹“未保存修改”确认的页签用 `activationMode="manual"`：方向键只移动焦点，回车 / 空格才切换。
- 一次用户操作只回调一次 `onValueChange`，带副作用的回调（`setSearchParams` 写历史、弹确认框）不用自己去重。URL `?tab=` 驱动的页签写 `value={tab}`，在 `onValueChange` 里调 `setSearchParams`。只有页签条、没有 `TabsContent` 的用法也可以，但每个 `TabsTrigger` 的 `value` 必须唯一。
- 放不下时自动横向滚动（6.5 规则 A），不要加 `flex-wrap`。分段项外面包 `Tooltip` 时给它 `wrapperClassName="shrink-0"`，否则项会被压缩。

### 4.8 弹窗

```tsx
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';

<Dialog open={open} onOpenChange={(next) => { if (!next) close(); }}>
  <DialogContent size="sm" dismissible={!saving}>
    <DialogHeader><DialogTitle>转移负责人</DialogTitle><DialogDescription>选择接收成员</DialogDescription></DialogHeader>
    <DialogBody>{/* 表单 */}</DialogBody>
    <DialogFooter>
      <Button type="button" variant="secondary" disabled={saving} onClick={close}>取消</Button>
      <Button type="button" variant="primary" disabled={saving} onClick={submit}>确认转移</Button>
    </DialogFooter>
  </DialogContent>
</Dialog>
```

- `size`：`sm` 400px · `default` 540px · `lg` 720px · `xl` 960px（桌面端，均不超过 94vw）；其他宽度用 `md:w-*` 覆盖，如 `className="md:w-[min(640px,94vw)]"`。手机端宽度为屏宽减 24px，高度不超过可视区。只有 `DialogBody` 滚动，页头页脚固定。
- **必须有 `DialogTitle`**，它是弹窗的可访问名称；没有可见标题时写 `<DialogTitle className="sr-only">…</DialogTitle>`。漏写时当前的 Radix 版本**不会**给出任何警告，只能靠自查和审查。没有副标题就不放 `DialogDescription`。
- 打开由业务状态控制。`onOpenChange(false)` 在点遮罩、按 Esc、点右上角关闭时触发，关闭逻辑放在这里；不要在 `onOpenChange(true)` 里做事。
- 提交中、任务进行中禁止关闭：`dismissible={!saving}`，右上角关闭按钮同时禁用；页脚“取消”自己写 `disabled={saving}`。右上角关闭按钮读屏文字默认“关闭弹窗”，用 `closeLabel` 改，`showCloseButton={false}` 隐藏。
- 已内置：嵌套弹窗时 Esc 只关最上层；弹窗打开期间通知仍可点击，点通知不会关闭弹窗；关闭后焦点回到打开前的元素（8.2）。
- **有未保存内容时的关闭**：表单类弹窗或抽屉里已有改动时，Esc、点遮罩、右上角关闭、“取消”都先确认、确认后才关；没有改动时直接关。参照 `components/admin/UsageTab.tsx` 的单价配置抽屉：

```tsx
const requestClose = async () => {
  if (saving) return;
  if (dirty && !(await confirmDialog({ title: '放弃未保存的修改？', description: '有尚未保存的修改，关闭后这些修改将丢失。', confirmText: '放弃修改', tone: 'danger' }))) return;
  setOpen(false);
};
// <Dialog open={open} onOpenChange={(next) => { if (!next) void requestClose(); }}>
```

### 4.9 抽屉

```tsx
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetHeaderActions, SheetNotice, SheetTitle } from '@/components/ui/sheet';

<Sheet open={Boolean(detailId)} onOpenChange={(next) => { if (!next) close(); }}>
  <SheetContent side="right" size="default">
    <SheetHeader>
      <SheetTitle>{detail?.name || '项目详情'}</SheetTitle>
      <SheetDescription>{subtitle}</SheetDescription>
      <SheetHeaderActions><Button type="button" variant="secondary" size="sm" onClick={refresh}>刷新</Button></SheetHeaderActions>
    </SheetHeader>
    <SheetBody>{/* 正文 */}</SheetBody>
    {feedback && <SheetNotice><Alert variant="success" role="status"><AlertDescription>{feedback}</AlertDescription></Alert></SheetNotice>}
    <SheetFooter>{/* 底栏按钮 */}</SheetFooter>
  </SheetContent>
</Sheet>
```

- `side`：`right`（默认，详情抽屉）、`left`（导航）、`bottom`（手机端底部面板，如 `PageHelpGuide`）、`top`。
- `size` 只对 `right` 生效：`sm` 400px · `default` 640px · `lg` 800px · `xl` 960px（均不超过 94vw），手机端占满全宽；`left` 固定 `min(20rem, 85vw)`。抽屉宽度写在不带前缀的类上，调用方写 `w-67`、`w-[min(720px,94vw)]` 这样的普通类即可覆盖，不要写 `md:w-*`。
- 只有 `SheetBody` 滚动；`SheetNotice` 固定在底栏上方，保证抽屉里的操作结果一定看得到；`SheetFooter` 和底部面板自动留出底部安全区。
- `dismissible`、`showCloseButton`、`closeLabel`（默认“关闭抽屉”）、未保存确认、焦点还原、嵌套 Esc 都与 `Dialog` 相同。

### 4.10 确认框

需要用户确认再继续时调用 `confirmDialog()`，它返回 `Promise<boolean>`：

```tsx
import { confirmDialog } from '@/components/common/ConfirmDialog';

const handleSelectTab = async (next: SettingsTab) => {
  if (dirty && !(await confirmDialog('当前页面有尚未保存的修改，切换页签将丢失未保存内容，确定继续吗？'))) return;
  setActiveTab(next);
};
```

- 参数是字符串（正文）或对象 `{ description, title?, confirmText?, cancelText?, tone? }`；默认标题“请确认”、按钮“确定” / “取消”。删除、丢弃修改等不可逆操作传 `tone: 'danger'`（确认按钮实心红）。
- 默认焦点在“取消”；Esc 或“取消”得到 `false`；点遮罩不关闭。多个确认同时发起时逐个弹出，前一个完全关闭后才弹下一个。
- 回车 / 空格按下时打开的确认框（页签、下拉选项在 `keydown` 里触发）不会被同一次按键关掉，组件已处理。
- `await` 期间数据可能已刷新：确认后如果依赖最新状态，从 ref 或 store 重新读取，不要用 `await` 之前取到的变量做判断。
- 宿主 `<ConfirmDialogHost />` 已挂在 `App.tsx`（没有宿主时 `confirmDialog` 直接 reject）。行内的两步确认（样板页项目行的“确认删除 / 取消”）是有意的设计，保持行内即可。

### 4.11 表格与分页

```tsx
import { Table, TableBody, TableCell, TableEmpty, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import PaginationBar from '@/components/common/PaginationBar';

<Table>
  <TableHeader>
    <TableRow><TableHead>成员</TableHead><TableHead className="text-right" stickyEnd>操作</TableHead></TableRow>
  </TableHeader>
  <TableBody>
    {rows.length === 0 && <TableEmpty colSpan={2}>暂无成员</TableEmpty>}
    {rows.map((r) => (
      <TableRow key={r.id} data-state={r.id === selectedId ? 'selected' : undefined}>
        <TableCell className="font-medium text-foreground">{r.name}</TableCell>
        <TableCell className="text-right" stickyEnd>{/* 行内按钮 */}</TableCell>
      </TableRow>
    ))}
  </TableBody>
</Table>
<PaginationBar page={page} totalPages={totalPages} onPageChange={setPage} disabled={loading} summary={`共 ${total} 条`} />
```

- 外层容器自带描边、圆角和横向滚动；斑马纹、悬停、选中态（`data-state="selected"`）、表头样式都已内置。在卡片里铺满、不要外框时传 `bordered={false}`；给容器加类名用 `containerClassName`。
- 表头不换行；单元格默认会换行，不想换行加 `whitespace-nowrap`。按状态给整行着色用 `<TableRow tone="danger">`（取 `Tone`）。另有 `TableFooter`、`TableCaption`。
- 空表、加载中的整行占位用 `TableEmpty`（`colSpan` 必填），手机端横向滚动时内容仍在可视区内。
- 手机端怎么排见 6.5 规则 D：横向滚动时操作列用 `stickyEnd` 固定在右侧（`TableHead` 和 `TableCell` 都要传）；要竖排成卡片时给 `Table` 传 `stackOnMobile`。
- `PaginationBar`：`page`、`totalPages`、`onPageChange`、`disabled?`、`summary?`、`className?`、`aria-label?`（默认“分页”，同页有多个分页条时传有区分度的名称）；`pageSize`、`pageSizeOptions`、`onPageSizeChange` 三个都传才显示“每页条数”选择。

### 4.12 列表行

“图标 + 标题 / 说明 + 右侧操作”的行用 `Item`。下面是样板页项目列表的精简版（完整版另有左侧 `IconTile`、“当前项目”徽章和删除按钮的 `Tooltip`）：

```tsx
import { Item, ItemActions, ItemButton, ItemContent, ItemDescription, ItemGroup, ItemTitle } from '@/components/ui/item';

<ItemGroup>
  <Item variant="outline" data-active={isActive || undefined} className="justify-between">
    <ItemContent>
      <ItemTitle>
        <ItemButton aria-current={isActive ? 'true' : undefined} onClick={() => select(project.id)} title={project.name} className="break-words md:truncate">{project.name}</ItemButton>
      </ItemTitle>
      <ItemDescription>更新于 {updatedAt}</ItemDescription>
    </ItemContent>
    <ItemActions className="shrink-0 max-md:basis-full max-md:justify-between max-md:border-t max-md:border-muted max-md:pt-2">
      <Badge variant={st.tone}><BadgeDot color={st.dotColor} />{st.label}</Badge>
      <div className="ml-auto flex shrink-0 flex-nowrap items-center gap-2">
        <Button type="button" variant="secondary" size="sm" onClick={enter}><span>进入</span><ArrowRight /></Button>
        <Button type="button" variant="ghost" size="icon-sm" aria-label={`删除项目 ${project.name}`} onClick={askDelete}><Trash2 /></Button>
      </div>
    </ItemActions>
  </Item>
</ItemGroup>
```

- `ItemGroup` 是 `role="list"`，里面的 `Item` 自动是 `listitem`。`Item` 的 `variant`：`default`、`outline`、`muted`；`size`：`default`、`sm`；`data-active` 标记当前选中行。另有 `ItemMedia`（`variant`：`default`、`icon`、`image`）、`ItemHeader`、`ItemFooter`、`ItemSeparator`。
- **整行可点**由行内的 `ItemButton` 承担（一般包住名称，它的文字就是可访问名称）：它用伪元素把点击区域撑满整行，行内其他按钮、链接、悬浮提示自动叠在它上面、各自响应，不需要 `stopPropagation`。不要给 `Item` 写 `role="button"`、`tabIndex`、`onKeyDown`。行内自写的非按钮交互区加 `relative` 才能叠上去。没有整行点击的行不放 `ItemButton`。键盘 Tab 先到 `ItemButton`，再依次到行内按钮；`ItemButton` 获得键盘焦点时整行显示焦点环。
- 操作区按 6.5 规则 C 分组：状态徽标是一个单元，所有按钮包进一个 `flex shrink-0 flex-nowrap` 的按钮组是另一个单元，外层允许换行。宽度不够时按钮组整体换行，不会拆出单个图标按钮。

### 4.13 空状态、加载中、加载失败

```tsx
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';

<Empty size="lg">
  <EmptyHeader>
    <EmptyMedia variant="icon" tone="danger"><AlertCircle /></EmptyMedia>
    <EmptyTitle>项目列表加载失败</EmptyTitle>
    <EmptyDescription className="max-w-115">{error}</EmptyDescription>
  </EmptyHeader>
  <EmptyContent><Button type="button" variant="primary" onClick={reload}><RefreshCw /><span>重新加载</span></Button></EmptyContent>
</Empty>
```

- `Empty` 上下内边距 36px，`size="lg"` 为 44px；需要虚线框加 `border border-dashed`。`EmptyMedia variant="icon"` 是 44px 的彩色图标块，`tone` 取 `Tone`。
- 加载中同样放在 `Empty` 里：`<Empty size="lg" className="gap-2.5">` 包 `<Spinner aria-hidden="true" className="size-6 text-primary" />` 和一行 `text-sm text-muted-foreground` 的“加载项目列表中...”。
- `Spinner`（`@/components/ui/spinner`）默认 16px，颜色继承文字色。单独出现时读屏播报“加载中”；旁边已有“加载中...”文字时传 `aria-hidden="true"`，避免重复播报。

### 4.14 通知

`import { toast } from 'sonner';` 后调用 `toast.success('已保存')`、`toast.error('导出失败，请稍后重试')`、`toast.warning(message, { duration: 8000 })`、`toast.info(message)`。

- `Toaster` 已挂在 `App.tsx`：顶栏下方居中、可手动关闭、默认显示 4.5 秒，颜色取自状态令牌。页面不用维护通知的状态、定时器和渲染。
- 同一类消息会反复出现时传 `id`，让新消息替换旧消息：`toast.success(message, { id: 'news-action' })`。
- 和某块内容相关的结果仍用内联 `Alert`（4.4），不要改成通知。

### 4.15 悬浮提示、名词解释与 `title`

```tsx
import Tooltip, { InfoTip } from '@/components/common/Tooltip';

<Tooltip content="删除项目">
  <Button type="button" variant="ghost" size="icon-sm" aria-label={`删除项目 ${name}`} onClick={askDelete}><Trash2 /></Button>
</Tooltip>

{/* 禁用原因：disabled 为 true 时 content 可以为空；外层结构不变，解锁时按钮不会重新挂载 */}
<Tooltip display="block" disabled={!isLocked} content={isLocked ? lockedReason : ''}>
  <Button type="button" variant="ghost" disabled={isLocked} onClick={go}>{label}</Button>
</Tooltip>

<InfoTip title="评分细则" content="招标文件中用于给投标人打分的具体标准。" />
```

- 页面用 `components/common/Tooltip`，不直接用 `components/ui/tooltip`（那是原语，不处理禁用按钮和触屏）。
- `Tooltip` 的属性：`content`、`title?`（加粗小标题）、`placement?`（`top` 默认，另有 `bottom`、`left`、`right`）、`display?`（`inline-flex` 默认，另有 `block`、`inline`）、`wrapperClassName?`、`wrapperStyle?`（只放运行时值）、`disabled?`。
- 行为：桌面端悬停约 400ms 弹出，已有提示打开时移到相邻元素立即切换；键盘 Tab 聚焦时弹出，鼠标操作后焦点被还回按钮时不弹出。触屏上点按禁用控件、徽章、文字时弹出、再点收起；点在可用按钮上只执行按钮操作——所以可用按钮的关键说明不能只放在 `Tooltip` 里，要另给 `InfoTip` 或可见文字。
- 包住的是单个禁用元素时，提示文字会另外输出一份视觉隐藏文本，用 `aria-describedby` 关联给读屏。临时不让提示弹出用 `disabled`；要彻底去掉外层包装时 `content` 为空且不传 `disabled`。
- 可以直接包弹出层的触发按钮：`<Tooltip content="…"><PopoverTrigger asChild><Button … /></PopoverTrigger></Tooltip>`，`DropdownMenuTrigger`、`DialogTrigger` 同理。
- `InfoTip`（`content`、`title?`、`placement?`）是专业名词、表单标签旁的小问号：桌面端悬停 150ms 弹出，触屏点按弹出。放在标签外面（4.5）。弹出延迟由组件统一设置（默认值在 `components/ui/tooltip.tsx` 的 `TooltipProvider`），页面不要自己传 `delayDuration`。
- 原生 `title` 属性只用于被截断文字的完整值（如 `truncate` 的项目名上写 `title={project.name}`）。说明性提示一律用 `Tooltip`。

### 4.16 进度条与图标底块

- `Progress`（`@/components/ui/progress`）：`<Progress aria-label="导出进度" value={pct > 0 ? pct : null} tone={task.tone} size="xs" />`。`value` 取 0–100，进度未知传 `null`（视觉上保留一小段，宽度由 `indeterminateWidth` 控制，默认 12%）；`tone` 取 `AccentTone`，决定填充色和同色浅轨道；`size`：`xs` 4px · `sm` 6px · `default` 8px。同一区域并排多条不同颜色的进度条时传 `track="muted"`，轨道统一成灰色。必须有 `aria-label` 或 `aria-labelledby`；只作装饰、旁边文字已写出进度时用 `aria-hidden="true"`（样板页的任务进度按钮）。
- `IconTile`（`@/components/common/IconTile`，默认导出）：`<IconTile tone="success" size="sm"><Newspaper /></IconTile>`，浅色方块 + 图标。`tone` 取 `AccentTone`（默认 `neutral`）；`solid` 为实色底白图标（选中项、当前项）；`size`：`xs` 22px · `sm` 28px · `default` 32px · `lg` 36px · `xl` 44px。默认对读屏隐藏，传了 `aria-label` 才可见。

### 4.17 折叠区

展开 / 收起一律用 `Collapsible`（`@/components/ui/collapsible`），不用原生 `<details>`，也不手写 `aria-expanded`。结构是 `<Collapsible open={expanded} onOpenChange={setExpanded}>` 里放 `<CollapsibleTrigger asChild>`（包一个 `Button`）和 `<CollapsibleContent>`。箭头旋转写在触发按钮上：向下的箭头用 `[&[data-state=open]>svg]:rotate-180`，向右的箭头转向下方用 `rotate-90`。标题很长的触发按钮按 4.2 的多行写法，再加 `justify-start`。

## 5. 布局写法与内联样式

### 5.1 常用布局

| 场景 | 写法 |
|---|---|
| 工具条（两端对齐） | `flex flex-wrap items-center justify-between gap-3` |
| 筛选条 | `flex flex-wrap items-center gap-2` |
| 两列响应式网格 | `grid grid-cols-1 gap-3 md:grid-cols-2` |
| 三列响应式网格 | `grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3` |
| 左侧定宽、右侧自适应 | `grid grid-cols-1 items-start gap-3.5 md:grid-cols-[280px_minmax(0,1fr)] md:gap-5` |
| 指标卡网格 | 4 列 `grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4`；3 列用 `sm:grid-cols-3`；5 列用 `sm:grid-cols-2 lg:grid-cols-5` |
| 不换行、可横向滚动的一行 | `flex flex-nowrap overflow-x-auto no-scrollbar [&>*]:shrink-0`，再加渐隐提示（6.5 规则 A） |
| 可收缩的弹性子项 | `min-w-0 flex-1`；按基准宽度参与换行用 `flex-[1_1_260px]` |
| 单行省略 / 长词换行 / 数字等宽 | `truncate` / `break-words` / `tabular-nums` |
| 限高滚动区域 | `max-h-[70vh] overflow-y-auto` |

### 5.2 什么时候可以写 `style`

`style={{ … }}` 只用于**运行时才算得出来**的值：按数据算出的尺寸、百分比、位置（`` style={{ height: `${height}px` }} ``、按层级缩进的 `paddingLeft`）；来自数据、无法枚举的颜色（2.5）；给 CSS 自定义属性传值（`style={{ '--x': value }}`）。其余固定的颜色、间距、字号、布局一律写成工具类。尺寸类可以用任意值（`w-[min(420px,calc(100vw-1.5rem))]`），颜色和字号不可以。

## 6. 响应式与手机端

### 6.1 断点与写法

- 断点用 Tailwind 默认值：`sm` 640px、`md` 768px、`lg` 1024px。`md` 是手机与桌面的分界，和 `useResponsive()` 的 `isMobile`（宽度小于 768px）一致；`lg` 是 `isCompact`（小于 1024px）的分界。
- **移动优先**：不带前缀的类写手机，`md:` 写桌面；只在手机上生效的写 `max-md:`。
- 纯样式差异一律用响应式类，不用 `isMobile ? … : …`：

| 需求 | 写法 |
|---|---|
| 手机 / 桌面内边距不同 | `px-4 py-3.5 md:px-5 md:py-5` |
| 只在桌面显示 | `max-md:hidden` |
| 手机端占满整行 / 平分剩余空间 | `max-md:w-full` / `max-md:flex-1` |
| 手机端换到下一行并加分隔线 | `max-md:basis-full max-md:border-t max-md:pt-2` |
| 桌面单行省略、手机折行 | `break-words md:truncate` |

- **只有渲染结构不同时才用 hook**：表格在手机端换成卡片列表、内嵌面板换成 `Sheet`、桌面弹出层换成底部抽屉（`PageHelpGuide`）。`useResponsive()` 返回 `{ isMobile, isTablet, isCompact, isDesktop }`，只在跨过断点时触发重渲染；个别布局需要别的宽度阈值时用 `useViewportBelow(px)`（如 `useViewportBelow(900)`）。
- `useCanHover()` 回答“主输入设备能否悬停”（鼠标、触控板为 `true`，触屏为 `false`，与宽度无关），用来决定只靠悬停出现的信息要不要改成点按。
- 对容器宽度敏感的组件（`Alert` 的操作区、`Field orientation="responsive"`）用容器查询，已内置。

### 6.2 手机端硬指标

基础组件已经保证这些，页面不要破坏：

- 可点击控件高度不低于 36px（`size="sm"` 的按钮、输入框、下拉在手机上自动放大到 36px）。
- 输入框、多行输入、下拉触发器在手机上字号 16px（防止 iOS 聚焦时放大页面），同一表单里字号一致。**不要用 `className` 改输入类控件的字号。**
- 弹窗、抽屉不超过视口，只有正文滚动；底栏留出底部安全区。
- 页面根节点裁掉了横向溢出，任何元素都撑不出整页横向滚动条；但被裁掉的内容用户也看不到，宽内容要按 6.5 处理。

### 6.3 尺寸覆盖约定

所有基础组件一致：**不带前缀的尺寸类是桌面尺寸**，调用方写普通类（`h-6`、`h-auto`、`size-6`、`w-[268px]`、`px-1.5`）就能直接覆盖；手机与触屏上的 36px 下限写在组件自己的 `max-md:min-h-9 pointer-coarse:min-h-9` 上，调用方盖不掉。

- 改桌面尺寸直接写不带前缀的类，不要写 `md:h-6`、`md:px-2`、`md:h-auto` 这类绕行写法；确实要单独改手机端时写 `max-md:` 前缀。
- `Button size="sm"` 在手机端默认内边距 12px；调用方写了不带前缀的 `p-` / `px-` / `pl-` / `pr-` 时，两端都按调用方的值。
- 遵守这一约定的有 `Button`、`Input`、`SelectTrigger`、`InputGroup`（含 `InputGroupButton`）、`Toggle`、分段页签和分段项、`Switch`、`Sheet` 的宽度。`Dialog` 例外：宽度档写在 `md:w-*` 上，覆盖时也写 `md:w-*`。
- 带 `data-[…]:` 前缀的内置类，覆盖时要带同样的前缀。例如 `Card size="sm"` 的间距写在 `data-[size=sm]:gap-3` 上，`gap-0` 盖不掉，要写 `data-[size=sm]:gap-0`。

### 6.4 触屏

触屏保障按“手机宽度**或**触屏指针”生效，平板等主指针是触屏的设备在宽屏下也按触屏处理。页面自写这类元素时照组件的写法：点击高度下限写 `max-md:min-h-9 pointer-coarse:min-h-9`；小图标、可点击徽章、行内链接的透明点击外扩是元素加 `relative`，再写 `after:absolute after:-inset-2 md:pointer-fine:after:hidden`（只有“宽屏且用鼠标”时才去掉外扩）。只靠悬停才看得到的信息，在触屏上必须另有入口（`Tooltip` 或 `InfoTip`，见 4.15）。

### 6.5 手机端“一行放不下”的四条规则

**规则 A：横向滚动要让人看得出来。** 页签条和分段选择条（`TabsList`、分段 `ToggleGroup`）放不下时自动横向滚动：被裁切的一侧显示渐隐遮罩，滚到头时该侧遮罩消失，选中项变化时自动滚进可视区。页面自写的横向滚动行照同样的方式做：

```tsx
import { useScrollFade } from '@/hooks/useScrollFade';

const scrollRef = useScrollFade<HTMLDivElement>();
<div ref={scrollRef} data-scroll-fade="" className="flex flex-nowrap overflow-x-auto no-scrollbar scroll-fade-x [&>*]:shrink-0">{/* … */}</div>
```

**规则 B：不常见或破坏性的操作不要收成裸图标。** 手机端把带文字的按钮收成纯图标，只允许含义公认的几种：关闭、删除（垃圾桶）、刷新、搜索、更多。其余操作（上传、折叠、进入、详情、强制下线……）保留文字；放不下就按规则 C 以组为单位换行，或收进带文字的“更多”菜单。不要用 `max-md:sr-only` 把按钮文字藏掉。

**规则 C：以组为单位换行，不留孤儿。** 把一行里的控件按含义分组，每组 `flex flex-nowrap`，外层 `flex flex-wrap`；放不下时整组换到下一行，不会剩一个按钮或徽章单独成行。

- 同类的一排等宽按钮（快捷值、表单操作）在手机端排成两列网格：`max-md:grid max-md:grid-cols-2 max-md:[&>*]:w-full`，个数为奇数时再加 `max-md:[&>*:last-child:nth-child(odd)]:col-span-2`。
- “标题 + 右侧按钮”的标题行：标题块 `min-w-0 flex-1`（说明文字在窄屏上折行），按钮 `shrink-0` 留在右侧。
- `size="sm"` 的按钮在手机上是 36px 高、比桌面宽，“徽章 + 两三个按钮 + 图标按钮”这样的一行最容易把最后一个挤下去。改完在 390px 和 360px 宽度下把每种状态都看一遍。

**规则 D：宽表格三选一，按内容定。** 列少且每列都短 → 保持横向滚动，操作列传 `stickyEnd` 固定在右侧。每行是一条“记录”或有很长的正文列，且只需把同一张表竖排 → 给 `Table` 传 `stackOnMobile`，每行变成一张卡片，每个单元格占一行，上方小字自动标出所在列的表头。卡片内容和表格差别较大（要换排版、合并字段）→ 用 `useResponsive().isMobile` 分支渲染 `ItemGroup`（参考 `components/admin/MembersAndLogsTab.tsx`）。不允许让正文列的大部分落在屏幕外。

## 7. 动画与减弱动态效果

- 弹窗、抽屉、下拉、悬浮提示的进出场动画由组件内置（`tw-animate-css`）。`PageContainer` 自带进入动画（淡入并上浮 6px）。
- 局部的进入动画用 `tw-animate-css` 的类，如 `animate-in fade-in-0 slide-in-from-left-2 duration-200`（`StepHeader` 用的就是这一组）。`slide-in-from-*` 只接受整数刻度、百分比或任意值，`slide-in-from-bottom-1.5` 这类小数刻度不会生成样式，要写成 `slide-in-from-bottom-[6px]`。
- 加载转圈用 `Spinner`；“刷新”类按钮在刷新中可以给自己的 `RefreshCw` 图标加 `animate-spin`；骨架闪烁用 `animate-pulse`。过渡写 `transition-colors` 或 `transition-[…]`，组件已带过渡的不用再加。
- 系统开启“减弱动态效果”（`prefers-reduced-motion: reduce`）时，`globals.css` 的全局规则把 `tw-animate-css` 的进出场动画压到瞬时完成；`animate-spin`、`animate-pulse` 是状态信息，照常播放。
- 页面自写的装饰性循环动画必须加 `motion-reduce:animate-none`，例如登录页背景的 `animate-login-float-1`、`animate-login-float-2`。

## 8. 可访问性约定

### 8.1 键盘焦点

焦点指示只在键盘操作（`:focus-visible`）时出现：2px 主色实线（白底对比度 5.2:1，浅灰底 4.7:1 以上），基础组件都已内置。自写的可聚焦元素用 `lib/utils.ts` 的常量，如 `` className={cn('rounded-lg border border-dashed', focusRing)} ``：`focusRing`（一般控件，画在外侧，留 1px 间隙）、`focusRingInset`（放在会裁切外沿的横向滚动容器里的项，画在内侧；`Button` 上只需再加 `focus-visible:-outline-offset-2`）、`focusField`（输入类控件，描边变主色并向外加 1px）。不要写 `ring-ring/20`、`ring-[3px]` 这类淡色光环（对比度只有 1.3–1.8:1）；选中态（如选中的卡片）不要用和焦点相同的样式。

### 8.2 焦点还原

`Dialog`、`Sheet` 和确认框受控打开时，关闭后焦点自动回到打开前的元素，嵌套时逐层还原。打开前焦点已掉到 `body`（按钮点击后先被禁用、数据回来弹窗才打开）时，取最近一次获得焦点的元素；从菜单项打开的弹窗，焦点回到菜单的触发按钮。页面不要在 `onOpenAutoFocus` / `onCloseAutoFocus` 里自己记录和还原焦点；确实要把焦点交给别处（如新出现的输入框）时，在 `onCloseAutoFocus` 里 `event.preventDefault()` 后自己 `focus()`。

### 8.3 名称、描述与状态

- 弹窗、抽屉必须有 `DialogTitle` / `SheetTitle`（可以是 `sr-only`）。
- 纯图标按钮必须有 `aria-label`；同一页面有多个同类按钮时带上对象名，如 `` aria-label={`删除项目 ${name}`} ``。
- 表单控件必须有关联标签（`FieldLabel htmlFor` 对应 `id`）或 `aria-label`。`Select` 的 `id` / `aria-label` 写在 `SelectTrigger` 上；`Slider` 的 `aria-label` 由组件转给拖动圆点；`Progress` 要有 `aria-label` 或 `aria-labelledby`。
- 页签条、分段组写 `aria-label` 说明这一组的用途，如 `<TabsList aria-label="解读结果">`。
- 禁用控件保持原生 `disabled`，不进 Tab 序列；禁用原因用 `Tooltip` 提供，读屏也能读到（4.15）。
- 动态出现的错误提示加 `role="alert"`，成功或进度结果加 `role="status"`；`Spinner` 旁边已有文字时加 `aria-hidden="true"`。
- 列表用 `ItemGroup` / `Item`（自带列表语义）；区块用 `<Card asChild><section aria-label="…">`。
- 自写的回车、Esc 快捷键先判断 `if (e.nativeEvent.isComposing) return;`，避免中文输入法选词时的回车被当成提交（`Command` 内部已处理）。

### 8.4 对比度

文字档位见 2.1、2.2。`Checkbox`、`RadioGroupItem`、`Switch` 未选中时的描边是 `border-muted-foreground/85`，在白底、浅灰底和各色提示条底上对比度都不低于 3:1。在彩色提示条里给复选框换色时，未选中的描边用实色（如 `border-destructive`、`border-warning-strong`），不要用 `*-border` 这类浅色描边。

## 9. 禁止事项清单

下面的写法在渲染层一律不允许。只有 `components/ui` 在实现组件本身时例外（例如组件内部渲染原生 `<button>`、自己写 `fixed` 定位）。

1. **原生控件**：不写原生 `<button>`、`<input>`、`<select>`、`<textarea>`、`<table>`，分别用 `Button`（或 `BadgeButton`、`ItemButton`）、`Input` / `Checkbox` / `RadioGroup` / `Switch` / `Slider`、`Select`、`Textarea`、`Table`。唯一例外是隐藏的文件选择器 `<input type="file" className="hidden">`。
2. **写死的颜色**：不写十六进制色值、`rgb()` / `rgba()` / `hsl()`、`var(--color-*)`。颜色只用令牌工具类，运行时颜色引用令牌名（`var(--primary)`）。
3. **Tailwind 默认调色板**：不用 `bg-white`、`text-white`、`text-black`、`bg-blue-50`、`text-slate-500`、`border-gray-200` 等（不会生成样式）。白字用 `text-primary-foreground`，白底用 `bg-card`。
4. **任意值颜色与字号**：不写 `text-[#333]`、`bg-[rgba(0,0,0,.05)]`、`text-[13px]`、`text-[12.5px]`。尺寸类的任意值（`w-[…]`、`max-h-[…]`）可以。
5. **数字层级**：不写 `z-10`、`z-50`、`z-[999]` 或 `style={{ zIndex: … }}`，用 3.5 的命名层级。
6. **手写浮层**：不用 `fixed` 定位手写弹窗、下拉、菜单、提示、通知，分别用 `Dialog` / `Sheet`、`Select` / `Popover`、`DropdownMenu`、`Tooltip`、`toast`。常驻的悬浮挂件（AI 助手、全局错误条）可以 `fixed` 定位，层级用 `z-floating`。
7. **浏览器原生对话框**：不用 `window.confirm`、`window.alert`，用 `confirmDialog()`、`Alert` 或 `toast`。
8. **拼接类名**：不写 `` `bg-${tone}` ``、`` `text-${color}-strong` `` 这类模板字符串类名，用 `lib/tone.ts` 的表或完整字面量的类名表；也不在色值后拼接透明度（`${color}55`）。
9. **用 `isMobile` 切换样式**：纯样式差异用响应式类（6.1）。
10. **lucide 图标的 `size` / `color` 属性**：用 `size-*` 和文字色类。
11. **新的全局样式**：不在页面里加全局 CSS 类或 `.bm-*` 类，也不写 `-webkit-app-region`。现存的全局类只有 `globals.css` 里的 `bm-app-shell`（应用外壳占满可视高度）和 `bm-titlebar-drag` / `bm-titlebar-no-drag`（Electron 无边框窗口的拖拽区）。
12. **绕过封装**：页面不直接从 `radix-ui`、`cmdk` 导入，用 `components/ui` 的组件。
13. **`dark:` 变体**：不会生效，不写。
14. **说明性的原生 `title`**：`title` 只用于截断文字的完整值，说明性提示用 `Tooltip`。

**豁免只有两种**：第三方品牌色（如飞书、各 AI 平台的品牌标识色，不随界面主题变化）；模拟真实文档外观的预览内容（需要还原文档本身的颜色或排版时）。豁免的写法必须在同一行行尾标注 `// ui-gate-allow: 理由`，并把这些值集中定义在文件顶部的常量里，不要散落在 JSX 中。参照 `pages/LoginPage.tsx` 的 `FEISHU_LOGO_COLORS` 和 `pages/SettingsPage.tsx` 的 `PROVIDER_BRAND_COLORS`：

```tsx
/** 飞书品牌色：第三方品牌标识，不随界面主题变化 */
const FEISHU_LOGO_COLORS = {
  teal: '#00D6B9', // ui-gate-allow: 飞书品牌图标色
  blue: '#3370FF', // ui-gate-allow: 飞书品牌图标色
};
```

这个注释是写给读代码的人看的标记：说明这里违反上面的清单是有意为之，以及为什么。仓库里没有工具读取它，审查时靠人工核对。

## 10. 容易踩的坑

1. **`Button` 漏写 `type`**：在 `<form>` 里会变成提交按钮。
2. **调色板类静默失效**：`bg-white`、`text-slate-500` 不报错也不生效；`text-muted` 是浅灰底色，当文字几乎看不见。
3. **字号刻度小一档**：`text-base` 是 14px，16px 是 `text-lg`。
4. **漏写 `DialogTitle` / `SheetTitle` 没有任何警告**：每个弹窗、抽屉都要自查。
5. **`SelectItem` 用了空字符串**：运行时直接报错，用 `SELECT_EMPTY_VALUE`（4.6）。
6. **受控组件的回调不是事件**：`onValueChange(value)`、`onCheckedChange(boolean | 'indeterminate')`、`onOpenChange(open)`，`Slider` 的值是数组，没有 `e.target.value`。
7. **`ToggleGroup` 默认不是分段外观**：要写 `variant="segmented"`；单选组再次点击已选中项会回调空字符串（4.7）。
8. **样式覆盖不生效**：`Button` 等的悬停写在 `hover:not-disabled:` 上，覆盖时用同样的前缀；带 `data-[…]:` 前缀的内置类同理（6.3）。
9. **禁用按钮上的提示不弹出**：禁用按钮不接收指针事件，必须用 `components/common/Tooltip` 包住，不要直接用 `components/ui/tooltip` 的 `TooltipTrigger asChild` 包禁用按钮。
10. **横向滚动条里的项被压缩**：分段项、页签外面包了 `Tooltip` 时给 `wrapperClassName="shrink-0"`。
11. **不生效或被盖掉的写法**：`var(--color-primary)` 取不到值（写 `var(--primary)`）；`slide-in-from-bottom-1.5` 这类小数刻度不生成样式（写 `slide-in-from-bottom-[6px]`）；在 `Card` 上写 `p-5` 会盖掉它自带的上下内边距。
12. **`await confirmDialog()` 之后用了旧状态**：确认框打开期间数据可能已刷新，确认后从 ref 或 store 重新读取。
13. **为防裁切做绕行写法**：基础组件的浮层都经门户挂到 `body`，不会被父级 `overflow: hidden` 裁掉，不需要绕行（比如用内阴影画色条）。
14. **Electron 标题栏点不动**：`.bm-titlebar-drag` 里的 `button`、`a`、`input`、`select`、`textarea` 以及 `role` 为 `button` / `tab` / `combobox` / `switch` / `checkbox` / `radio` 的元素自动不参与拖拽，其他要点击的元素放进拖拽区时加 `bm-titlebar-no-drag`。所有门户浮层自身不参与拖拽，任一模态层打开时整个标题栏取消拖拽。这个属性在浏览器里无效，改动标题栏后要在 Electron 里实际点一遍。
15. **手机端按钮组挤出一个按钮单独成行**：按 6.5 规则 C 分组，在 390px 和 360px 下实际看过。

## 11. 测试里的静态契约

`packages/desktop/tests/` 里有一部分断言不运行界面，而是直接读源码文件、检查里面有没有某个字符串（类名组合、函数调用、界面文案）。下面列出与界面写法关系最大的部分，完整内容以测试文件为准：

- `responsive_and_sidebar.test.ts`
  - `renderer/index.html` 含 `viewport-fit=cover`；`styles/globals.css` 含 `.bm-app-shell`、`100dvh` 和 `@utility no-scrollbar`。
  - 响应式网格（同一个字符串字面量里含全部所列类即可）：`pages/CheckPage.tsx` 的 `grid grid-cols-1 md:grid-cols-2`，`pages/FormatPage.tsx` 的 `grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3`，`pages/SettingsPage.tsx` 的 `grid grid-cols-1 items-start md:grid-cols-[280px_minmax(0,1fr)]`。
  - `components/ui/tabs.tsx` 的两种 `TabsList` 都带 `max-w-full overflow-x-auto overflow-y-hidden no-scrollbar`，页签带 `shrink-0 whitespace-nowrap`；`components/ui/toggle-group.tsx` 复用 `segmentedListClass`、`segmentedItemClass`。`components/ui/sheet.tsx`：左侧抽屉含 `inset-y-0`、`left-0`、`w-[min(20rem,85vw)]`、`pt-[env(safe-area-inset-top,0px)]`；右侧以 `'inset-y-0 right-0 max-md:w-full` 开头，并有 `{ side: 'right', size: 'default', className: 'w-[min(640px,94vw)]' }` 这一行。
  - `components/ui` 的 `input.tsx`、`textarea.tsx`、`command.tsx`、`select.tsx` 各有一个类名字符串同时含 `text-lg` 和 `md:text-sm`；`input-group.tsx` 的 `InputGroupInput` / `InputGroupTextarea` 分别基于 `<Input` / `<Textarea`，并含 `md:group-data-[size=sm]/input-group:text-xs`。
  - `components/layout/Sidebar.tsx` 含 `w-67`、`max-w-[84vw]`、`pb-[env(safe-area-inset-bottom,0px)]` 和 `<SheetContent side="left">`；`components/layout/Header.tsx` 含 `w-[min(396px,calc(100vw-1.5rem))]`；`components/layout/AppLayout.tsx` 含 `bm-app-shell`；`components/company/FloatingAssistant.tsx` 用 `useResponsive`；`components/admin/OverviewTab.tsx` 含 `isNarrowOverview`。
- `company_advisor.test.ts`：`pages/KnowledgePage.tsx` 里 `<TabsTrigger` 恰好 3 个；`components/layout/AppLayout.tsx` 里 `<FloatingAssistant` 恰好 1 个；`FloatingAssistant.tsx` 保留 `isComposing` 判断。
- `dual_role_and_scope.test.ts`：各页面的权限判断字符串 `hasPermission(user, '…', authRequired)` 和界面文案；`pages/InterpretPage.tsx` 不得出现 `window.confirm`。
- `admin_console.test.ts`：工作台、顶栏、管理中心源码里必须出现或不得出现的入口与调用。
- 另有两个函数级断言与界面直接相关：`components/company/companyHelpers.ts` 的 `formatExpiryMeta` 和 `components/admin/adminFormatters.ts` 的 `formatDeadlineCountdown` 返回 `tone`（调用处直接交给 `Badge variant`）。

对待这些断言的规则：

- 业务字符串（权限调用、文案、函数名）原样保留。
- 断言钉住的是实现方式（类名、组件结构）时，如果改实现确有必要，在同一次改动里把断言改成**等强度**的新断言：检查同样的能力、覆盖同样的文件和分支，并在提交说明里写明改了哪条、为什么。不许删除、跳过（`skip` / `todo`）或放宽断言（例如把“恰好 3 个”改成“至少 1 个”）。
- 改完在 `packages/desktop` 下运行 `npm test` 和 `npx tsc --noEmit -p tsconfig.json`。

## 12. 新增组件或变体

先确认确实需要：第 4 节的组件、已有变体和 `className` 覆盖都满足不了。不要为了某一页去改 `components/ui` 的默认外观；缺的是一种通用外观就加变体，让所有页面共用。

**放在哪里**：通用的基础控件（shadcn 有对应组件的）放 `components/ui/`，文件名用 shadcn 的短横线命名（如 `dropdown-menu.tsx`），具名导出；用基础组件拼成、带本项目语义的块放 `components/common/`，文件名用大驼峰（如 `KpiCard.tsx`），默认导出；只在某个业务域使用的组件留在该域目录（`components/admin` 等）。

**用 shadcn CLI 添加基础组件**：`packages/desktop/components.json` 已配置好（`style` 为 `new-york`，别名 `@/components/ui`、`@/lib/utils`、`@/hooks`，样式入口 `renderer/src/styles/globals.css`，图标库 lucide）。在 `packages/desktop` 下运行 `npx shadcn@latest add <组件名>`，生成后按本项目约定改写：

1. `cn` 从 `@/lib/utils` 导入。生成的代码如果从别处导入 `cn` 或要求安装额外的工具包，改回 `@/lib/utils`，不要装。
2. 颜色换成本项目令牌：状态类变体直接用 tone 词表命名（`neutral`、`primary`、`success`、`warning`、`danger`）；删掉所有 `dark:` 类。
3. 字号按本项目刻度：控件默认 `text-sm`。输入类控件上游写的 `text-base md:text-sm`（意在手机 16px）要改成 `text-lg md:text-sm`，因为本项目的 `text-base` 是 14px。
4. 尺寸遵守 6.3 的覆盖约定：桌面尺寸写不带前缀的类，手机与触屏下限写 `max-md:min-h-9 pointer-coarse:min-h-9`；小控件加透明点击外扩（6.4）。
5. 焦点环用 `focusRing` / `focusRingInset` / `focusField`；禁用态用 `disabled:cursor-not-allowed disabled:opacity-55`。
6. 浮层用命名层级（`z-modal`、`z-popover` 等）。新增的模态层或不经 Radix 定位的门户浮层，要把它的 `data-slot` 补进 `globals.css` 第 4 部分的 `-webkit-app-region: no-drag` 列表，否则在 Electron 标题栏区域点不动。
7. 代码风格与现有文件一致（单引号、带分号），**在文件顶部写中文用法注释**：组件用途、最小用法示例、各个变体和尺寸是什么、与原生元素的差异和注意事项。参照 `components/ui/button.tsx`、`components/ui/select.tsx`。

**加变体**：在组件文件的 `cva` 定义里加，命名沿用 tone 词表或现有尺寸名（`sm`、`default`、`lg`、`icon-*`）；同时更新文件顶部的用法注释和本文档对应的小节。
