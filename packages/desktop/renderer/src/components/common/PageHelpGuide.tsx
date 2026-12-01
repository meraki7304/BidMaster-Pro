import { useEffect, useRef, useState } from 'react';
import { CircleHelp } from 'lucide-react';
import { useResponsive } from '../../hooks/useResponsive';

export interface GuideStepItem {
  /** 具体操作标题 */
  title: string;
  /** 操作说明（点击位置、提交资料、查看结果与下一步衔接） */
  detail: string;
}

export type ModuleHelpKey =
  | 'dashboard'
  | 'interpret'
  | 'generate'
  | 'export'
  | 'check'
  | 'format'
  | 'knowledge'
  | 'news';

export const MODULE_HELP_STEPS: Record<ModuleHelpKey, GuideStepItem[]> = {
  dashboard: [
    {
      title: '新建投标项目或选中待办项目',
      detail:
        '点「新建项目」输入名称创建；已有项目点击列表对应行即可设为当前工作项目。',
    },
    {
      title: '进入「招标解读」拆解招标要求',
      detail:
        '从当前工作项目推进按钮或侧栏「招标解读」进入，上传招标书及补遗澄清文件，提取废标红线、资格条件和评分细则。',
    },
    {
      title: '推进至「投标生成」定目录、写正文',
      detail:
        '解读完成后自动解锁「投标生成」，按评分标准生成并保存标书目录，再结合企业资料逐章细写或批量生成全书正文。',
    },
    {
      title: '前往「标书导出」组装交付文件',
      detail:
        '章节完成后进入「标书导出」，核对封面信息与正/副本标识、选定样式模板并执行预检，导出 Word、PDF 或完整投标包。',
    },
    {
      title: '按需直接调用本地审查与排版工具',
      detail:
        '对线下现成标书查错或调格式时，直接从侧栏打开「标书合规审查」或「Word 排版」即可独立处理，无需新建项目。',
    },
  ],

  interpret: [
    {
      title: '上传招标文件并启动一键 AI 解读',
      detail:
        '拖入或选择招标文件及补遗澄清文件（支持 PDF、Word 等），点击「上传并一键 AI 解读」自动连续完成上传、全文与表格解析及 AI 深度解读；如需先检查原文也可点击次要按钮分步操作。',
    },
    {
      title: '查看解读总览与核心要点清单',
      detail:
        '解读完成后自动汇总核心要点、废标红线、评分细则、控标风险与项目基础信息，一眼掌握项目关键要求。',
    },
    {
      title: '逐项核对废标红线、评分细则与商务条款',
      detail:
        '切换「废标红线核验」「评分细则表」「风险与澄清建议」页签，逐项核实 ★/▲ 实质性指标、打分权重与需澄清条款。',
    },
    {
      title: '确认无误后进入「投标生成」',
      detail:
        '核对完毕后点「下一步：投标生成」，本次提取的红线与评分标准将自动带入后续目录和写作。',
    },
  ],

  generate: [
    {
      title: '在「① 编排标书目录」生成目录并查漏补齐',
      detail:
        '选用「按招标评分项生成目录（推荐）」生成多级目录，可拖动章节调序或从「常用章节模板」快速补全分册，并对照「评分项漏项核对」一键新增缺漏章节；已有目录时也可点「按意见重写 / 重生成」输入修改意见定向重写目录。',
    },
    {
      title: '点击「保存目录修改」锁定章节结构',
      detail:
        '确认目录层级、顺序与命名后点击「保存目录修改」，同步更新「② 撰写章节正文」的章节列表。',
    },
    {
      title: '在「② 撰写章节正文」配置写作方式并录入素材',
      detail:
        '按需展开「写作设置」选定编写方式与自动配图开关；重点章节先点开「补充素材」录入我方产品型号、团队名单与承诺指标。',
    },
    {
      title: '单章精写或一键批量生成未完成章节',
      detail:
        '逐章细写点击「AI 撰写本章」；快速出整本初稿点击「一键生成未完成章节」（或「全流程自动生成」）。',
    },
    {
      title: '按意见重写、扩写润色、原位配图并核改【待补】',
      detail:
        '通读各章正文预览，对配图位生成 AI 配图、利用「按意见重写」「扩写/润色」打磨细节，并将全部【待补】替换为我方真实数据后前往「标书导出」。',
    },
  ],

  export: [
    {
      title: '在「一、章节完成度核对」确认全部章节完稿',
      detail:
        '检查汇总指标与目录清单，确认需交付章节均为「已生成」；存在空章或草稿时先返回「投标生成」补齐再刷新。',
    },
    {
      title: '在「二、企业档案与防盗用水印」核对主体信息',
      detail:
        '选择对应的企业档案与防盗用水印开关（团队模式下企业档案与证照由管理员统一维护，普通成员可直接引用）。',
    },
    {
      title: '在「三、投标封面信息配置」核填封面与正/副本',
      detail:
        '逐字填写投标人全称、法定代表人/授权代表、项目编号、标段/包号及落款日期，选定「正本」或「副本」并保存。',
    },
    {
      title: '选定样式模板并一键导出交付文件',
      detail:
        '按招标文件装帧要求选择通用标准标书、政府采购、工程建设、技术标暗标或自定义样式模板，可先运行「一键版式合规预检」核查细节，再导出 Word / PDF（团队模式下自定义样式模板由管理员在「平台设置 → 样式模板」统一维护，普通成员可查看参数）。',
    },
  ],

  check: [
    {
      title: '选择「站内项目体检」或「外部标书对比」',
      detail:
        '核查系统内正在编制的项目切至「站内项目体检」自动读取；核查线下已写好的 Word/PDF 标书切至「外部标书对比」并上传文件。',
    },
    {
      title: '运行「全面体检」或按需展开专项检查',
      detail:
        '交标前直接选中「全面体检」，一次覆盖核心合规、资质、报价、查重与错别字；复核单个维度时展开「按专项检查」。',
    },
    {
      title: '优先处置触发一票否决的高风险与漏答项',
      detail:
        '在报告中按风险等级筛选，重点核对缺失资格证明、未点对点响应的 ★/▲ 条款、评分漏项以及前后数据矛盾点。',
    },
    {
      title: '结合「废标自查」完成线下人工核销并导出整改报告',
      detail:
        '切至「废标自查」逐项核对盖章、骑缝章、密封与保证金到账等线下人工项，并导出审查报告分发团队整改复查。',
    },
  ],

  format: [
    {
      title: '选择对应文档处理页签',
      detail:
        '统一版式选「一键排版」；排查格式偏差选「格式检查」；逐项核对差异选「前后对比」；对比修改增删选「双版本修订对比」。',
    },
    {
      title: '上传本地标准 .docx 标书文档',
      detail:
        '点击或拖拽上传待处理的 .docx 文件；「双版本修订对比」依次上传旧稿与新稿两份文档进行差异比对。',
    },
    {
      title: '选定样式模板与输出格式',
      detail:
        '挑选通用标准标书、政府采购、工程建设、技术标暗标或自定义模板（团队模式下由管理员在「平台设置 → 样式模板」统一维护，普通成员可预览参数），按需选择输出 Word (.docx)、PDF 或深度美化模式。',
    },
    {
      title: '查看调整明细并下载独立新文件',
      detail:
        '处理完成后核对排版统计与格式偏差列表，点击下载全新成稿（原上传文件不会被修改或覆盖）。',
    },
  ],

  knowledge: [
    {
      title: '按资料用途分类管理知识库（团队模式由管理员维护）',
      detail:
        '单机用户或团队管理员可点击「新建」分别建立企业资质、同类业绩合同、人员证书、技术方案等分类库；团队普通成员可在此直接浏览与检索全部共享资料。',
    },
    {
      title: '上传清晰文字版企业资料',
      detail:
        '具备维护权限时，选中目标知识库并将资质台账、业绩合同关键页、产品白皮书和技术方案上传入库，也可在已收录文档清单中清理旧版本资料。',
    },
    {
      title: '用检索测试验证关键资料能否准确命中',
      detail:
        '展开「检索测试」，输入高频资质名、产品型号或典型业绩关键词试查，确认排名前列的命中片段准确完整。',
    },
    {
      title: '在「投标生成」中引用知识库编写正文',
      detail:
        '前往「投标生成 → ② 撰写章节正文」，选择「结合企业知识库 + 目录编写（推荐）」或「严格仅用企业知识库」，写标书时自动检索带入企业真实数据。',
    },
  ],

  news: [
    {
      title: '在「源头直采」或「今日热点/商机」获取最新公告',
      detail:
        '在「选择地区」中选全国或省市招采官网，填写「包含以下任一关键词」与发布时间范围后查找最新公告，或在「今日热点/商机」浏览当日高匹配机会。',
    },
    {
      title: '在「标讯库」组合筛选并使用「AI 挑标」',
      detail:
        '按所属地区、公告类型、预算范围与「更多筛选」收敛目标，再点开「AI 挑标」填写企业画像，评出高匹配商机。',
    },
    {
      title: '查看公告详情、修正关键信息或跳转官网核验',
      detail:
        '点击「详情」查看预算、截止时间、联系方式与正文；如需下载受控附件可直达官网，也可复制网页正文用「粘贴网页公告导入」补录。',
    },
    {
      title: '设置自动监控，看中项目后「一键立项」',
      detail:
        '在「自动监控」为长期跟进的地区与关键词新建监控任务并设定监控频率；锁定商机后点击「一键立项」直接建项并转入招标解读。',
    },
  ],
};

