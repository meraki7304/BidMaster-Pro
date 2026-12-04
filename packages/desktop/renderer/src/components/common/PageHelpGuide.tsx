import { CircleHelp } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { useResponsive } from '@/hooks/useResponsive';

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
  | 'template-filler'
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
      title: '逐项核对红线、评分细则与目录页码，按需重新解读',
      detail:
        '切换「废标红线核验」「评分细则表」「风险与澄清建议」「目录与格式」与「项目基础信息」页签，点击目录页码可直接预览对应原文；如需调整可点顶部「重新解读」，留空直接全量重解，填写要求则按意见定向补充或修正。',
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
        '选用「按招标评分项生成目录（推荐）」生成多级目录，可拖动章节调序并对照「评分项漏项核对」一键新增缺漏章节；也可在「生成/调整要求」中输入要求或点选快捷补充指令融合补全投标函、资格审查、商务报价与售后章节（未涉及章节原样保留）。如需分册交付，可在「标书导出」页按自定义分册独立导出。',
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
      title: '重新生成打磨、新旧对比、原位配图并核改【待补】',
      detail:
        '通读各章正文预览，对配图位生成 AI 配图；点击「重新生成」可留空直接重生成，或点选扩写/润色/精简/量化等快捷要求按需改写，并在完成后直接查看新旧对比或一键回退原稿，核改全部【待补】后前往「标书导出」。',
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
      title: '选定样式模板并一键导出（支持合册或分册独立导出）',
      detail:
        '按招标文件装帧要求选择通用标准标书、政府采购、部队采购标书、工程建设、技术标暗标或自定义样式模板，可先运行「一键版式合规预检」核查细节，再导出整本 Word / PDF，或在「分册独立导出」区结合招标分册要求让 AI 智能分册（支持自定义分成几册与拆法）、使用快捷预设或手动自定义分册拆分为多册独立 Word 文件（团队模式下自定义样式模板由管理员在「平台设置 → 样式模板」统一维护，普通成员可查看参数）。',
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
        '挑选通用标准标书、政府采购、部队采购标书、工程建设、技术标暗标或自定义模板（团队模式下由管理员在「平台设置 → 样式模板」统一维护，普通成员可预览参数），按需选择输出 Word (.docx)、PDF 或深度美化模式。',
    },
    {
      title: '查看调整明细并下载独立新文件',
      detail:
        '处理完成后核对排版统计与格式偏差列表，点击下载全新成稿（原上传文件不会被修改或覆盖）。',
    },
  ],

  'template-filler': [
    {
      title: '上传招标方给定的 .docx Word 模板',
      detail:
        '点击或拖入需求书、资格审查表、标准响应附件等 .docx 文件，系统将自动识别表格键值项、参数响应行与段落填空位，保持原表格边框与版式不变。',
    },
    {
      title: '勾选关联知识库并补充说明（可选）',
      detail:
        '默认联动企业基础档案（敏感信息仅在本地确定性匹配，不外发大模型），并默认全选可用知识库；可按需勾选特定库或输入补充填充说明。',
    },
    {
      title: '核对自动填充结果并在线补填遗漏项',
      detail:
        '遵循“有啥补充啥”原则，资料库中无依据的字段自动留空不编造；可按「全部 / 已补充 / 待补充」筛选并直接修改或人工补填。',
    },
    {
      title: '应用修改并下载填充后的 Word 文档',
      detail:
        '微调后点击「应用修改并更新文档」，或直接点击「下载填充后的 Word 文档」（存在未同步修改时将自动先更新再下载）。',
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

function GuideSteps({ steps }: { steps: GuideStepItem[] }) {
  return (
    <>
      <ol className="flex flex-col gap-3">
        {steps.map((step, idx) => (
          <li key={step.title} className="flex items-start gap-2.5">
            <span className="mt-px inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-primary-soft text-2xs font-bold text-primary tabular-nums">
              {idx + 1}
            </span>
            <div className="min-w-0">
              <div className="text-sm leading-snug font-semibold text-foreground">{step.title}</div>
              <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{step.detail}</p>
            </div>
          </li>
        ))}
      </ol>
      <div className="mt-3 border-t pt-2.5 text-xs text-muted-foreground">其它问题可直接问右下角「AI 助手」。</div>
    </>
  );
}

/**
 * 页头「使用说明」按钮：点开后列出本页操作步骤。
 * 平时不占版面；更具体的问题交给右下角 AI 助手解答。
 * 桌面端为按钮下方的弹出层，手机端为底部抽屉（内容较长，弹出层放不下）。
 */
export default function PageHelpGuide({ moduleKey }: PageHelpGuideProps) {
  const { isMobile } = useResponsive();
  const steps = MODULE_HELP_STEPS[moduleKey];

  const trigger = (
    <Button type="button" variant="ghost" size="sm">
      <CircleHelp />
      <span>使用说明</span>
    </Button>
  );

  if (isMobile) {
    return (
      <Sheet>
        <SheetTrigger asChild>{trigger}</SheetTrigger>
        <SheetContent side="bottom">
          <SheetHeader>
            <SheetTitle>使用说明</SheetTitle>
            <SheetDescription className="sr-only">本页的操作步骤</SheetDescription>
          </SheetHeader>
          <SheetBody>
            <GuideSteps steps={steps} />
          </SheetBody>
        </SheetContent>
      </Sheet>
    );
  }

  return (
    <Popover>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        align="end"
        aria-label="使用说明"
        className="max-h-[min(70vh,var(--radix-popover-content-available-height))] w-[min(420px,calc(100vw-1.5rem))] px-4 py-3.5"
      >
        <GuideSteps steps={steps} />
      </PopoverContent>
    </Popover>
  );
}
