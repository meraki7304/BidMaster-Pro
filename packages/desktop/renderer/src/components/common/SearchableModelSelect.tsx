import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, Search, X } from 'lucide-react';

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

interface FlattenedOption {
  group: ModelOptionGroup;
  item: ModelOptionItem;
}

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
  const [openUpward, setOpenUpward] = useState(false);
  const [query, setQuery] = useState('');
  const [highlightedIndex, setHighlightedIndex] = useState(-1);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const scrollOnHighlightRef = useRef(false);

  const totalCount = useMemo(
    () => groups.reduce((acc, g) => acc + g.items.length, 0),
    [groups],
  );

  const selectedEntry = useMemo<FlattenedOption | null>(() => {
    if (!value) return null;
    for (const group of groups) {
      const item = group.items.find((it) => it.value === value);
      if (item) return { group, item };
    }
    return null;
  }, [groups, value]);

  const keyword = query.trim().toLowerCase();

  const filteredGroups = useMemo(() => {
    if (!keyword) return groups;
    return groups
      .map((group) => {
        const providerMatch =
          group.providerName.toLowerCase().includes(keyword) ||
          group.providerId.toLowerCase().includes(keyword);
        const matchedItems = providerMatch
          ? group.items
          : group.items.filter((item) => item.label.toLowerCase().includes(keyword));
        return { ...group, items: matchedItems };
      })
      .filter((group) => group.items.length > 0);
  }, [groups, keyword]);

  const flatFilteredOptions = useMemo<FlattenedOption[]>(() => {
    const out: FlattenedOption[] = [];
    for (const group of filteredGroups) {
      for (const item of group.items) {
        out.push({ group, item });
      }
    }
    return out;
  }, [filteredGroups]);

  const closePopover = (restoreFocus = false) => {
    setOpen(false);
    setQuery('');
    setHighlightedIndex(-1);
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
  };

  const handleSelect = (nextValue: string) => {
    onChange(nextValue);
    closePopover(true);
  };

  useEffect(() => {
    if (!open) return;

    const updateDirection = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const spaceBelow = window.innerHeight - rect.bottom;
      setOpenUpward(spaceBelow < 280 && rect.top > spaceBelow);
    };
    updateDirection();

    const handleMouseDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        closePopover(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closePopover(true);
      } else if (event.key === 'Tab') {
        closePopover(false);
      }
    };

    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    window.addEventListener('resize', updateDirection);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('resize', updateDirection);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;

    const rafId = requestAnimationFrame(() => {
      if (totalCount > 0) {
        searchInputRef.current?.focus();
      }
      if (value && listRef.current) {
        const selectedEl = listRef.current.querySelector<HTMLElement>('[data-selected="true"]');
        selectedEl?.scrollIntoView({ block: 'nearest' });
      }
    });

    return () => cancelAnimationFrame(rafId);
  }, [open, totalCount, value]);

  useEffect(() => {
    if (!open) return;
    if (flatFilteredOptions.length === 0) {
      setHighlightedIndex(-1);
      return;
    }
    if (keyword) {
      setHighlightedIndex(0);
      return;
    }
    const currentIdx = flatFilteredOptions.findIndex((entry) => entry.item.value === value);
    setHighlightedIndex(currentIdx >= 0 ? currentIdx : 0);
  }, [open, keyword, flatFilteredOptions, value]);

  useEffect(() => {
    if (!open || highlightedIndex < 0 || !listRef.current) return;
    if (!scrollOnHighlightRef.current) return;
    scrollOnHighlightRef.current = false;
    const activeEl = listRef.current.querySelector<HTMLElement>(
      `[data-option-index="${highlightedIndex}"]`,
    );
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [open, highlightedIndex]);

  const handleNavigationKeyDown = (event: React.KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!open) {
        if (!disabled) setOpen(true);
        return;
      }
      if (flatFilteredOptions.length === 0) return;
      scrollOnHighlightRef.current = true;
      setHighlightedIndex((prev) => (prev + 1) % flatFilteredOptions.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) {
        if (!disabled) setOpen(true);
        return;
      }
      if (flatFilteredOptions.length === 0) return;
      scrollOnHighlightRef.current = true;
      setHighlightedIndex((prev) =>
        prev <= 0 ? flatFilteredOptions.length - 1 : prev - 1,
      );
    } else if (event.key === 'Enter' && open) {
      if (highlightedIndex >= 0 && highlightedIndex < flatFilteredOptions.length) {
        event.preventDefault();
        handleSelect(flatFilteredOptions[highlightedIndex].item.value);
      }
    }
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

  let runningOptionIndex = 0;

  return (
    <div ref={rootRef} className="bm-combobox">
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={triggerTitle}
        onClick={() => {
          if (disabled) return;
          if (open) {
            closePopover(false);
          } else {
            setOpen(true);
          }
        }}
        onKeyDown={handleNavigationKeyDown}
        className={`bm-combobox-trigger${open ? ' is-open' : ''}${isPlaceholder ? ' is-placeholder' : ''}`}
        style={
          showWarningStyle
            ? { borderColor: 'var(--color-warning-border)', color: 'var(--color-warning-hover)' }
            : undefined
        }
      >
        <span className="bm-combobox-value">
          {selectedEntry && renderProviderIcon && (
            <span className="bm-combobox-icon">
              {renderProviderIcon(selectedEntry.group.providerId, selectedEntry.group.isBuiltin)}
            </span>
          )}
          <span className="bm-combobox-text">{triggerDisplayText}</span>
        </span>
        <ChevronDown
          size={15}
          className={`bm-combobox-chevron${open ? ' is-open' : ''}`}
          aria-hidden="true"
        />
      </button>

      {open && (
        <div
          className="bm-popover bm-combobox-popover"
          style={openUpward ? { top: 'auto', bottom: 'calc(100% + 6px)' } : undefined}
        >
          {totalCount > 0 && (
            <div className="bm-combobox-search-wrap">
              <div className="bm-search-box" style={{ width: '100%' }}>
                <span className="bm-search-icon">
                  <Search size={13} />
                </span>
                <input
                  ref={searchInputRef}
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={handleNavigationKeyDown}
                  placeholder={searchPlaceholder}
                  aria-label="筛选平台或模型"
                  className="bm-input bm-input-sm"
                  style={{ paddingRight: query ? '62px' : '10px' }}
                />
                {query && (
                  <div className="bm-combobox-search-suffix">
                    <span className="bm-combobox-match-count">
                      {flatFilteredOptions.length}/{totalCount}
                    </span>
                    <button
                      type="button"
                      aria-label="清空筛选"
                      title="清空筛选"
                      onClick={() => {
                        setQuery('');
                        searchInputRef.current?.focus();
                      }}
                      className="bm-combobox-clear"
                    >
                      <X size={12} />
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}

          <div ref={listRef} role="listbox" className="bm-combobox-list">
            {totalCount === 0 ? (
              <div className="bm-combobox-empty">
                <span>{emptyPlaceholder}</span>
                {emptyActionLabel && onEmptyAction && (
                  <button
                    type="button"
                    onClick={() => {
                      closePopover(false);
                      onEmptyAction();
                    }}
                    className="bm-combobox-empty-reset"
                  >
                    {emptyActionLabel}
                  </button>
                )}
              </div>
            ) : flatFilteredOptions.length === 0 ? (
              <div className="bm-combobox-empty">
                <span>无匹配「{query.trim()}」的模型</span>
                <button
                  type="button"
                  onClick={() => {
                    setQuery('');
                    searchInputRef.current?.focus();
                  }}
                  className="bm-combobox-empty-reset"
                >
                  清空筛选
                </button>
              </div>
            ) : (
              filteredGroups.map((group) => (
                <div key={group.providerId} className="bm-combobox-group">
                  <div className="bm-combobox-group-header">
                    <span className="bm-combobox-group-title">
                      {renderProviderIcon && renderProviderIcon(group.providerId, group.isBuiltin)}
                      <span>{group.providerName}</span>
                    </span>
                    <span className="bm-combobox-group-count">{group.items.length}</span>
                  </div>
                  {group.items.map((item) => {
                    const optionIdx = runningOptionIndex++;
                    const isSelected = item.value === value;
                    const isHighlighted = optionIdx === highlightedIndex;
                    return (
                      <button
                        key={item.value}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        data-selected={isSelected ? 'true' : undefined}
                        data-option-index={optionIdx}
                        title={`${group.providerName} · ${item.label}`}
                        onMouseEnter={() => setHighlightedIndex(optionIdx)}
                        onClick={() => handleSelect(item.value)}
                        className={`bm-combobox-option${isSelected ? ' is-selected' : ''}${
                          isHighlighted ? ' is-highlighted' : ''
                        }`}
                      >
                        <span className="bm-combobox-option-label">{item.label}</span>
                        {isSelected && <Check size={14} className="bm-combobox-check" aria-hidden="true" />}
                      </button>
                    );
                  })}
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}
