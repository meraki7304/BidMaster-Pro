import { useState } from 'react';
import {
  ListOrdered,
  ChevronDown,
  ChevronUp,
  AlertCircle,
} from 'lucide-react';
import {
  Collapsible,
  CollapsibleTrigger,
  CollapsibleContent,
} from '@/components/ui/collapsible';
import { Card } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';

const CIRCLED_NUMS = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧'] as const;

export interface GuideStepItem {
  /** 具体操作标题 */
  title: string;
  /** 细致操作说明（点击位置、提交资料、查看结果与下一步衔接） */
  detail: string;
}

export interface GuideNoteItem {
  /** 注意事项小标题 */
  title: string;
  /** 自然通顺的专业实操说明 */
  detail: string;
}

export interface ModuleHelpConfig {
  /** 收起状态展示的精炼粗略步骤条（3~5 步） */
  shortSteps: string[];
  /** 展开状态上方全宽展示的详细操作步骤 */
  steps: GuideStepItem[];
  /** 展开状态正下方全宽展示的注意事项 */
  notes: GuideNoteItem[];
}

export type ModuleHelpKey =
  | 'dashboard'
  | 'interpret'
  | 'generate'
  | 'export'
  | 'check'
  | 'format'
  | 'knowledge'
  | 'news'
  | 'settings';

