import type { ComponentProps } from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { toneSoftBg, toneSolidBg, toneText, type AccentTone } from '@/lib/tone';
import { cn } from '@/lib/utils';

/**
 * 彩色图标底块：KPI 卡、快捷入口、列表行、空状态等处“浅色方块 + 图标”的统一写法，
 * 替代手写的 width/height/borderRadius/background/color 内联样式。
 *
 *   <IconTile tone="success" size="sm"><Newspaper /></IconTile>
 *   <IconTile tone={isActive ? 'primary' : step.tone} solid={isActive}><FolderOpen /></IconTile>
 *
 * size：xs 22px · sm 28px · default 32px · lg 36px · xl 44px（图标尺寸随之变化，可在图标上用 size-* 覆盖）。
 * solid：实色底 + 白色图标（选中 / 当前项）。
 */
const iconTileVariants = cva(
  "inline-flex shrink-0 items-center justify-center [&_svg]:pointer-events-none [&_svg]:shrink-0",
  {
    variants: {
      size: {
        xs: "size-5.5 rounded-sm [&_svg:not([class*='size-'])]:size-3.25",
        sm: "size-7 rounded-sm [&_svg:not([class*='size-'])]:size-3.5",
        default: "size-8 rounded-md [&_svg:not([class*='size-'])]:size-4",
        lg: "size-9 rounded-md [&_svg:not([class*='size-'])]:size-4",
        xl: "size-11 rounded-lg [&_svg:not([class*='size-'])]:size-5",
      },
    },
    defaultVariants: {
      size: 'default',
    },
  },
);

export interface IconTileProps extends ComponentProps<'span'>, VariantProps<typeof iconTileVariants> {
  tone?: AccentTone;
  solid?: boolean;
}

export default function IconTile({ tone = 'neutral', solid = false, size, className, ...props }: IconTileProps) {
  return (
    <span
      data-slot="icon-tile"
      aria-hidden={props['aria-label'] ? undefined : true}
      className={cn(
        iconTileVariants({ size }),
        solid ? cn(toneSolidBg[tone], 'text-primary-foreground') : cn(toneSoftBg[tone], toneText[tone]),
        className,
      )}
      {...props}
    />
  );
}
