import { useState, useEffect, useRef, useCallback } from 'react';
import { PenTool, Loader2, ListTree, FileText, AlertTriangle, Shield, Play, Download, ChevronRight, ChevronDown, GripVertical, Plus, Trash2, Edit3, Check, X, ImageIcon, Copy, CheckCircle2, Info } from 'lucide-react';
import { generateApi, projectApi, aiImageApi, getApiErrorMessage, type Project, type OutlineNode, type GateInfo, type ChapterInfo } from '../services/api';
import { useAppStore } from '../stores/appStore';
import StepHeader from '../components/common/StepHeader';

const STRUCTURE_TEMPLATES = [
  { key: 'bid_letter', label: '投标函', desc: '投标函+授权书+承诺书' },
  { key: 'qualification', label: '资格审查', desc: '营业执照+资质+业绩+人员' },
  { key: 'technical', label: '技术标', desc: '方案+实施+质量+安全+售后' },
  { key: 'commercial', label: '商务标', desc: '报价+预算+成本分析' },
  { key: 'service', label: '售后服务', desc: '服务承诺+培训+应急+质保' },
];

function CopyableJson({ data, maxheight = '200px' }: { data: unknown; maxheight?: string }) {
  const [copied, setCopied] = useState(false);
  const jsonStr = JSON.stringify(data, null, 2);
  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(jsonStr);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = jsonStr;
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };
  return (
    <div style={{ position: 'relative' }}>
      <button
        onClick={handleCopy}
        style={{
          position: 'absolute', top: '8px', right: '8px', zIndex: 1,
          padding: '4px 8px', background: copied ? '#ecfdf5' : 'white',
          border: `1px solid ${copied ? '#a7f3d0' : 'var(--color-border)'}`,
          borderRadius: '4px', cursor: 'pointer', fontSize: '11px',
          display: 'flex', alignItems: 'center', gap: '4px',
          color: copied ? '#059669' : '#64748b',
        }}
      >
        {copied ? <CheckCircle2 size={12} /> : <Copy size={12} />}
        {copied ? '已复制' : '复制'}
      </button>
      <pre style={{ background: '#f8fafc', padding: '12px', borderRadius: '8px', fontSize: '11px', overflow: 'auto', maxHeight: maxheight, marginTop: '8px', paddingRight: '60px' }}>
        {jsonStr}
      </pre>
    </div>
  );
}