export const MODULE_HELP_CONFIGS: Record<ModuleHelpKey, ModuleHelpConfig> = {
  dashboard: {
    shortSteps: [
      '新建或选中项目',
      '招标解读拆解要点',
      '投标生成编写正文',
      '标书导出与合规审查',
    ],
    steps: [
      {
        title: '新建投标项目或选中待办项目',
        detail:
          '点右上角「新建项目」输入名称创建；已有项目点对应行即可设为当前工作项目。',
      },
      {
        title: '进入「招标解读」拆解招标要求',
        detail:
          '从项目行推进按钮或左侧「招标解读」进入，上传招标书及补遗澄清文件，提取废标红线、资格条件和评分细则。',
      },
      {
        title: '推进至「投标生成」定大纲、写正文',
        detail:
          '解读完成后自动解锁「投标生成」，按评分标准生成并保存目录，再结合企业资料单章细写或批量生成全书正文。',
      },
      {
        title: '前往「标书导出」组装交付文件',
        detail:
          '章节完成后进入「标书导出」，核对封面信息与正/副本标识、选定版式并预检，一键导出 Word、PDF 或完整投标包。',
      },
      {
        title: '按需独立使用审查与排版工具',
        detail:
          '对现成标书查错或调格式时，直接从左侧打开「标书合规审查」或「Word 排版与模板」；耗时任务进度可在顶部及对应页面查看。',
      },
    ],
    notes: [
      {
        title: '选中项目与左侧核心菜单联动',
        detail:
          '选中项目后，左侧「招标解读」「投标生成」「标书导出」均围绕该项目展开，不同项目资料与正文相互隔离。',
      },
      {
        title: '三步核心流程按顺序递进解锁',
        detail:
          '完成招标解读后解锁「投标生成」，保存大纲并产生章节后解锁「标书导出」，防止跳过前置解读漏答得分项。',
      },
      {
        title: '已有现成标书可直接独立审查和排版',
        detail:
          '线下写好的 Word/PDF 标书无需建项，直接打开左侧「标书合规审查」或「Word 排版与模板」上传处理。',
      },
      {
        title: '后台任务运行期间可切换项目或页面',
        detail:
          '招标解读、批量写作、合规审查、标讯采集均在后台执行，切换页面不中断，切回即可查看进度与结果。',
      },
      {
        title: '首次使用前先完成模型与资料准备',
        detail:
          '初次使用先在「平台设置」填写模型密钥并测通；需自动引用公司资质与业绩时，提前在「企业知识库」分类上传。',
      },
    ],
  },

  interpret: {
    shortSteps: [
      '上传招标与补遗文件',
      '提取全文与表格',
      'AI 解读核对废标与打分项',
      '进入投标生成',
    ],
    steps: [
      {
        title: '上传招标文件正本及全部补遗澄清文件',
        detail:
          '拖入或选择招标文件（支持 PDF、Word 等）；如有补充通知、答疑纪要或更正公告，一并多选上传以保持口径最新。',
      },
      {
        title: '启动文档解析，提取正文与参数表格',
        detail:
          '执行「开始解析」将正文、技术参数表和评分表转为结构化内容，核对提取字数完整后再进入 AI 解读。',
      },
      {
        title: '运行全量 AI 解读生成分析工作台',
        detail:
          '启动「开始全量 AI 解读」（约 1～3 分钟），自动提炼项目概况、资格要求、废标红线、商务条款、评分细则与控标风险。',
      },
      {
        title: '逐项核对废标红线、评分细则与商务条款',
        detail:
          '切换查看「重点清单」「必满足红线核验」「评分细则表」「控标与风险预警」，核实 ★/▲ 实质性指标及需澄清条款。',
      },
      {
        title: '确认无误后进入「投标生成」',
        detail:
          '核对完毕后点右下角「下一步：前往投标文件生成」，本次提取的红线与评分标准将自动带入后续目录和写作环节。',
      },
    ],
    notes: [
      {
        title: '多文件合并解读，避免遗漏补遗变更',
        detail:
          '将招标书正本与全部补遗、答疑文件一并上传解析，合并通读可避免按过期条款编标。',
      },
      {
        title: '扫描件或图片版 PDF 务必核查提取字数',
        detail:
          '模糊或倾斜的纯图片扫描件识别易漏字或表格错位，解析后应核对字数与核心参数，有条件时优先上传官方文字版。',
      },
      {
        title: '带 ★ 实质性条款与打分权重须对照原件复核',
        detail:
          '资格条件、★/▲ 一票否决项、保证金金额、开标截止时间与分值计算方式，务必与招标书原件逐字核对。',
      },
      {
        title: '解析与解读在后台运行，切页不丢进度',
        detail:
          '大型文件解析和全量解读期间可切去处理知识库、标讯或其他项目，回到本页即可查看结果。',
      },
      {
        title: '支持局部重跑与换标书覆盖旧记录',
        detail:
          '需局部刷新重点清单或深挖隐藏 ★/▲ 指标时，直接用工作台局部刷新或深度扫描；更换全新招标书时勾选「覆盖历史解读结果」。',
      },
    ],
  },

  generate: {
    shortSteps: [
      '编排并保存标书大纲',
      '选定知识库引用方式',
      '单章精写或一键批量生成',
      '配图润色审核并去导出',
    ],
    steps: [
      {
        title: '在「① 大纲编排」生成目录并补齐漏分项',
        detail:
          '在默认「对齐评分项模式」下生成大纲，检查下方评分覆盖诊断表，一键补齐标红漏项并按需调整目录顺序。',
      },
      {
        title: '点击「保存大纲」锁定章节结构',
        detail:
          '确认目录层级与写作要点后点击「保存大纲」，随即解锁并同步「② 章节正文生成与精修」。',
      },
      {
        title: '切换至「② 章节正文」并选定写作方式',
        detail:
          '已上传公司资料选用「结合企业知识库 + 大纲编写（推荐）」，暂无资料选「按招标要求与大纲编写」；重点章节可先录入「章节补充素材」。',
      },
      {
        title: '单章精细撰写或一键批量生成未完成章节',
        detail:
          '逐章精写点右侧「AI 撰写本章」；快速出初稿点左侧「一键生成未完成章节」，后台并行编写并逐章保存。',
      },
      {
        title: '按需开启自动配图、局部扩写与润色',
        detail:
          '技术方案、组织架构、实施流程等章节可启用 AI 自动配图；编辑模式下可框选段落扩写/润色，或使用「按修改建议重写」。',
      },
      {
        title: '核改【待补】占位项并前往「标书导出」',
        detail:
          '通读各章，将【待补】替换为公司真实数据、人员名单与承诺指标并保存，完成后点右上角「下一步：标书导出」。',
      },
    ],
    notes: [
      {
        title: '修改大纲后须先「保存大纲」再写正文',
        detail:
          '在「① 大纲编排」增删改或调序后必须点击「保存大纲」生效，否则正文区仍沿用旧目录。',
      },
      {
        title: '批量生成逐章落库，边写边审',
        detail:
          '每完成一章立即保存并更新字数状态，无需等全书写完即可点开已完成章节审阅编辑。',
      },
      {
        title: '生成期间切章或离开页面不中断',
        detail:
          '单章撰写、批量生成与配图均在后台运行，期间可自由切换章节或页面，返回自动接续进度。',
      },
      {
        title: '引用真实资质与业绩前先完善企业知识库',
        detail:
          '知识库模式优先检索已上传材料，提前备齐营业执照、同类业绩合同与人员证书可减少【待补】占位。',
      },
      {
        title: '整章重写前自动保存历史版本',
        detail:
          '再次生成或重写已有内容章节时自动留存旧稿，新稿不理想可在历史版本中一键还原。',
      },
      {
        title: '启用自动配图须先配置生图模型',
        detail:
          '章节配图依赖文生图能力，使用前请先在「平台设置 → 模型配置」绑定并测通 AI 配图模型。',
      },
    ],
  },

  export: {
    shortSteps: [
      '核对章节完成度',
      '填写封面与正副本',
      '选样式并做合规预检',
      '一键导出交付文件',
    ],
    steps: [
      {
        title: '在「一、章节完成度核对」确认各章完稿',
        detail:
          '检查汇总指标与目录清单，确认交付章节均为「已生成」；有空章或草稿时先回「投标生成」补齐再刷新。',
      },
      {
        title: '填写投标封面信息与正/副本标识',
        detail:
          '准确填写项目名称、招标编号、投标人全称、法定代表人/授权代表及落款日期，选定「正本」或「副本」并保存。',
      },
      {
        title: '选择符合招标要求的排版样式',
        detail:
          '在「二、选择排版样式与一键导出」挑选通用公文、政府采购、工程建设、技术标暗标或自定义样式模板。',
      },
      {
        title: '执行版式与合规预检',
        detail:
          '导出前运行预检，排查未完成章节、残留【待补】占位符及未闭环的废标自查告警。',
      },
      {
        title: '一键导出 Word、PDF 或完整投标压缩包',
        detail:
          '按递交要求导出 Word、PDF 或完整压缩包并下载到本地，用于签章、打印或上传电子标平台。',
      },
    ],
    notes: [
      {
        title: '封面项目名称与招标编号须与招标书一字不差',
        detail:
          '开标初审严格核对封面项目全称、招标编号、分包号、公章全称及正/副本标识，保存前请对照招标书首页逐字核验。',
      },
      {
        title: '导出前先跑预检可拦截低级疏漏',
        detail:
          '预检可提前发现漏写章节、未替换【待补】占位符和未确认合规提醒，避免装订或上传后返工。',
      },
      {
        title: '技术标暗标与“一正多副”操作规范',
        detail:
          '盲评/暗标须选「技术标暗标」模板自动隐藏封面、页眉页脚与作者信息；一正多副先选「正本」导出，再改「副本」保存导出。',
      },
      {
        title: '导出 PDF 依赖本机已安装 Word 或 LibreOffice',
        detail:
          '本机未安装 Microsoft Word 或 LibreOffice 时，可先导出 Word 成稿，再通过本地 WPS/Word 另存为 PDF。',
      },
      {
        title: '大体积标书后台组装，切页不中断',
        detail:
          '含大量配图或数百页正文的标书组装耗时略长，切去其他页面不影响任务，完成后回来下载即可。',
      },
    ],
  },

  check: {
    shortSteps: [
      '选择站内项目或外部标书',
      '执行全面或专项合规体检',
      '排查废标与评分项漏项',
      '核对人工清单并导出报告',
    ],
    steps: [
      {
        title: '选择站内项目或上传外部标书',
        detail:
          '审查站内项目切至「站内项目体检」自动读取；审查线下 Word/PDF 标书保持「外部标书对比」并上传投标文件（建议附带招标文件）。',
      },
      {
        title: '运行「全面检查」或按需执行专项核查',
        detail:
          '初次把关选「全面检查」，一次覆盖响应完整性、废标风险、报价算术、查重与错别字；局部复查可选专项卡片。',
      },
      {
        title: '优先排查高风险废标点与评分漏项',
        detail:
          '筛选高风险与警告项，逐条查看缺失的资格证明、未响应的 ★/▲ 指标或漏写评分项，分工补齐。',
      },
      {
        title: '核对签章、密封与保证金人工自查清单',
        detail:
          '切至「废标自查」清单，结合线下准备逐项核对公章骑缝章、法人签字授权、密封标识、投标有效期与保证金到账时间。',
      },
      {
        title: '导出整改报告并回看历史记录',
        detail:
          '导出整改报告发团队修改；页面底部保留该项目历次审查快照，可随时查看详情对比。',
      },
    ],
    notes: [
      {
        title: 'AI 审查不能替代开标前的线下实物复核',
        detail:
          '纸质盖章清晰度、骑缝章、法人手签、密封袋外贴信息及银行保证金到账时间，必须人工对照原件最终复核。',
      },
      {
        title: '外部对比同时上传招标书才能核对红线与打分项',
        detail:
          '仅传投标文件可查内部查重、算术与错别字；同时上传招标文件才能对照核验 ★/▲ 条款与评分覆盖度。',
      },
      {
        title: '整改后建议重新审查确认高风险清零',
        detail:
          '无论在「投标生成」修改还是线下修订重传，改完后再跑一次体检确认红灯消除后再封标。',
      },
      {
        title: '历次审查报告自动留痕',
        detail:
          '底部历史记录按时间保留每次审查快照，点「查看详情」即可回看当时问题清单与整改建议。',
      },
      {
        title: '审查任务在后台运行，切页不中断',
        detail:
          '全维度深度审查需一到数分钟，运行期间可切去其他页面工作，完成后回来查看报告。',
      },
    ],
  },

  format: {
    shortSteps: [
      '选择排版或对比工具页签',
      '上传 .docx 文档',
      '选定样式模板并执行处理',
      '查看统计并下载新文件',
    ],
    steps: [
      {
        title: '选择需要使用的工具页签',
        detail:
          '统一版式选「一键排版」；扫描版式问题选「格式检查」；看调整统计选「前后对比」；比对修改痕迹选「双版本修订对比」；定制规范选「样式模板配置」。',
      },
      {
        title: '上传本地 `.docx` 标书文档',
        detail:
          '拖入待处理的 `.docx` 文件；「双版本修订对比」按左原稿、右定稿顺序上传两份文件。',
      },
      {
        title: '选定样式模板与输出格式',
        detail:
          '选择通用公文、政府采购、工程建设、技术标暗标或自定义样式模板，并选定输出 Word 或 PDF。',
      },
      {
        title: '执行排版、检查或对比',
        detail:
          '自动规整标题层级、字体字号、行距缩进、页眉页脚与表格边框，或生成带 Word 审阅标记的对比文档。',
      },
      {
        title: '查看统计明细并下载新文件',
        detail:
          '在结果区核对版式调整汇总或格式问题明细，下载处理后的新文件。',
      },
    ],
    notes: [
      {
        title: '仅支持 `.docx` 格式，老版 `.doc` 需先另存转换',
        detail:
          '旧版 `.doc` 或 `.wps` 请先在本地 Word/WPS 中「另存为 .docx」再上传。',
      },
      {
        title: '只调整版式外观，不改正文且不覆盖原稿',
        detail:
          '一键排版仅调整字体、字号、行距、页边距与页眉页脚等样式，生成独立新文件供下载，原文件保持不变。',
      },
      {
        title: '双版本修订对比按“左原稿、右定稿”上传',
        detail:
          '生成的对比稿可在 Microsoft Word「审阅」窗格中逐条查看并接受/拒绝增删修订。',
      },
      {
        title: '特殊排版参数可存为自定义模板复用',
        detail:
          '招标书指定特殊字体、字号或页边距时，在「样式模板配置」保存为自定义模板，全站排版与导出通用。',
      },
      {
        title: '大文档处理在后台执行，切页不中断',
        detail:
          '数百页或含大量高分辨率图片的文档处理耗时略长，切去其他页面不影响任务，完成后回来下载。',
      },
    ],
  },

  knowledge: {
    shortSteps: [
      '按类别新建知识库',
      '批量上传企业资质与方案',
      '等待入库并搜索验证',
      '写标书时按需引用',
    ],
    steps: [
      {
        title: '在左侧按资料类型新建知识库',
        detail:
          '点左侧「新建」按用途分库管理，便于精准检索与日常维护。',
      },
      {
        title: '批量上传公司资质、业绩合同与技术方案',
        detail:
          '选中目标知识库，将营业执照说明、资质清单、同类业绩合同、人员履历、产品白皮书和技术方案拖入右侧上传区。',
      },
      {
        title: '等待入库并用搜索框验证',
        detail:
          '状态变为绿色「入库成功」后，在下方搜索框输入核心产品、资质或业绩关键词试查，确认能检出对应原文。',
      },
      {
        title: '在「投标生成」选用知识库模式引用',
        detail:
          '前往「投标生成 → ② 章节正文」，选择「结合企业知识库 + 大纲编写（推荐）」，写作时自动匹配带入企业真实资料。',
      },
    ],
    notes: [
      {
        title: '按“资质、业绩、人员、技术方案”分库命中率更高',
        detail:
          '建议分建「企业资质与荣誉」「同类业绩合同」「核心人员证书」「产品与技术方案」等分类库，避免不同资料混杂。',
      },
      {
        title: '切勿上传过期证书或涉密底价文件',
        detail:
          '过期证书、作废授权书和未脱敏成本表入库后可能被误写入标书正文，入库前须把关并定期清理。',
      },
      {
        title: '同名文件重新上传会自动覆盖旧版',
        detail:
          '资质换证、业绩补充或手册升级时保持同名上传即可自动替换旧内容，防止新旧信息冲突。',
      },
      {
        title: '须先配置向量模型，避免纯图片扫描件',
        detail:
          '上传前须在「平台设置 → 模型配置」测通向量模型；纯图片扫描件建议先整理为 Word 或文字版 PDF。',
      },
      {
        title: '大批量文档在后台解析入库',
        detail:
          '一次上传多份厚重手册或历史标书时，后台持续解析入库，期间可切去其他页面稍后查看状态。',
      },
    ],
  },

  news: {
    shortSteps: [
      '完善主营业务关键词',
      '定向采集或看今日热点',
      'AI 挑标筛选高匹配商机',
      '定时监控与一键立项',
    ],
    steps: [
      {
        title: '维护企业主营业务关键词与画像条件',
        detail:
          '梳理核心业务词、目标地区、预算区间及排除词，精准锁定对口商机。',
      },
      {
        title: '通过「六张网采集台」或「今日热点/商机」拉取公告',
        detail:
          '在「六张网采集台」输入业务词一键采集各大官方站点最新公告，或在「今日热点/商机」浏览近期高预算项目。',
      },
      {
        title: '在「标讯搜索库」筛选并用 AI 智能挑标评估',
        detail:
          '按关键词、地区、预算和时间筛选并启用 AI 智能挑标；点公告标题可在右侧抽屉查看预算、截止时间、联系方式与原文链接。',
      },
      {
        title: '在「定时监控任务」配置自动巡检',
        detail:
          '为长期跟进的核心行业词新建定时规则和抓取周期，按时自动拉取新标讯并汇总提醒。',
      },
      {
        title: '看中商机后点击「一键立项」开始做标',
        detail:
          '在详情区点「一键立项」，后台自动创建项目并尝试拉取公告附件，完成后直接进入「招标解读」。',
      },
    ],
    notes: [
      {
        title: '关键词宽窄适中，善用排除词',
        detail:
          '核心业务词搭配目标地区、预算门槛与排除词组合过滤，可减少无关项目干扰。',
      },
      {
        title: '采集与一键立项拉取附件均在后台执行',
        detail:
          '采集公告、智能挑标和下载附件均在后台运行，顶部进度条实时更新，切页不中断。',
      },
      {
        title: '定时巡检需保持软件运行',
        detail:
          '常驻监控按设定周期自动抓取，需每日定时提醒时请保持软件处于开启状态。',
      },
      {
        title: '需登录下载的附件可在立项后手动补充',
        detail:
          '部分交易中心或央企平台需账号登录、扫码或缴费下载文件，立项后从官网下载再拖入「招标解读」即可。',
      },
      {
        title: '遇到站点冷却提示可直达原文或稍后重试',
        detail:
          '外部站点出现冷却或验证提示属官网防频繁访问机制，点「原文链接」在浏览器查看或几分钟后重试。',
      },
    ],
  },

  settings: {
    shortSteps: [
      '添加服务商并填 API Key',
      '指定默认模型并测试连通',
      '按需配置环节专属模型',
      '调整运行参数与默认偏好',
    ],
    steps: [
      {
        title: '在「模型配置」添加服务商并填入 API Key',
        detail:
          '选择已开通的服务商（如 DeepSeek、通义千问、硅基流动、OpenAI 等），粘贴 API Key 与接口地址，测试连通后保存并启用。',
      },
      {
        title: '指定系统默认模型并测试连通性',
        detail:
          '分别为「对话 (LLM)」「向量 (Embedding)」「AI 配图」选定默认模型，逐一测通后保存。',
      },
      {
        title: '按需在「智能体模型配置」分配环节专属模型',
        detail:
          '可为招标解读、正文编写等不同环节单独指定推理或高速模型；未调整时统一沿用默认对话模型。',
      },
      {
        title: '在「运行参数设置」调整并发与默认偏好',
        detail:
          '按需调整批量生成并行章节数、默认写作方式、配图比例与去水印偏好，以及标讯采集回溯时长与挑标门槛。',
      },
    ],
    notes: [
      {
        title: '普通用户配好「模型配置」即可使用全套功能',
        detail:
          '完成服务商 API Key 录入和默认模型绑定即可开始解读、写标书与审查，其余进阶页签保持默认即可。',
      },
      {
        title: '知识库与自动配图分别依赖向量模型与生图模型',
        detail:
          '招标解读、大纲写标书和审查仅需对话模型；启用「企业知识库」须测通向量模型，启用「AI 自动配图」须测通文生图模型。',
      },
      {
        title: '接口限流时调低并行章节数',
        detail:
          '批量写作频繁触发限流或排队时，在「运行参数设置」将并行章节数调至 1～2 章，或检查账号配额。',
      },
      {
        title: '连接测试失败优先排查密钥与额度',
        detail:
          '常见原因为 API Key 首尾多余空格、接口地址不完整、账户欠费或对应模型未在控制台开通权限。',
      },
      {
        title: 'API 密钥仅存储在本地或自有服务器',
        detail:
          '密钥不上传给无关第三方；在「服务连接」开启局域网访问时，请仅在可信办公内网使用并妥善保管。',
      },
    ],
  },
};

