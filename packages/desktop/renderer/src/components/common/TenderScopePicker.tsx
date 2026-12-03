import { useEffect, useMemo, useState } from 'react';
import { BookOpen, FileText, ListTree, Plus } from 'lucide-react';
import type { InterpretDocumentItem, InterpretSectionItem } from '@/services/api';
import {
  buildScopeInstruction,
  formatPageCountLabel,
  formatPageRangeLabel,
} from '@/utils/tenderStructure';
import Tooltip from '@/components/common/Tooltip';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { cn } from '@/lib/utils';

export interface TenderScopePickerProps {
  documents: InterpretDocumentItem[];
  sections?: InterpretSectionItem[];
  mode: 'outline' | 'content';
  disabled?: boolean;
  compact?: boolean;
  className?: string;
  onInsert: (instruction: string) => void;
}

const NO_SECTION_VALUE = '__none__';

export default function TenderScopePicker({
  documents,
  sections = [],
  mode,
  disabled = false,
  compact = false,
  className,
  onInsert,
}: TenderScopePickerProps) {
  const usableDocs = useMemo(
    () => documents.filter((d) => String(d.type || '').toLowerCase() !== 'bid'),
    [documents],
  );

  const [selectedDocId, setSelectedDocId] = useState<string>(() => usableDocs[0]?.id || '');
  const [selectedSectionKey, setSelectedSectionKey] = useState<string>(NO_SECTION_VALUE);
  const [pageStartInput, setPageStartInput] = useState<string>('');
  const [pageEndInput, setPageEndInput] = useState<string>('');

  useEffect(() => {
    if (usableDocs.length === 0) {
      setSelectedDocId('');
      setSelectedSectionKey(NO_SECTION_VALUE);
      return;
    }
    if (!usableDocs.some((d) => d.id === selectedDocId)) {
      setSelectedDocId(usableDocs[0].id);
      setSelectedSectionKey(NO_SECTION_VALUE);
      setPageStartInput('');
      setPageEndInput('');
    }
  }, [usableDocs, selectedDocId]);

  const activeDoc = useMemo(
    () => usableDocs.find((d) => d.id === selectedDocId) || usableDocs[0] || null,
    [usableDocs, selectedDocId],
  );

  const matchedSections = useMemo(() => {
    if (!activeDoc || sections.length === 0) return [];
    const byDoc = sections.filter(
      (s) =>
        (s.doc_id && s.doc_id === activeDoc.id) ||
        (s.file_name && s.file_name === activeDoc.file_name),
    );
    if (byDoc.length > 0) return byDoc;
    if (usableDocs.length === 1) return sections;
    return [];
  }, [activeDoc, sections, usableDocs.length]);

  const activeSection = useMemo(() => {
    if (selectedSectionKey === NO_SECTION_VALUE) return null;
    const idx = Number(selectedSectionKey);
    if (!Number.isInteger(idx) || idx < 0 || idx >= matchedSections.length) return null;
    return matchedSections[idx];
  }, [selectedSectionKey, matchedSections]);

  if (usableDocs.length === 0) {
    return null;
  }

  const parsedStart = pageStartInput.trim() ? Number(pageStartInput.trim()) : null;
  const parsedEnd = pageEndInput.trim() ? Number(pageEndInput.trim()) : null;
  const validStart = parsedStart && Number.isFinite(parsedStart) && parsedStart > 0 ? Math.floor(parsedStart) : null;
  const validEnd = parsedEnd && Number.isFinite(parsedEnd) && parsedEnd > 0 ? Math.floor(parsedEnd) : null;

  const handleSelectSection = (val: string) => {
    setSelectedSectionKey(val);
    if (val === NO_SECTION_VALUE) return;
    const idx = Number(val);
    const sec = Number.isInteger(idx) ? matchedSections[idx] : undefined;
    if (!sec) return;
    if (sec.page_start && sec.page_start > 0) {
      setPageStartInput(String(sec.page_start));
      setPageEndInput(sec.page_end && sec.page_end >= sec.page_start ? String(sec.page_end) : String(sec.page_start));
    }
  };

  const handleInsertIntent = (intent: 'outline_titles' | 'reference') => {
    if (!activeDoc) return;
    const snippet = buildScopeInstruction({
      fileName: activeDoc.file_name,
      pageStart: validStart,
      pageEnd: validEnd,
      sectionTitle: activeSection?.title,
      intent,
    });
    if (snippet) {
      onInsert(snippet);
    }
  };

  const maxPageHint = activeDoc?.page_count && activeDoc.page_count > 0 ? activeDoc.page_count : undefined;

  return (
    <div
      className={cn(
        'flex flex-col gap-2 rounded-md border bg-card/85 px-3 py-2.5',
        compact && 'px-2.5 py-2',
        className,
      )}
      data-slot="tender-scope-picker"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
          <FileText className="size-3.5 shrink-0 text-primary" />
          <span>引用招标文件与页码范围</span>
        </span>
        {activeDoc && (
          <span className="text-2xs text-muted-foreground tabular-nums">
            {formatPageCountLabel(activeDoc.page_count, activeDoc.page_estimated)
              ? `当前文档共 ${formatPageCountLabel(activeDoc.page_count, activeDoc.page_estimated)}`
              : '可留空页码引用整份文件'}
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Select
          value={activeDoc?.id || ''}
          disabled={disabled}
          onValueChange={(nextId) => {
            setSelectedDocId(nextId);
            setSelectedSectionKey(NO_SECTION_VALUE);
            setPageStartInput('');
            setPageEndInput('');
          }}
        >
          <SelectTrigger
            size="sm"
            aria-label="选择引用的招标文件"
            className="w-full min-w-0 sm:w-auto sm:min-w-48 sm:max-w-72"
          >
            <SelectValue placeholder="选择招标文件" />
          </SelectTrigger>
          <SelectContent>
            {usableDocs.map((doc) => {
              const pg = formatPageCountLabel(doc.page_count, doc.page_estimated);
              return (
                <SelectItem key={doc.id} value={doc.id}>
                  <span className="truncate">
                    {doc.file_name}
                    {pg ? `（${pg}）` : ''}
                  </span>
                </SelectItem>
              );
            })}
          </SelectContent>
        </Select>

        {matchedSections.length > 0 && (
          <Select
            value={selectedSectionKey}
            disabled={disabled}
            onValueChange={handleSelectSection}
          >
            <SelectTrigger
              size="sm"
              aria-label="按文档章节快速填充页码"
              className="w-full min-w-0 sm:w-auto sm:min-w-40 sm:max-w-64"
            >
              <SelectValue placeholder="快速选章节（选填）" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NO_SECTION_VALUE}>不限章节（手动指定页码）</SelectItem>
              {matchedSections.slice(0, 80).map((sec, idx) => {
                const range = formatPageRangeLabel(sec.page_start, sec.page_end);
                return (
                  <SelectItem key={`${sec.id || sec.title}-${idx}`} value={String(idx)}>
                    <span className="truncate">
                      {sec.title}
                      {range ? ` (${range})` : ''}
                    </span>
                  </SelectItem>
                );
              })}
            </SelectContent>
          </Select>
        )}

        <div className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
          <span>第</span>
          <Input
            type="number"
            min={1}
            max={maxPageHint ? Math.max(maxPageHint * 2, 9999) : 9999}
            size="sm"
            disabled={disabled}
            value={pageStartInput}
            onChange={(e) => setPageStartInput(e.target.value)}
            placeholder="起"
            aria-label="起始页码"
            className="w-16 text-center tabular-nums"
          />
          <span>页 至 第</span>
          <Input
            type="number"
            min={1}
            max={maxPageHint ? Math.max(maxPageHint * 2, 9999) : 9999}
            size="sm"
            disabled={disabled}
            value={pageEndInput}
            onChange={(e) => setPageEndInput(e.target.value)}
            placeholder="止"
            aria-label="结束页码"
            className="w-16 text-center tabular-nums"
          />
          <span>页</span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {mode === 'outline' && (
            <Tooltip content="自动插入“请按《文件名》第 X 页至第 Y 页的标题作为大纲”指令">
              <Button
                type="button"
                variant="soft"
                size="sm"
                disabled={disabled || !activeDoc}
                onClick={() => handleInsertIntent('outline_titles')}
                className="h-7 px-2.5 text-xs"
              >
                <ListTree className="size-3.5" />
                <span>按该页码范围标题生成大纲</span>
              </Button>
            </Tooltip>
          )}
          <Tooltip content="插入“参考《文件名》第 X 页至第 Y 页”引用指令到下方输入框">
            <Button
              type="button"
              variant={mode === 'content' ? 'soft' : 'secondary'}
              size="sm"
              disabled={disabled || !activeDoc}
              onClick={() => handleInsertIntent('reference')}
              className="h-7 px-2.5 text-xs"
            >
              {mode === 'content' ? <BookOpen className="size-3.5" /> : <Plus className="size-3.5" />}
              <span>插入参考范围</span>
            </Button>
          </Tooltip>
        </div>
      </div>
    </div>
  );
}
