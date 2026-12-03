import { createContext, useCallback, useContext, useState, type ReactNode, type Ref, type RefCallback } from 'react';

/**
 * 弹窗 / 抽屉 / 确认框关闭后把焦点还给打开前的元素（components/ui 的 Dialog、Sheet、AlertDialog 已内置，页面不用管）。
 *
 * Radix Dialog 关闭时只会把焦点还给它自己的 Trigger；本项目的弹窗大多由业务状态受控打开、没有 Trigger，
 * 关闭后焦点会落到 body，键盘用户丢失位置。做法：
 * - 根组件（Dialog / Sheet / AlertDialog）在受控 open 由 false 变为 true 的那次渲染里记下“来源”：
 *   这时界面还没有提交，焦点仍在打开前的元素上（也早于弹窗里 autoFocus 子元素抢走焦点）；
 * - 内容组件（DialogContent / SheetContent / AlertDialogContent）关闭时把焦点还给来源。
 *
 * 来源怎么定：
 * - 一般是打开那一刻的焦点元素。
 * - 焦点已经掉到 body 时（按钮点击后先被禁用、数据回来弹窗才打开），用最近一次获得焦点的元素；
 *   其间用户鼠标 / 触屏按在别处的不算（那是用户自己移走了焦点）。
 * - 焦点在下拉菜单里（菜单项打开弹窗，菜单随即关闭、菜单项被卸载）：改用该菜单的触发按钮。
 * - 来源在另一个弹层里（“关一开二”：弹窗一里的按钮关掉弹窗一、打开弹窗二）：同时记下弹窗一的来源作为回退。
 *
 * 还原规则：
 * - 调用方自己的 onCloseAutoFocus 先执行；它调用了 preventDefault（自行安排焦点）时不再处理。
 * - 依次尝试来源和回退，取第一个仍在文档里且能获得焦点的元素；都不行时交还 Radix 默认行为
 *   （有 Trigger 时还给 Trigger，否则不动）。
 * - 非受控用法（DialogTrigger 打开）不记录，由 Radix 还给 Trigger。嵌套弹窗各自记录，逐层关闭时逐层还原。
 * - 只调用 focus()，不改变 :focus-visible 的判定：鼠标操作关闭时还原的焦点不显示焦点环、也不会弹出悬浮提示；
 *   按 Esc 关闭时算键盘焦点，与 Radix 把焦点还给 Trigger 时的表现一致。
 */

interface FocusOrigin {
  element: HTMLElement;
  /** 来源元素已不在文档里时的回退（来源所在弹层的来源） */
  fallback: FocusOrigin | null;
}

const LAYER_SELECTOR =
  '[data-slot="dialog-content"], [data-slot="sheet-content"], [data-slot="alert-dialog-content"]';

// 最近一次获得焦点的元素；按下鼠标 / 触屏时清空，之后由那次按下落到的可聚焦元素重新填上
let lastFocused: HTMLElement | null = null;
if (typeof document !== 'undefined') {
  document.addEventListener(
    'focusin',
    (event) => {
      if (event.target instanceof HTMLElement) lastFocused = event.target;
    },
    true,
  );
  document.addEventListener(
    'pointerdown',
    () => {
      lastFocused = null;
    },
    true,
  );
}

// 打开中的弹层内容节点 → 该弹层的来源
const layerOrigins = new WeakMap<Element, FocusOrigin | null>();

// 焦点在 Radix 下拉菜单里时换成菜单的触发按钮（子菜单逐级向上）；菜单打开期间触发按钮带 aria-controls 指向菜单
function outsideMenus(element: HTMLElement): HTMLElement {
  let current = element;
  for (let menu = current.closest('[role="menu"]'); menu?.id; menu = current.closest('[role="menu"]')) {
    const trigger = document.querySelector<HTMLElement>(`[aria-controls="${CSS.escape(menu.id)}"]`);
    if (!trigger || menu.contains(trigger)) break;
    current = trigger;
  }
  return current;
}

function captureOrigin(): FocusOrigin | null {
  if (typeof document === 'undefined') return null;
  const active = document.activeElement;
  const focused = active instanceof HTMLElement && active !== document.body ? active : lastFocused;
  if (!focused?.isConnected) return null;
  const element = outsideMenus(focused);
  const layer = element.closest(LAYER_SELECTOR);
  return { element, fallback: layer ? (layerOrigins.get(layer) ?? null) : null };
}

function restoreFocus(origin: FocusOrigin | null): boolean {
  for (let current = origin; current; current = current.fallback) {
    if (!current.element.isConnected) continue;
    current.element.focus({ preventScroll: true });
    if (document.activeElement === current.element) return true;
  }
  return false;
}

const FocusOriginContext = createContext<FocusOrigin | null>(null);

/** 根组件用：受控 open 变为 true 时记下来源，提供给内容组件 */
export function FocusOriginProvider({ open, children }: { open: boolean | undefined; children: ReactNode }) {
  const [state, setState] = useState(() => ({ open, origin: open ? captureOrigin() : null }));
  if (open !== state.open) {
    // 渲染期间按 props 变化更新状态（React 推荐的派生状态写法）：此时 DOM 仍是打开前的样子
    setState({ open, origin: open ? captureOrigin() : state.origin });
  }
  return <FocusOriginContext.Provider value={state.origin}>{children}</FocusOriginContext.Provider>;
}

/**
 * 内容组件用：返回要挂到 Radix Content 上的 ref（登记本弹层的来源，供在它里面打开的下一层弹层回退）
 * 与 onCloseAutoFocus。ref 参数是调用方传给内容组件的 ref，会一并转发。
 */
export function useReturnFocus<T extends HTMLElement>(
  onCloseAutoFocus: ((event: Event) => void) | undefined,
  ref: Ref<T> | undefined,
): { ref: RefCallback<T>; onCloseAutoFocus: (event: Event) => void } {
  const origin = useContext(FocusOriginContext);

  const layerRef = useCallback(
    (node: T | null) => {
      if (node) layerOrigins.set(node, origin);
      if (typeof ref === 'function') ref(node);
      else if (ref) ref.current = node;
    },
    [origin, ref],
  );

  const handleCloseAutoFocus = (event: Event) => {
    onCloseAutoFocus?.(event);
    if (event.defaultPrevented) return;
    if (restoreFocus(origin)) event.preventDefault();
  };

  return { ref: layerRef, onCloseAutoFocus: handleCloseAutoFocus };
}
