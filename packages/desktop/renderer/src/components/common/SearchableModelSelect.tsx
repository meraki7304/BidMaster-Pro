import { useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Command, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';

export interface ModelOptionItem {
  value: string;
  label: string;
  model: string;
}

export interface ModelOptionGroup {
  providerId: string;
  providerName: string;
  isBuiltin?: boolean;
  items: ModelOptionItem[];
}

interface SearchableModelSelectProps {
  value: string;
  groups: ModelOptionGroup[];
  fallbackLabel?: string;
  placeholder?: string;
  emptyPlaceholder?: string;
  emptyActionLabel?: string;
  onEmptyAction?: () => void;
  searchPlaceholder?: string;
  disabled?: boolean;
  isInvalidSelection?: boolean;
  ariaLabel?: string;
  onChange: (value: string) => void;
  renderProviderIcon?: (providerId: string, isBuiltin?: boolean) => React.ReactNode;
}

// 关键词同时匹配平台名 / 平台 ID（命中则整组保留）与模型名；keyword 已去空格并转小写
function filterGroups(groups: ModelOptionGroup[], keyword: string): ModelOptionGroup[] {
  if (!keyword) return groups;
  return groups
    .map((group) => {
      const providerMatch =
        group.providerName.toLowerCase().includes(keyword) || group.providerId.toLowerCase().includes(keyword);
      const matchedItems = providerMatch
        ? group.items
        : group.items.filter((item) => item.label.toLowerCase().includes(keyword));
      return { ...group, items: matchedItems };
    })
    .filter((group) => group.items.length > 0);
}

const toKeyword = (text: string) => text.trim().toLowerCase();

/**
 * 按平台分组、可搜索的模型下拉（Popover + Command）。
 * - 关键词同时匹配平台名 / 平台 ID（命中则整组保留）与模型名；
 * - 方向键移动高亮、回车选中（中文输入法组合态下回车不会误选）、Esc 关闭并把焦点还给触发按钮；
 * - 触发按钮上按 ↑ / ↓ 直接展开；空间不足时自动向上弹出。
 */
export default function SearchableModelSelect({
  value,
  groups,
  fallbackLabel = '',
  placeholder = '请选择可用模型',
  emptyPlaceholder = '暂无可选模型，请先配置平台密钥并拉取模型',
  emptyActionLabel,
  onEmptyAction,
  searchPlaceholder = '按平台或模型名称筛选...',
  disabled = false,
  isInvalidSelection = false,
  ariaLabel,
  onChange,
  renderProviderIcon,
}: SearchableModelSelectProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  // cmdk 的高亮项（受控），取值为选项的 value
  const [highlighted, setHighlighted] = useState('');
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const totalCount = useMemo(() => groups.reduce((acc, g) => acc + g.items.length, 0), [groups]);

  const selectedEntry = useMemo(() => {
    if (!value) return null;
    for (const group of groups) {
      const item = group.items.find((it) => it.value === value);
      if (item) return { group, item };
    }
    return null;
  }, [groups, value]);

  const keyword = toKeyword(query);

  const filteredGroups = useMemo(() => filterGroups(groups, keyword), [groups, keyword]);

  const matchCount = useMemo(() => filteredGroups.reduce((acc, g) => acc + g.items.length, 0), [filteredGroups]);

  // 高亮只在两个时机重置：打开时高亮当前选中项，关键词变化后高亮第一个匹配项。
  // 不随父组件重渲染（groups 换成新数组）重置，用方向键移动到的高亮不会被拉回去
  const initialHighlight = (nextKeyword: string) => {
    const list = filterGroups(groups, nextKeyword);
    const firstMatch = list[0]?.items[0]?.value ?? '';
    if (nextKeyword) return firstMatch;
    return list.some((g) => g.items.some((it) => it.value === value)) ? value : firstMatch;
  };

  const handleOpenChange = (next: boolean) => {
    if (disabled && next) return;
    setOpen(next);
    if (next) setHighlighted(initialHighlight(''));
    else setQuery('');
  };

  const handleQueryChange = (nextQuery: string) => {
    setQuery(nextQuery);
    setHighlighted(initialHighlight(toKeyword(nextQuery)));
  };

  const handleSelect = (nextValue: string) => {
    onChange(nextValue);
    handleOpenChange(false);
  };

  const triggerDisplayText = selectedEntry
    ? selectedEntry.item.label
    : value && fallbackLabel
      ? fallbackLabel
      : totalCount > 0
        ? placeholder
        : emptyPlaceholder;

  const triggerTitle = selectedEntry
    ? `${selectedEntry.group.providerName} · ${selectedEntry.item.label}`
    : triggerDisplayText;

  const isPlaceholder = !selectedEntry && !(value && fallbackLabel);
  const showWarningStyle = Boolean(isInvalidSelection && value && !selectedEntry);

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="secondary"
          role="combobox"
          disabled={disabled}
          aria-label={ariaLabel}
          aria-expanded={open}
          title={triggerTitle}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && !open) {
              event.preventDefault();
              handleOpenChange(true);
            }
          }}
          className={cn(
            'w-full justify-between gap-2 pr-2.5 pl-3 font-normal text-foreground',
            'data-[state=open]:border-ring',
            'disabled:bg-muted disabled:text-muted-foreground disabled:opacity-100',
            isPlaceholder && 'text-muted-foreground',
            showWarningStyle &&
              'border-warning-border text-warning-strong hover:not-disabled:border-warning-border hover:not-disabled:text-warning-strong',
          )}
        >
          <span className="flex min-w-0 flex-1 items-center gap-1.75">
            {selectedEntry && renderProviderIcon && (
              <span className="inline-flex shrink-0 items-center">
                {renderProviderIcon(selectedEntry.group.providerId, selectedEntry.group.isBuiltin)}
              </span>
            )}
            <span className="truncate">{triggerDisplayText}</span>
          </span>
          <ChevronDown
            aria-hidden="true"
            className={cn(
              'size-3.75 text-muted-foreground transition-transform',
              open && 'rotate-180 text-primary',
            )}
          />
        </Button>
      </PopoverTrigger>

      <PopoverContent
        align="start"
        className="flex w-(--radix-popover-trigger-width) min-w-64 flex-col overflow-hidden p-0"
        onOpenAutoFocus={(event) => {
          // 有选项时把焦点放进搜索框；没有选项时停在面板上
          if (totalCount > 0) {
            event.preventDefault();
            searchInputRef.current?.focus();
          }
        }}
      >
        <Command shouldFilter={false} value={highlighted} onValueChange={setHighlighted} loop={false}>
          {totalCount > 0 && (
            <CommandInput
              ref={searchInputRef}
              value={query}
              onValueChange={handleQueryChange}
              placeholder={searchPlaceholder}
              aria-label="筛选平台或模型"
              wrapperClassName="bg-muted/50"
              onKeyDown={(event) => {
                // Tab 离开时关闭面板，焦点回到触发按钮（再按一次 Tab 到下一个控件）
                if (event.key === 'Tab') handleOpenChange(false);
              }}
            >
              {query && (
                <span className="flex shrink-0 items-center gap-1">
                  <span className="text-2xs text-muted-foreground tabular-nums">
                    {matchCount}/{totalCount}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label="清空筛选"
                    onClick={() => {
                      handleQueryChange('');
                      searchInputRef.current?.focus();
                    }}
                  >
                    <X />
                  </Button>
                </span>
              )}
            </CommandInput>
          )}

          <CommandList className="max-h-65 p-1">
            {totalCount === 0 ? (
              <div className="flex flex-col items-center gap-1.5 px-3 py-4.5 text-center text-xs text-muted-foreground">
                <span>{emptyPlaceholder}</span>
                {emptyActionLabel && onEmptyAction && (
                  <Button
                    type="button"
                    variant="link"
                    size="sm"
                    className="text-xs"
                    onClick={() => {
                      handleOpenChange(false);
                      onEmptyAction();
                    }}
                  >
                    {emptyActionLabel}
                  </Button>
                )}
              </div>
            ) : matchCount === 0 ? (
              <div className="flex flex-col items-center gap-1.5 px-3 py-4.5 text-center text-xs text-muted-foreground">
                <span>无匹配「{query.trim()}」的模型</span>
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  className="text-xs"
                  onClick={() => {
                    handleQueryChange('');
                    searchInputRef.current?.focus();
                  }}
                >
                  清空筛选
                </Button>
              </div>
            ) : (
              filteredGroups.map((group) => (
                <CommandGroup
                  key={group.providerId}
                  className="p-0 not-first:mt-1 not-first:border-t not-first:border-muted not-first:pt-1"
                  heading={
                    <span className="flex items-center justify-between gap-1.5">
                      <span className="flex min-w-0 items-center gap-1.5 truncate">
                        {renderProviderIcon && renderProviderIcon(group.providerId, group.isBuiltin)}
                        <span className="truncate">{group.providerName}</span>
                      </span>
                      <span className="shrink-0 font-medium tabular-nums">{group.items.length}</span>
                    </span>
                  }
                >
                  {group.items.map((item) => {
                    const isSelected = item.value === value;
                    return (
                      <CommandItem
                        key={item.value}
                        value={item.value}
                        title={`${group.providerName} · ${item.label}`}
                        data-checked={isSelected || undefined}
                        onSelect={() => handleSelect(item.value)}
                        className="justify-between data-[checked=true]:bg-primary-soft data-[checked=true]:font-semibold data-[checked=true]:text-primary-strong"
                      >
                        <span className="truncate">{item.label}</span>
                        {isSelected && <Check aria-hidden="true" className="text-primary" />}
                      </CommandItem>
                    );
                  })}
                </CommandGroup>
              ))
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
