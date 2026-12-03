import { useEffect, useState } from 'react';

const HOVER_QUERY = '(hover: hover) and (pointer: fine)';

function readCanHover(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
  return window.matchMedia(HOVER_QUERY).matches;
}

/**
 * 主输入设备能否悬停（鼠标 / 触控板为 true，手机、平板触屏为 false）。
 * 用于决定“只靠悬停才出现”的信息（悬浮提示）在当前设备上改用点按弹出。
 * 与屏幕宽度无关：窄窗口的桌面端仍然是 true。
 */
export function useCanHover(): boolean {
  const [canHover, setCanHover] = useState(readCanHover);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const mq = window.matchMedia(HOVER_QUERY);
    const update = () => setCanHover(mq.matches);
    update();
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, []);

  return canHover;
}
