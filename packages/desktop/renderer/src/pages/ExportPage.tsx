import { useState, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Download,
  FileText,
  Archive,
  CheckCircle2,
  Clock,
  AlertTriangle,
  PenTool,
  ShieldCheck,
  Settings,
  ArrowRight,
  RefreshCw,
  BookOpen,
} from 'lucide-react';
import {
  generateApi,
  formatApi,
  getApiErrorMessage,
  type ChapterInfo,
} from '../services/api';
import { useAppStore } from '../stores/appStore';
import StepHeader from '../components/common/StepHeader';

const DEFAULT_TEMPLATE_NAME = '通用标准标书';
const BUILTIN_TEMPLATE_NAMES = ['通用标准标书', '政府采购标书', '工程建设标书'];

function isChapterGenerated(ch: ChapterInfo): boolean {
  return ch.status === 'generated' || ch.status === 'done' || (ch.word_count || 0) > 0;
}

interface TemplateCardOption {
  value: string;
  title: string;
  tag: string;
  desc: string;
}

export default function ExportPage() {
  const navigate = useNavigate();
  const { currentProjectId, projects, setCurrentProject } = useAppStore();
  const selectedProjectId = currentProjectId || '';

  const [chapters, setChapters] = useState<ChapterInfo[]>([]);
  const [chaptersLoading, setChaptersLoading] = useState(false);
  const [chaptersError, setChaptersError] = useState('');
  const [chaptersLoaded, setChaptersLoaded] = useState(false);

  const [templates, setTemplates] = useState<Array<{ name: string; description: string }>>([]);
  const [exportTemplate, setExportTemplate] = useState<string>(DEFAULT_TEMPLATE_NAME);
  const [exportingType, setExportingType] = useState<'docx' | 'pdf' | 'zip' | null>(null);
  const [exportMsg, setExportMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const loadTemplates = useCallback(async () => {
    try {
      const res = await formatApi.listTemplates();
      setTemplates(res.data.templates || []);
    } catch (e) {
      console.error('加载模板列表失败', e);
    }
  }, []);

  const loadChapters = useCallback(async (projectId: string) => {
    if (!projectId) {
      setChapters([]);
      setChaptersLoaded(false);
      setChaptersError('');
      return;
    }
    setChaptersLoading(true);
    setChaptersError('');
    try {
      const res = await generateApi.listChapters(projectId);
      const list = Array.isArray(res.data?.chapters) ? res.data.chapters : [];
      setChapters([...list].sort((a, b) => a.sort_order - b.sort_order));
      setChaptersLoaded(true);
    } catch (e) {
      setChapters([]);
      setChaptersLoaded(false);
      setChaptersError(getApiErrorMessage(e, '加载项目章节失败'));
    } finally {
      setChaptersLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadTemplates();
  }, [loadTemplates]);

  useEffect(() => {
    setExportMsg(null);
    void loadChapters(selectedProjectId);
  }, [selectedProjectId, loadChapters]);

  const handleExportProjectFile = async (kind: 'docx' | 'pdf' | 'zip') => {
    if (!selectedProjectId) return;
    setExportingType(kind);
    setExportMsg(null);
    try {
      const res = kind === 'pdf'
        ? await generateApi.exportPdf(selectedProjectId, exportTemplate)
        : kind === 'zip'
          ? await generateApi.exportPackage(selectedProjectId, exportTemplate, true)
          : await generateApi.exportDocx(selectedProjectId, exportTemplate);

      const mimeType = kind === 'pdf'
        ? 'application/pdf'
        : kind === 'zip'
          ? 'application/zip'
          : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
      const ext = kind === 'pdf' ? 'pdf' : kind === 'zip' ? 'zip' : 'docx';

      const blob = new Blob([res.data as unknown as BlobPart], { type: mimeType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const proj = projects.find(p => p.id === selectedProjectId);
      a.href = url;
      a.download = `${proj?.name || '投标文件'}.${ext}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 3000);

      const stats = String(res.headers?.['x-generated-chapters'] || '');
      const [done, total] = stats.split('/');
      const kindLabel = kind === 'pdf' ? 'PDF' : kind === 'zip' ? 'ZIP 压缩包（含 Word + PDF）' : 'Word';
      let text = done && total
        ? `${kindLabel}导出成功：已包含 ${done}/${total} 章${done !== total ? '（未生成正文的章节未包含）' : ''}`
        : `${kindLabel}导出成功`;
      const pdfPages = res.headers?.['x-pdf-pages'];
      if (kind === 'pdf' && pdfPages) {
        text += `，共 ${pdfPages} 页`;
      }
      text += `，文件 ${(blob.size / 1024).toFixed(0)} KB，已保存到默认下载目录`;
      const rawWarning = res.headers?.['x-format-warning'];
      if (rawWarning) {
        try { text += `。注意：${decodeURIComponent(String(rawWarning))}`; } catch { /* 忽略解码失败 */ }
      }
      setExportMsg({ type: 'success', text });
    } catch (e: unknown) {
      let msg = '';
      const err = e as { response?: { status?: number; data?: unknown } };
      if (err?.response?.data instanceof Blob) {
        try {
          const text = await err.response.data.text();
          try {
            const parsed = JSON.parse(text) as { detail?: string };
            msg = parsed.detail || text.slice(0, 200);
          } catch {
            msg = text.slice(0, 200) || `导出失败 (HTTP ${err.response?.status ?? '未知'})`;
          }
        } catch {
          msg = `导出失败 (HTTP ${err.response?.status ?? '未知'})`;
        }
      } else {
        msg = getApiErrorMessage(e, '导出失败');
      }
      setExportMsg({ type: 'error', text: msg });
    } finally {
      setExportingType(null);
    }
  };

  const totalChapters = chapters.length;
  const generatedChapters = chapters.filter(isChapterGenerated);
  const generatedCount = generatedChapters.length;
  const pendingCount = totalChapters - generatedCount;
  const totalWords = generatedChapters.reduce((sum, ch) => sum + (ch.word_count || 0), 0);
  const completionPct = totalChapters > 0 ? Math.round((generatedCount / totalChapters) * 100) : 0;

  const customTemplates = templates.filter(t => !BUILTIN_TEMPLATE_NAMES.includes(t.name));
  const exportDisabled = !!exportingType || !selectedProjectId || (chaptersLoaded && generatedCount === 0);

  const templateOptions: TemplateCardOption[] = [
    {
      value: '通用标准标书',
      title: '通用标准标书',
      tag: '推荐',
      desc: '仿宋小四正文+黑体标题+五号表格，通用商务与技术标规范',
    },
    {
      value: '政府采购标书',
      title: '政府采购标书',
      tag: '政采',
      desc: 'GB/T 9704公文版心+黑楷仿宋分级+五号页码表格，政采与公文规范',
    },
    {
      value: '工程建设标书',
      title: '工程建设标书',
      tag: '工程',
      desc: '宋体紧凑正文(23磅)+黑体标题+五号宽表小五页码，施工组织与工程规范',
    },
    ...customTemplates.map((t) => ({
      value: t.name,
      title: t.name,
      tag: '自定义',
      desc: t.description && !t.description.startsWith('自定义模板:')
        ? t.description
        : '自定义排版样式模板',
    })),
    {
      value: 'none',
      title: '不排版（原始内容）',
      tag: '原样组装',
      desc: '保留原始章节结构直接合并，便于本地自由二次精调',
    },
  ];

  return (
    <div className="bm-page">
      <div style={{ marginBottom: '-16px' }}>
        <StepHeader
          step={3}
          title="标书导出"
          subtitle="汇总当前项目章节完成情况，选择版式模板一键组装导出 Word / PDF / 压缩包"
          color="#0f766e"
        />
      </div>

      {/* Section A: 章节完成度核对 */}
      <section aria-label="章节完成度核对" className="bm-card bm-card-pad">
        <div className="bm-card-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <h3 className="bm-section-title">
              <BookOpen size={16} color="var(--color-primary)" />
              <span>一、章节完成度核对</span>
            </h3>
            {selectedProjectId && totalChapters > 0 && (
              <span className={`bm-badge ${completionPct === 100 ? 'bm-badge-success' : 'bm-badge-primary'}`}>
                完成度 {completionPct}%
              </span>
            )}
          </div>

          <div className="bm-filter-bar">
            {selectedProjectId && (
              <button
                type="button"
                onClick={() => void loadChapters(selectedProjectId)}
                disabled={chaptersLoading}
                className="bm-btn bm-btn-secondary bm-btn-sm"
              >
                <RefreshCw size={13} />
                <span>{chaptersLoading ? '刷新中...' : '刷新章节状态'}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => navigate('/generate')}
              className="bm-btn bm-btn-secondary bm-btn-sm"
            >
              <PenTool size={13} />
              <span>返回投标生成</span>
            </button>
          </div>
        </div>

        {!selectedProjectId ? (
          <div
            className="bm-empty"
            style={{
              background: 'var(--color-surface-subtle)',
              borderRadius: '10px',
              border: '1px dashed var(--color-border-strong)',
            }}
          >
            <BookOpen size={28} color="var(--color-text-muted)" style={{ marginBottom: '10px' }} />
            <div style={{ fontSize: '13.5px', fontWeight: 500, color: 'var(--color-text-body)', marginBottom: '4px' }}>
              尚未选择投标项目
            </div>
            <div style={{ fontSize: '13px', color: 'var(--color-text-secondary)' }}>
              请先在顶部导航栏的「项目」下拉框中选择需要导出的投标项目，系统将自动汇总该项目已生成的标书章节进度。
            </div>
          </div>
        ) : chaptersLoading ? (
          <div className="bm-empty" style={{ padding: '28px 20px' }}>
            <div style={{ fontSize: '13px', color: 'var(--color-text-secondary)' }}>
              正在加载项目章节完成情况...
            </div>
          </div>
        ) : chaptersError ? (
          <div className="bm-callout bm-callout-danger">
            <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
            <span>{chaptersError}</span>
          </div>
        ) : (
          <>
            {/* 3 张纯白人因 KPI 指标卡 */}
            <div className="bm-kpi-grid bm-kpi-grid-3" style={{ marginBottom: '16px' }}>
              <div className={`bm-kpi-card ${completionPct === 100 ? 'bm-kpi-accent-success' : 'bm-kpi-accent-primary'}`}>
                <div className="bm-kpi-head">
                  <span className="bm-kpi-label">已生成章节</span>
                  <span
                    className="bm-kpi-icon"
                    style={{
                      background: completionPct === 100 ? 'var(--color-success-light)' : 'var(--color-primary-light)',
                      color: completionPct === 100 ? 'var(--color-success)' : 'var(--color-primary)',
                    }}
                  >
                    <CheckCircle2 size={15} />
                  </span>
                </div>
                <div className="bm-kpi-value">
                  {generatedCount}{' '}
                  <span style={{ fontSize: '14px', fontWeight: 500, color: 'var(--color-text-secondary)' }}>
                    / {totalChapters} 章
                  </span>
                </div>
                <div
                  style={{
                    height: '5px',
                    background: 'var(--color-surface-muted)',
                    borderRadius: '999px',
                    overflow: 'hidden',
                    marginTop: '2px',
                  }}
                >
                  <div
                    style={{
                      width: `${completionPct}%`,
                      height: '100%',
                      borderRadius: '999px',
                      background: completionPct === 100 ? 'var(--color-success)' : 'var(--color-primary)',
                      transition: 'width 0.25s ease',
                    }}
                  />
                </div>
              </div>

              <div className="bm-kpi-card bm-kpi-accent-neutral">
                <div className="bm-kpi-head">
                  <span className="bm-kpi-label">累计正文字数</span>
                  <span
                    className="bm-kpi-icon"
                    style={{ background: 'var(--color-surface-muted)', color: 'var(--color-text-body)' }}
                  >
                    <FileText size={15} />
                  </span>
                </div>
                <div className="bm-kpi-value">
                  {totalWords.toLocaleString()}{' '}
                  <span style={{ fontSize: '13px', fontWeight: 500, color: 'var(--color-text-secondary)' }}>字</span>
                </div>
                <div className="bm-kpi-meta">
                  {generatedCount > 0
                    ? `平均每章约 ${Math.round(totalWords / generatedCount).toLocaleString()} 字`
                    : '暂无已生成正文'}
                </div>
              </div>

              <div className={`bm-kpi-card ${pendingCount > 0 ? 'bm-kpi-accent-warning' : 'bm-kpi-accent-success'}`}>
                <div className="bm-kpi-head">
                  <span className="bm-kpi-label">待完成章节</span>
                  <span
                    className="bm-kpi-icon"
                    style={{
                      background: pendingCount > 0 ? 'var(--color-warning-light)' : 'var(--color-success-light)',
                      color: pendingCount > 0 ? 'var(--color-warning)' : 'var(--color-success)',
                    }}
                  >
                    {pendingCount > 0 ? <Clock size={15} /> : <CheckCircle2 size={15} />}
                  </span>
                </div>
                <div
                  className="bm-kpi-value"
                  style={{ color: pendingCount > 0 ? 'var(--color-warning)' : 'var(--color-success)' }}
                >
                  {pendingCount}{' '}
                  <span style={{ fontSize: '13px', fontWeight: 500, color: 'var(--color-text-secondary)' }}>章</span>
                </div>
                <div className="bm-kpi-meta">
                  {pendingCount > 0 ? '导出时仅组装已生成正文的章节' : '全部章节正文已就绪'}
                </div>
              </div>
            </div>

            {generatedCount === 0 ? (
              <div
                className="bm-callout bm-callout-warning"
                style={{ alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '14px' }}
              >
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', flex: '1 1 280px' }}>
                  <AlertTriangle size={17} style={{ flexShrink: 0, marginTop: '2px' }} />
                  <div>
                    <div style={{ fontSize: '13.5px', fontWeight: 600, marginBottom: '2px' }}>
                      {totalChapters === 0 ? '当前项目尚未创建大纲或章节' : '当前项目尚未生成任何章节正文'}
                    </div>
                    <div style={{ fontSize: '12.5px', lineHeight: 1.55 }}>
                      请先前往「Step 2 投标生成」编排大纲并生成至少 1 个章节的正文内容，完成后即可在此套用模板一键组装导出 Word / PDF。
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => navigate('/generate')}
                  className="bm-btn bm-btn-primary bm-btn-sm"
                  style={{ flexShrink: 0 }}
                >
                  <span>前往投标生成</span>
                  <ArrowRight size={13} />
                </button>
              </div>
            ) : (
              <>
                {pendingCount > 0 && (
                  <div className="bm-callout bm-callout-warning" style={{ marginBottom: '12px' }}>
                    <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
                    <span>
                      当前还有 {pendingCount} 个章节待生成，直接导出时仅组装已生成正文的 {generatedCount} 个章节；您也可以先返回「投标生成」补齐后再导出。
                    </span>
                  </div>
                )}

                <div className="bm-table-wrap" style={{ maxHeight: '280px', overflowY: 'auto' }}>
                  <table className="bm-table">
                    <thead>
                      <tr>
                        <th style={{ width: '68px' }}>序号</th>
                        <th>章节标题</th>
                        <th style={{ width: '120px', textAlign: 'right' }}>正文字数</th>
                        <th style={{ width: '112px', textAlign: 'right' }}>完成状态</th>
                      </tr>
                    </thead>
                    <tbody>
                      {chapters.map((ch, idx) => {
                        const done = isChapterGenerated(ch);
                        return (
                          <tr key={ch.id}>
                            <td style={{ fontVariantNumeric: 'tabular-nums', color: 'var(--color-text-secondary)', fontWeight: 600 }}>
                              {String(idx + 1).padStart(2, '0')}
                            </td>
                            <td style={{ fontWeight: done ? 500 : 400, color: done ? 'var(--color-text)' : 'var(--color-text-secondary)' }}>
                              {ch.title}
                            </td>
                            <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', color: done ? 'var(--color-text-body)' : 'var(--color-text-muted)' }}>
                              {done ? `${(ch.word_count || 0).toLocaleString()} 字` : '-'}
                            </td>
                            <td style={{ textAlign: 'right' }}>
                              {done ? (
                                <span className="bm-badge bm-badge-success">
                                  <CheckCircle2 size={12} />
                                  已生成
                                </span>
                              ) : (
                                <span className="bm-badge bm-badge-neutral">
                                  <Clock size={12} />
                                  待生成
                                </span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </>
        )}
      </section>

      {/* Section B: 版式模板选择与导出操作 */}
      <section aria-label="版式模板选择与导出操作" className="bm-card bm-card-pad">
        <div className="bm-card-header" style={{ marginBottom: '8px' }}>
          <h3 className="bm-section-title">
            <Download size={16} color="var(--color-primary)" />
            <span>二、选择排版样式与一键导出</span>
          </h3>
          <button
            type="button"
            onClick={() => navigate('/format?tab=config')}
            className="bm-btn bm-btn-ghost bm-btn-sm"
          >
            <Settings size={13} />
            <span>管理或自定义排版样式模板</span>
            <ArrowRight size={12} />
          </button>
        </div>

        <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', lineHeight: 1.65, marginBottom: '16px' }}>
          按所选标书模板一键组装并正式排版：自动生成文档标题、目录（TOC）、多级标题层级、正文首行缩进、跨页重复表头、居中页脚页码并嵌入已绑定的 AI 配图；导出 PDF 同步保留中文字体、版心与大纲书签。
        </p>

        {/* 版式模板卡片单选组 */}
        <div style={{ marginBottom: '18px' }}>
          <span className="bm-label" style={{ marginBottom: '8px' }}>
            排版样式模板
          </span>
          <div
            role="radiogroup"
            aria-label="排版样式模板"
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))',
              gap: '10px',
            }}
          >
            {templateOptions.map((opt) => {
              const isSelected = exportTemplate === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  onClick={() => {
                    setExportTemplate(opt.value);
                    setExportMsg(null);
                  }}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '6px',
                    padding: '12px 14px',
                    borderRadius: '10px',
                    border: isSelected ? '1.5px solid var(--color-primary)' : '1px solid var(--color-border)',
                    background: isSelected ? '#f8fbff' : 'var(--color-surface)',
                    boxShadow: isSelected ? '0 0 0 3px rgba(37, 99, 235, 0.10)' : 'var(--shadow-xs)',
                    cursor: 'pointer',
                    textAlign: 'left',
                    transition: 'all var(--transition-fast)',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', width: '100%' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                      <span
                        aria-hidden="true"
                        style={{
                          width: '15px',
                          height: '15px',
                          borderRadius: '50%',
                          border: isSelected ? '4.5px solid var(--color-primary)' : '1.5px solid var(--color-border-strong)',
                          background: 'var(--color-surface)',
                          flexShrink: 0,
                          transition: 'all var(--transition-fast)',
                        }}
                      />
                      <span
                        style={{
                          fontSize: '13.5px',
                          fontWeight: 600,
                          color: isSelected ? 'var(--color-primary)' : 'var(--color-text)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {opt.title}
                      </span>
                    </div>
                    <span className={`bm-badge ${isSelected ? 'bm-badge-primary' : 'bm-badge-neutral'}`} style={{ height: '20px', fontSize: '11.5px' }}>
                      {opt.tag}
                    </span>
                  </div>
                  <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', lineHeight: 1.5, paddingLeft: '23px' }}>
                    {opt.desc}
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {/* 导出操作区：明确单一主次层级 */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
            gap: '12px',
          }}
        >
          {/* 核心主导出：Word (.docx) */}
          <div
            style={{
              padding: '14px 16px',
              borderRadius: '10px',
              border: '1px solid var(--color-primary-border)',
              background: '#f8fbff',
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between',
              gap: '12px',
            }}
          >
            <div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', marginBottom: '4px' }}>
                <span style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)' }}>Word 正式标书</span>
                <span className="bm-badge bm-badge-primary">主交付格式</span>
              </div>
              <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', lineHeight: 1.5 }}>
                生成完整可编辑 .docx，支持后续签章与本地微调
              </div>
            </div>
            <button
              type="button"
              onClick={() => handleExportProjectFile('docx')}
              disabled={exportDisabled}
              className="bm-btn bm-btn-primary bm-btn-lg"
              style={{ width: '100%' }}
            >
              <Download size={16} />
              <span>{exportingType === 'docx' ? '导出 Word 中...' : '导出 Word (.docx)'}</span>
            </button>
          </div>

          {/* 次级导出：PDF */}
          <div
            style={{
              padding: '14px 16px',
              borderRadius: '10px',
              border: '1px solid var(--color-border)',
              background: 'var(--color-surface)',
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between',
              gap: '12px',
            }}
          >
            <div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', marginBottom: '4px' }}>
                <span style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)' }}>定稿 PDF 文档</span>
                <span className="bm-badge bm-badge-neutral">带大纲书签</span>
              </div>
              <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', lineHeight: 1.5 }}>
                锁定版心与中文字体，适合电子招投标平台直接上传
              </div>
            </div>
            <button
              type="button"
              onClick={() => handleExportProjectFile('pdf')}
              disabled={exportDisabled}
              className="bm-btn bm-btn-soft bm-btn-lg"
              style={{ width: '100%' }}
            >
              <FileText size={16} />
              <span>{exportingType === 'pdf' ? '导出 PDF 中...' : '导出 PDF (.pdf)'}</span>
            </button>
          </div>

          {/* 次级导出：ZIP 归档 */}
          <div
            style={{
              padding: '14px 16px',
              borderRadius: '10px',
              border: '1px solid var(--color-border)',
              background: 'var(--color-surface)',
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between',
              gap: '12px',
            }}
          >
            <div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', marginBottom: '4px' }}>
                <span style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)' }}>归档压缩包</span>
                <span className="bm-badge bm-badge-neutral">Word + PDF</span>
              </div>
              <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', lineHeight: 1.5 }}>
                一次性打包双格式交付件，便于内部审阅与归档留存
              </div>
            </div>
            <button
              type="button"
              onClick={() => handleExportProjectFile('zip')}
              disabled={exportDisabled}
              className="bm-btn bm-btn-secondary bm-btn-lg"
              style={{ width: '100%' }}
            >
              <Archive size={16} />
              <span>{exportingType === 'zip' ? '打包导出中...' : '打包下载 ZIP'}</span>
            </button>
          </div>
        </div>

        {exportMsg && (
          <div
            className={`bm-callout ${exportMsg.type === 'success' ? 'bm-callout-success' : 'bm-callout-danger'}`}
            style={{ marginTop: '14px' }}
          >
            {exportMsg.type === 'success' ? (
              <CheckCircle2 size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
            ) : (
              <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
            )}
            <span>{exportMsg.text}</span>
          </div>
        )}
      </section>

      {/* Section C: 紧凑清爽的交标前合规体检关联卡片 */}
      <section
        aria-label="交标前合规体检"
        className="bm-card bm-card-pad-sm"
        style={{
          position: 'relative',
          overflow: 'hidden',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '16px',
          flexWrap: 'wrap',
        }}
      >
        <div
          aria-hidden="true"
          style={{
            position: 'absolute',
            left: 0,
            top: 0,
            bottom: 0,
            width: '3px',
            background: 'var(--color-warning)',
          }}
        />
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flex: '1 1 280px', minWidth: 0 }}>
          <div
            style={{
              width: '34px',
              height: '34px',
              borderRadius: '9px',
              background: 'var(--color-warning-light)',
              border: '1px solid var(--color-warning-border)',
              color: 'var(--color-warning)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <ShieldCheck size={17} />
          </div>
          <div style={{ minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginBottom: '2px' }}>
              <span style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)' }}>
                交标前合规体检（可选）
              </span>
              <span className="bm-badge bm-badge-neutral">不阻塞直接导出</span>
            </div>
            <p style={{ fontSize: '12.5px', color: 'var(--color-text-secondary)', margin: 0, lineHeight: 1.5 }}>
              可在递交前对照招标文件核查 ★/▲ 强制参数响应、废标红线、报价逻辑与跨章节一致性。
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => {
            if (selectedProjectId) {
              setCurrentProject(selectedProjectId);
              navigate(`/check?mode=project&projectId=${encodeURIComponent(selectedProjectId)}`);
            } else {
              navigate('/check?mode=project');
            }
          }}
          className="bm-btn bm-btn-secondary bm-btn-sm"
          style={{ flexShrink: 0 }}
        >
          <span>审查本项目已生成标书</span>
          <ArrowRight size={13} />
        </button>
      </section>
    </div>
  );
}
