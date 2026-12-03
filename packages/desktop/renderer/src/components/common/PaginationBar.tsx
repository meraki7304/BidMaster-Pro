import type { ReactNode } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { cn } from '@/lib/utils';

export interface PaginationBarProps {
  /** 当前页（从 1 开始） */
  page: number;
  /** 总页数（至少按 1 处理） */
  totalPages: number;
  /** 翻页回调，参数为目标页码（已限制在 1..totalPages） */
  onPageChange: (page: number) => void;
  /** 加载中等情况下禁用翻页 */
  disabled?: boolean;
  /** 左侧额外的统计文字，如“共 128 条” */
  summary?: ReactNode;
  /** 每页条数选择：同时传 pageSize、pageSizeOptions、onPageSizeChange 时显示 */
  pageSize?: number;
  pageSizeOptions?: number[];
  onPageSizeChange?: (size: number) => void;
  className?: string;
  /** 分页导航的读屏名称，默认“分页”；同一页面有多个分页条时传有区分度的名称（如“营业执照 页码”） */
  'aria-label'?: string;
}

/**
 * 列表底部的分页条（替代各页手写的“第 X / Y 页 + 上一页 / 下一页”）。
 * 手机端按钮 36px 高，左右两组放不下时自动换行。
 */
export default function PaginationBar({
  page,
  totalPages,
  onPageChange,
  disabled = false,
  summary,
  pageSize,
  pageSizeOptions,
  onPageSizeChange,
  className,
  'aria-label': ariaLabel = '分页',
}: PaginationBarProps) {
  const safeTotal = Math.max(1, totalPages);
  const showPageSize = pageSize !== undefined && Boolean(pageSizeOptions?.length) && Boolean(onPageSizeChange);

  return (
    <nav
      aria-label={ariaLabel}
      className={cn('flex flex-wrap items-center justify-between gap-x-3 gap-y-2 text-xs text-muted-foreground', className)}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <span className="tabular-nums">
          第 {page} / {safeTotal} 页
        </span>
        {summary && <span className="tabular-nums">{summary}</span>}
        {showPageSize && (
          <Select value={String(pageSize)} onValueChange={(v) => onPageSizeChange?.(Number(v))} disabled={disabled}>
            <SelectTrigger size="sm" className="w-auto gap-1.5" aria-label="每页条数">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {pageSizeOptions!.map((size) => (
                <SelectItem key={size} value={String(size)}>
                  {size} 条/页
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </div>
      {/* 翻页按钮始终靠右：摘要较长换行时也与其他分页条对齐 */}
      <div className="ml-auto flex items-center gap-1.5">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={disabled || page <= 1}
          onClick={() => onPageChange(Math.max(1, page - 1))}
        >
          <ChevronLeft />
          <span>上一页</span>
        </Button>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={disabled || page >= safeTotal}
          onClick={() => onPageChange(Math.min(safeTotal, page + 1))}
        >
          <span>下一页</span>
          <ChevronRight />
        </Button>
      </div>
    </nav>
  );
}