export interface PageHelpGuideProps {
  moduleKey: ModuleHelpKey;
  /** 容器额外内联样式 */
  style?: React.CSSProperties;
  /** HTML id */
  id?: string;
}

export default function PageHelpGuide({ moduleKey, style, id }: PageHelpGuideProps) {
  const [isOpen, setIsOpen] = useState(false);

  const config = MODULE_HELP_CONFIGS[moduleKey];
  if (!config) return null;

  return (
    <Collapsible open={isOpen} onOpenChange={setIsOpen} asChild>
      <Card
        id={id}
        aria-label="本页操作指引与注意事项"
        style={style}
        className={cn(
          'gap-0 overflow-hidden transition-colors',
          isOpen ? 'border-blue-200 bg-blue-50/15' : 'border-border bg-card',
        )}
      >
        {/* 顶部栏：非展开态直接展示粗略步骤胶囊条，窄屏自动换行 */}
        <CollapsibleTrigger asChild>
          <button
            type="button"
            className="flex w-full cursor-pointer flex-wrap items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-slate-50/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/20"
          >
            <div className="flex min-w-0 flex-1 basis-[320px] flex-wrap items-center gap-x-2 gap-y-2">
              <div className="inline-flex shrink-0 items-center gap-2">
                <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-md bg-blue-50 text-blue-600">
                  <ListOrdered size={14} />
                </span>
                <Badge variant="secondary" className="px-2 py-0.5 text-xs font-semibold">
                  本页流程
                </Badge>
              </div>

              <div
                className="flex flex-wrap items-center gap-x-1.5 gap-y-1.5"
                aria-label="本页简要流程步骤"
              >
                {config.shortSteps.map((step, idx) => (
                  <div key={idx} className="inline-flex items-center gap-1.5">
                    <span className="inline-flex items-center gap-1 rounded-full border border-slate-200/90 bg-slate-50/90 px-2.5 py-0.5 text-[12.5px] font-medium leading-snug text-slate-700">
                      <span className="font-semibold text-blue-600">
                        {CIRCLED_NUMS[idx] ?? `${idx + 1}.`}
                      </span>
                      <span>{step}</span>
                    </span>
                    {idx < config.shortSteps.length - 1 && (
                      <span
                        aria-hidden="true"
                        className="select-none text-xs font-medium text-slate-400"
                      >
                        →
                      </span>
                    )}
                  </div>
                ))}
              </div>
            </div>

            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-blue-200/80 bg-blue-50/70 px-2.5 py-1 text-[12.5px] font-semibold text-blue-700 transition-colors hover:bg-blue-100/70">
              <span>{isOpen ? '收起' : '展开说明'}</span>
              {isOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            </span>
          </button>
        </CollapsibleTrigger>

        {/* 展开内容：纯上下垂直结构（上方全宽「详细操作步骤」，正下方全宽「注意事项」） */}
        <CollapsibleContent>
          <div className="flex flex-col gap-4 border-t border-border bg-card px-4 pt-4 pb-4">
            {/* 第一块（上方，全宽）：详细操作步骤 */}
            <section
              aria-label="详细操作步骤"
              className="w-full rounded-lg border border-border bg-slate-50/70 p-4"
            >
              <div className="mb-3 flex items-center gap-2 text-[13.5px] font-bold text-slate-900">
                <span className="inline-flex size-5 items-center justify-center rounded bg-blue-100/80 text-blue-600">
                  <ListOrdered size={13} />
                </span>
                <span>详细操作步骤</span>
              </div>

              <ol className="m-0 flex list-none flex-col gap-3 p-0">
                {config.steps.map((step, idx) => (
                  <li
                    key={idx}
                    className={cn(
                      'flex items-start gap-3',
                      idx < config.steps.length - 1 && 'border-b border-dashed border-border pb-3',
                    )}
                  >
                    <span className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-blue-600 text-[11.5px] font-bold text-white tabular-nums">
                      {idx + 1}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="mb-1 text-[13px] font-semibold leading-snug text-slate-900">
                        {step.title}
                      </div>
                      <p className="m-0 text-[12.5px] leading-relaxed text-slate-600">
                        {step.detail}
                      </p>
                    </div>
                  </li>
                ))}
              </ol>
            </section>

            {/* 第二块（正下方，全宽）：注意事项 */}
            <section
              aria-label="注意事项"
              className="w-full rounded-lg border border-amber-200/80 bg-amber-50/40 p-4"
            >
              <div className="mb-3 flex items-center gap-2 text-[13.5px] font-bold text-slate-900">
                <span className="inline-flex size-5 items-center justify-center rounded bg-amber-100 text-amber-700">
                  <AlertCircle size={13} />
                </span>
                <span>注意事项</span>
              </div>

              <ul className="m-0 flex list-none flex-col gap-3 p-0">
                {config.notes.map((note, idx) => (
                  <li
                    key={idx}
                    className={cn(
                      'flex items-start gap-2.5',
                      idx < config.notes.length - 1 &&
                        'border-b border-dashed border-amber-200/80 pb-3',
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className="mt-1.5 size-1.5 shrink-0 rounded-full bg-amber-500"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="mb-0.5 text-[13px] font-semibold leading-snug text-slate-900">
                        {note.title}
                      </div>
                      <p className="m-0 text-[12.5px] leading-relaxed text-slate-600">
                        {note.detail}
                      </p>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          </div>
        </CollapsibleContent>
      </Card>
    </Collapsible>
  );
}
