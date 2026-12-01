import { useEffect, useRef } from 'react';

// 管理中心弹层（抽屉、弹窗）按打开顺序入栈，Esc 只关闭最上层，避免弹窗叠在抽屉上时一次全部关掉
const openLayers: symbol[] = [];

export function useTopLayerEscape(open: boolean, onClose: () => void) {
  // onClose 多为内联函数，经 ref 读取最新值，避免每次渲染重新入栈打乱层级顺序
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });

  useEffect(() => {
    if (!open) return;
    const layer = Symbol('admin-layer');
    openLayers.push(layer);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (openLayers[openLayers.length - 1] !== layer) return;
      // 管理中心弹层位于页面其它浮层（如 AI 助手）之上，已处理的 Esc 不再向 window 冒泡
      e.stopPropagation();
      onCloseRef.current();
    };
    document.addEventListener('keydown', onKeyDown);

    return () => {
      document.removeEventListener('keydown', onKeyDown);
      const idx = openLayers.lastIndexOf(layer);
      if (idx >= 0) openLayers.splice(idx, 1);
    };
  }, [open]);
}
