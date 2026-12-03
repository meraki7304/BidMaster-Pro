import * as React from 'react';

import type { Tone } from '@/lib/tone';
import { cn } from '@/lib/utils';

/**
 * 表格（shadcn/ui table）。
 * 外层容器自带描边、圆角与横向滚动（窄屏上表格整体横向滚动，不会撑破页面）；
 * 不要描边时（如已在卡片内铺满）传 bordered={false}。
 * 默认斑马纹 + 悬停高亮；行选中态用 data-state="selected"。
 * - 按状态给整行着色：<TableRow tone="danger">（极浅的状态底色画在单元格上，不被斑马纹覆盖）。
 * - 手机端横向滚动时把“操作”列固定在右侧：该列的 TableHead / TableCell 都传 stickyEnd（自带不透明底色与左侧分隔线）。
 * - 空状态 / 加载中的整行占位用 <TableEmpty colSpan={列数}>：手机端宽表格横向滚动时内容仍在可视区内。
 *
 * 手机端（< md）宽表格三选一，按内容定（手册第 4 节规则 D）：
 * - 列少且每列都短：保持横向滚动，操作列用 stickyEnd 固定在右侧；
 * - 每行是一条“记录”、或正文列很长：改成卡片列表。只是把同一张表竖排时传 stackOnMobile——每行变成一张卡片，
 *   每个单元格占一行、上方小字标出所在列的表头（自动取 TableHead 的文字），不再横向滚动；
 *   卡片内容与表格差别较大时（要换排版、合并字段），用 useResponsive().isMobile 分支渲染 ItemGroup。
 */
// stackOnMobile：手机端表头只留给读屏，行与单元格改为块级，单元格上方显示 data-label（所在列的表头文字）
const STACK_ON_MOBILE = cn(
  'max-md:block max-md:[&>thead]:sr-only max-md:[&>tbody]:block max-md:[&>tbody>tr]:block max-md:[&>tbody>tr]:py-1.5',
  'max-md:[&>tbody>tr>td]:block max-md:[&>tbody>tr>td]:w-auto max-md:[&>tbody>tr>td]:px-3 max-md:[&>tbody>tr>td]:py-1 max-md:[&>tbody>tr>td]:text-left',
  'max-md:[&>tbody>tr>td]:before:mb-0.5 max-md:[&>tbody>tr>td]:before:block max-md:[&>tbody>tr>td]:before:text-2xs max-md:[&>tbody>tr>td]:before:font-semibold max-md:[&>tbody>tr>td]:before:text-muted-foreground max-md:[&>tbody>tr>td]:before:content-[attr(data-label)]',
);

// 给每个单元格标上所在列的表头文字（按列序号，考虑 colSpan），行增删时自动补上
function labelCellsByHeader(table: HTMLTableElement) {
  const heads = Array.from(table.tHead?.rows[0]?.cells ?? []).map((cell) => cell.textContent?.trim() ?? '');
  for (const body of Array.from(table.tBodies)) {
    for (const row of Array.from(body.rows)) {
      let column = 0;
      for (const cell of Array.from(row.cells)) {
        const label = cell.colSpan > 1 ? '' : (heads[column] ?? '');
        if (cell.getAttribute('data-label') !== label) cell.setAttribute('data-label', label);
        column += cell.colSpan;
      }
    }
  }
}

