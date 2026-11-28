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

const BUILTIN_TEMPLATE_NAMES = ['default', 'government', 'engineering'];

function isChapterGenerated(ch: ChapterInfo): boolean {
  return ch.status === 'generated' || ch.status === 'done' || (ch.word_count || 0) > 0;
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
  const [exportTemplate, setExportTemplate] = useState<string>('default');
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

  return (
    <div className="page-fade-in">
      <StepHeader
        step={3}
        title="标书导出"
        subtitle="汇总当前项目章节完成情况，选择版式模板一键组装导出 Word / PDF / 压缩包"
        color="#0f766e"
      />

      {/* Section A: 章节完成度核对 */}
      <div
        style={{
          background: 'var(--color-surface)',
          borderRadius: '12px',
          padding: '22px 24px',
          border: '1px solid var(--color-border)',
          marginBottom: '20px',
        }}
      >
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '12px',
            flexWrap: 'wrap',
            marginBottom: '16px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <BookOpen size={17} color="#0f766e" />
            <h3 style={{ fontSize: '16px', fontWeight: 600, margin: 0 }}>一、章节完成度核对</h3>
            {selectedProjectId && totalChapters > 0 && (
              <span
                style={{
                  fontSize: '11px',
                  padding: '2px 8px',
                  borderRadius: '999px',
                  background: completionPct === 100 ? '#ecfdf5' : '#f0fdfa',
                  color: completionPct === 100 ? '#059669' : '#0f766e',
                  fontWeight: 600,
                }}
              >
                完成度 {completionPct}%
              </span>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            {selectedProjectId && (
              <button
                onClick={() => void loadChapters(selectedProjectId)}
                disabled={chaptersLoading}
                style={{
                  padding: '7px 12px',
                  background: 'white',
                  color: '#475569',
                  border: '1px solid var(--color-border)',
                  borderRadius: '8px',
                  cursor: chaptersLoading ? 'not-allowed' : 'pointer',
                  fontSize: '12px',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '5px',
                }}
              >
                <RefreshCw size={13} /> {chaptersLoading ? '刷新中...' : '刷新章节状态'}
              </button>
            )}
            <button
              onClick={() => navigate('/generate')}
              style={{
                padding: '7px 14px',
                background: '#ecfdf5',
                color: '#059669',
                border: '1px solid #a7f3d0',
                borderRadius: '8px',
                cursor: 'pointer',
                fontSize: '12px',
                fontWeight: 600,
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
              }}
            >
              <PenTool size={13} /> 返回「投标生成」补充或修改正文
            </button>
          </div>
        </div>

        {!selectedProjectId ? (
          <div
            style={{
              padding: '32px 20px',
              textAlign: 'center',
              background: '#f8fafc',
              borderRadius: '10px',
              border: '1px dashed var(--color-border)',
              color: 'var(--color-text-secondary)',
              fontSize: '13px',
            }}
          >
            请先在最上方导航栏的「项目」下拉框中选择需要导出的投标项目，系统将自动汇总该项目已生成的标书章节进度。
          </div>
        ) : chaptersLoading ? (
          <div style={{ padding: '28px', textAlign: 'center', color: 'var(--color-text-secondary)', fontSize: '13px' }}>
            正在加载项目章节完成情况...
          </div>
        ) : chaptersError ? (
          <div
            style={{
              padding: '12px 14px',
              background: '#fef2f2',
              border: '1px solid #fecaca',
              borderRadius: '8px',
              color: '#dc2626',
              fontSize: '13px',
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
            }}
          >
            <AlertTriangle size={15} /> {chaptersError}
          </div>
        ) : (
          <>
            {/* 3 个汇总统计卡片 */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '12px', marginBottom: '16px' }}>
              <div
                style={{
                  padding: '14px 16px',
                  background: '#f0fdfa',
                  border: '1px solid #ccfbf1',
                  borderRadius: '10px',
                }}
              >
                <div style={{ fontSize: '12px', color: '#0f766e', marginBottom: '6px' }}>已生成章节</div>
                <div style={{ fontSize: '24px', fontWeight: 700, color: '#0f766e', lineHeight: 1.1 }}>
                  {generatedCount} <span style={{ fontSize: '14px', fontWeight: 500, color: '#64748b' }}>/ {totalChapters}</span>
                </div>
              </div>

              <div
                style={{
                  padding: '14px 16px',
                  background: '#eff6ff',
                  border: '1px solid #dbeafe',
                  borderRadius: '10px',
                }}
              >
                <div style={{ fontSize: '12px', color: '#1d4ed8', marginBottom: '6px' }}>累计正文字数</div>
                <div style={{ fontSize: '24px', fontWeight: 700, color: '#1d4ed8', lineHeight: 1.1 }}>
                  {totalWords.toLocaleString()} <span style={{ fontSize: '13px', fontWeight: 500, color: '#64748b' }}>字</span>
                </div>
              </div>

              <div
                style={{
                  padding: '14px 16px',
                  background: pendingCount > 0 ? '#fffbeb' : '#ecfdf5',
                  border: `1px solid ${pendingCount > 0 ? '#fde68a' : '#a7f3d0'}`,
                  borderRadius: '10px',
                }}
              >
                <div style={{ fontSize: '12px', color: pendingCount > 0 ? '#b45309' : '#059669', marginBottom: '6px' }}>
                  待完成章节数
                </div>
                <div style={{ fontSize: '24px', fontWeight: 700, color: pendingCount > 0 ? '#d97706' : '#059669', lineHeight: 1.1 }}>
                  {pendingCount} <span style={{ fontSize: '13px', fontWeight: 500, color: '#64748b' }}>章</span>
                </div>
              </div>
            </div>

            {generatedCount === 0 ? (
              <div
                style={{
                  padding: '18px 20px',
                  background: '#fffbeb',
                  border: '1px solid #fde68a',
                  borderRadius: '10px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '16px',
                  flexWrap: 'wrap',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', flex: 1 }}>
                  <AlertTriangle size={18} color="#d97706" style={{ flexShrink: 0, marginTop: '2px' }} />
                  <div>
                    <div style={{ fontSize: '14px', fontWeight: 600, color: '#92400e', marginBottom: '3px' }}>
                      {totalChapters === 0 ? '当前项目尚未创建大纲或章节' : '当前项目尚未生成任何章节正文'}
                    </div>
                    <div style={{ fontSize: '12px', color: '#b45309', lineHeight: 1.6 }}>
                      请先前往「Step 2 投标生成」编排大纲并生成至少 1 个章节的正文内容，完成后即可在此处套用模板一键组装导出 Word / PDF。
                    </div>
                  </div>
                </div>
                <button
                  onClick={() => navigate('/generate')}
                  style={{
                    padding: '8px 16px',
                    background: '#059669',
                    color: 'white',
                    border: 'none',
                    borderRadius: '8px',
                    cursor: 'pointer',
                    fontSize: '13px',
                    fontWeight: 600,
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px',
                    flexShrink: 0,
                  }}
                >
                  前往「投标生成」 <ArrowRight size={14} />
                </button>
              </div>
            ) : (
              <>
                {pendingCount > 0 && (
                  <div
                    style={{
                      marginBottom: '12px',
                      padding: '9px 12px',
                      background: '#fffbeb',
                      border: '1px solid #fde68a',
                      borderRadius: '8px',
                      fontSize: '12px',
                      color: '#92400e',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '6px',
                    }}
                  >
                    <AlertTriangle size={14} color="#d97706" />
                    <span>
                      当前还有 {pendingCount} 个章节待生成，直接导出时仅组装已生成正文的 {generatedCount} 个章节；您也可以先返回「投标生成」补齐后再导出。
                    </span>
                  </div>
                )}

                <div
                  style={{
                    border: '1px solid var(--color-border)',
                    borderRadius: '10px',
                    overflow: 'hidden',
                    maxHeight: '280px',
                    overflowY: 'auto',
                  }}
                >
                  {chapters.map((ch, idx) => {
                    const done = isChapterGenerated(ch);
                    return (
                      <div
                        key={ch.id}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '12px',
                          padding: '10px 14px',
                          borderBottom: idx < chapters.length - 1 ? '1px solid #f1f5f9' : 'none',
                          background: done ? '#ffffff' : '#fafafa',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0, flex: 1 }}>
                          <span
                            style={{
                              width: '22px',
                              height: '22px',
                              borderRadius: '6px',
                              background: done ? '#ecfdf5' : '#f1f5f9',
                              color: done ? '#059669' : '#94a3b8',
                              fontSize: '11px',
                              fontWeight: 700,
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              flexShrink: 0,
                            }}
                          >
                            {idx + 1}
                          </span>
                          <span
                            style={{
                              fontSize: '13px',
                              fontWeight: done ? 500 : 400,
                              color: done ? '#0f172a' : '#64748b',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {ch.title}
                          </span>
                        </div>
                        <span
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '5px',
                            padding: '3px 10px',
                            borderRadius: '999px',
                            fontSize: '11px',
                            fontWeight: 600,
                            flexShrink: 0,
                            background: done ? '#ecfdf5' : '#f1f5f9',
                            color: done ? '#059669' : '#64748b',
                            border: `1px solid ${done ? '#a7f3d0' : '#e2e8f0'}`,
                          }}
                        >
                          {done ? (
                            <>
                              <CheckCircle2 size={12} /> 已生成 · {(ch.word_count || 0).toLocaleString()} 字
                            </>
                          ) : (
                            <>
                              <Clock size={12} /> 待生成
                            </>
                          )}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </>
            )}
          </>
        )}
      </div>

      {/* Section B: 选择排版样式与一键导出 */}
      <div
        style={{
          background: 'var(--color-surface)',
          borderRadius: '12px',
          padding: '22px 24px',
          border: '1px solid var(--color-border)',
          marginBottom: '20px',
        }}
      >
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '12px',
            flexWrap: 'wrap',
            marginBottom: '8px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <Download size={17} color="#0f766e" />
            <h3 style={{ fontSize: '16px', fontWeight: 600, margin: 0 }}>二、选择排版样式与一键导出</h3>
          </div>
          <button
            onClick={() => navigate('/format?tab=config')}
            style={{
              padding: '6px 12px',
              background: '#f8fafc',
              color: '#475569',
              border: '1px solid var(--color-border)',
              borderRadius: '7px',
              cursor: 'pointer',
              fontSize: '12px',
              fontWeight: 500,
              display: 'flex',
              alignItems: 'center',
              gap: '5px',
            }}
          >
            <Settings size={13} /> 管理或自定义排版样式模板 →
          </button>
        </div>

        <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', lineHeight: 1.7, marginBottom: '16px' }}>
          将本项目已生成正文的章节按所选标书模板一键组装并正式排版：自动生成文档大标题、自动目录（TOC）、
          多级标题层级（防倒置与孤行）、正文首行缩进、跨页重复表头表格、居中页脚页码（— 1 —），并自动嵌入章节已绑定的 AI 配图；
          导出 PDF 时同步保留中文字体、版心边距与 PDF 大纲书签。
        </p>

        <div style={{ marginBottom: '16px' }}>
          <label style={{ fontSize: '12px', fontWeight: 600, color: 'var(--color-text-secondary)', display: 'block', marginBottom: '6px' }}>
            排版样式模板
          </label>
          <select
            value={exportTemplate}
            onChange={(e) => { setExportTemplate(e.target.value); setExportMsg(null); }}
            style={{
              width: '100%',
              maxWidth: '420px',
              padding: '9px 12px',
              border: '1px solid var(--color-border)',
              borderRadius: '8px',
              fontSize: '13px',
              background: 'white',
            }}
            title="导出时直接按此模板排版"
          >
            <option value="default">排版：默认标书模板</option>
            <option value="government">排版：政府采购标书</option>
            <option value="engineering">排版：工程标书</option>
            {customTemplates.map((t) => (
              <option key={t.name} value={t.name}>
                排版：{t.description || t.name}
              </option>
            ))}
            <option value="none">不排版（原始内容）</option>
          </select>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '12px' }}>
          <button
            onClick={() => handleExportProjectFile('docx')}
            disabled={exportDisabled}
            style={{
              padding: '13px 16px',
              background: exportDisabled ? '#94a3b8' : '#059669',
              color: 'white',
              border: 'none',
              borderRadius: '10px',
              cursor: exportDisabled ? 'not-allowed' : 'pointer',
              fontSize: '14px',
              fontWeight: 600,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '8px',
              boxShadow: exportDisabled ? 'none' : '0 2px 8px rgba(5,150,105,0.25)',
            }}
          >
            <Download size={16} /> {exportingType === 'docx' ? '导出 Word 中...' : '导出 Word (.docx)'}
          </button>

          <button
            onClick={() => handleExportProjectFile('pdf')}
            disabled={exportDisabled}
            style={{
              padding: '13px 16px',
              background: exportDisabled ? '#94a3b8' : '#2563eb',
              color: 'white',
              border: 'none',
              borderRadius: '10px',
              cursor: exportDisabled ? 'not-allowed' : 'pointer',
              fontSize: '14px',
              fontWeight: 600,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '8px',
              boxShadow: exportDisabled ? 'none' : '0 2px 8px rgba(37,99,235,0.25)',
            }}
          >
            <FileText size={16} /> {exportingType === 'pdf' ? '导出 PDF 中...' : '导出 PDF (.pdf)'}
          </button>

          <button
            onClick={() => handleExportProjectFile('zip')}
            disabled={exportDisabled}
            style={{
              padding: '13px 16px',
              background: exportDisabled ? '#94a3b8' : '#0f766e',
              color: 'white',
              border: 'none',
              borderRadius: '10px',
              cursor: exportDisabled ? 'not-allowed' : 'pointer',
              fontSize: '14px',
              fontWeight: 600,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '8px',
              boxShadow: exportDisabled ? 'none' : '0 2px 8px rgba(15,118,110,0.25)',
            }}
          >
            <Archive size={16} /> {exportingType === 'zip' ? '打包导出中...' : '打包导出 ZIP (Word + PDF)'}
          </button>
        </div>

        {exportMsg && (
          <div
            style={{
              marginTop: '14px',
              padding: '11px 14px',
              borderRadius: '8px',
              fontSize: '13px',
              background: exportMsg.type === 'success' ? '#ecfdf5' : '#fef2f2',
              border: `1px solid ${exportMsg.type === 'success' ? '#a7f3d0' : '#fecaca'}`,
              color: exportMsg.type === 'success' ? '#059669' : '#dc2626',
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
            }}
          >
            {exportMsg.type === 'success' ? <CheckCircle2 size={16} /> : <AlertTriangle size={16} />}
            <span>{exportMsg.text}</span>
          </div>
        )}
      </div>

      {/* Section C: 可选交标前合规体检联动卡片 */}
      <div
        style={{
          background: '#fffbeb',
          borderRadius: '12px',
          padding: '18px 22px',
          border: '1px solid #fde68a',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '16px',
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: '12px', flex: 1, minWidth: '260px' }}>
          <div
            style={{
              width: '38px',
              height: '38px',
              borderRadius: '10px',
              background: '#fef3c7',
              border: '1px solid #fcd34d',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <ShieldCheck size={19} color="#d97706" />
          </div>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '4px' }}>
              <span style={{ fontSize: '14px', fontWeight: 700, color: '#92400e' }}>交标前合规体检（可选）</span>
              <span
                style={{
                  fontSize: '10px',
                  padding: '1px 7px',
                  borderRadius: '999px',
                  background: '#fef3c7',
                  color: '#b45309',
                  fontWeight: 600,
                }}
              >
                不阻塞直接导出
              </span>
            </div>
            <p style={{ fontSize: '12px', color: '#78350f', margin: 0, lineHeight: 1.65 }}>
              如需在正式递交前对照招标文件核查 ★/▲ 强制参数响应、废标红线、报价逻辑或跨章节一致性，可对本项目已生成内容执行专项审查（不影响直接导出）。
            </p>
          </div>
        </div>
        <button
          onClick={() => {
            if (selectedProjectId) {
              setCurrentProject(selectedProjectId);
              navigate(`/check?mode=project&projectId=${encodeURIComponent(selectedProjectId)}`);
            } else {
              navigate('/check?mode=project');
            }
          }}
          style={{
            padding: '9px 16px',
            background: '#d97706',
            color: 'white',
            border: 'none',
            borderRadius: '8px',
            cursor: 'pointer',
            fontSize: '13px',
            fontWeight: 600,
            display: 'flex',
            alignItems: 'center',
            gap: '6px',
            flexShrink: 0,
            boxShadow: '0 2px 8px rgba(217,119,6,0.22)',
          }}
        >
          审查本项目已生成标书 <ArrowRight size={14} />
        </button>
      </div>
    </div>
  );
}
