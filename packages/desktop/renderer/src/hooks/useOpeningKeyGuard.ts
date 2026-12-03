import { useLayoutEffect } from 'react';

/**
 * 弹层（Dialog / Sheet / AlertDialog 的根组件已内置，参数是受控的 open）在一次按键“按下未松开”期间打开时，
 * 吞掉这次按键后续产生的激活事件，直到松开。
 *
 * 场景：页签、下拉选项在 keydown 里就切换取值（Radix 的 TabsTrigger、SelectItem），切换前的守卫同步弹出
 * “未保存修改”确认框并把焦点移到“取消”；同一次回车随后的 keypress 由浏览器派发给新焦点，触发“取消”的点击，
 * 确认框一闪就关。空格的 keypress 同理会落进弹层里的输入框。
 *
 * 规则：只在打开那一刻回车或空格仍按着时生效；生效期间该键的 keypress 与自动重复的 keydown 被拦下，
 * 松开（keyup）、重新按下同一个键或窗口失焦后恢复正常。其他按键（Esc、Tab、方向键）不受影响。
 */

// 当前按下未松开的回车 / 空格（窗口捕获阶段记录，早于任何组件处理）
let heldKey: string | null = null;
if (typeof window !== 'undefined') {
  window.addEventListener(
    'keydown',
    (event) => {
      if (!event.repeat && (event.key === 'Enter' || event.key === ' ')) heldKey = event.key;
    },
    true,
  );
  window.addEventListener(
    'keyup',
    (event) => {
      if (event.key === heldKey) heldKey = null;
    },
    true,
  );
  window.addEventListener('blur', () => {
    heldKey = null;
  });
}

export function useOpeningKeyGuard(open: boolean | undefined) {
  useLayoutEffect(() => {
    const key = heldKey;
    if (!open || !key) return undefined;

    const release = () => {
      window.removeEventListener('keypress', swallowKeypress, true);
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('keyup', handleKeyUp, true);
      window.removeEventListener('blur', release);
    };
    function swallowKeypress(event: KeyboardEvent) {
      if (event.key !== key) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key !== key) return;
      if (!event.repeat) {
        release();
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    function handleKeyUp(event: KeyboardEvent) {
      if (event.key === key) release();
    }

    window.addEventListener('keypress', swallowKeypress, true);
    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('keyup', handleKeyUp, true);
    window.addEventListener('blur', release);
    return release;
  }, [open]);
}
