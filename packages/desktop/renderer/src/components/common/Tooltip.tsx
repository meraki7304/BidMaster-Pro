import {
  cloneElement,
  isValidElement,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import { HelpCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tooltip as ShadcnTooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useCanHover } from '@/hooks/useCanHover';
import { cn } from '@/lib/utils';

export interface TooltipProps {
  /** 气泡内的通俗说明文字 */
  content: ReactNode;
  /** 可选加粗小标题（如名词或功能名称） */
  title?: string;
  /** 优先弹出的方向，默认顶部；空间不足时自动翻转避让 */
  placement?: 'top' | 'bottom' | 'left' | 'right';
  /** 包裹的目标元素 */
  children: ReactNode;
  /** 外层包装样式模式：默认 inline-flex 适配按钮/徽章，卡片网格项可传 block */
  display?: 'inline-flex' | 'block' | 'inline';
  /** 自定义外层 style（只用于运行时算出的值；固定样式请用 wrapperClassName） */
  wrapperStyle?: CSSProperties;
  /** 自定义外层 className */
  wrapperClassName?: string;
  /**
   * 暂停弹出提示。外层结构保持不变（子元素不会因为切换 disabled 被重新挂载、焦点不丢），只是不再弹出；
   * 暂停期间 content 可以为空。要彻底去掉外层包装时不传 content 也不传 disabled
   */
  disabled?: boolean;
}

const DISPLAY_CLASS: Record<NonNullable<TooltipProps['display']>, string> = {
  'inline-flex': 'inline-flex items-center',
  block: 'block w-full',
  inline: 'inline',
};

// 触屏点按时，落在这些可用控件上的点击交给控件自己处理，不弹提示
const ENABLED_INTERACTIVE =
  'button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [role="button"]:not([aria-disabled="true"]), [role="tab"], [role="switch"], [role="checkbox"], [role="radio"], [role="combobox"]';

// 用户主动去看的问号图标，悬停后比默认延迟（TooltipProvider）更快弹出
const INFO_TIP_DELAY = 150;

// 与悬浮提示同一套深色气泡外观，供触屏点按弹出的 Popover 使用
const TOUCH_BUBBLE_CLASS =
  'w-auto max-w-80 border-foreground bg-foreground px-3 py-2 text-xs text-background shadow-lg';

// 触屏上这次点按是否由提示自己开关：落在外层 span 内，且不在 span 内的可用控件上
function isTipToggleTap(wrapper: HTMLElement | null, target: EventTarget | null): boolean {
  if (!wrapper || !(target instanceof Element) || !wrapper.contains(target)) return false;
  const interactive = target.closest(ENABLED_INTERACTIVE);
  return !(interactive && wrapper.contains(interactive));
}

function TipBody({ title, content }: { title?: string; content: ReactNode }) {
  return (
    <>
      {title && <div className="mb-1 text-xs leading-snug font-semibold">{title}</div>}
      <div className="text-xs leading-relaxed">{content}</div>
    </>
  );
}

// 被包住的子元素是否处于禁用状态（disabled 属性为 true 的单个元素，如禁用的按钮）
function disabledChild(children: ReactNode): ReactElement<{ 'aria-describedby'?: string }> | null {
  if (!isValidElement<{ disabled?: unknown; 'aria-describedby'?: string }>(children)) return null;
  return children.props.disabled === true ? children : null;
}

/**
 * 通用大白话悬浮提示（基于 shadcn/ui Tooltip）。
 * - 用 span 包住触发元素：内部按钮处于 disabled 时（Button 禁用态不接收指针事件），悬停落在 span 上，
 *   提示照样弹出——“禁用原因”就靠这个展示。
 * - 禁用原因同时对读屏可达：子元素是禁用的单个元素时，提示文字另外输出一份视觉隐藏文本，用 aria-describedby
 *   关联到该元素，读屏读到这个控件时连同“不可用”一起播报原因。禁用控件保持原生 disabled、不进 Tab 序列。
 * - 桌面端悬停约 400ms 后弹出；键盘 Tab 聚焦到里面的元素时也弹出，但弹窗 / 弹出层 / 菜单在鼠标操作后关闭、
 *   焦点归还到里面的按钮时不弹出（见 ui/tooltip 的 TooltipTrigger）。
 * - 触屏设备（不能悬停）上改为点按弹出：点在禁用控件、徽章、文字等非可用控件上时弹出 / 收起同样的内容；
 *   点在可用按钮上则只执行按钮本身的操作。所以可用按钮上的关键说明不要只放在这里，另给 InfoTip 或可见文字。
 * - 子元素可以是别的弹出层的触发器（如 `<Tooltip><PopoverTrigger asChild><Button/></PopoverTrigger></Tooltip>`）：
 *   子元素不渲染在提示自己的 Popover 里，触屏上点按钮打开的是外面业务的 Popover。
 */
export default function Tooltip({
  content,
  title,
  placement = 'top',
  children,
  display = 'inline-flex',
  wrapperStyle,
  wrapperClassName,
  disabled = false,
}: TooltipProps) {
  const canHover = useCanHover();
  const [hoverOpen, setHoverOpen] = useState(false);
  const [touchOpen, setTouchOpen] = useState(false);
  const wrapperRef = useRef<HTMLSpanElement>(null);
  const reasonId = useId();

  if (!content && !disabled) {
    return <>{children}</>;
  }

  // 禁用原因：视觉隐藏的同一段文字 + aria-describedby
  const disabledTarget = content && !disabled ? disabledChild(children) : null;
  const target = disabledTarget
    ? cloneElement(disabledTarget, {
        'aria-describedby': cn(disabledTarget.props['aria-describedby'], reasonId),
      })
    : children;
  const reasonText = disabledTarget && (
    <span id={reasonId} className="sr-only">
      {title && `${title}：`}
      {content}
    </span>
  );

  // 禁用的子控件不接收指针事件，悬停 / 点按落在外层 span 上，提示才能弹出
  const wrapperClass = cn(
    DISPLAY_CLASS[display],
    '[&_:disabled]:pointer-events-none has-[:disabled]:cursor-not-allowed',
    wrapperClassName,
  );
  // 点在禁用控件上时（事件落在 span 本身），按原生禁用语义不让点击冒泡到外层（如整行可点的列表行）
  const stopDisabledClick = (event: MouseEvent<HTMLSpanElement>) => {
    if (event.target === event.currentTarget) event.stopPropagation();
  };

  if (canHover) {
    return (
      <ShadcnTooltip open={hoverOpen && !disabled} onOpenChange={(next) => setHoverOpen(next && !disabled)}>
        <TooltipTrigger asChild>
          <span
            data-tooltip-wrapper=""
            data-disabled={disabled ? '' : undefined}
            className={wrapperClass}
            style={wrapperStyle}
            onClick={stopDisabledClick}
          >
            {target}
            {reasonText}
          </span>
        </TooltipTrigger>
        <TooltipContent side={placement}>
          <TipBody title={title} content={content} />
        </TooltipContent>
      </ShadcnTooltip>
    );
  }

  const handleTouchClick = (event: MouseEvent<HTMLSpanElement>) => {
    stopDisabledClick(event);
    if (!disabled && isTipToggleTap(event.currentTarget, event.target)) setTouchOpen((prev) => !prev);
  };

  // 子元素放在提示的 Popover 外面，其中的 PopoverTrigger 等才会绑定到调用方自己的 Popover；
  // 提示浮层通过虚拟锚点定位到外层 span
  return (
    <>
      <span
        ref={wrapperRef}
        data-tooltip-wrapper=""
        data-disabled={disabled ? '' : undefined}
        className={wrapperClass}
        style={wrapperStyle}
        onClick={handleTouchClick}
      >
        {target}
        {reasonText}
      </span>
      <Popover open={touchOpen && !disabled} onOpenChange={setTouchOpen}>
        <PopoverAnchor virtualRef={wrapperRef} />
        <PopoverContent
          side={placement}
          className={TOUCH_BUBBLE_CLASS}
          onOpenAutoFocus={(event) => event.preventDefault()}
          // 点在 span 上开关提示的点按由 handleTouchClick 处理，不再当作“点在外面”关闭
          onInteractOutside={(event) => {
            if (isTipToggleTap(wrapperRef.current, event.target)) event.preventDefault();
          }}
        >
          <TipBody title={title} content={content} />
        </PopoverContent>
      </Popover>
    </>
  );
}

/**
 * 紧跟在表单标题或专业名词旁的小问号：桌面端悬停（150ms，比默认快）/ 键盘聚焦弹出，
 * 触屏上点按弹出、再点收起（基于 shadcn/ui）。视觉 20px，触屏上点击区域外扩到 36px。
 * 放在 <label> / FieldLabel 外面（与标签并排），放进去会把“查看通俗解释”拼进输入框的可访问名称。
 */
export function InfoTip({
  content,
  title,
  placement = 'top',
}: {
  content: ReactNode;
  title?: string;
  placement?: 'top' | 'bottom' | 'left' | 'right';
}) {
  const canHover = useCanHover();
  const label = title || '查看通俗解释';

  const trigger = (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      aria-label={label}
      className="cursor-help align-middle text-muted-foreground hover:not-disabled:bg-transparent hover:not-disabled:text-primary data-[state=open]:text-primary"
    >
      <HelpCircle aria-hidden="true" className="size-3.25" />
    </Button>
  );

  if (canHover) {
    return (
      <ShadcnTooltip delayDuration={INFO_TIP_DELAY}>
        <TooltipTrigger asChild>{trigger}</TooltipTrigger>
        <TooltipContent side={placement}>
          <TipBody title={title} content={content} />
        </TooltipContent>
      </ShadcnTooltip>
    );
  }

  return (
    <Popover>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent side={placement} className={TOUCH_BUBBLE_CLASS} onOpenAutoFocus={(event) => event.preventDefault()}>
        <TipBody title={title} content={content} />
      </PopoverContent>
    </Popover>
  );
}
