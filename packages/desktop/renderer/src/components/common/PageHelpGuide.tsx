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
  /** 注意事项或常见问题标题 */
  title: string;
  /** 面向投标人员的实用说明与处理方式 */
  detail: string;
}

export interface ModuleHelpConfig {
  /** 收起状态展示的精炼流程胶囊条（3~5 步） */
  shortSteps: string[];
  /** 展开状态上方全宽展示的详细操作步骤 */
  steps: GuideStepItem[];
  /** 展开状态正下方全宽展示的注意事项与常见问题处理 */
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
  | 'news';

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
          '点右上角「新建项目」输入名称创建；已有项目点击列表对应行即可设为当前工作项目。',
      },
      {
        title: '进入「招标解读」拆解招标要求',
        detail:
          '从当前工作项目推进按钮或左侧「招标解读」进入，上传招标书及补遗澄清文件，提取废标红线、资格条件和评分细则。',
      },
      {
        title: '推进至「投标生成」定目录、写正文',
        detail:
          '解读完成后自动解锁「投标生成」，按评分标准生成并保存标书目录，再结合企业资料逐章细写或批量生成全书正文。',
      },
      {
        title: '前往「标书导出」组装交付文件',
        detail:
          '章节完成后进入「标书导出」，核对封面信息与正/副本标识、选定版式并执行预检，一键导出 Word、PDF 或完整投标包。',
      },
      {
        title: '按需直接调用本地审查与排版工具',
        detail:
          '对线下现成标书查错或调格式时，直接从左侧菜单打开「标书合规审查」或「Word 排版」即可独立处理，无需新建项目。',
      },
    ],
    notes: [
      {
        title: '为什么项目的「投标生成」或「标书导出」带小锁点不开？',
        detail:
          '项目按实际产出逐步开放：完成招标解读后开放「投标生成」，至少写完一章正文后开放「标书导出」。若中途回解读页清空重传了招标书，或把标书目录删空保存，后续环节会自动重新锁上，防止误拿旧版内容继续编标。',
      },
      {
        title: '手里已有写好的标书想查废标项或调排版，需要先新建项目吗？',
        detail:
          '不需要。线下现成的 Word/PDF 标书做交标前检查、两版改动对比或统一版式时，直接点左侧菜单「标书合规审查」或「Word 排版」上传文件即可处理，免去建项目和前置解读步骤。',
      },
      {
        title: '同时跟进多个项目时，切换项目会打断正在运行的解读或写标任务吗？',
        detail:
          '不会。点击列表任意项目即可切换当前工作项目，原项目正在执行的解析、解读或批量写正文会在后台继续运行，项目行上会实时显示进度，切回即可查看结果。',
      },
    ],
  },

  interpret: {
    shortSteps: [
      '上传并一键 AI 解读',
      '核对废标红线与分值',
      '核查风险与基础信息',
      '进入投标生成',
    ],
    steps: [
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
          '核对完毕后点右上角「下一步：投标生成」，本次提取的红线与评分标准将自动带入后续目录和写作环节。',
      },
    ],
    notes: [
      {
        title: '中途收到补遗、答疑或更正公告时，怎么重做解读才不会沿用旧要求？',
        detail:
          '增补上传新文件并解析后，务必勾选「清空上次解读记录并重新分析」再启动解读；否则默认会保留合并旧记录，变更后的最高限价、开标时间或评分项可能无法替换旧要求。',
      },
      {
        title: '解析出来的字数明显偏少，或「评分细则表」总分加起来不对怎么办？',
        detail:
          '纯图片扫描 PDF（打开后鼠标选不中文字）或跨多页复杂合并格表格容易漏字错行。遇到字数异常少或分值合计数不等于满分时，建议换传招采平台下载的 Word 原稿或可复制文字的 PDF；若仅评分表漏项，可在「评分细则表」页签单独点「重新提取评分表」。',
      },
      {
        title: '合同条款与参数表小字里的隐蔽废标点、关键金额务必二次核实',
        detail:
          '不少招标书把“未附原厂授权/检测报告作无效标”“负偏离超 X 项废标”藏在合同专用条款或参数注脚里，建议切到「废标红线核验」跑一次专项深度扫描；最高限价、保证金金额及到账时间、★ 号条款请对照标注出处核对原件。',
      },
    ],
  },

  generate: {
    shortSteps: [
      '编排并保存标书目录',
      '核对评分漏项补齐章节',
      '选定写作设置生成正文',
      '精修配图后前往导出',
    ],
    steps: [
      {
        title: '在「① 编排标书目录」生成目录并查漏补齐',
        detail:
          '选用「按招标评分项生成目录（推荐）」生成多级目录，可按住左侧手柄上下拖动调序或从「常用章节模板」快速补全分册，并对照上方「评分项漏项核对」一键新增缺漏章节；已有目录时也可点右上角「按意见重写 / 重生成」输入修改意见定向重写大纲。',
      },
      {
        title: '点击「保存目录修改」锁定章节结构',
        detail:
          '确认目录层级、顺序与命名后点击「保存目录修改」，同步更新「② 撰写章节正文」的章节列表。',
      },
      {
        title: '在「② 撰写章节正文」配置写作方式并录入素材',
        detail:
          '按需展开左侧「写作设置」选定编写方式与自动配图开关；重点章节先点开「补充素材」录入我方产品型号、团队名单与承诺指标。',
      },
      {
        title: '单章精写或一键批量生成未完成章节',
        detail:
          '逐章细写点击右侧「AI 撰写本章」；快速出整本初稿点击左侧「一键生成未完成章节」（或顶部「全流程自动生成」）。',
      },
      {
        title: '按意见重写、扩写润色、原位配图并核改【待补】',
        detail:
          '通读各章正文预览，对插图槽一键生图、利用「按意见重写」「扩写/润色」打磨细节，并将全部【待补】替换为我方真实数据后前往「标书导出」。',
      },
    ],
    notes: [
      {
        title: '改章节标题、拖动顺序或点「一键新增缺漏章节」，已写好的正文会丢吗？',
        detail:
          '重命名章节、拖动调序或在顶部「评分项漏项核对」点一键新增缺漏章节，已写正文、配图和历史版本都会保留；但删除目录章节并保存会同步清除该章正文。每次调整目录后请点右上角「保存目录修改」，正文页才会同步最新章节。',
      },
      {
        title: '商务资质章怎么防止编造假证？初稿套话多或有【待补】怎么改实？',
        detail:
          '写资质、财务、同类业绩、人员证书等严禁虚构的章节时，请在左侧「写作设置」选「严格仅用企业知识库」，缺省信息会标为【待补：...】提醒人工核填；技术章若套话多，先在顶部「补充素材」填入我方产品型号、工期与服务指标并保存，再用「按意见重写」或「扩写/润色」改实。',
      },
      {
        title: '章节配图插在正文哪里？最终不配图的章节用不用手动删标记？',
        detail:
          'AI 写正文时会在合适段落间留好一处 [插图位置：图名]，生图后直接嵌在该位置显示（也可切到「编辑」将光标放在目标段落间手动插入位置）；若某章最终决定不配图，无需手工删标记，导出 Word/PDF 时会自动清理。',
      },
      {
        title: '批量生成中途报“请求频繁/超时”，或「全流程自动生成」停在待审核怎么办？',
        detail:
          '批量写全书因模型平台限速中断时，已写完章节会自动保留，去「平台设置 → 运行参数设置」把并发数调低为 1～2 后回来继续生成剩余章节即可；若「全流程自动生成」勾选了阶段暂停，每跑完一步需在面板内点「批准通过」才会继续。',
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
          '按招标文件装帧要求选择通用标准标书、政府采购、工程建设、技术标暗标或自定义样式模板，可直接在顶部快捷导出 Word / PDF，或先运行「一键版式合规预检」核查细节后再导出（团队模式下自定义样式模板由管理员在「平台设置 → 样式模板」统一维护，普通成员可查看参数）。',
      },
    ],
    notes: [
      {
        title: '导出的 Word 打开后目录没有页码，或删改内容后页码没变怎么办？',
        detail:
          '用 Microsoft Word 或 WPS 打开导出的 .docx 文件后，右键点击目录选「更新域 → 更新整个目录」（或按 Ctrl + A 全选再按 F9），章节标题与准确页码就会立即自动生成。',
      },
      {
        title: '选了「技术标暗标」导出盲评标书，还必须人工排查哪些地方？',
        detail:
          '「技术标暗标」会自动省去封面、页眉页脚、页码和文档作者信息，但不会自动修改正文段落、表格及配图画面里的文字。交标前务必在 Word 里全文搜索公司全称/简称、商标、软著专利号及人员姓名，确认无任何身份信息残留。',
      },
      {
        title: '点「导出 PDF」失败或跑版，以及制作纸质“一正多副”怎么操作最稳妥？',
        detail:
          '直出 PDF 需调用本机安装的 Word 或 LibreOffice，若缺少对应软件或仿宋字体导致报错/跨页表跑版，建议先「导出 Word (.docx)」，打开按 F9 更新目录确认版面无误后直接「另存为 PDF」；印制“一正多副”时，先选「正本」导出，再把封面里的版本切为「副本」重导一份即可。',
      },
      {
        title: '正式装订或上传前先跑「一键版式合规预检」，确认无空章与【待补】残留',
        detail:
          '未写完的草稿章节或正文里未替换的【待补：XXX】标记导出时会原样写入文档，封标前请先点击右上角「一键版式合规预检」核清。',
      },
    ],
  },

  check: {
    shortSteps: [
      '选定站内项目或上传文件',
      '运行全面检查或专项核查',
      '逐条排查红线与漏分项',
      '核销人工清单并导出报告',
    ],
    steps: [
      {
        title: '选择「站内项目体检」或「外部标书对比」',
        detail:
          '核查系统内正在编制的项目切至「站内项目体检」自动读取；核查线下已写好的 Word/PDF 标书切至「外部标书对比」并上传文件。',
      },
      {
        title: '运行「全面检查（推荐）」或按需展开专项检查',
        detail:
          '初次交标体检直接选中「全面检查（推荐）」一次覆盖核心合规、资质、报价、查重与错别字；复核单个维度时展开「按专项单独勾选检查」。',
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
    notes: [
      {
        title: '「外部标书对比」只传了投标文件时，为什么查不出废标红线和漏分项？',
        detail:
          '只传投标文件缺少招标书作对照，只能查错别字、前后金额矛盾和重复度；要核查资质缺漏、★/▲ 参数偏离和评分漏项，请把招标文件与投标文件一起上传。',
      },
      {
        title: '作为图片贴进标书的营业执照、检测报告和盖章扫描页需人工核对',
        detail:
          '纯图片证书、第三方检测报告或彩色盖章页，自动检查可能读不出图片内文字和有效期，易误报缺件或漏看过期；报告标为「高风险」的条目请翻到对应页核对原图。',
      },
      {
        title: '盖章、签字、密封和保证金到账等线下动作请用「废标自查」逐条打勾',
        detail:
          '公章与骑缝章是否漏盖、法人/授权代表是否亲笔签字、证件有效期是否覆盖投标有效期、投标保证金是否按时从基本户转出，请切到结果区「废标自查」对照实物逐项核销。',
      },
    ],
  },

  format: {
    shortSteps: [
      '选择排版或对比页签',
      '上传标准 .docx 文档',
      '选定样式模板执行处理',
      '核对统计并下载成品',
    ],
    steps: [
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
        title: '选定排版样式模板与输出格式',
        detail:
          '挑选通用标准标书、政府采购、工程建设、技术标暗标或自定义模板（团队模式下由管理员在「平台设置 → 样式模板」统一维护，普通成员可预览参数），按需选择输出 Word (.docx)、PDF 或深度美化模式。',
      },
      {
        title: '查看调整明细并下载独立新文件',
        detail:
          '处理完成后核对排版统计与格式偏差列表，点击下载全新成稿（原上传文件不会被修改或覆盖）。',
      },
    ],
    notes: [
      {
        title: '拖入老 .doc、.wps 或带密码文档提示无法处理怎么办？',
        detail:
          '本页仅处理未加密的标准 .docx 文件；遇到早期 .doc、WPS 专用 .wps、手改后缀名的文件或带编辑保护的文档，请先用本地 Word/WPS 打开解除保护并「另存为 .docx」后再上传。',
      },
      {
        title: '排版后出现“双重编号”或普通句子变标题，以及超宽大表怎么处理？',
        detail:
          '原稿段首已有手打序号或多余空格导致双重编号时，勾选「深度美化」即可自动清理；若原稿含横向排版的十几列超宽报价表或大图，下载成品后请抽查对应页是否换行过密。',
      },
      {
        title: '「双版本修订对比」红蓝增删反了，或招标书有特殊行距边距要求怎么设？',
        detail:
          '对比固定以第一份为旧稿、第二份为新稿，若删改方向相反互换重跑即可；遇到对字号、固定磅值行距、装订线有硬性规定的项目，管理员可在「平台设置 → 样式模板」复制自定义模板保存后，全员在标书导出与 Word 排版中均可直接选用。',
      },
    ],
  },

  knowledge: {
    shortSteps: [
      '维护或浏览企业知识库',
      '上传企业资质与技术方案',
      '检索测试验证命中效果',
      '写标书时自动匹配引用',
    ],
    steps: [
      {
        title: '按资料用途分类管理知识库（团队模式由管理员维护）',
        detail:
          '单机用户或团队管理员可点击左侧「新建」分别建立企业资质、同类业绩合同、人员证书、技术方案等分类库；团队普通成员可在此直接浏览与检索全部共享资料。',
      },
      {
        title: '上传清晰文字版企业资料',
        detail:
          '具备维护权限时，选中目标知识库并将资质台账、业绩合同关键页、产品白皮书和技术方案上传入库，也可在已收录文档清单中清理旧版本资料。',
      },
      {
        title: '用检索测试验证关键资料能否准确命中',
        detail:
          '展开「资料检索效果测试」，输入高频资质名、产品型号或典型业绩关键词试查，确认排名前列的命中片段准确完整。',
      },
      {
        title: '在「投标生成」中引用知识库编写正文',
        detail:
          '前往「投标生成 → ② 撰写章节正文」，选择「结合企业知识库 + 大纲编写（推荐）」或「严格仅用企业知识库」，写标书时自动检索带入企业真实数据。',
      },
    ],
    notes: [
      {
        title: '盖章合同、营业执照、财务审计报告等扫描 PDF 该传哪里？',
        detail:
          '纯图片扫描 PDF（打开后鼠标选不中文字）在「参考文档库」中无法提取文本，且财务审计报告/证件原件属于企业隐私，切勿传入参考文档库。需要贴图的营业执照、ISO 证书、身份证与财务审计报告请改传「资质证照库」（纯本地隔离保存，不入向量库、不发外部 AI，审计报告单份支持最高 80 页且可按页码范围截取关键页）；需要 AI 写标书检索引用时，再整理不含隐私明细的脱敏文字版台账（Word/文字 PDF）上传参考文档库。',
      },
      {
        title: '怎么建库引用最准？资质换新怎么覆盖？哪些内部资料绝不能传？',
        detail:
          '建议按「资质认证」「同类业绩」「人员证书」「产品与技术方案」分库建立；更新过期旧件时保持完全相同的文件名重传即可自动替换；切勿上传含内部成本底价或保密折扣的表格，以免被写进对外标书。',
      },
      {
        title: '已有资料的知识库，中途更换「向量模型」为什么会报错？',
        detail:
          '不同检索模型生成的索引格式互不通用；若去「平台设置 → 模型配置」切换了另一款向量模型，旧库检索或续传文件会报错，新建知识库重新上传资料即可恢复。',
      },
    ],
  },

  news: {
    shortSteps: [
      '源头直采或浏览热点商机',
      '按地区筛选并 AI 智能挑标',
      '查看公告详情与原文附件',
      '配置自动化监控或一键立项',
    ],
    steps: [
      {
        title: '在「源头直采」或「今日热点/商机」获取最新公告',
        detail:
          '按「地区范围」选择全国或省市招采官网，并填写「采集关键词（必含过滤）」与时间范围一键抓取最新公告，或在「今日热点/商机」浏览近期高预算与高匹配机会。',
      },
      {
        title: '在「标讯搜索库」组合筛选并启用「AI 智能挑标」',
        detail:
          '按所属地区、公告类型、预算范围与「更多筛选」收敛目标，再点开「AI 智能挑标」输入企业主营画像快速评出高匹配商机。',
      },
      {
        title: '查看公告详情、修正关键信息或跳转官网核验',
        detail:
          '点击「公告详情」查看预算、截止时间、联系方式与正文；如需下载受控附件可直达官网，也可复制网页正文用「粘贴网页公告导入」补录。',
      },
      {
        title: '设置自动化监控，看中项目后「一键立项解读」',
        detail:
          '在「自动化监控」为长期跟进地区与关键词设定自动巡检周期；锁定商机后点击「一键立项解读」直接建项并转入招标解读。',
      },
    ],
    notes: [
      {
        title: '「标讯搜索库」和「今日热点/商机」的数据从哪来？团队成员共享吗？',
        detail:
          '「标讯搜索库」检索的是通过「源头直采」「自动化监控」或手动粘贴导入的全部历史标讯；团队模式下标讯库与监控任务全员共享，任意成员「一键立项解读」后生成的投标项目归操作人个人负责（删除标讯与监控任务仅管理员可操作）。',
      },
      {
        title: '采集关键词为什么填得越长越细，反而越容易漏掉目标标讯？',
        detail:
          '「采集关键词（必含过滤）」在填词时默认严格仅保留命中公告，填完整长项目名易整批过滤掉。建议只填 2～4 字核心词（如“心理”“算力”“弱电”）精准入库；若想不限主题广泛浏览可留空关键词，或在高级选项勾选保留未命中公告。',
      },
      {
        title: '个别网站提示“访问受限冷却”，或「一键立项解读」后没有正式招标书怎么办？',
        detail:
          '连刷过快触发官网防刷限制时，展开高级参数将采集节奏改为「稳健」稍后再试，或点「官网直达」复制公告用「粘贴网页公告导入」；完整版《招标文件》在多数平台需插 CA 锁或报名购标后下载，立项后去官网下载招标书拖入「招标解读」即可。',
      },
      {
        title: '怎么让「AI 智能挑标」更准？关掉软件后自动化监控还会自动跑吗？',
        detail:
          '在挑标面板或监控顶部的企业画像里写清主营产品、核心资质、意向地区及明确不做的业务（如“做医疗软件，有 CMMI5，不做纯硬件和土建”），打分会准很多；团队服务端部署时后台持续巡检，本地单机模式下在软件开启（含最小化）期间自动巡检，次日打开点刷新即可自动去重补齐。',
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
        aria-label="本页操作指引与常见问题处理"
        style={style}
        className={cn(
          'gap-0 overflow-hidden transition-colors',
          isOpen ? 'border-blue-200 bg-blue-50/15' : 'border-border bg-card',
        )}
      >
        {/* 顶部栏：非展开态展示本页精炼步骤胶囊条，窄屏自动换行 */}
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

        {/* 展开内容：严格纯上下垂直全宽布局（上方全宽「详细操作步骤」，正下方全宽「注意事项与常见问题处理」） */}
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

            {/* 第二块（正下方，全宽）：注意事项与常见问题处理 */}
            <section
              aria-label="注意事项与常见问题处理"
              className="w-full rounded-lg border border-amber-200/80 bg-amber-50/40 p-4"
            >
              <div className="mb-3 flex items-center gap-2 text-[13.5px] font-bold text-slate-900">
                <span className="inline-flex size-5 items-center justify-center rounded bg-amber-100 text-amber-700">
                  <AlertCircle size={13} />
                </span>
                <span>注意事项与常见问题处理</span>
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
