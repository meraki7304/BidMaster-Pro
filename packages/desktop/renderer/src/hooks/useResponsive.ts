import { useEffect, useState } from 'react';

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

export function useResponsive(): ResponsiveState {
  const [state, setState] = useState<ResponsiveState>(() => getResponsiveState(readViewportWidth()));

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;

    const handleResize = () => {
      const nextWidth = readViewportWidth();
      setState((prev) => (prev.width === nextWidth ? prev : getResponsiveState(nextWidth)));
    };

    handleResize();
    window.addEventListener('resize', handleResize, { passive: true });
    window.addEventListener('orientationchange', handleResize, { passive: true });

    const mobileMq = typeof window.matchMedia === 'function'
      ? window.matchMedia(`(max-width: ${MOBILE_BREAKPOINT - 1}px)`)
      : null;
    const compactMq = typeof window.matchMedia === 'function'
      ? window.matchMedia(`(max-width: ${DESKTOP_BREAKPOINT - 1}px)`)
      : null;

    const addMqListener = (mq: MediaQueryList | null) => {
      if (!mq) return;
      if (typeof mq.addEventListener === 'function') {
        mq.addEventListener('change', handleResize);
      } else if (typeof mq.addListener === 'function') {
        mq.addListener(handleResize);
      }
    };

    const removeMqListener = (mq: MediaQueryList | null) => {
      if (!mq) return;
      if (typeof mq.removeEventListener === 'function') {
        mq.removeEventListener('change', handleResize);
      } else if (typeof mq.removeListener === 'function') {
        mq.removeListener(handleResize);
      }
    };

    addMqListener(mobileMq);
    addMqListener(compactMq);

    return () => {
      window.removeEventListener('resize', handleResize);
      window.removeEventListener('orientationchange', handleResize);
      removeMqListener(mobileMq);
      removeMqListener(compactMq);
    };
  }, []);

  return state;
}
