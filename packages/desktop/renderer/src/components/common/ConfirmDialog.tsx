import { useState, useSyncExternalStore, type ReactNode } from 'react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';

export interface ConfirmOptions {
  /** 正文（原 window.confirm 的提示语） */
  description: ReactNode;
  /** 标题，默认“请确认” */
  title?: string;
  /** 确认按钮文字，默认“确定” */
  confirmText?: string;
  /** 取消按钮文字，默认“取消” */
  cancelText?: string;
  /** danger：确认按钮为实心红色（删除、丢弃修改等不可逆操作） */
  tone?: 'primary' | 'danger';
}

interface PendingConfirm extends ConfirmOptions {
  id: number;
  resolve: (confirmed: boolean) => void;
}

let queue: PendingConfirm[] = [];
let nextId = 0;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getCurrent(): PendingConfirm | null {
  return queue[0] ?? null;
}

function settle(id: number, confirmed: boolean) {
  const item = queue.find((entry) => entry.id === id);
  if (!item) return;
  queue = queue.filter((entry) => entry.id !== id);
  item.resolve(confirmed);
  emit();
}

/**
 * window.confirm 的替代：弹出确认框，用户点“确定”得到 true，点“取消” / 按 Esc 得到 false。
 * 调用方只需把同步写法改成 await：
 *
 *   const ok = window.confirm('确定继续吗？');      →    const ok = await confirmDialog('确定继续吗？');
 *   if (!ok) return;                                      if (!ok) return;
 *
 * 所在函数随之改成 async。注意 await 期间界面仍可变化，确认后如依赖最新状态请重新读取（ref / store），
 * 不要用 await 之前捕获的旧值做判断。多个确认同时发起时按顺序逐个弹出（前一个完全关闭后再弹下一个）。
 * 依赖 App 里挂载的 <ConfirmDialogHost />。
 */
export function confirmDialog(input: string | ConfirmOptions): Promise<boolean> {
  const options: ConfirmOptions = typeof input === 'string' ? { description: input } : input;
  if (listeners.size === 0) {
    return Promise.reject(new Error('ConfirmDialogHost 未挂载，无法弹出确认框'));
  }
  return new Promise<boolean>((resolve) => {
    nextId += 1;
    queue = [...queue, { ...options, id: nextId, resolve }];
    emit();
  });
}

/**
 * 全局确认框宿主，在 App 根部挂载一次。
 * 多个确认排队时逐个弹出，且每个都完整地关闭再打开下一个：前一个的退场动画结束、焦点还回原处后，
 * 下一个才打开并重新把焦点放到“取消”上。这样连按两次回车最多只确认一个，读屏也会重新播报。
 */
export function ConfirmDialogHost() {
  const head = useSyncExternalStore(subscribe, getCurrent, getCurrent);
  // 正在显示的确认（关闭动画期间仍保留内容，避免内容先于淡出消失）
  const [shown, setShown] = useState<PendingConfirm | null>(null);
  const [open, setOpen] = useState(false);
  if (!shown && head) {
    // 渲染期间派生状态：空闲且队列里有确认时，打开队首
    setShown(head);
    setOpen(true);
  }

  const answer = (confirmed: boolean) => {
    if (!shown || !open) return;
    setOpen(false);
    settle(shown.id, confirmed);
  };

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) answer(false);
      }}
    >
      {shown && (
        <AlertDialogContent
          // 退场结束、焦点还原之前调用：清空后队列里的下一个才会打开
          onCloseAutoFocus={() => setShown(null)}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>{shown.title || '请确认'}</AlertDialogTitle>
            <AlertDialogDescription>{shown.description}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => answer(false)}>{shown.cancelText || '取消'}</AlertDialogCancel>
            <AlertDialogAction
              variant={shown.tone === 'danger' ? 'destructive' : 'primary'}
              onClick={() => answer(true)}
            >
              {shown.confirmText || '确定'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      )}
    </AlertDialog>
  );
}