function Table({
  className,
  containerClassName,
  bordered = true,
  stackOnMobile = false,
  ...props
}: React.ComponentProps<'table'> & { containerClassName?: string; bordered?: boolean; stackOnMobile?: boolean }) {
  const tableRef = React.useRef<HTMLTableElement>(null);
  React.useLayoutEffect(() => {
    const table = tableRef.current;
    if (!stackOnMobile || !table) return undefined;
    labelCellsByHeader(table);
    const observer = new MutationObserver(() => labelCellsByHeader(table));
    observer.observe(table, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, [stackOnMobile]);

  return (
    <div
      data-slot="table-container"
      className={cn(
        'relative w-full max-w-full overflow-x-auto overscroll-x-contain',
        bordered && 'rounded-md border bg-card',
        containerClassName,
      )}
    >
      <table
        ref={tableRef}
        data-slot="table"
        className={cn(
          'w-full caption-bottom border-collapse text-left text-sm text-body',
          stackOnMobile && STACK_ON_MOBILE,
          className,
        )}
        {...props}
      />
    </div>
  );
}

function TableHeader({ className, ...props }: React.ComponentProps<'thead'>) {
  return <thead data-slot="table-header" className={cn('bg-muted/50 [&_tr]:border-b [&_tr]:border-border', className)} {...props} />;
}

function TableBody({ className, ...props }: React.ComponentProps<'tbody'>) {
  return (
    <tbody
      data-slot="table-body"
      className={cn(
        // 斑马纹避开悬停行与选中行，三者互不覆盖
        '[&>tr:last-child]:border-0 [&>tr:hover]:bg-muted [&>tr:nth-child(even):not(:hover,[data-state=selected])]:bg-muted/30',
        className,
      )}
      {...props}
    />
  );
}

function TableFooter({ className, ...props }: React.ComponentProps<'tfoot'>) {
  return (
    <tfoot
      data-slot="table-footer"
      className={cn('border-t bg-muted/50 font-medium [&>tr]:last:border-b-0', className)}
      {...props}
    />
  );
}

/**
 * 整行状态底色：画在单元格上（行本身的斑马纹 / 悬停底色在它下面）。手机端固定在右侧的列（stickyEnd）用不透明的同色
 * 渐变叠在卡片底上，横向滚动时下面的内容不会透出来
 */
const ROW_TONE_CLASS: Record<Tone, string | undefined> = {
  neutral: undefined,
  primary:
    '[&>td]:bg-primary-soft/40 max-md:[&>td[data-sticky-end]]:bg-card max-md:[&>td[data-sticky-end]]:bg-linear-to-r max-md:[&>td[data-sticky-end]]:from-primary-soft/40 max-md:[&>td[data-sticky-end]]:to-primary-soft/40',
  success:
    '[&>td]:bg-success-soft/40 max-md:[&>td[data-sticky-end]]:bg-card max-md:[&>td[data-sticky-end]]:bg-linear-to-r max-md:[&>td[data-sticky-end]]:from-success-soft/40 max-md:[&>td[data-sticky-end]]:to-success-soft/40',
  warning:
    '[&>td]:bg-warning-soft/40 max-md:[&>td[data-sticky-end]]:bg-card max-md:[&>td[data-sticky-end]]:bg-linear-to-r max-md:[&>td[data-sticky-end]]:from-warning-soft/40 max-md:[&>td[data-sticky-end]]:to-warning-soft/40',
  danger:
    '[&>td]:bg-destructive-soft/40 max-md:[&>td[data-sticky-end]]:bg-card max-md:[&>td[data-sticky-end]]:bg-linear-to-r max-md:[&>td[data-sticky-end]]:from-destructive-soft/40 max-md:[&>td[data-sticky-end]]:to-destructive-soft/40',
};

function TableRow({ className, tone, ...props }: React.ComponentProps<'tr'> & { tone?: Tone }) {
  return (
    <tr
      data-slot="table-row"
      className={cn(
        'border-b border-muted transition-colors has-aria-expanded:bg-muted/50 data-[state=selected]:bg-primary-soft/50',
        tone && ROW_TONE_CLASS[tone],
        className,
      )}
      {...props}
    />
  );
}

// 手机端固定在右侧的列：左侧 1px 分隔线用伪元素画（border-collapse 下单元格左边框会被合并掉）
const STICKY_END_EDGE =
  'max-md:sticky max-md:right-0 max-md:z-raised max-md:before:absolute max-md:before:inset-y-0 max-md:before:left-0 max-md:before:w-px max-md:before:bg-border';
// 固定列需要不透明底色：表头取与表头行一致的 background；单元格取卡片底，斑马纹行叠一层同色半透明渐变、悬停行取 muted
const STICKY_END_HEAD = cn(STICKY_END_EDGE, 'max-md:bg-background');
const STICKY_END_CELL = cn(
  STICKY_END_EDGE,
  'max-md:bg-card max-md:[tr:nth-child(even)>&]:bg-linear-to-r max-md:[tr:nth-child(even)>&]:from-muted/30 max-md:[tr:nth-child(even)>&]:to-muted/30 max-md:[tr:hover>&]:bg-muted',
);

function TableHead({ className, stickyEnd = false, ...props }: React.ComponentProps<'th'> & { stickyEnd?: boolean }) {
  return (
    <th
      data-slot="table-head"
      className={cn(
        'px-2.5 py-2 text-left align-middle text-xs font-semibold whitespace-nowrap text-muted-foreground md:px-3.5 md:py-2.5',
        '[&:has([role=checkbox])]:pr-0 [&>[role=checkbox]]:translate-y-0.5',
        stickyEnd && STICKY_END_HEAD,
        className,
      )}
      {...props}
    />
  );
}

function TableCell({ className, stickyEnd = false, ...props }: React.ComponentProps<'td'> & { stickyEnd?: boolean }) {
  return (
    <td
      data-slot="table-cell"
      data-sticky-end={stickyEnd || undefined}
      className={cn(
        'p-2.5 align-middle leading-snug md:px-3.5 md:py-3',
        '[&:has([role=checkbox])]:pr-0 [&>[role=checkbox]]:translate-y-0.5',
        stickyEnd && STICKY_END_CELL,
        className,
      )}
      {...props}
    />
  );
}

/**
 * 空状态 / 加载中的整行占位。手机端宽表格横向滚动时，内容固定在左侧、宽度约等于页面内容区（屏宽减去页面与卡片的
 * 左右内边距），在可视区内居中，不会按整张宽表居中而落到屏幕外
 */
function TableEmpty({ colSpan, className, children }: { colSpan: number; className?: string; children: React.ReactNode }) {
  return (
    <tr data-slot="table-empty">
      <td colSpan={colSpan} className="p-0">
        <div
          className={cn(
            'sticky left-0 px-4 py-10 text-center max-md:w-[calc(100vw-4rem)] max-md:max-w-full',
            className,
          )}
        >
          {children}
        </div>
      </td>
    </tr>
  );
}

function TableCaption({ className, ...props }: React.ComponentProps<'caption'>) {
  return <caption data-slot="table-caption" className={cn('mt-3 text-xs text-muted-foreground', className)} {...props} />;
}

export { Table, TableHeader, TableBody, TableFooter, TableHead, TableRow, TableCell, TableCaption, TableEmpty };
