import { useCallback, useEffect, useRef, type Ref, type RefCallback } from 'react';

/**
 * 横向滚动的页签条 / 分段选择条（TabsList、分段 ToggleGroup 已内置）：
 * - 内容超出时在被裁切的一侧标记 data-overflow-start / data-overflow-end，配合 globals.css 的 scroll-fade-x
 *   在该侧画渐隐遮罩，提示还能滑动；滚到头时该侧标记去掉、遮罩消失；
 * - 选中项（data-state="active" / "on"）变化或容器尺寸变化时，把选中项滚进可视区（只滚动这一条，不动页面）。
 *
 * 返回的 ref 挂到滚动容器上（容器同时带 data-scroll-fade 与 scroll-fade-x 类）；ref 参数是调用方传给组件的 ref，
 * 会一并转发。
 */
const FADE_WIDTH = 24; // 与 scroll-fade-x 的渐隐宽度（1.5rem）一致
const SELECTED = '[data-state="active"], [data-state="on"]';

function updateOverflow(list: HTMLElement) {
  const max = list.scrollWidth - list.clientWidth;
  list.toggleAttribute('data-overflow-start', max > 1 && list.scrollLeft > 1);
  list.toggleAttribute('data-overflow-end', max > 1 && list.scrollLeft < max - 1);
}

function revealSelected(list: HTMLElement) {
  if (list.scrollWidth <= list.clientWidth) return;
  const selected = Array.from(list.querySelectorAll<HTMLElement>(SELECTED)).find(
    (node) => node.closest('[data-scroll-fade]') === list,
  );
  if (!selected) return;
  const box = list.getBoundingClientRect();
  const item = selected.getBoundingClientRect();
  if (item.left < box.left + FADE_WIDTH) list.scrollLeft -= box.left + FADE_WIDTH - item.left;
  else if (item.right > box.right - FADE_WIDTH) list.scrollLeft += item.right - (box.right - FADE_WIDTH);
}

export function useScrollFade<T extends HTMLElement>(ref?: Ref<T>): RefCallback<T> {
  const nodeRef = useRef<T | null>(null);

  useEffect(() => {
    const list = nodeRef.current;
    if (!list) return undefined;
    const sync = () => updateOverflow(list);
    const reveal = () => {
      revealSelected(list);
      updateOverflow(list);
    };

    reveal();
    list.addEventListener('scroll', sync, { passive: true });
    const resizeObserver = new ResizeObserver(reveal);
    resizeObserver.observe(list);
    // 选中项切换时滚进可视区；其余变化（计数加载、项增减、悬浮提示开合）只重算两侧遮罩
    const mutationObserver = new MutationObserver((records) => {
      const selectionChanged = records.some(
        (record) => record.type === 'attributes' && record.target instanceof Element && record.target.matches(SELECTED),
      );
      if (selectionChanged) reveal();
      else sync();
    });
    mutationObserver.observe(list, { subtree: true, childList: true, characterData: true, attributeFilter: ['data-state'] });
    return () => {
      list.removeEventListener('scroll', sync);
      resizeObserver.disconnect();
      mutationObserver.disconnect();
    };
  }, []);

  return useCallback(
    (node: T | null) => {
      nodeRef.current = node;
      if (typeof ref === 'function') ref(node);
      else if (ref) ref.current = node;
    },
    [ref],
  );
}
