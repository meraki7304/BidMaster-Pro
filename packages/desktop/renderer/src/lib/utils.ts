import { clsx, type ClassValue } from 'clsx';
import { extendTailwindMerge } from 'tailwind-merge';

// tailwind-merge 默认只认数字与任意值的 z-index；登记本项目的命名层级（globals.css 的 --z-index-*），
// 让 z-modal、z-popover 等互相覆盖。其余自定义刻度（字号 2xs、阴影、圆角、小数间距、语义颜色）默认规则已能识别。
const twMerge = extendTailwindMerge({
  extend: {
    classGroups: {
      z: [{ z: ['raised', 'sticky', 'floating', 'modal', 'popover', 'toast', 'tooltip'] }],
    },
  },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * 键盘焦点指示的统一写法（只在 :focus-visible 时出现，鼠标点击不显示）：2px 主色实线，
 * 白底上对比度 5.2:1、浅灰底 4.7:1 以上；实心主色按钮外留 1px 间隙，与按钮本身分开。
 * - focusRing：一般控件，画在外侧；
 * - focusRingInset：放在会裁切外沿的横向滚动条里的项（页签、分段项），画在内侧；
 * - focusField：输入类控件，描边变主色并向外加 1px，合成 2px 实线。
 */
export const focusRing =
  'focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-1 focus-visible:outline-ring';
export const focusRingInset =
  'focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-ring';
export const focusField =
  'focus-visible:border-ring focus-visible:outline-1 focus-visible:outline-solid focus-visible:outline-ring';