export default function GeneratePage() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [outlineResult, setOutlineResult] = useState<Record<string, unknown> | null>(null);
  const [mandatoryResult, setMandatoryResult] = useState<Record<string, unknown> | null>(null);
  const [error, setError] = useState<string>('');
  const [outlineMode, setOutlineMode] = useState<string>('aligned');
  const [outlineNodes, setOutlineNodes] = useState<OutlineNode[]>([]);
  const [outlineSaving, setOutlineSaving] = useState(false);
  const [outlineSaveMsg, setOutlineSaveMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [editingNode, setEditingNode] = useState<string | null>(null);
  const [editText, setEditText] = useState<string>('');
  const [gates, setGates] = useState<GateInfo[]>([]);
  const [streamContent, setStreamContent] = useState<string>('');
  const [isStreaming, setIsStreaming] = useState(false);
  const [chapters, setChapters] = useState<ChapterInfo[]>([]);
  const [selectedChapterId, setSelectedChapterId] = useState<string>('');
  const [showOverwriteConfirm, setShowOverwriteConfirm] = useState(false);
  const [overwriteMsg, setOverwriteMsg] = useState<string>('');
  const [pendingStructureType, setPendingStructureType] = useState<string | null>(null);
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{ index: number; total: number; title: string } | null>(null);
  const batchAbortRef = useRef(false);
  const streamResultRef = useRef<((ok: boolean) => void) | null>(null);
  const [scoreCoverage, setScoreCoverage] = useState<Record<string, unknown> | null>(null);
  const [activeSection, setActiveSection] = useState<'outline' | 'generate' | 'gate' | 'structure' | 'coverage' | 'aiimage'>('outline');
  const [outlineBasis, setOutlineBasis] = useState<{ mode: string; scoringItems: Array<{ category: string; item: string; score: unknown }>; docLength: number; matchedCount: number; totalItems: number } | null>(null);
  const streamRef = useRef<EventSource | null>(null);

  const [aiImagePrompt, setAiImagePrompt] = useState('');
  const [aiImageProvider, setAiImageProvider] = useState('default');
  const [aiImageSize, setAiImageSize] = useState('landscape_16_9');
  const [aiImageLoading, setAiImageLoading] = useState(false);
  const [aiImageResult, setAiImageResult] = useState<string>('');
  const [aiImageHistory, setAiImageHistory] = useState<Array<{ prompt: string; url: string; timestamp: number }>>([]);
  const [enableIllustration, setEnableIllustration] = useState(true);
  const [removeWatermark, setRemoveWatermark] = useState(true);

  const { currentProjectId } = useAppStore();

  useEffect(() => {
    loadProjects();
  }, []);

  useEffect(() => {
    if (currentProjectId && !selectedProjectId) {
      setSelectedProjectId(currentProjectId);
    }
  }, [currentProjectId]);

  useEffect(() => {
    if (selectedProjectId) {
      // 切换项目时先清空上一项目的数据，避免串显
      setOutlineNodes([]);
      setOutlineResult(null);
      setOutlineBasis(null);
      loadGates();
      loadChapters();
      loadOutline();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedProjectId]);

  const loadProjects = async () => {
    try {
      const res = await projectApi.list();
      setProjects(res.data.projects || []);
    } catch (e) {
      console.error('加载项目列表失败', e);
    }
  };

  const loadGates = async () => {
    try {
      const res = await projectApi.listGates(selectedProjectId);
      setGates(res.data.gates || []);
    } catch (e) {
      console.error('加载闸门信息失败', e);
    }
  };

  const loadChapters = async () => {
    if (!selectedProjectId) return;
    try {
      const res = await generateApi.listChapters(selectedProjectId);
      const list = res.data?.chapters || [];
      setChapters(list);
      // 保持已选章节；否则默认选第一个未生成的章节
      setSelectedChapterId(prev =>
        prev && list.some(c => c.id === prev)
          ? prev
          : (list.find(c => c.status !== 'generated')?.id || list[0]?.id || '')
      );
    } catch (e) {
      console.error('加载章节列表失败', e);
    }
  };

  const loadOutline = async () => {
    if (!selectedProjectId) return;
    try {
      const res = await generateApi.getOutline(selectedProjectId);
      if (res.data?.has_outline && res.data.outline) {
        if (res.data.mode) setOutlineMode(res.data.mode);
        // 复用大纲结果处理逻辑恢复编辑器、评分覆盖面板等
        _processOutlineResult({ outline: res.data.outline, mode: res.data.mode || 'aligned' });
      }
    } catch (e) {
      console.error('加载已保存大纲失败', e);
    }
  };

  const [generatingProgress, setGeneratingProgress] = useState<string>('');

  const handleGenerateOutline = async () => {
    if (!selectedProjectId) return;
    // 覆盖保护：大纲是单版存储，重新生成会直接覆盖；已有生成正文时风险更高
    try {
      const outlineRes = await generateApi.getOutline(selectedProjectId);
      if (outlineRes.data?.has_outline) {
        const chapRes = await generateApi.listChapters(selectedProjectId);
        const genCount = (chapRes.data?.chapters || [])
          .filter(c => c.status === 'generated' && (c.word_count || 0) > 0).length;
        setOverwriteMsg(
          genCount > 0
            ? `当前项目已有一版大纲，其中 ${genCount} 个章节已生成正文。\n重新生成将覆盖现有大纲；标题发生变化的章节，其已生成的正文会被清除。\n\n确定要重新生成吗？`
            : '当前项目已有一版大纲，重新生成将覆盖它（不保留旧版）。\n\n确定要继续吗？'
        );
        setShowOverwriteConfirm(true);
        return;
      }
    } catch {
      // 状态检查失败时不阻断生成流程
    }
    await doGenerateOutline();
  };

  const doGenerateOutline = async () => {
    if (!selectedProjectId) return;
    setLoading(true);
    setError('');
    setOutlineBasis(null);
    setGeneratingProgress('提交生成任务...');

    try {
      // 异步任务模式：先提交获取 task_id，再轮询结果
      const submitRes = await generateApi.generateOutline(selectedProjectId, outlineMode);
      const taskId = submitRes.data?.task_id;
      if (!taskId) {
        // 兼容：如果后端直接返回结果（旧模式）
        _processOutlineResult(submitRes.data);
        return;
      }

      // 轮询任务状态
      setGeneratingProgress('大纲生成中，请耐心等待（可能需要2-5分钟）...');
      const maxPolls = 120; // 最多轮询120次（10分钟）
      const pollInterval = 5000; // 5秒一次

      for (let i = 0; i < maxPolls; i++) {
        await new Promise(r => setTimeout(r, pollInterval));
        try {
          const statusRes = await generateApi.getTaskStatus(taskId);
          const task = statusRes.data;

          if (task.status === 'completed') {
            setGeneratingProgress('');
            const result = task.result;
            // 检查任务内部的 success 字段
            if (result && result.success === false) {
              setError(result.error || '大纲生成结果为空，请重试');
              setLoading(false);
              return;
            }
            _processOutlineResult(result);
            return;
          } else if (task.status === 'failed') {
            setGeneratingProgress('');
            setError(task.error || '大纲生成失败');
            setLoading(false);
            return;
          } else {
            // running/pending - 更新进度
            const elapsed = task.elapsed_seconds ? `${Math.round(task.elapsed_seconds)}s` : '';
            setGeneratingProgress(`大纲生成中... ${elapsed}`);
          }
        } catch {
          // 轮询请求失败，继续尝试
        }
      }

      // 超时
      setGeneratingProgress('');
      setError('大纲生成超时，请重试');
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : '大纲生成失败');
    } finally {
      setLoading(false);
    }
  };

  const _processOutlineResult = (data: Record<string, unknown> | null) => {
    setOutlineResult(data);
    // 兼容两种返回结构：
    // 1. 异步任务模式（当前）：{success, data: {outline, mode}, error, warnings}
    // 2. 同步旧模式：{outline, mode} 或直接是大纲对象
    let payload = data;
    if (
      payload &&
      !payload.outline &&
      payload.data &&
      typeof payload.data === 'object' &&
      !Array.isArray(payload.data)
    ) {
      payload = payload.data as Record<string, unknown>;
    }
    const outline = payload?.outline || payload;
    const resultMode = (payload?.mode as string) || outlineMode;

    // Extract basis info
    let scoringItems: Array<{ category: string; item: string; score: unknown }> = [];
    let matchedCount = 0;
    if (outline && typeof outline === 'object') {
      const outlineObj = outline as Record<string, unknown>;
      const scoreMapping = outlineObj.score_mapping as Record<string, string> | undefined;
      if (scoreMapping && typeof scoreMapping === 'object' && !Array.isArray(scoreMapping)) {
        scoringItems = Object.entries(scoreMapping).map(([name, chapterId]) => ({
          category: '', item: name, score: `→ 章节 ${chapterId}`,
        }));
        matchedCount = Object.keys(scoreMapping).length;
      }
    }

    setOutlineBasis({
      mode: resultMode,
      scoringItems,
      docLength: 0,
      matchedCount,
      totalItems: scoringItems.length,
    });

    if (Array.isArray(outline)) {
      setOutlineNodes(outline as OutlineNode[]);
    } else if (outline && typeof outline === 'object') {
      const outlineObj = outline as Record<string, unknown>;
      const nodes = (outlineObj.chapters || outlineObj.sections || []) as OutlineNode[];
      const scoreMapping = outlineObj.score_mapping as Record<string, string> | undefined;
      if (scoreMapping && typeof scoreMapping === 'object' && !Array.isArray(scoreMapping)) {
        const nodeScoreMap: Record<string, string[]> = {};
        for (const [scoreKey, chapterId] of Object.entries(scoreMapping)) {
          const cid = String(chapterId);
          if (!nodeScoreMap[cid]) nodeScoreMap[cid] = [];
          nodeScoreMap[cid].push(scoreKey);
        }
        const assignScoreMapping = (nodeList: OutlineNode[]): OutlineNode[] => {
          return nodeList.map(node => ({
            ...node,
            score_mapping: nodeScoreMap[node.id] || node.score_mapping || undefined,
            children: node.children ? assignScoreMapping(node.children) : [],
          }));
        };
        setOutlineNodes(assignScoreMapping(nodes));
      } else {
        setOutlineNodes(nodes);
      }
    }
    // 大纲落库后会同步生成章节记录，刷新供正文生成的下拉选择
    loadChapters();
    setLoading(false);
  };

  const handleExtractMandatory = async () => {
    if (!selectedProjectId) return;
    setLoading(true);
    setError('');
    try {
      const res = await generateApi.mandatoryExtract(selectedProjectId);
      setMandatoryResult(res.data);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : '提取失败');
    } finally {
      setLoading(false);
    }
  };

  const handleGenerateStructure = async (structureType: string) => {
    if (!selectedProjectId) return;
    // 覆盖保护：应用模板会直接替换大纲编辑器中的现有内容
    if (outlineNodes.length > 0) {
      const tplLabel = STRUCTURE_TEMPLATES.find(t => t.key === structureType)?.label || structureType;
      setPendingStructureType(structureType);
      setOverwriteMsg(
        `应用「${tplLabel}」结构模板将覆盖当前大纲编辑器中的内容（现有 ${outlineNodes.length} 个一级章节）。\n\n确定要继续吗？`
      );
      setShowOverwriteConfirm(true);
      return;
    }
    await doGenerateStructure(structureType);
  };

  const doGenerateStructure = async (structureType: string) => {
    if (!selectedProjectId) return;
    setLoading(true);
    setError('');
    try {
      const res = await generateApi.generateStructure(selectedProjectId, structureType);
      setOutlineResult(res.data);
      // 后端包装结构: {success, data: {structures: {type: {sections: [...]}}}, error}
      // sections 是带 level 的平铺列表，需转为树形后才能在大纲编辑器中显示
      const payload = res.data?.data as Record<string, unknown> | undefined;
      const structures = payload?.structures as Record<string, { sections?: Array<Record<string, unknown>> }> | undefined;
      const flatSections = structures?.[structureType]?.sections;
      if (Array.isArray(flatSections) && flatSections.length > 0) {
        const roots: OutlineNode[] = [];
        let lastLevel1: OutlineNode | null = null;
        for (const s of flatSections) {
          const node: OutlineNode = {
            id: String(s.id ?? ''),
            title: String(s.title ?? ''),
            level: Number(s.level ?? 1),
            children: [],
            status: 'pending',
            page_target: typeof s.page_target === 'number' ? s.page_target : undefined,
          };
          if (node.level <= 1 || !lastLevel1) {
            roots.push(node);
            if (node.level <= 1) lastLevel1 = node;
          } else {
            lastLevel1.children.push(node);
          }
        }
        setOutlineNodes(roots);
        setActiveSection('outline');
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : '结构模板生成失败');
    } finally {
      setLoading(false);
    }
  };

  const handleScoreCoverage = async () => {
    if (!selectedProjectId) return;
    setLoading(true);
    setError('');
    try {
      const res = await generateApi.scoreCoverage(selectedProjectId);
      // 后端返回 { success, data, error } 包装；页面直接消费内层 data
      const payload = (res.data && typeof res.data === 'object' && 'data' in res.data)
        ? (res.data as { data: Record<string, unknown> }).data
        : res.data;
      setScoreCoverage(payload ?? null);
    } catch (e: unknown) {
      setError(getApiErrorMessage(e, '覆盖率计算失败'));
    } finally {
      setLoading(false);
    }
  };

  const handleConfirmGate = async (stage: string) => {
    if (!selectedProjectId) return;
    try {
      await projectApi.confirmGate(selectedProjectId, stage);
      await loadGates();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : '闸门确认失败');
    }
  };

  const countOutlineNodes = (nodes: OutlineNode[]): number =>
    nodes.reduce((acc, n) => acc + 1 + countOutlineNodes(n.children || []), 0);

  // 每个闸门的"待审内容"摘要：直接取当前页面已加载的阶段产出
  const getGatePreview = (stage: string): { text: string; jumpTo?: 'outline' | 'generate'; jumpLabel?: string } | null => {
    if (stage === 'interpret_review') {
      return { text: '审核对象：招标文件解读结果（关键信息、评分办法、废标项），请在「招标解读」页核对' };
    }
    if (stage === 'outline_review') {
      if (outlineNodes.length === 0) {
        return { text: '尚未生成大纲 —— 请先在「大纲编辑」页生成或导入大纲' };
      }
      const total = countOutlineNodes(outlineNodes);
      const titles = outlineNodes.slice(0, 4).map(n => n.title).filter(Boolean).join(' / ');
      return {
        text: `当前大纲：${outlineNodes.length} 个一级章节、共 ${total} 个节点（${titles}${outlineNodes.length > 4 ? ' …' : ''}）`,
        jumpTo: 'outline',
        jumpLabel: '去查看大纲',
      };
    }
    if (stage === 'content_review') {
      if (chapters.length === 0) {
        return { text: '尚无章节 —— 大纲确认通过后即可逐章生成正文' };
      }
      const done = chapters.filter(c => c.status === 'generated');
      const words = done.reduce((s, c) => s + (c.word_count || 0), 0);
      return {
        text: `正文进度：${done.length}/${chapters.length} 章已生成，合计约 ${words} 字`,
        jumpTo: 'generate',
        jumpLabel: '去查看正文',
      };
    }
    if (stage === 'check_review') {
      return { text: scoreCoverage
        ? '审核对象：质量检查与评分覆盖率报告（可在「覆盖率检查」页查看详情）'
        : '审核对象：合规性与质量检查报告，建议先在「覆盖率检查」页运行检查' };
    }
    if (stage === 'format_review') {
      return { text: '审核对象：排版后的 Word 文档（目录、页码、样式是否符合招标要求）' };
    }
    if (stage === 'final_review') {
      return { text: '审核对象：最终完整标书，确认无误后导出提交' };
    }
    return null;
  };

  // 单章流式生成的核心：Promise 包装，成功 resolve(true)，失败/中断 resolve(false)
  const runStreamOnce = useCallback((chapterId: string, mode: string, onResult: (ok: boolean) => void) => {
    if (!selectedProjectId) { onResult(false); return; }
    let received = false;   // 是否收到过任何内容
    let finished = false;   // 是否已产出结论（避免 onerror 重复回调）

    setStreamContent('');
    setIsStreaming(true);

    const url = generateApi.streamChapter(selectedProjectId, chapterId, mode);
    const eventSource = new EventSource(url);
    streamRef.current = eventSource;
    streamResultRef.current = onResult;

    const settle = (ok: boolean) => {
      if (streamResultRef.current === onResult) streamResultRef.current = null;
      onResult(ok);
    };

    const cleanup = () => {
      eventSource.close();
      setIsStreaming(false);
      if (streamRef.current === eventSource) streamRef.current = null;
    };

    eventSource.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data.error) {
          finished = true;
          cleanup();
          setError(`生成失败：${data.error}`);
          settle(false);
          return;
        }
        if (data.content) {
          received = true;
          setStreamContent(prev => prev + data.content);
        }
        if (data.done) {
          finished = true;
          cleanup();
          loadChapters(); // 刷新章节生成状态/字数
          settle(true);
        }
      } catch {
        received = true;
        setStreamContent(prev => prev + event.data);
      }
    };

    eventSource.onerror = () => {
      cleanup();
      if (!finished) {
        finished = true;
        setError(
          received
            ? '连接中断，已停止接收。'
            : '流式连接建立失败（405/404 等）。若刚更新过后端代码，请先重启 FastAPI 服务后重试。'
        );
        settle(false);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedProjectId]);

  const handleStreamGenerate = (chapterId: string, mode?: string) => {
    if (!selectedProjectId || isStreaming || batchRunning || !chapterId) return;
    const m = mode || (document.getElementById('gen-mode-select') as HTMLSelectElement)?.value || 'A';
    runStreamOnce(chapterId, m, () => {});
  };

  const handleStopStream = () => {
    batchAbortRef.current = true; // 批量模式下同时中止后续排队章节
    if (streamRef.current) {
      streamRef.current.close();
      streamRef.current = null;
    }
    setIsStreaming(false);
    // 手动 close() 不会触发 onerror，这里手动结算当前章节的 Promise，避免批量循环挂起
    if (streamResultRef.current) {
      streamResultRef.current(false);
      streamResultRef.current = null;
    }
  };

  // 一键顺序生成全部未完成章节：跳过已生成的，单章失败记录后继续，可随时停止
  const handleBatchGenerate = async () => {
    if (!selectedProjectId || isStreaming || batchRunning) return;
    const pending = chapters.filter(c => c.status !== 'generated');
    if (pending.length === 0) {
      setError('没有待生成的章节（已生成章节不会重跑；如需重新生成请单独选择该章）');
      return;
    }
    const mode = (document.getElementById('gen-mode-select') as HTMLSelectElement)?.value || 'A';
    setError('');
    batchAbortRef.current = false;
    setBatchRunning(true);
    const failed: string[] = [];
    try {
      for (let i = 0; i < pending.length; i++) {
        if (batchAbortRef.current) break;
        const ch = pending[i];
        setBatchProgress({ index: i + 1, total: pending.length, title: ch.title });
        const ok = await new Promise<boolean>(resolve => runStreamOnce(ch.id, mode, resolve));
        if (!ok && batchAbortRef.current) break;
        if (!ok) failed.push(ch.title);
        await new Promise(r => setTimeout(r, 500)); // 章节间稍作停顿，降低请求密度
      }
    } finally {
      setBatchRunning(false);
      setBatchProgress(null);
      await loadChapters();
    }
    if (batchAbortRef.current) {
      setError('批量生成已停止。再次点击"一键生成"会自动跳过已完成章节、接着往下跑。');
    } else if (failed.length > 0) {
      setError(`批量生成完成，但以下 ${failed.length} 章失败，可单独重试：${failed.join('、')}`);
    }
  };

  const updateNodeTitle = (nodes: OutlineNode[], nodeId: string, newTitle: string): OutlineNode[] => {
    return nodes.map(node => {
      if (node.id === nodeId) {
        return { ...node, title: newTitle };
      }
      if (node.children) {
        return { ...node, children: updateNodeTitle(node.children, nodeId, newTitle) };
      }
      return node;
    });
  };

  const removeNode = (nodes: OutlineNode[], nodeId: string): OutlineNode[] => {
    return nodes
      .filter(node => node.id !== nodeId)
      .map(node => ({
        ...node,
        children: node.children ? removeNode(node.children, nodeId) : [],
      }));
  };

  const addChildNode = (nodes: OutlineNode[], parentId: string, child: OutlineNode): OutlineNode[] => {
    return nodes.map(node => {
      if (node.id === parentId) {
        return { ...node, children: [...(node.children || []), child] };
      }
      if (node.children) {
        return { ...node, children: addChildNode(node.children, parentId, child) };
      }
      return node;
    });
  };

  const handleSaveEdit = (nodeId: string) => {
    setOutlineNodes(prev => updateNodeTitle(prev, nodeId, editText));
    setEditingNode(null);
    setEditText('');
  };

  const handleCancelEdit = () => {
    setEditingNode(null);
    setEditText('');
  };

  // 把编辑器中的大纲（含用户增删改的章节）落库，否则手动添加的章节
  // 无法出现在"选择章节"下拉中、也无法生成正文和导出
  const handleSaveOutline = async () => {
    if (!currentProjectId || outlineNodes.length === 0) return;
    setOutlineSaving(true);
    try {
      await generateApi.saveOutline(currentProjectId, outlineNodes);
      setOutlineSaveMsg({ type: 'success', text: '大纲已保存，章节列表已同步' });
      await loadChapters();
    } catch (e) {
      setOutlineSaveMsg({ type: 'error', text: getApiErrorMessage(e, '大纲保存失败') });
    } finally {
      setOutlineSaving(false);
      setTimeout(() => setOutlineSaveMsg(null), 4000);
    }
  };

  const renderOutlineNode = (node: OutlineNode, depth: number = 0) => {
    const isEditing = editingNode === node.id;
    const indent = depth * 24;

    return (
      <div key={node.id}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            padding: '6px 8px',
            marginLeft: `${indent}px`,
            borderRadius: '6px',
            background: isEditing ? '#eff6ff' : 'transparent',
            border: '1px solid transparent',
            fontSize: '13px',
          }}
          onMouseEnter={(e) => {
            if (!isEditing) (e.currentTarget as HTMLDivElement).style.background = '#f8fafc';
          }}
          onMouseLeave={(e) => {
            if (!isEditing) (e.currentTarget as HTMLDivElement).style.background = 'transparent';
          }}
        >
          <GripVertical size={14} color="#94a3b8" style={{ cursor: 'grab', flexShrink: 0 }} />

          {node.children && node.children.length > 0 ? (
            <ChevronDown size={14} color="#64748b" style={{ flexShrink: 0 }} />
          ) : (
            <ChevronRight size={14} color="#cbd5e1" style={{ flexShrink: 0 }} />
          )}

          {isEditing ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flex: 1 }}>
              <input
                value={editText}
                onChange={(e) => setEditText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleSaveEdit(node.id);
                  if (e.key === 'Escape') handleCancelEdit();
                }}
                style={{
                  flex: 1,
                  padding: '4px 8px',
                  border: '1px solid var(--color-primary)',
                  borderRadius: '4px',
                  fontSize: '13px',
                  outline: 'none',
                }}
                autoFocus
              />
              <button onClick={() => handleSaveEdit(node.id)} style={{ background: 'none', border: 'none', cursor: 'pointer', padding: '2px' }}>
                <Check size={14} color="#059669" />
              </button>
              <button onClick={handleCancelEdit} style={{ background: 'none', border: 'none', cursor: 'pointer', padding: '2px' }}>
                <X size={14} color="#dc2626" />
              </button>
            </div>
          ) : (
            <>
              <span style={{ flex: 1, fontWeight: depth < 2 ? 600 : 400 }}>
                {node.title}
              </span>
              {node.score_mapping && node.score_mapping.length > 0 && (
                <span style={{ fontSize: '11px', color: '#059669', background: '#ecfdf5', padding: '2px 6px', borderRadius: '4px' }}>
                  {node.score_mapping.length}项评分
                </span>
              )}
              {node.page_target && (
                <span style={{ fontSize: '11px', color: '#475569', background: '#f1f5f9', padding: '2px 6px', borderRadius: '4px' }}>
                  ~{node.page_target}页
                </span>
              )}
              <button
                onClick={() => { setEditingNode(node.id); setEditText(node.title); }}
                style={{ background: 'none', border: 'none', cursor: 'pointer', padding: '2px', opacity: 0.5 }}
                title="编辑"
              >
                <Edit3 size={12} />
              </button>
              <button
                onClick={() => setOutlineNodes(prev => removeNode(prev, node.id))}
                style={{ background: 'none', border: 'none', cursor: 'pointer', padding: '2px', opacity: 0.5, color: '#dc2626' }}
                title="删除"
              >
                <Trash2 size={12} />
              </button>
              <button
                onClick={() => {
                  const child: OutlineNode = {
                    id: `new_${Date.now()}`,
                    title: '新章节',
                    level: node.level + 1,
                    children: [],
                    status: 'pending',
                  };
                  setOutlineNodes(prev => addChildNode(prev, node.id, child));
                }}
                style={{ background: 'none', border: 'none', cursor: 'pointer', padding: '2px', opacity: 0.5, color: '#059669' }}
                title="添加子章节"
              >
                <Plus size={12} />
              </button>
            </>
          )}
        </div>
        {node.children && node.children.map(child => renderOutlineNode(child, depth + 1))}
      </div>
    );
  };

  const sectionTabs = [
    { key: 'outline', label: '大纲编辑', icon: <ListTree size={16} /> },
    { key: 'generate', label: '正文生成', icon: <PenTool size={16} /> },
    { key: 'gate', label: '闸门审核', icon: <Shield size={16} /> },
    { key: 'coverage', label: '评分覆盖', icon: <AlertTriangle size={16} /> },
    { key: 'structure', label: '结构模板', icon: <FileText size={16} /> },
  ];

  const handleGenerateAiImage = async () => {
    if (!aiImagePrompt.trim()) return;
    setAiImageLoading(true);
    setAiImageResult('');
    setError('');
    try {
      const res = await aiImageApi.generate(aiImagePrompt, aiImageProvider, aiImageSize);
      // 后端返回 {success, data:{image_url, base64}}，需取内层 data
      const body = res.data as { success?: boolean; data?: { image_url?: string; url?: string; base64?: string }; error?: string };
      if (body.success === false) {
        throw new Error(body.error || 'AI配图生成失败');
      }
      const inner = body.data || {};
      const imageUrl = inner.image_url || inner.url || (inner.base64 ? `data:image/png;base64,${inner.base64}` : '');
      setAiImageResult(imageUrl);
      if (imageUrl) {
        setAiImageHistory(prev => [{ prompt: aiImagePrompt, url: imageUrl, timestamp: Date.now() }, ...prev].slice(0, 5));
      }
    } catch (e: unknown) {
      setError(getApiErrorMessage(e, 'AI配图生成失败'));
    } finally {
      setAiImageLoading(false);
    }
  };

  return (
    <div className="page-fade-in">
      <StepHeader
        step={2}
        title="投标生成"
        subtitle="大纲编辑→配图设置→AI生成正文→闸门审核，全流程AI辅助"
        color="#059669"
        nextPath="/check"
        nextLabel="下一步：投标检查"
      />

      <div style={{ marginBottom: '20px' }}>
        <select
          value={selectedProjectId}
          onChange={(e) => setSelectedProjectId(e.target.value)}
          style={{
            width: '100%',
            padding: '8px 12px',
            border: '1px solid var(--color-border)',
            borderRadius: '6px',
            fontSize: '14px',
            background: 'var(--color-surface)',
          }}
        >
          <option value="">请选择项目</option>
          {projects.map(p => (
            <option key={p.id} value={p.id}>{p.name} ({p.status})</option>
          ))}
        </select>
      </div>

      <div style={{ display: 'flex', gap: '8px', marginBottom: '20px' }}>
        {sectionTabs.map(tab => (
          <button
            key={tab.key}
            onClick={() => setActiveSection(tab.key as typeof activeSection)}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              padding: '8px 14px',
              background: activeSection === tab.key ? 'var(--color-primary)' : 'var(--color-surface)',
              color: activeSection === tab.key ? 'white' : 'var(--color-text)',
              border: `1px solid ${activeSection === tab.key ? 'var(--color-primary)' : 'var(--color-border)'}`,
              borderRadius: '8px',
              cursor: 'pointer',
              fontSize: '13px',
              fontWeight: 500,
            }}
          >
            {tab.icon}
            {tab.label}
          </button>
        ))}
      </div>

      {activeSection === 'outline' && (
        <div style={{ background: 'var(--color-surface)', borderRadius: '12px', padding: '24px', border: '1px solid var(--color-border)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
            <h3 style={{ fontSize: '16px', fontWeight: 600 }}>大纲编辑器</h3>
            <div style={{ display: 'flex', gap: '8px' }}>
              <select
                value={outlineMode}
                onChange={(e) => setOutlineMode(e.target.value)}
                style={{ padding: '6px 10px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '13px' }}
              >
                <option value="aligned">对齐评分项模式</option>
                <option value="free">自由模式</option>
              </select>
              <button
                onClick={handleGenerateOutline}
                disabled={loading || !selectedProjectId}
                style={{
                  padding: '6px 14px',
                  background: 'var(--color-primary)',
                  color: 'white',
                  border: 'none',
                  borderRadius: '6px',
                  cursor: loading || !selectedProjectId ? 'not-allowed' : 'pointer',
                  fontSize: '13px',
                }}
              >
                {loading ? (generatingProgress || '生成中...') : '生成大纲'}
              </button>
              <button
                onClick={() => {
                  const newNode: OutlineNode = {
                    id: `new_${Date.now()}`,
                    title: '新章节',
                    level: 1,
                    children: [],
                    status: 'pending',
                  };
                  setOutlineNodes(prev => [...prev, newNode]);
                }}
                style={{
                  padding: '6px 14px',
                  background: '#059669',
                  color: 'white',
                  border: 'none',
                  borderRadius: '6px',
                  cursor: 'pointer',
                  fontSize: '13px',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '4px',
                }}
              >
                <Plus size={14} /> 添加章节
              </button>
              <button
                onClick={handleSaveOutline}
                disabled={outlineSaving || outlineNodes.length === 0}
                title="保存编辑后的大纲并同步章节列表"
                style={{
                  padding: '6px 14px',
                  background: outlineSaving ? '#94a3b8' : '#2563eb',
                  color: 'white',
                  border: 'none',
                  borderRadius: '6px',
                  cursor: outlineSaving ? 'not-allowed' : 'pointer',
                  fontSize: '13px',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '4px',
                }}
              >
                {outlineSaving ? '保存中...' : '保存大纲'}
              </button>
              {outlineSaveMsg && (
                <span style={{ fontSize: '12px', color: outlineSaveMsg.type === 'success' ? '#059669' : '#dc2626' }}>
                  {outlineSaveMsg.text}
                </span>
              )}
            </div>
          </div>

          {outlineNodes.length > 0 ? (
            <div style={{ border: '1px solid var(--color-border)', borderRadius: '8px', padding: '12px', maxHeight: '500px', overflow: 'auto' }}>
              {outlineNodes.map(node => renderOutlineNode(node))}
            </div>
          ) : (
            <div style={{ textAlign: 'center', padding: '40px', color: 'var(--color-text-secondary)', fontSize: '14px' }}>
              {outlineResult ? '大纲数据格式不匹配，请查看原始结果' : '点击"生成大纲"开始'}
            </div>
          )}

          {outlineResult && (
            <details style={{ marginTop: '12px' }}>
              <summary style={{ fontSize: '12px', color: 'var(--color-text-secondary)', cursor: 'pointer' }}>查看原始JSON结果</summary>
              <CopyableJson data={outlineResult} maxheight="200px" />
            </details>
          )}

          {outlineBasis && (
            <div style={{ marginTop: '16px', padding: '14px', background: '#f0f9ff', borderRadius: '8px', border: '1px solid #bfdbfe' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '10px' }}>
                <Info size={16} color="#2563eb" />
                <span style={{ fontSize: '14px', fontWeight: 600, color: '#1e40af' }}>生成依据</span>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '12px', marginBottom: outlineBasis.scoringItems.length > 0 ? '12px' : '0' }}>
                <div style={{ textAlign: 'center' }}>
                  <div style={{ fontSize: '13px', fontWeight: 600, color: '#1e40af' }}>
                    {outlineBasis.mode === 'aligned' ? '对齐评分项模式' : '自由模式'}
                  </div>
                  <div style={{ fontSize: '11px', color: '#64748b' }}>生成模式</div>
                </div>
                <div style={{ textAlign: 'center' }}>
                  <div style={{ fontSize: '13px', fontWeight: 600, color: '#059669' }}>
                    {outlineBasis.matchedCount} / {outlineBasis.totalItems}
                  </div>
                  <div style={{ fontSize: '11px', color: '#64748b' }}>评分项匹配</div>
                </div>
                <div style={{ textAlign: 'center' }}>
                  <div style={{ fontSize: '13px', fontWeight: 600, color: '#64748b' }}>
                    {outlineNodes.length} 章
                  </div>
                  <div style={{ fontSize: '11px', color: '#64748b' }}>大纲章节数</div>
                </div>
              </div>
              {outlineBasis.scoringItems.length > 0 && (
                <div>
                  <div style={{ fontSize: '12px', fontWeight: 600, color: '#475569', marginBottom: '6px' }}>评分项→章节映射</div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                    {outlineBasis.scoringItems.map((item, idx) => (
                      <div key={idx} style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px', padding: '4px 8px', background: 'white', borderRadius: '4px', border: '1px solid #e2e8f0' }}>
                        <span style={{ color: '#059669', fontWeight: 500, minWidth: '120px' }}>{item.item}</span>
                        <span style={{ color: '#94a3b8' }}>→</span>
                        <span style={{ color: '#1e40af' }}>{String(item.score)}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {outlineBasis.mode === 'free' && (
                <div style={{ fontSize: '12px', color: '#64748b', marginTop: '4px' }}>
                  自由模式：大纲仅基于招标文件内容生成，未对齐评分项。如需对齐，请选择"对齐评分项模式"。
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {activeSection === 'generate' && (
        <div style={{ background: 'var(--color-surface)', borderRadius: '12px', padding: '24px', border: '1px solid var(--color-border)' }}>
          <h3 style={{ fontSize: '16px', fontWeight: 600, marginBottom: '16px' }}>正文生成（流式输出）</h3>

          <div style={{ padding: '16px', background: '#f0f9ff', borderRadius: '10px', border: '1px solid #bfdbfe', marginBottom: '16px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <ImageIcon size={18} color="#2563eb" />
                <span style={{ fontSize: '14px', fontWeight: 600, color: '#1e40af' }}>配图设置（正文生成前配置）</span>
              </div>
              <label style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer', fontSize: '13px', fontWeight: 500 }}>
                <input
                  type="checkbox"
                  checked={enableIllustration}
                  onChange={(e) => setEnableIllustration(e.target.checked)}
                  style={{ width: '16px', height: '16px', cursor: 'pointer' }}
                />
                启用AI配图
              </label>
            </div>

            {enableIllustration && (
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '12px' }}>
                <div>
                  <label style={{ fontSize: '12px', color: '#1e40af', display: 'block', marginBottom: '4px' }}>配图供应商</label>
                  <select
                    value={aiImageProvider}
                    onChange={(e) => setAiImageProvider(e.target.value)}
                    style={{ width: '100%', padding: '6px 10px', border: '1px solid #bfdbfe', borderRadius: '6px', fontSize: '13px', background: 'white' }}
                  >
                    <option value="default">默认(内置)</option>
                    <option value="volcengine">火山方舟</option>
                    <option value="google">Google AI Studio</option>
                  </select>
                </div>
                <div>
                  <label style={{ fontSize: '12px', color: '#1e40af', display: 'block', marginBottom: '4px' }}>配图尺寸</label>
                  <select
                    value={aiImageSize}
                    onChange={(e) => setAiImageSize(e.target.value)}
                    style={{ width: '100%', padding: '6px 10px', border: '1px solid #bfdbfe', borderRadius: '6px', fontSize: '13px', background: 'white' }}
                  >
                    <option value="landscape_16_9">横版 16:9（推荐）</option>
                    <option value="landscape_4_3">横版 4:3</option>
                    <option value="portrait_4_3">竖版 4:3</option>
                    <option value="portrait_16_9">竖版 16:9</option>
                    <option value="square_hd">方形 高清</option>
                    <option value="square">方形</option>
                  </select>
                </div>
                <div>
                  <label style={{ fontSize: '12px', color: '#1e40af', display: 'block', marginBottom: '4px' }}>去水印</label>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '6px 0' }}>
                    <label style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer', fontSize: '13px' }}>
                      <input
                        type="checkbox"
                        checked={removeWatermark}
                        onChange={(e) => setRemoveWatermark(e.target.checked)}
                        style={{ width: '16px', height: '16px', cursor: 'pointer' }}
                      />
                      自动去水印
                    </label>
                    <span style={{ fontSize: '11px', color: '#6b7280' }}>
                      {removeWatermark ? '✓ 将自动检测并移除水印' : '保留原始图片'}
                    </span>
                  </div>
                </div>
              </div>
            )}

            {enableIllustration && (
              <div style={{ marginTop: '12px', display: 'flex', gap: '8px', alignItems: 'center' }}>
                <input
                  type="text"
                  value={aiImagePrompt}
                  onChange={(e) => setAiImagePrompt(e.target.value)}
                  placeholder="自定义配图描述（留空则根据章节标题自动生成）"
                  style={{ flex: 1, padding: '6px 10px', border: '1px solid #bfdbfe', borderRadius: '6px', fontSize: '13px', background: 'white' }}
                />
                <button
                  onClick={handleGenerateAiImage}
                  disabled={aiImageLoading || !aiImagePrompt.trim()}
                  style={{
                    padding: '6px 14px',
                    background: aiImageLoading || !aiImagePrompt.trim() ? '#94a3b8' : '#2563eb',
                    color: 'white',
                    border: 'none',
                    borderRadius: '6px',
                    cursor: aiImageLoading || !aiImagePrompt.trim() ? 'not-allowed' : 'pointer',
                    fontSize: '12px',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '4px',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {aiImageLoading ? <Loader2 size={12} /> : <ImageIcon size={12} />}
                  {aiImageLoading ? '生成中...' : '预览配图'}
                </button>
              </div>
            )}

            {aiImageResult && enableIllustration && (
              <div style={{ marginTop: '12px', display: 'flex', gap: '12px', alignItems: 'flex-start' }}>
                <img
                  src={aiImageResult}
                  alt="AI配图预览"
                  style={{ width: '200px', height: '120px', objectFit: 'cover', borderRadius: '6px', border: '1px solid #bfdbfe' }}
                />
                <div style={{ flex: 1 }}>
                  <div style={{ fontSize: '12px', color: '#059669', marginBottom: '4px', display: 'flex', alignItems: 'center', gap: '4px' }}>
                    {removeWatermark ? '✓ 已启用去水印' : '○ 未启用去水印'}
                  </div>
                  <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)' }}>
                    此配图将在正文生成时自动插入到对应章节中
                  </div>
                  {aiImageHistory.length > 0 && (
                    <div style={{ marginTop: '8px', display: 'flex', gap: '6px' }}>
                      {aiImageHistory.slice(0, 4).map((item, idx) => (
                        <img
                          key={idx}
                          src={item.url}
                          alt={item.prompt}
                          onClick={() => setAiImageResult(item.url)}
                          style={{ width: '48px', height: '36px', objectFit: 'cover', borderRadius: '4px', cursor: 'pointer', border: '1px solid #bfdbfe' }}
                        />
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '16px', marginBottom: '16px' }}>
            <div>
              <label style={{ fontSize: '13px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '6px' }}>选择章节</label>
              <select
                value={selectedChapterId}
                onChange={(e) => setSelectedChapterId(e.target.value)}
                style={{ width: '100%', padding: '8px 12px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '14px', background: 'white' }}
              >
                {chapters.length === 0 && <option value="">暂无章节，请先生成大纲</option>}
                {chapters.map((ch, idx) => (
                  <option key={ch.id} value={ch.id}>
                    {`${idx + 1}. ${ch.title}${ch.status === 'generated' ? `（已生成 ${ch.word_count}字）` : ''}`}
                  </option>
                ))}
              </select>
              {chapters.length === 0 && (
                <div style={{ fontSize: '11px', color: '#d97706', marginTop: '4px' }}>
                  章节来自已生成的大纲，生成大纲后会自动出现在这里
                </div>
              )}
            </div>
            <div>
              <label style={{ fontSize: '13px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '6px' }}>生成模式</label>
              <select
                id="gen-mode-select"
                style={{ width: '100%', padding: '8px 12px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '14px' }}
              >
                <option value="A">A模式(知识库+大纲)</option>
                <option value="B">B模式(纯知识库)</option>
                <option value="C">C模式(纯大纲)</option>
                <option value="D">D模式(自由生成)</option>
              </select>
            </div>
          </div>

          <div style={{ display: 'flex', gap: '8px', marginBottom: '16px', alignItems: 'center', flexWrap: 'wrap' }}>
            <button
              onClick={() => {
                if (!selectedChapterId) {
                  setError('请先生成大纲，再选择要生成的章节');
                  return;
                }
                const mode = (document.getElementById('gen-mode-select') as HTMLSelectElement)?.value || 'A';
                handleStreamGenerate(selectedChapterId, mode);
              }}
              disabled={isStreaming || batchRunning || !selectedProjectId || !selectedChapterId}
              style={{
                padding: '8px 16px',
                background: 'var(--color-primary)',
                color: 'white',
                border: 'none',
                borderRadius: '8px',
                cursor: isStreaming || batchRunning || !selectedProjectId ? 'not-allowed' : 'pointer',
                fontSize: '13px',
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
              }}
            >
              <Play size={14} /> {isStreaming && !batchRunning ? '生成中...' : '流式生成'}
            </button>
            <button
              onClick={handleBatchGenerate}
              disabled={isStreaming || batchRunning || !selectedProjectId || !chapters.some(c => c.status !== 'generated')}
              style={{
                padding: '8px 16px',
                background: '#059669',
                color: 'white',
                border: 'none',
                borderRadius: '8px',
                cursor: isStreaming || batchRunning || !chapters.some(c => c.status !== 'generated') ? 'not-allowed' : 'pointer',
                fontSize: '13px',
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
              }}
              title="按顺序自动生成所有未完成章节，已完成章节自动跳过"
            >
              <Play size={14} />
              {batchRunning && batchProgress
                ? `批量生成中 (${batchProgress.index}/${batchProgress.total})`
                : `一键生成未完成章节${chapters.length ? ` (${chapters.filter(c => c.status !== 'generated').length})` : ''}`}
            </button>
            {isStreaming && (
              <button
                onClick={handleStopStream}
                style={{
                  padding: '8px 16px',
                  background: '#dc2626',
                  color: 'white',
                  border: 'none',
                  borderRadius: '8px',
                  cursor: 'pointer',
                  fontSize: '13px',
                }}
              >
                停止
              </button>
            )}
            <button
              onClick={handleExtractMandatory}
              disabled={loading || !selectedProjectId}
              style={{
                padding: '8px 16px',
                background: '#d97706',
                color: 'white',
                border: 'none',
                borderRadius: '8px',
                cursor: loading || !selectedProjectId ? 'not-allowed' : 'pointer',
                fontSize: '13px',
              }}
            >
              提取实质性要求
            </button>
          </div>

          {batchRunning && batchProgress && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '12px', padding: '8px 12px', background: '#ecfdf5', border: '1px solid #a7f3d0', borderRadius: '6px', fontSize: '13px', color: '#059669' }}>
              <Loader2 size={14} className="animate-spin" />
              正在批量生成 第 {batchProgress.index}/{batchProgress.total} 章：{batchProgress.title}
              <span style={{ fontSize: '11px', color: '#6b7280' }}>（点"停止"可中止，已完成的会保留）</span>
            </div>
          )}

          {(streamContent || isStreaming) && (
            <div style={{ border: '1px solid var(--color-border)', borderRadius: '8px', padding: '16px', background: '#f8fafc', maxHeight: '400px', overflow: 'auto' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                  {isStreaming ? '正在生成...' : '生成完成'}
                </span>
                {isStreaming && <Loader2 size={14} className="animate-spin" />}
              </div>
              <div style={{ fontSize: '14px', lineHeight: '1.8', whiteSpace: 'pre-wrap' }}>
                {streamContent}
                {isStreaming && <span style={{ animation: 'blink 1s infinite' }}>▊</span>}
              </div>
            </div>
          )}

          {mandatoryResult && (
            <div style={{ marginTop: '16px' }}>
              <h4 style={{ fontSize: '13px', fontWeight: 600, marginBottom: '8px' }}>实质性要求提取结果</h4>
              <CopyableJson data={mandatoryResult} maxheight="300px" />
            </div>
          )}
        </div>
      )}

      {activeSection === 'gate' && (
        <div style={{ background: 'var(--color-surface)', borderRadius: '12px', padding: '24px', border: '1px solid var(--color-border)' }}>
          <h3 style={{ fontSize: '16px', fontWeight: 600, marginBottom: '16px' }}>闸门审核确认</h3>
          <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', marginBottom: '6px' }}>
            闸门 = 各阶段 AI 产出后的人工放行关卡：核对上一阶段的成果（大纲、正文等），点击「确认通过」后流水线才允许进入下一阶段。
          </p>
          <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', marginBottom: '16px' }}>
            每张卡片下方即为该阶段待审内容的摘要，可点击跳转按钮查看完整内容。
          </p>

          {gates.length > 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              {gates.map((gate, idx) => (
                <div
                  key={gate.stage}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '16px',
                    border: '1px solid var(--color-border)',
                    borderRadius: '8px',
                    background: gate.status === 'confirmed' ? '#ecfdf5' : gate.status === 'blocked' ? '#fef2f2' : '#f8fafc',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                    <div style={{
                      width: '32px',
                      height: '32px',
                      borderRadius: '50%',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      background: gate.status === 'confirmed' ? '#059669' : gate.status === 'blocked' ? '#dc2626' : '#94a3b8',
                      color: 'white',
                      fontSize: '14px',
                      fontWeight: 600,
                    }}>
                      {idx + 1}
                    </div>
                    <div>
                      <div style={{ fontWeight: 600, fontSize: '14px' }}>{gate.label}</div>
                      {gate.items && gate.items.length > 0 && (
                        <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '4px' }}>
                          检查项: {gate.items.join('、')}
                        </div>
                      )}
                      {(() => {
                        const preview = getGatePreview(gate.stage);
                        if (!preview) return null;
                        return (
                          <div style={{ marginTop: '6px', display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                            <span style={{ fontSize: '12px', color: 'var(--color-text-primary)' }}>{preview.text}</span>
                            {preview.jumpTo && gate.status === 'pending' && (
                              <button
                                onClick={() => setActiveSection(preview.jumpTo!)}
                                style={{
                                  padding: '2px 10px',
                                  background: 'transparent',
                                  color: '#2563eb',
                                  border: '1px solid #93c5fd',
                                  borderRadius: '6px',
                                  cursor: 'pointer',
                                  fontSize: '12px',
                                }}
                              >
                                {preview.jumpLabel}
                              </button>
                            )}
                          </div>
                        );
                      })()}
                      {gate.status === 'confirmed' && gate.review?.timestamp && (
                        <div style={{ fontSize: '12px', color: '#059669', marginTop: '4px' }}>
                          {gate.review.reviewer ? `${gate.review.reviewer} ` : ''}于 {new Date(gate.review.timestamp).toLocaleString()} 确认{gate.review.notes ? `：${gate.review.notes}` : ''}
                        </div>
                      )}
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <span style={{
                      fontSize: '12px',
                      padding: '4px 10px',
                      borderRadius: '12px',
                      background: gate.status === 'confirmed' ? '#d1fae5' : gate.status === 'blocked' ? '#fee2e2' : '#e2e8f0',
                      color: gate.status === 'confirmed' ? '#059669' : gate.status === 'blocked' ? '#dc2626' : '#64748b',
                    }}>
                      {gate.status === 'confirmed' ? '已确认' : gate.status === 'blocked' ? '已阻断' : '待确认'}
                    </span>
                    {gate.status === 'pending' && (
                      <button
                        onClick={() => handleConfirmGate(gate.stage)}
                        style={{
                          padding: '6px 14px',
                          background: '#059669',
                          color: 'white',
                          border: 'none',
                          borderRadius: '6px',
                          cursor: 'pointer',
                          fontSize: '12px',
                        }}
                      >
                        确认通过
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div style={{ textAlign: 'center', padding: '40px', color: 'var(--color-text-secondary)', fontSize: '14px' }}>
              暂无闸门信息，请先生成大纲
            </div>
          )}
        </div>
      )}

      {activeSection === 'structure' && (
        <div style={{ background: 'var(--color-surface)', borderRadius: '12px', padding: '24px', border: '1px solid var(--color-border)' }}>
          <h3 style={{ fontSize: '16px', fontWeight: 600, marginBottom: '16px' }}>标书5大结构模板</h3>
          <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', marginBottom: '16px' }}>
            标书标准章节骨架，确保不遗漏必要部分；已上传招标文件时会按其要求自动调整章节。应用后填入「大纲编辑」页（会覆盖现有大纲内容）。
          </p>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))', gap: '12px' }}>
            {STRUCTURE_TEMPLATES.map(tpl => (
              <div
                key={tpl.key}
                style={{
                  padding: '16px',
                  border: '1px solid var(--color-border)',
                  borderRadius: '8px',
                  cursor: 'pointer',
                  transition: 'all 0.2s',
                }}
                onClick={() => handleGenerateStructure(tpl.key)}
                onMouseEnter={(e) => {
                  (e.currentTarget as HTMLDivElement).style.borderColor = 'var(--color-primary)';
                  (e.currentTarget as HTMLDivElement).style.background = '#eff6ff';
                }}
                onMouseLeave={(e) => {
                  (e.currentTarget as HTMLDivElement).style.borderColor = 'var(--color-border)';
                  (e.currentTarget as HTMLDivElement).style.background = 'transparent';
                }}
              >
                <div style={{ fontWeight: 600, fontSize: '14px', marginBottom: '4px' }}>{tpl.label}</div>
                <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>{tpl.desc}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      {activeSection === 'coverage' && (
        <div style={{ background: 'var(--color-surface)', borderRadius: '12px', padding: '24px', border: '1px solid var(--color-border)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
            <h3 style={{ fontSize: '16px', fontWeight: 600 }}>评分矩阵覆盖率</h3>
            <button
              onClick={handleScoreCoverage}
              disabled={loading || !selectedProjectId}
              style={{
                padding: '6px 14px',
                background: 'var(--color-primary)',
                color: 'white',
                border: 'none',
                borderRadius: '6px',
                cursor: loading || !selectedProjectId ? 'not-allowed' : 'pointer',
                fontSize: '13px',
              }}
            >
              {loading ? '计算中...' : '计算覆盖率'}
            </button>
          </div>

          {scoreCoverage ? (
            <div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '12px', marginBottom: '16px' }}>
                <div style={{ padding: '16px', background: '#ecfdf5', borderRadius: '8px', textAlign: 'center' }}>
                  <div style={{ fontSize: '24px', fontWeight: 700, color: '#059669' }}>
                    {String((scoreCoverage as Record<string, unknown>).coverage_rate || '0')}%
                  </div>
                  <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '4px' }}>覆盖率</div>
                </div>
                <div style={{ padding: '16px', background: '#eff6ff', borderRadius: '8px', textAlign: 'center' }}>
                  <div style={{ fontSize: '24px', fontWeight: 700, color: '#2563eb' }}>
                    {String((scoreCoverage as Record<string, unknown>).covered_items || '0')}
                  </div>
                  <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '4px' }}>已覆盖评分项</div>
                </div>
                <div style={{ padding: '16px', background: '#fef2f2', borderRadius: '8px', textAlign: 'center' }}>
                  <div style={{ fontSize: '24px', fontWeight: 700, color: '#dc2626' }}>
                    {String((scoreCoverage as Record<string, unknown>).uncovered_items || '0')}
                  </div>
                  <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '4px' }}>未覆盖评分项</div>
                </div>
              </div>
              <CopyableJson data={scoreCoverage} maxheight="300px" />
            </div>
          ) : (
            <div style={{ textAlign: 'center', padding: '40px', color: 'var(--color-text-secondary)', fontSize: '14px' }}>
              点击"计算覆盖率"查看评分项覆盖情况
            </div>
          )}
        </div>
      )}

      {error && (
        <div style={{ marginTop: '16px', padding: '12px', background: '#fef2f2', borderRadius: '8px', color: '#dc2626', fontSize: '13px' }}>
          {error}
        </div>
      )}

      {showOverwriteConfirm && (
        <div style={{ position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, background: 'rgba(0,0,0,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000 }}>
          <div style={{ background: 'white', borderRadius: '12px', padding: '24px', width: '440px', maxWidth: '90vw' }}>
            <h3 style={{ fontSize: '16px', fontWeight: 600, marginBottom: '12px', display: 'flex', alignItems: 'center', gap: '8px' }}>
              <AlertTriangle size={18} color="#d97706" /> 覆盖大纲确认
            </h3>
            <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', lineHeight: 1.7, whiteSpace: 'pre-line', marginBottom: '16px' }}>
              {overwriteMsg}
            </p>
            <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
              <button
                onClick={() => setShowOverwriteConfirm(false)}
                style={{ padding: '6px 14px', background: '#f1f5f9', color: '#64748b', border: '1px solid var(--color-border)', borderRadius: '6px', cursor: 'pointer', fontSize: '13px' }}
              >
                取消
              </button>
              <button
                onClick={() => {
                  setShowOverwriteConfirm(false);
                  if (pendingStructureType) {
                    const structureType = pendingStructureType;
                    setPendingStructureType(null);
                    doGenerateStructure(structureType);
                  } else {
                    doGenerateOutline();
                  }
                }}
                style={{ padding: '6px 14px', background: '#dc2626', color: 'white', border: 'none', borderRadius: '6px', cursor: 'pointer', fontSize: '13px' }}
              >
                确认覆盖并{pendingStructureType ? '应用模板' : '重新生成'}
              </button>
            </div>
          </div>
        </div>
      )}

      <style>{`
        @keyframes blink {
          0%, 50% { opacity: 1; }
          51%, 100% { opacity: 0; }
        }
        .animate-spin {
          animation: spin 1s linear infinite;
        }
        @keyframes spin {
          from { transform: rotate(0deg); }
          to { transform: rotate(360deg); }
        }
      `}</style>
    </div>
  );
}
