import { useState } from 'react';
import { ListOrdered, ChevronDown, ChevronRight, Lightbulb, MousePointerClick } from 'lucide-react';
import {
  Collapsible,
  CollapsibleTrigger,
  CollapsibleContent,
} from '@/components/ui/collapsible';
import { Card } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { cn } from '@/lib/utils';

export interface GuideStepItem {
  /** 步骤标题，如“先上传招标文件” */
  title: string;
  /** 具体怎么做的一句话大白话 */
  detail: string;
}

export interface GuideIfThenItem {
  /** 如果遇到什么情况 */
  when: string;
  /** 就怎么操作 */
  then: string;
}

export interface ModuleHelpConfig {
  /** 收起状态直接展示的一句话步骤主线 */
  summary: string;
  /** 到这一页按顺序怎么做的步骤列表 */
  steps: GuideStepItem[];
  /** “如果…就…”场景化注意事项 */
  ifThens: GuideIfThenItem[];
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
    summary: '第 1 步 新建或选中投标项目 → 第 2 步 按「读招标书 → 写投标书 → 排版导出」顺序推进',
    steps: [
      {
        title: '第一步：新建或点选当前要做的项目',
        detail: '点击右上角「新建项目」输入项目名称；已有项目直接点列表行选中它，后续所有操作都会自动关联到该项目。',
      },
      {
        title: '下一步：进入「1 招标解读」读懂招标要求',
        detail: '点击项目行右侧的蓝色推进按钮（或左侧菜单的「招标解读」），先把招标文件传上去提取废标红线和打分标准。',
      },
      {
        title: '再下一步：依次完成「2 投标生成」与「3 标书导出」',
        detail: '每做完一步会自动解锁下一步：先排目录写各章正文，最后套用公文格式一键下载 Word 或 PDF 成稿。',
      },
    ],
    ifThens: [
      {
        when: '如果您手里已经有写好的现成标书 Word/PDF，只想查错或调格式',
        then: '不用建项目走三步流程，直接点左侧菜单的「标书合规审查」或「Word排版与模板」单独使用即可。',
      },
      {
        when: '如果您是第一次打开软件、还没配过大模型密钥',
        then: '先点左下角「平台设置」，填好大模型 API Key 并保存，AI 解读和写标书功能就能正常使用了。',
      },
      {
        when: '如果想让 AI 写标书时自动填进贵司真实的资质和业绩',
        then: '可以先去左侧「企业知识库」把公司营业执照、业绩合同和产品手册传进去备好。',
      },
    ],
  },

  interpret: {
    summary: '第 1 步 上传招标文件 → 第 2 步 解析文字与表格 → 第 3 步 AI 解读核对废标点与打分表 → 下一步去写标书',
    steps: [
      {
        title: '第一步：上传招标文件',
        detail: '把招标书（支持 PDF、Word 等，有补遗澄清文件也可一起多选）拖入框内点击上传。',
      },
      {
        title: '下一步：点击「开始解析」提取文字与表格',
        detail: '把文档里的正文和参数表格识别出来，解析完成后点「前往 AI 解读」。',
      },
      {
        title: '第三步：点击「开始全量 AI 解读」查看重点',
        detail: '等待 1～3 分钟生成工作台，重点看清「重点清单」里的 ★ 废标项能不能满足、以及「评分细则表」怎么打分。',
      },
      {
        title: '最后一步：确认无误后前往写标书',
        detail: '点击工作台右下角「下一步：前往投标文件生成」，提取好的红线和评分点会自动带过去。',
      },
    ],
    ifThens: [
      {
        when: '如果删掉了旧标书、换上了一本全新的招标文件重新解读',
        then: '就在「AI解读」步骤勾上「覆盖历史解读结果」再开始，避免上一本标书的旧数据混进来。',
      },
      {
        when: '如果基础信息已经有了，只是觉得 6 大类重点条款提炼得不够全',
        then: '就点工作台右上角的「单独刷新重点提炼」，不用从头全跑一遍，省一半时间。',
      },
      {
        when: '如果招标书上百页、担心表格角落里漏掉了 ★ 或 ▲ 硬指标',
        then: '就切到「必满足红线核验」标签页，点一次右侧的「全书 ★/▲ 深度扫描核验」逐行过筛。',
      },
      {
        when: '如果发现招标书里有明显偏向某厂家的苛刻参数或霸王条款',
        then: '就切到「控标与风险预警」查看应对建议，在答疑截止前向招标方发函要求澄清或放宽。',
      },
    ],
  },

  generate: {
    summary: '第 1 步 生成并保存标书目录（补齐漏分项） → 第 2 步 切到章节正文逐章或批量生成 → 下一步去导出成稿',
    steps: [
      {
        title: '第一步：在「① 大纲编排」生成标书目录并核对覆盖率',
        detail: '保持默认的「对齐评分项模式」点击「AI 生成大纲」，再看下方评分覆盖表把漏掉的得分项补齐。',
      },
      {
        title: '下一步：点击「保存大纲」锁定章节列表',
        detail: '目录增删调整满意后务必点一次「保存大纲」，上方「② 章节正文生成与精修」就会自动解锁。',
      },
      {
        title: '第三步：进入「② 章节正文」选好模式撰写各章',
        detail: '在左侧选好生成模式，既可以点右侧「AI 撰写本章」一章章细磨，也可以点左侧「一键生成未完成章节」批量写完。',
      },
      {
        title: '最后一步：补充真实信息并前往导出',
        detail: '把正文里标有【待补】的地方改成贵司真实数据并保存，完成后点右上角「下一步：标书导出」。',
      },
    ],
    ifThens: [
      {
        when: '如果下方覆盖诊断提示有标红的「未覆盖（漏分预警）」',
        then: '就点击「一键补齐全部缺失章节」并保存大纲，防止评委打分时找不到对应章节而白白丢分。',
      },
      {
        when: '如果已在「企业知识库」传过公司资料 vs 还没建过知识库',
        then: '传过资料就在左侧选「A模式（知识库+大纲）」引用真实业绩；没传过资料就选「C模式（纯大纲）」直接写方案。',
      },
      {
        when: '如果希望某一章把贵司特定设备型号、人员名单或承诺数字写进去',
        then: '就在写该章前先点工具条的「章节补充素材」填进去保存，再点生成或重写。',
      },
      {
        when: '如果写完觉得整章方向不对 vs 只是某一段想扩充字数或润色',
        then: '整章重来就点「按修改建议重写」提要求；只改局部就切到「编辑」框选那段文字再点「AI 精修」。',
      },
    ],
  },

  export: {
    summary: '第 1 步 核对各章都已生成 → 第 2 步 填写封面信息并选正/副本 → 第 3 步 选定排版模板下载 Word 或 PDF',
    steps: [
      {
        title: '第一步：核对章节完成度',
        detail: '在第一栏确认需要交付的章节都显示「已生成」（空章节或半途草稿建议先回上一步补完）。',
      },
      {
        title: '下一步：填写封面信息并保存',
        detail: '在第二栏填好投标单位全称、法人/授权代表、项目编号，选好「正本」或「副本」后点保存封面配置。',
      },
      {
        title: '最后一步：选定排版样式模板并导出文件',
        detail: '在第三栏点选符合本项目的版式模板，点击底部「导出 Word」或「导出 PDF」下载到本地。',
      },
    ],
    ifThens: [
      {
        when: '如果招标文件明确要求技术标采用「暗标 / 盲评」（严禁出现公司名与特殊记号）',
        then: '排版模板就必须选「技术标暗标」，系统会自动隐藏封面、页眉页码并抹除文档作者属性防废标。',
      },
      {
        when: '如果纸质投标要求同时递交「一正多副」',
        then: '先选「正本」导出一次，再把下拉框切换为「副本」保存后再导出一次，封面字样会自动切换。',
      },
      {
        when: '如果导出按钮上方弹出「废标自查未全部通过」的拦截提醒',
        then: '建议先点链接回「标书合规审查」核改问题；若确认线下已处理妥当，勾上已知悉复选框即可放行导出。',
      },
    ],
  },

  check: {
    summary: '第 1 步 选择检查「外部标书」还是「站内项目」 → 第 2 步 选「全面检查」或单项 → 第 3 步 按问题清单逐条整改',
    steps: [
      {
        title: '第一步：确定要检查哪份标书',
        detail: '检查电脑里现成的 Word/PDF 选「外部标书对比」并上传文件；检查本软件刚写的项目选「站内项目体检」。',
      },
      {
        title: '下一步：选择审查范围并点击开始',
        detail: '初次体检直接保持默认的「全面检查」点开始；改完某处复查时再点对应的单项卡片。',
      },
      {
        title: '最后一步：展开高风险与警告项逐条核改',
        detail: '结果出来后点「仅看风险/异常项」，点开红色和黄色条目查看具体漏在哪一章、该怎么补。',
      },
    ],
    ifThens: [
      {
        when: '如果在「外部标书对比」模式下只传了投标文件、没传招标文件',
        then: '依然可以做标书查重、报价算术核查与错别字检查；若想核对是否漏答 ★/▲ 条款和打分点，就请把招标文件也一并传上。',
      },
      {
        when: '如果是封标打印前的最后一次总把关',
        then: '就点选一次「废标自查」，对照 20 项开标一票否决清单（盖章、保证金、有效期等）逐条打钩确认。',
      },
      {
        when: '如果站内项目导出 Word 后您在线下手工大改过，想拿定稿再做一次体检',
        then: '就在「站内项目体检」展开高级选项上传这份外部定稿，查完也可随时清除恢复。',
      },
    ],
  },

  format: {
    summary: '第 1 步 切到上方要用的功能标签 → 第 2 步 上传本地 .docx 文档并选好模板 → 第 3 步 点击执行并下载结果',
    steps: [
      {
        title: '第一步：在顶部选择您要做的排版操作',
        detail: '想直接把乱格式调整齐就留「一键排版」；只想找格式毛病选「格式检查」；两份稿子比对改动选「双版本修订对比」。',
      },
      {
        title: '下一步：上传 .docx 格式的 Word 文档并选定目标模板',
        detail: '在左侧上传文件，下拉选择行业模板（如通用标准、政府采购、工程建设等）与输出方式。',
      },
      {
        title: '最后一步：点击底部主按钮执行并下载新文档',
        detail: '几秒处理完成后，点击右侧绿色提示条上的下载按钮保存排好版的新文件（原文件不会被破坏）。',
      },
    ],
    ifThens: [
      {
        when: '如果手头的文件是老旧的 .doc 或 .wps 格式上传不了',
        then: '就先用本地 Word 或 WPS 打开它，点击「另存为 .docx」格式后再上传。',
      },
      {
        when: '如果同事改了一版标书发回来，看不出他到底删改了哪些字句',
        then: '就切到「双版本修订对比」，左边传原稿、右边传修改稿，下载后在 Word「审阅」里就能逐条点接受或拒绝。',
      },
      {
        when: '如果招标书专门指定了特殊的正文字体、字号或页边距',
        then: '就切到「样式模板配置」按招标要求改好并保存为自定义模板，全站排版和导出都能直接选用。',
      },
    ],
  },

  knowledge: {
    summary: '第 1 步 左侧新建分类知识库 → 第 2 步 上传公司资质、业绩与手册 → 第 3 步 搜索测试通过后在写标书时调用',
    steps: [
      {
        title: '第一步：在左侧新建或选中一个企业知识库',
        detail: '点击左侧「新建」，建议按资料用途分开建库（如「公司资质与业绩库」「核心产品手册」）。',
      },
      {
        title: '下一步：把公司资料拖入右侧上传框',
        detail: '支持批量拖入文字版 PDF、Word 等资料，等待状态全部变成绿色的「入库成功」。',
      },
      {
        title: '最后一步：搜个词测试一下，再去写标书时开启引用',
        detail: '在下方输入一个产品或资质词点「搜索测试」确认能搜出原文；随后在「投标生成」选 A 模式即可自动引用。',
      },
    ],
    ifThens: [
      {
        when: '如果页面上方弹出黄色警告提示「尚未配好资料检索模型密钥」',
        then: '先点警告条右侧「去设置里配置」，在模型中心绑好向量检索模型并保存，否则上传资料时会报错。',
      },
      {
        when: '如果传上去的营业执照或业绩合同是纯图片扫描件 PDF',
        then: '图片里没有可提取的文字会导致搜不出来，请先转为可复制文字的 Word 或文字版 PDF 再上传。',
      },
      {
        when: '如果上传了资料但发现 AI 写标书时完全没用上',
        then: '请检查「投标生成 → ② 章节正文」左侧的生成模式是否选成了 C 或 D 模式，切回「A模式（知识库+大纲）」就会自动调用了。',
      },
    ],
  },

  news: {
    summary: '第 1 步 采集或搜索最新招标公告 → 第 2 步 点开公告核对预算与截止期 → 第 3 步 看中商机一键立项去解读',
    steps: [
      {
        title: '第一步：获取最新标讯',
        detail: '首次使用先去「六张网采集台」点击采集拉取最新公告，之后即可在「标讯搜索库」按关键词、地区和预算筛选。',
      },
      {
        title: '下一步：点开感兴趣的公告查看详情',
        detail: '点击公告标题，在右侧抽屉查看清洗整理好的预算金额、开标时间、采购人电话及原文链接。',
      },
      {
        title: '最后一步：决定投标时点击「一键立项」',
        detail: '直接把该条标讯转为站内投标项目，下载好招标文件后无缝衔接进入「招标解读」。',
      },
    ],
    ifThens: [
      {
        when: '如果某个外部采购网站提示「冷却中」或「验证码跳过」',
        then: '说明对方网站开启了防频繁访问保护，直接点公告里的「原文链接」去浏览器查看，或过几分钟再试即可。',
      },
      {
        when: '如果在微信群或内网看到一条外部没抓到的招标公告想统一纳管',
        then: '就点「手动导入公告」把网页文字粘贴进来，系统会自动提取预算、时间和联系人入库。',
      },
      {
        when: '如果想每天自动盯住某几个固定业务词（如“智慧园区”“物业服务”）',
        then: '就切到「定时监控任务」新建一条监控规则，系统会按设定周期自动为您汇总商机。',
      },
    ],
  },

  settings: {
    summary: '第 1 步 在下方添加 AI 服务商填好密钥并测试通过 → 第 2 步 在上方选好默认对话与检索模型并保存',
    steps: [
      {
        title: '第一步：在「模型中心」下方添加服务商并填入 API Key',
        detail: '选中您开通的服务商（如 DeepSeek、通义千问、硅基流动等），粘贴密钥，点击「测试连接」确认连通后点保存并开启开关。',
      },
      {
        title: '下一步：在「模型中心」上方绑定默认使用的模型',
        detail: '分别为「对话生成」（负责读标书和写文章）和「向量检索」（负责企业知识库查资料）选定可用模型并点保存。',
      },
      {
        title: '最后一步：回到工作台或招标解读开始干活',
        detail: '上面两步保存成功后全站 AI 能力就已全部打通，其余高级标签保持默认即可，无需逐个修改。',
      },
    ],
    ifThens: [
      {
        when: '如果点「测试连接」提示失败或拉取不到模型列表',
        then: '请检查 API Key 前后有没有多粘空格、账户是否有余额，以及接口地址是否填对。',
      },
      {
        when: '如果不用「企业知识库」、只用招标解读和按大纲写标书',
        then: '只需配好第一项「对话生成」模型就能跑通三步做标书流程；等以后要用知识库时再补配检索模型即可。',
      },
      {
        when: '如果想让“招标解读”用深度推理模型、“写正文”用高速便宜模型分工搭配',
        then: '再去「Agent 智能体」标签页单独为对应环节指定模型；平时不改时会自动共用默认模型。',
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
        aria-label="本页操作步骤指引"
        style={style}
        className={cn(
          'gap-0 overflow-hidden transition-colors',
          isOpen ? 'border-blue-200 bg-blue-50/20' : 'border-border bg-card',
        )}
      >
        {/* 顶部单行步骤主线 + 右侧简洁「展开说明 / 收起说明」（基于 shadcn CollapsibleTrigger） */}
        <CollapsibleTrigger asChild>
          <button
            type="button"
            className="flex w-full cursor-pointer flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-left transition-colors hover:bg-slate-50/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/20"
          >
            <div className="flex min-w-0 flex-1 basis-[280px] items-center gap-2.5">
              <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-md bg-blue-50 text-blue-600">
                <ListOrdered size={14} />
              </span>
              <Badge variant="secondary" className="px-2 py-0.5 text-xs">
                本页步骤
              </Badge>
              <span
                className={cn(
                  'text-[13px] leading-snug text-slate-700',
                  isOpen ? 'whitespace-normal' : 'truncate',
                )}
              >
                {config.summary}
              </span>
            </div>

            <span className="inline-flex shrink-0 items-center gap-1 text-[12.5px] font-semibold text-blue-600">
              <span>{isOpen ? '收起说明' : '展开说明'}</span>
              {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </span>
          </button>
        </CollapsibleTrigger>

        {/* 展开内容：左栏「第一步干啥→下一步干啥」，右栏「如果…就…」事项（基于 shadcn CollapsibleContent） */}
        <CollapsibleContent>
          <div className="flex flex-col gap-3 border-t border-border bg-card px-4 pt-3.5 pb-4">
            <div className="grid grid-cols-1 items-start gap-3.5 lg:grid-cols-2">
              {/* 左栏：按顺序操作步骤 */}
              <div className="rounded-lg border border-border bg-slate-50/70 p-3.5">
                <div className="mb-2.5 flex items-center gap-1.5 text-[13px] font-bold text-slate-900">
                  <ListOrdered size={14} className="text-blue-600" />
                  <span>到这一页怎么做？（按步骤走）</span>
                </div>

                <div className="flex flex-col gap-2.5">
                  {config.steps.map((step, idx) => (
                    <div
                      key={idx}
                      className={cn(
                        'flex items-start gap-2.5',
                        idx < config.steps.length - 1 && 'border-b border-dashed border-border pb-2.5',
                      )}
                    >
                      <span className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-blue-600 text-[11.5px] font-bold text-white tabular-nums">
                        {idx + 1}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="mb-0.5 text-[13px] font-semibold text-slate-900">
                          {step.title}
                        </div>
                        <div className="text-[12.5px] leading-relaxed text-slate-600">
                          {step.detail}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* 右栏：如果…就…场景注意事项 */}
              <div className="rounded-lg border border-border bg-slate-50/70 p-3.5">
                <div className="mb-2.5 flex items-center gap-1.5 text-[13px] font-bold text-slate-900">
                  <Lightbulb size={14} className="text-amber-600" />
                  <span>不同情况怎么处理？（如果…就…）</span>
                </div>

                <div className="flex flex-col gap-2.5">
                  {config.ifThens.map((item, idx) => (
                    <div
                      key={idx}
                      className={cn(
                        idx < config.ifThens.length - 1 && 'border-b border-dashed border-border pb-2.5',
                      )}
                    >
                      <div className="mb-0.5 text-[12.5px] font-semibold leading-snug text-slate-900">
                        {item.when}
                      </div>
                      <div className="text-[12.5px] leading-relaxed text-slate-600">
                        → {item.then}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            <Alert variant="info" className="py-2">
              <MousePointerClick />
              <AlertDescription className="text-slate-600">
                把鼠标停在页面上的任意按钮、统计卡片、模式选项或 ★/▲ 标记上，即可弹出通俗大白话解释。
              </AlertDescription>
            </Alert>
          </div>
        </CollapsibleContent>
      </Card>
    </Collapsible>
  );
}
