import { useSyncExternalStore } from 'react';

export const MOBILE_BREAKPOINT = 768;
export const DESKTOP_BREAKPOINT = 1024;

export interface ResponsiveState {
  width: number;
  isMobile: boolean;   // width < 768
  isTablet: boolean;   // width >= 768 && width < 1024
  isCompact: boolean;  // width < 1024 (isMobile || isTablet)
  isDesktop: boolean;  // width >= 1024
}

export function getResponsiveState(width: number): ResponsiveState {
  const safeWidth = Number.isFinite(width) && width > 0 ? Math.round(width) : 1280;
  const isMobile = safeWidth < MOBILE_BREAKPOINT;
  const isTablet = safeWidth >= MOBILE_BREAKPOINT && safeWidth < DESKTOP_BREAKPOINT;
  const isCompact = safeWidth < DESKTOP_BREAKPOINT;
  const isDesktop = safeWidth >= DESKTOP_BREAKPOINT;
  return {
    width: safeWidth,
    isMobile,
    isTablet,
    isCompact,
    isDesktop,
  };
}

function readViewportWidth(): number {
  if (typeof window === 'undefined') return 1280;
  return window.innerWidth || document.documentElement?.clientWidth || 1280;
}

function subscribeResize(onChange: () => void) {
  window.addEventListener('resize', onChange, { passive: true });
  return () => window.removeEventListener('resize', onChange);
}

export type BreakpointState = Omit<ResponsiveState, 'width'>;

// 三个断点区间各一个固定对象：区间不变时返回同一个对象
const BREAKPOINT_STATES: Record<'mobile' | 'tablet' | 'desktop', BreakpointState> = {
  mobile: { isMobile: true, isTablet: false, isCompact: true, isDesktop: false },
  tablet: { isMobile: false, isTablet: true, isCompact: true, isDesktop: false },
  desktop: { isMobile: false, isTablet: false, isCompact: false, isDesktop: true },
};

function readBreakpoint(): keyof typeof BREAKPOINT_STATES {
  const state = getResponsiveState(readViewportWidth());
  return state.isMobile ? 'mobile' : state.isTablet ? 'tablet' : 'desktop';
}

/**
 * 当前视口所在的断点区间（手机 < 768 ≤ 平板 < 1024 ≤ 桌面）。只为渲染结构不同的分支服务（纯样式差异用响应式类）。
 * 只在跨过断点时触发重渲染：拖动窗口边缘时，区间不变的像素变化不会让使用方重渲染。
 */
export function useResponsive(): BreakpointState {
  const breakpoint = useSyncExternalStore(subscribeResize, readBreakpoint, () => 'desktop' as const);
  return BREAKPOINT_STATES[breakpoint];
}

/** 视口宽度是否小于 px：只在跨过这个宽度时触发重渲染（断点以外的个别布局阈值用） */
export function useViewportBelow(px: number): boolean {
  return useSyncExternalStore(
    subscribeResize,
    () => readViewportWidth() < px,
    () => false,
  );
}