export interface PageHelpGuideProps {
  moduleKey: ModuleHelpKey;
}

/**
 * 页头「使用说明」按钮：点开后列出本页操作步骤。
 * 平时不占版面；更具体的问题交给右下角 AI 助手解答。
 */
export default function PageHelpGuide({ moduleKey }: PageHelpGuideProps) {
  const { isMobile } = useResponsive();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const steps = MODULE_HELP_STEPS[moduleKey];

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  return (
    <div ref={wrapRef} style={{ position: 'relative', flexShrink: 0 }}>
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        aria-haspopup="dialog"
        className="bm-btn bm-btn-ghost bm-btn-sm"
      >
        <CircleHelp size={14} />
        <span>使用说明</span>
      </button>

      {open && (
        <>
          {isMobile && (
            <div
              aria-hidden="true"
              onClick={() => setOpen(false)}
              style={{ position: 'fixed', inset: 0, zIndex: 139, background: 'rgba(15, 23, 42, 0.35)' }}
            />
          )}
          <div
            role="dialog"
            aria-label="使用说明"
            className="bm-popover"
            style={{
              ...(isMobile
                ? {
                    position: 'fixed',
                    left: '12px',
                    right: '12px',
                    bottom: 'calc(12px + env(safe-area-inset-bottom, 0px))',
                    zIndex: 140,
                  }
                : {
                    position: 'absolute',
                    right: 0,
                    top: 'calc(100% + 6px)',
                    width: 'min(420px, calc(100vw - 24px))',
                    zIndex: 60,
                  }),
              maxHeight: '70vh',
              overflowY: 'auto',
              padding: '14px 16px',
              textAlign: 'left',
            }}
          >
            <ol style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '12px' }}>
              {steps.map((step, idx) => (
                <li key={step.title} style={{ display: 'flex', alignItems: 'flex-start', gap: '10px' }}>
                  <span
                    style={{
                      width: '20px',
                      height: '20px',
                      borderRadius: '50%',
                      flexShrink: 0,
                      marginTop: '1px',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      background: 'var(--color-primary-light)',
                      color: 'var(--color-primary)',
                      fontSize: '11.5px',
                      fontWeight: 700,
                      fontVariantNumeric: 'tabular-nums',
                    }}
                  >
                    {idx + 1}
                  </span>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text)', lineHeight: 1.45 }}>
                      {step.title}
                    </div>
                    <p style={{ margin: '3px 0 0', fontSize: '12.5px', lineHeight: 1.6, color: 'var(--color-text-secondary)' }}>
                      {step.detail}
                    </p>
                  </div>
                </li>
              ))}
            </ol>
            <div
              style={{
                marginTop: '12px',
                paddingTop: '10px',
                borderTop: '1px solid var(--color-border)',
                fontSize: '12px',
                color: 'var(--color-text-muted)',
              }}
            >
              其它问题可直接问右下角「AI 助手」。
            </div>
          </div>
        </>
      )}
    </div>
  );
}
