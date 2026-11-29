import type { ReactNode, CSSProperties } from 'react';
import { HelpCircle } from 'lucide-react';
import {
  Tooltip as ShadcnTooltip,
  TooltipTrigger,
  TooltipContent,
} from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

export interface TooltipProps {
  /** 气泡内的通俗说明文字 */
  content: ReactNode;
  /** 可选加粗小标题（如名词或功能名称） */
  title?: string;
  /** 优先弹出的方向，默认顶部；空间不足时 Radix 自动翻转避让 */
  placement?: 'top' | 'bottom' | 'left' | 'right';
  /** 包裹的目标元素 */
  children: ReactNode;
  /** 外层包装样式模式：默认 inline-flex 适配按钮/徽章，卡片网格项可传 block */
  display?: 'inline-flex' | 'block' | 'inline' | 'contents';
  /** 自定义外层 style */
  wrapperStyle?: CSSProperties;
  /** 自定义外层 className */
  wrapperClassName?: string;
  /** 禁用悬浮提示 */
  disabled?: boolean;
}

/**
 * 基于 shadcn/ui Tooltip (@radix-ui/react-tooltip) 的通用大白话悬浮提示组件。
 * 用 span 包裹触发元素，确保即使内部 button 处于 disabled 状态，鼠标悬浮依然能弹出通俗解释。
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
  if (disabled || !content) {
    return <>{children}</>;
  }

  return (
    <ShadcnTooltip>
      <TooltipTrigger asChild>
        <span
          className={cn(
            display === 'block'
              ? 'block w-full'
              : display === 'inline'
                ? 'inline'
                : display === 'contents'
                  ? 'contents'
                  : 'inline-flex items-center',
            wrapperClassName,
          )}
          style={wrapperStyle}
        >
          {children}
        </span>
      </TooltipTrigger>
      <TooltipContent side={placement} sideOffset={6}>
        {title && (
          <div className="mb-1 text-[12.5px] font-semibold leading-snug text-white">
            {title}
          </div>
        )}
        <div className="text-[12.5px] leading-relaxed text-slate-100">{content}</div>
      </TooltipContent>
    </ShadcnTooltip>
  );
}

/** 紧跟在表单标题或专业名词旁的小问号悬浮图标（基于 shadcn/ui Tooltip） */
export function InfoTip({
  content,
  title,
  placement = 'top',
  size = 13,
}: {
  content: ReactNode;
  title?: string;
  placement?: 'top' | 'bottom' | 'left' | 'right';
  size?: number;
}) {
  return (
    <Tooltip content={content} title={title} placement={placement}>
      <span
        tabIndex={0}
        aria-label={title || '查看通俗解释'}
        className="inline-flex cursor-help items-center justify-center rounded-full p-0.5 text-slate-400 transition-colors hover:text-blue-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30"
      >
        <HelpCircle size={size} />
      </span>
    </Tooltip>
  );
}
