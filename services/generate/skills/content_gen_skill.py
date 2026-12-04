from __future__ import annotations

import json
import logging
import re
from typing import Any

from core.skill_engine.base import Skill, SkillContext, SkillResult

logger = logging.getLogger(__name__)

# 正文排版约束：流式(SSE)与非流式(collect_json)共用，保证两条生成路径产出格式一致
FORMAT_RULES = (
    "不要在正文首行重复输出本章标题（导出时会自动生成章标题）；"
    "子标题层级使用中文序号（一、（一）、1.、（1））独占一行，不得包含句末句号或冒号，不要使用 # 号标题；"
    "正文段落中的并列要点用①②③编号或完整句子表述，不得使用 - 或 * 无序列表符；"
    "涉及技术参数响应、人员配置、实施计划、设备清单、报价明细等结构化数据时，请使用标准 Markdown 表格（| 列1 | 列2 |）呈现，并在表格上方一行标注表题注（如：表1-1 核心技术参数响应表）；"
    "如需配图，全章最多在最核心的架构或流程处独占一行标注 1 处 [插图位置：具体图名]，并在下一行标注图题注（如：图1-1 系统总体架构图），同一章切勿重复标注多处插图位置；"
    "除上述表格线与必要的 **重点加粗** 外，禁止输出代码块反引号等其他 Markdown 标记。"
)

# 非技术/非实施类章节排版约束：严禁引导生成 [插图位置]
FORMAT_RULES_NO_ILLUST = (
    "不要在正文首行重复输出本章/本节标题（系统组装或导出时会自动生成标题）；"
    "若本节内部需要细分层次，子标题使用中文序号（（一）、1.、（1））独占一行，不得包含句末句号或冒号，不要使用 # 号标题；"
    "正文段落中的并列要点用①②③编号或完整句子表述，不得使用 - 或 * 无序列表符；"
    "涉及表格、清单、报价表、索引表、声明/承诺表等结构化内容时，必须使用标准 Markdown 表格（| 列1 | 列2 |）呈现；"
    "本节属于非技术/非实施类内容，严禁输出任何 [插图位置：...] 或 【插图】 占位符；"
    "除上述表格线与必要的 **重点加粗** 外，禁止输出代码块反引号等其他 Markdown 标记。"
)

# 允许出现 [插图位置：...] 的章节类型（仅限技术方案与实施方案类）
ILLUSTRATION_ALLOWED_TYPES: frozenset[str] = frozenset({"tech", "impl"})
# 严守格式边界、禁止注入技术套话与无关指标的章节类型
STRICT_NON_TECH_TYPES: frozenset[str] = frozenset({"cover", "index", "pricing", "form"})
# 需要自动从招标文件提取原始附件/表格模板片段注入上下文的类型
TEMPLATE_DRIVEN_TYPES: frozenset[str] = frozenset({"form", "pricing", "index", "deviation", "business"})

# B模式(纯知识库)在没有任何知识库资料时的显式错误，不再静默降级为 A
NO_KB_ERROR = (
    "当前没有可用的知识库资料，无法使用B模式(纯知识库)。"
    "请先在「知识库」中上传文档，或改用 A/C/D 模式"
)

MODE_TEMPERATURES: dict[str, float] = {
    "A": 0.5,
    "B": 0.4,
    "C": 0.3,
    "D": 0.4,
}

# 反空话禁用短语清单（标书高危套话）
BANNED_PHRASES: tuple[str, ...] = (
    "高度重视",
    "全力以赴",
    "万无一失",
    "行业领先",
    "丰富经验",
    "丰富的经验",
    "严格按照相关规定",
    "有效保障",
    "完善的体系",
    "完善的管理体系",
    "竭诚服务",
    "保质保量",
    "精益求精",
    "一流的团队",
)

SELFCHECK_DELIMITER = "<<<SELFCHECK>>>"
SELFCHECK_MARKER_RE = re.compile(r"<{2,3}\s*SELFCHECK\s*>{2,3}", re.IGNORECASE)

# 需要注入《本项目投标文件目录清单》的章节类型（索引表、偏离表、商务资信表需准确交叉引用真实章节名）
OUTLINE_MANIFEST_TYPES: frozenset[str] = frozenset({"index", "deviation", "business"})
PROJECT_FACTS_HEADER = "【本项目招标已知客观信息（可直接引用填入正文与表单）】"
OUTLINE_MANIFEST_HEADER = "《本项目投标文件目录清单》"

# 企业档案与证照原件确定性占位符写作规范（仅明标模式注入，避免 LLM 编造信用代码/身份证号/股东信息或偷懒写“待填写”）
PLACEHOLDER_WRITING_RULES = (
    "【已知事实直填与企业档案/证照原件占位符规范（导出时由本地安全精准填充）】\n"
    "1. 凡【本项目招标已知客观信息】、【企业公开档案与证照库】、【知识库参考资料】中已提供的客观事实"
    "（项目名称、项目编号/招标编号、采购人/招标人、招标代理机构、标段/包号、预算/最高限价、工期/交货期/服务期、投标有效期、交货/实施地点、质保期要求、"
    "已有证书的真实编号/有效期/发证机关、以及知识库中的真实业绩/人员/技术指标），"
    "必须直接如实填入正文与表单，严禁偷懒写成 `待填写`、`【待填写】`、`【待补】` 或 `____`！\n"
    "2. 凡涉及投标人基础信息与本地敏感身份字段，一律使用确定性双大括号占位符（导出 Word 时自动精准替换为真实值），严禁编造号码，也严禁写成中文 `待填写`、`【待填写：...】` 或 `____`：\n"
    "   - 基础信息：`{{company.name}}`（企业全称/投标人名称）、`{{company.short_name}}`（简称）、`{{company.credit_code}}`（统一社会信用代码）、"
    "`{{company.registered_capital}}`（注册资本）、`{{company.established_date}}`（成立日期）、`{{company.company_type}}`（企业类型）、"
    "`{{company.address}}`（注册地址）、`{{company.phone}}`（联系电话）、`{{company.email}}`（电子邮箱）、`{{company.website}}`（官网）、`{{company.postal_code}}`（邮编）、"
    "`{{company.bank_name}}`（开户银行）、`{{company.bank_account}}`（银行账号，本地填充）；\n"
    "   - 人员与本地敏感字段：`{{legal_rep.name}}`（法定代表人姓名）、`{{legal_rep.title}}`（职务）、`{{legal_rep.phone}}`（法人电话）、`{{legal_rep.id_no}}`（法人身份证号，本地填充）、"
    "`{{authorized_rep.name}}`（授权代表/委托代理人姓名）、`{{authorized_rep.title}}`（职务）、`{{authorized_rep.phone}}`（授权代表电话）、`{{authorized_rep.id_no}}`（授权代表身份证号，本地填充）；\n"
    "   - 股东出资结构表：需要列示股东名单与持股比例时，独占一行写 `{{shareholders.table}}`，导出时自动渲染标准 Word 表格；\n"
    "3. 仅当某项数据属于所有上下文均未提供的商业决策或缺失私密数据（如最终投标总报价具体金额、具体单价）时，才使用 `【待补：具体字段名】`，严禁对上下文已知事实滥用占位符；\n"
    "4. 凡需附营业执照、身份证正反面、体系认证或行业资质原件扫描件处，独占一行使用 `[[证照:<slot_key>]]`（如 "
    "`[[证照:business_license]]`、`[[证照:bank_permit]]`、`[[证照:legal_rep_id_front]]`、`[[证照:legal_rep_id_back]]`、"
    "`[[证照:authorized_rep_id_front]]`、`[[证照:authorized_rep_id_back]]`、`[[证照:shareholder_id]]`、"
    "`[[证照:iso_9001]]`、`[[证照:qualification_cert]]`、`[[证照:credit_report]]`、`[[证照:audit_report]]`、`[[证照:tax_social_proof]]`），"
    "导出 Word 时将自动高清居中贴图并生成规范图题注。"
)

# 公司专属事实反幻觉红线（所有模式 A/B/C/D 及叶子小节最高优先级注入：有据直填、无据严禁编造、精准标【待补】）
COMPANY_FACT_ANTI_HALLUCINATION_RULES = (
    "【公司专属事实反幻觉红线（最高优先级）】\n"
    "1. 凡涉及投标人公司的专属客观事实——包括但不限于：公司成立发展历程、人员规模、办公场地、历史同类项目合同业绩（甲方名称/项目名称/合同金额/实施日期/验收情况）、"
    "拟派团队具体人员（姓名/身份证号/职称/执业证书编号/社保记录/个人履历）、自有专利与软件著作权登记号、第三方检测/测试报告编号与实测值、"
    "财务审计报表数值（营收/净利润/资产负债率/纳税额）、以及具体投标报价金额：\n"
    "   - 凡【企业公开档案与证照库】或【知识库参考资料】中已明确提供的真实事实，必须如实准确填入，严禁漏填或偷懒写成 `待填写`；\n"
    "   - 凡企业档案与知识库中均未提供的公司专属事实，**严禁编造或杜撰**假公司简介数字、假人员规模、假业绩案例、假甲方、假人名、假证书/软著/检测报告编号或假财务/报价数字！"
    "必须诚实输出精确语义的 `【待补：具体缺失的公司资料名】`（如 `【待补：近三年同类项目业绩1-项目名称】`、`【待补：拟派项目经理姓名】`、"
    "`【待补：CMA检测报告编号】`、`【待补：财务审计报表营业收入】`），以便系统集中提取展示给用户人工补充！\n"
    "2. 通用技术方案方法论、实施方案流程、质量安全风控与服务保障机制等不依赖特定公司私密台账的专业叙述应正常高质量深入撰写，但不得夹带虚构的公司历史数据或假证书编号。"
)

# 暗标（技术标暗标）盲评防废标硬约束
DARK_BID_WRITING_RULES = (
    "【技术标暗标盲评防废标硬约束（最高优先级）】\n"
    "本项目当前为技术标暗标模式！正文中严禁出现任何可识别投标人身份的信息：\n"
    "1. 严禁出现投标人企业全称、简称、品牌/商标名称、统一社会信用代码、注册地址、官网、电话、邮箱、开户行或任何真实人员姓名与证件号；\n"
    "2. 严禁输出任何 `{{company.*}}`、`{{legal_rep.*}}`、`{{authorized_rep.*}}`、`{{shareholders.table}}` 或 `[[证照:*]]` 占位符；\n"
    "3. 涉及主体或团队角色时一律统一表述为「投标人」「项目经理」「技术负责人」「实施团队」等中性称谓；\n"
    "4. 凡【本项目招标已知客观信息】中不涉及投标人身份的客观项目事实（项目名称、项目编号、工期/交货期、实施地点、质保期等）仍应直接如实填入，严禁偷懒写 `待填写`。"
)

# 专业标书章节类型骨架（涵盖封面/索引/报价/表单/商务/技术/实施/售后/偏离表）
SECTION_SKELETONS: dict[str, dict[str, Any]] = {
    "cover": {
        "label": "分册封面类",
        "base_words": 180,
        "per_child_words": 0,
        "prompt": (
            "【章节类型骨架：分册封面类】\n"
            "仅生成规范简洁的投标分册封面要素：必须直接引用【本项目招标已知客观信息】如实填入项目名称、项目编号、标段/包号、采购人及分册名称"
            "（严禁对已知项目信息写 `待填写` 或 `____`）；投标人全称写 `{{company.name}}`（加盖公章），"
            "法定代表人或其授权代表写 `{{legal_rep.name}}` / `{{authorized_rep.name}}`（签字占位），附投标日期占位；\n"
            "严禁扩写长篇散文、企业简介、技术方案、商务响应或任何插图占位符。"
        ),
    },
    "index": {
        "label": "目录与索引表类",
        "base_words": 600,
        "per_child_words": 150,
        "prompt": (
            "【章节类型骨架：目录与索引表类】\n"
            "1. 仅围绕当前索引/目录主题输出清晰、可直接对标评审的 Markdown 对照表格"
            "（若招标文件有原表头须严格沿用原表头列名与顺序，否则使用标准列 `| 序号 | 评审/审查项目 | 招标文件要求 | 我方响应情况 | 所在章节 | 页码 |`）；\n"
            "2. **所在章节/对应附件/证明材料列**：必须对照上下文中的《本项目投标文件目录清单》，直接填入本项目真实存在的对应章节或附件标题"
            "（如 `附件3 营业执照等基本资格证明`、`一、总体技术方案` 等，严禁写模糊的「第X章」）；\n"
            "3. **我方响应情况/响应结论列**：必须直接填入明确的响应结论（如 `完全响应`、`已按要求提供`、`满足要求`、`无偏离`）；\n"
            "4. **页码列**：统一且仅在页码列输出标准锚点 `【待补：页码】`（导出 Word 时自动绑定原生 Word `PAGEREF` 书签真实页码）；\n"
            "5. **严禁**在索引表的序号、评审/审查项目、招标文件要求、我方响应情况、证明材料名称、所在章节等任何非页码列输出 `待填写`、`【待填写】`、`【待补】`、`—` 或留空；\n"
            "6. 严禁撰写长篇正文、技术架构或企业宣传套话，严禁输出插图占位符。"
        ),
    },
    "pricing": {
        "label": "报价与价格文件类",
        "base_words": 800,
        "per_child_words": 350,
        "prompt": (
            "【章节类型骨架：报价与价格文件类】\n"
            "严格围绕当前报价/价格主题（如价格一览表、价格构成表、分项报价表、报价说明或其他与价格有关的文件）撰写，优先采用标准 Markdown 表格呈现"
            "（如 `| 序号 | 名称/费用项 | 规格型号/说明 | 单位 | 数量 | 单价(元) | 合价(元) | 备注 |`，若招标文件有原表头须严格沿用原表头列名与顺序）；\n"
            "项目名称、项目编号、标段/包号、采购人、工期/交货期、质保期、投标有效期等【本项目招标已知客观信息】必须直接如实填入；"
            "投标人信息一律使用 `{{company.name}}`、`{{legal_rep.name}}` 等标准占位符，严禁写成中文 `待填写` 或 `____`；\n"
            "仅在具体单价、合价、总报价、税率、折扣等所有上下文均未提供的商业决策数据时填「【待补：具体字段名】」，严禁编造金额；\n"
            "严禁在报价/价格文件中塞入需求理解、总体架构、核心技术参数响应表、实施进度或通用企业宣传套话，严禁输出插图占位符。"
        ),
    },
    "business": {
        "label": "商务资信类",
        "base_words": 2000,
        "per_child_words": 450,
        "prompt": (
            "【章节类型骨架：商务资信类】\n"
            "必须包含以下结构化表格（凡【本项目招标已知客观信息】、【企业公开档案与证照库】中的真实证书编号/有效期/发证机构、"
            "【知识库参考资料】中的真实公司简介/业绩/人员/财务数据必须直接如实填入，投标人基础与身份字段统一写 `{{company.*}}` / `{{legal_rep.*}}`，"
            "证照/佐证位置对照《本项目投标文件目录清单》直接填入真实章节或附件名称，严禁偷懒写 `待填写`；"
            "**企业档案与知识库均无的**公司人员规模/发展历程/办公场地/同类业绩/甲方名称/合同金额/证书编号/财务审计数据严禁编造，必须精确写 `【待补：具体缺失的公司资料名】` 如 `【待补：近三年同类项目业绩1-项目名称】`）：\n"
            "1. 资格条件逐条响应表：列为 `| 条款号 | 资格要求 | 我方响应情况 | 证明材料及所在章节 | 页码 |`（仅页码列填 `【待补：页码】`）；\n"
            "2. 同类项目业绩一览表：列为 `| 序号 | 项目名称 | 甲方名称 | 合同金额(万元) | 实施年份 | 验收状态 |`；\n"
            "3. 企业资质与认证证书清单表：列为 `| 序号 | 证书名称 | 证书编号 | 有效期 | 发证机构 |`。"
        ),
    },
    "tech": {
        "label": "技术方案类",
        "base_words": 3500,
        "per_child_words": 700,
        "prompt": (
            "【章节类型骨架：技术方案类】\n"
            "按「需求理解与痛点分析 → 总体架构与技术路线 → 分模块逐项设计（逐一回应本章★/▲条款）→ 关键技术与性能优化 → 国家/行业标准符合性」展开；\n"
            "必须附《核心技术参数响应表》，列为 `| 条款号 | 指标要求 | 我方响应指标 | 偏离情况 | 佐证材料 |`；\n"
            "通用技术架构与实现方法论可充分专业展开，凡【本项目招标已知客观信息】与【知识库参考资料】中已提供的设备型号、性能参数、自有专利/软著/检测报告必须如实填入；"
            "知识库未提供的公司自有产品实测值、第三方检测报告编号或专利软著登记号严禁编造，必须精确填 `【待补：实测参数/检测报告编号】` 或 `【待补：自有专利/软著登记号】`。"
        ),
    },
    "impl": {
        "label": "实施方案类",
        "base_words": 3000,
        "per_child_words": 600,
        "prompt": (
            "【章节类型骨架：实施方案类】\n"
            "按「项目组织机构 → 阶段进度与里程碑 → 交付与测试验收 → 质量/安全/风险管控」展开，须直接引用【本项目招标已知客观信息】中的工期/交货期/服务期、交货/实施地点（严禁写 `待填写`）；"
            "实施流程与管理机制可高质量展开，但涉及拟派团队具体人员姓名、身份证号、职称、执业证书编号、社保与个人业绩时，知识库有的如实填入，知识库没有的严禁编造假人名或假证书号，必须写精确的 `【待补：拟派项目经理姓名】`、`【待补：拟派项目经理执业证书编号】` 等，必须包含三张标准表格：\n"
            "1. 项目团队人员配置表：列为 `| 岗位角色 | 姓名 | 资质/证书编号 | 主要职责 | 投入阶段/人月 |`；\n"
            "2. 实施进度与里程碑计划表：列为 `| 阶段 | 起止时间(T+天数) | 关键里程碑 | 交付物清单 | 责任人 |`；\n"
            "3. 项目风险识别与应对表：列为 `| 风险类别 | 风险描述 | 发生概率/影响 | 预防与应对措施 | 责任岗位 |`。"
        ),
    },
    "service": {
        "label": "售后运维与培训类",
        "base_words": 2400,
        "per_child_words": 500,
        "prompt": (
            "【章节类型骨架：售后运维与培训类】\n"
            "按「质保与维保承诺 → 故障分级与SLA响应体系 → 备品备件与应急预案 → 运维培训计划」展开，须直接引用【本项目招标已知客观信息】中的质保期要求、服务期与实施地点（严禁写 `待填写`），必须包含两张标准表格：\n"
            "1. 售后服务SLA等级响应表：列为 `| 故障级别 | 故障定义 | 响应时限 | 到场时限 | 解决时限 | 备机/升级机制 |`；\n"
            "2. 客户培训计划表：列为 `| 培训模块 | 培训对象 | 课时(小时) | 培训内容与方式 | 考核方式 |`。"
        ),
    },
    "deviation": {
        "label": "点对点偏离表类",
        "base_words": 2000,
        "per_child_words": 400,
        "prompt": (
            "【章节类型骨架：点对点偏离表类】\n"
            "本章以点对点应答偏离表为主体，必须完整列出招标文件全部 ★/▲ 实质性与重要条款（不设数量上限，严禁省略或合并），"
            "标准列为 `| 序号 | 条款号 | 招标要求 | 投标响应 | 偏离情况(正/无/负偏离) | 偏离说明及佐证 | 对应页码 |`；\n"
            "对每一条条款直接引用【本项目招标已知客观信息】与【知识库参考资料】明确给出「无偏离」或「正偏离」响应；"
            "`偏离说明及佐证` 列须对照《本项目投标文件目录清单》直接填写具体证明章节或附件名称，仅 `对应页码` 列统一填 `【待补：页码】`（导出时自动回填真实页码），"
            "严禁在其他列输出 `待填写`、`【待填写】` 或留空；严禁输出插图占位符。"
        ),
    },
    "form": {
        "label": "格式表单与函件类",
        "base_words": 900,
        "per_child_words": 250,
        "prompt": (
            "【章节类型骨架：格式表单与函件类】\n"
            "严格遵循招标文件规定的投标函/授权书/法定代表人身份证明/承诺书/声明/资格证明附件等法定格式与表格结构；\n"
            "1. 项目名称、项目编号/招标编号、采购人/招标人名称、招标代理机构、标段/包号、工期/交货期/服务期、投标有效期、交货/实施地点、质保期等"
            "凡【本项目招标已知客观信息】中已提供的事实，必须直接如实填入，严禁偷懒写成 `待填写`、`【待填写】`、`【待补】` 或 `____`；\n"
            "2. 投标人基础与身份字段一律使用标准确定性占位符（如 `{{company.name}}`、`{{company.credit_code}}`、`{{company.address}}`、"
            "`{{company.phone}}`、`{{company.bank_name}}`、`{{company.bank_account}}`、`{{legal_rep.name}}`、`{{legal_rep.title}}`、"
            "`{{legal_rep.id_no}}`、`{{authorized_rep.name}}`、`{{authorized_rep.title}}`、`{{authorized_rep.id_no}}`），严禁写成中文 `待填写` 或 `____`；\n"
            "3. 仅当某项数据属于所有上下文均未提供的商业决策或缺失项（如最终投标总报价具体金额）时才标注「【待补：具体字段名】」；"
            "严禁编造信息、严禁改写表格为散文、严禁塞入技术方案或宣传套话，严禁输出插图占位符。"
        ),
    },
}

# 叶子小节模式下的精简边界引导：避免把整章预设大表强塞进单个无关子小节
LEAF_SUBSECTION_SKELETONS: dict[str, str] = {
    "cover": SECTION_SKELETONS["cover"]["prompt"],
    "index": SECTION_SKELETONS["index"]["prompt"],
    "pricing": SECTION_SKELETONS["pricing"]["prompt"],
    "form": SECTION_SKELETONS["form"]["prompt"],
    "deviation": SECTION_SKELETONS["deviation"]["prompt"],
    "business": (
        "【子小节类型引导：商务资信小节】\n"
        "仅围绕本小节标题自身主题撰写（例如业绩节只写业绩表与佐证、资质节只写资质清单、财务节只写财务数据、企业概况只写档案/知识库真实概况），"
        "凡【本项目招标已知客观信息】、【企业公开档案与证照库】（真实证书编号/有效期/发证机关）与【知识库参考资料】中已提供的事实必须直接如实填入，"
        "投标人基础与身份字段统一写 `{{company.*}}` / `{{legal_rep.*}}`，交叉引用对照《本项目投标文件目录清单》直填章节名，严禁偷懒写 `待填写`；"
        "企业档案与知识库均未提供的公司人员规模/发展历程/业绩甲方/合同金额/财务数值/证书编号严禁编造，必须精确写 `【待补：具体缺失的公司资料名】`（如 `【待补：近三年同类项目业绩1-项目名称】`）；"
        "严禁把与本小节标题无关的其他商务大表强行塞入本节。"
    ),
    "tech": (
        "【子小节类型引导：技术方案小节】\n"
        "紧扣本小节标题对应的技术主题与关联 ★/▲ 指标做深度技术设计，直接引用【本项目招标已知客观信息】与【知识库参考资料】中的真实参数并给出可验证量化指标或国家/行业标准号；"
        "知识库未提供的自有产品实测报告编号、实测值或专利软著登记号严禁编造，须精确标注 `【待补：实测参数/报告编号】` 或 `【待补：专利/软著登记号】`；"
        "仅在本小节直接涉及参数对比或设备清单时输出对应表格，严禁越界重复撰写其他同级小节的内容。"
    ),
    "impl": (
        "【子小节类型引导：实施方案小节】\n"
        "紧扣本小节标题对应的实施/交付/组织/质量/风控主题撰写，直接引用【本项目招标已知客观信息】中的工期/交货期/服务期与实施地点（严禁写 `待填写`）；"
        "涉及拟派团队具体人员姓名、身份证、职称、证书编号与社保时，知识库无记录严禁编造假人名或假证书号，须精确输出 `【待补：拟派项目经理姓名】` 等；"
        "仅在标题与人员配置、进度计划或风险管控直接相关时输出对应标准表格，严禁在单个子节中强行堆砌整章全部预设大表。"
    ),
    "service": (
        "【子小节类型引导：售后运维与培训小节】\n"
        "紧扣本小节标题对应的质保、SLA 响应、备品备件、应急或培训主题撰写，直接引用【本项目招标已知客观信息】中的质保期要求与服务地点（严禁写 `待填写`），给出可验证时限与责任机制，严禁越界撰写其他同级小节内容。"
    ),
}

_NUMBER_OR_STANDARD_RE = re.compile(
    r"(?:GB/T\s*\d+|GB\s*\d+|ISO\s*\d+|YD/T\s*\d+|JR/T\s*\d+|GA/T\s*\d+|CMMI\s*\d|CS\d|"
    r"\d+(?:\.\d+)?\s*(?:%|ms|s|秒|分钟|小时|天|日历天|工作日|年|个月|万元|元|Gbps|Mbps|Tbps|TPS|QPS|IOPS|GB|TB|PB|核|台|套|人|项|次|课时))"
)
_PLACEHOLDER_RE = re.compile(r"【待补(?:[：:][^】]{0,60})?】")
_SUBSECTION_HEADING_RE = re.compile(
    r"^(?:[一二三四五六七八九十]+[、.．]\s*\S|（[一二三四五六七八九十]+）\s*\S|\d+(?:\.\d+)+\s*\S|#{2,6}\s+\S)"
)
_ATTACHMENT_PREFIX_RE = re.compile(
    r"^(?:附件|格式|附表)\s*(?:\d+|[一二三四五六七八九十百零]+)"
)
_INDEX_DIR_SUFFIX_RE = re.compile(
    r"(?:^|[\s、.．:：\-—])(?:投标文件|响应文件|资格文件|商务技术文件|价格文件|报价文件|商务文件|技术文件|投标响应文件)?目录$"
)
_TECH_EXPLICIT_KEYWORDS: tuple[str, ...] = (
    "技术方案", "技术设计", "总体技术", "总体架构", "系统架构", "技术路线", "建设方案",
    "研发方案", "功能设计", "平台设计", "网络架构", "安全架构", "技术响应", "系统设计",
    "核心技术", "软件设计", "硬件配置方案", "架构设计",
)


def _classify_strong_title_type(title: str) -> str | None:
    """基于标题强规则识别封面/索引/偏离表/报价价格/法定表单附件类，杜绝被误判为 tech。"""
    t = (title or "").strip()
    if not t:
        return None

    # 1. 封面类（最高优先，避免“报价文件封面”被归入 pricing）
    if any(k in t for k in ("封面", "封皮", "扉页")):
        return "cover"

    # 2. 目录与索引表类
    if any(
        k in t
        for k in (
            "索引表", "索引目录", "评审索引", "评标索引", "审查索引",
            "响应索引", "内容索引", "目录索引", "评分索引", "对应索引",
        )
    ) or _INDEX_DIR_SUFFIX_RE.search(t):
        return "index"

    # 3. 点对点偏离表类
    if any(
        k in t
        for k in (
            "偏离表", "点对点", "参数响应表", "技术偏离", "商务偏离",
            "规格偏离", "条款响应表", "响应偏离", "实质性响应表",
        )
    ):
        return "deviation"

    # 4. 报价与价格文件类（精准拦截《报价文件》《价格一览表》《价格构成表》《其他与价格有关的文件》）
    if any(
        k in t
        for k in (
            "报价文件", "价格文件", "价格一览表", "报价一览表", "开标一览表",
            "报价表", "分项报价", "价格构成", "报价构成", "报价明细",
            "报价说明", "投标报价", "价格清单", "费用清单", "费用明细",
            "工程量清单", "与价格有关", "其他价格", "价格相关", "报价汇总",
            "报价函", "报价单", "投标总价", "投标总报价", "单价分析",
            "价格表", "报价清单", "价格响应",
        )
    ):
        return "pricing"
    if "一览表" in t and not any(
        ex in t for ex in ("业绩", "人员", "团队", "资质", "证书", "设备", "仪器", "股东", "案例", "偏离")
    ):
        return "pricing"
    if "构成表" in t and not any(
        ex in t for ex in ("人员", "团队", "股权", "股东", "组织", "架构")
    ):
        return "pricing"
    if any(k in t for k in ("报价", "价格")) and not any(tk in t for tk in _TECH_EXPLICIT_KEYWORDS):
        return "pricing"

    # 5. 法定函件、承诺书、声明、资格证明附件类（保留“商务资信”归属 business）
    if "商务资信" in t:
        return None
    if any(
        k in t
        for k in (
            "投标函", "响应函", "法定代表人", "法人身份", "法人代表身份",
            "授权书", "授权委托", "委托书", "承诺书", "声明书", "声明函",
            "资格声明", "诚信承诺", "保密承诺", "廉洁承诺", "无重大违法",
            "保证金", "中小企业声明", "残疾人福利", "监狱企业", "反商业贿赂",
            "关联关系", "股东", "出资人", "营业执照", "开户许可", "完税",
            "社保", "审计报告", "信用记录", "信用查询", "联合体协议",
            "原厂授权", "制造商授权", "基本资格证明", "其他资格证明",
            "资格文件", "资格证明", "资格审查", "其他与资格有关",
            "其他材料", "其他文件", "补充证明", "补充材料", "其他商务技术文件",
        )
    ):
        return "form"

    return None


def classify_chapter_type(title: str, node: dict | None = None) -> str:
    """根据章节标题与大纲节点特征，归类为 cover/index/pricing/form/deviation/business/impl/service/tech。"""
    t = (title or "").strip()
    strong = _classify_strong_title_type(t)

    if isinstance(node, dict):
        explicit = str(node.get("chapter_type") or "").strip().lower()
        if explicit in SECTION_SKELETONS:
            # 历史旧大纲或兜底误标为 tech 时，允许被封面/索引/报价/偏离/表单强规则纠偏
            if explicit == "tech" and strong is not None:
                return strong
            # 封面小节绝不应被父级 chapter_type 覆盖
            if strong == "cover":
                return "cover"
            return explicit

    if strong is not None:
        return strong

    child_titles = ""
    if isinstance(node, dict) and isinstance(node.get("children"), list):
        child_titles = " ".join(
            str(c.get("title") or "") for c in node["children"] if isinstance(c, dict)
        )
    probe = f"{t} {child_titles}"

    if any(k in t for k in ("售后", "运维", "维保", "质保", "培训", "备品备件", "应急预案", "应急保障", "服务保障")):
        return "service"
    if any(k in t for k in ("总体技术", "技术方案", "技术设计", "系统架构", "总体架构")):
        return "tech"
    if any(k in t for k in ("实施", "进度", "工期", "团队", "人员配置", "项目经理", "质量保障", "安全管理", "风险管控", "验收方案", "项目管理", "供货方案", "交付方案", "组织机构")):
        return "impl"
    if "商务技术" in t:
        return "tech"
    if any(k in t for k in ("商务", "资信", "资质", "资格", "业绩", "财务", "信誉", "企业概况", "公司简介")):
        return "business"

    # 通用“附件N/格式N/附表N”前缀若未命中技术/实施/售后/商务，默认归入 form
    if _ATTACHMENT_PREFIX_RE.match(t) and not any(tk in t for tk in _TECH_EXPLICIT_KEYWORDS):
        return "form"

    # 子目录特征联合推断（仅当标题本身为中性容器名时）
    if any(k in probe for k in ("价格一览表", "报价一览表", "价格构成", "分项报价", "报价文件", "价格文件")) and not any(
        tk in t for tk in _TECH_EXPLICIT_KEYWORDS
    ):
        return "pricing"
    if any(k in probe for k in ("偏离表", "点对点")):
        return "deviation"
    if any(k in probe for k in ("投标函", "授权委托书", "承诺书", "营业执照", "法定代表人")) and "技术" not in t:
        return "form"
    if any(k in probe for k in ("售后", "质保", "培训", "SLA")):
        return "service"
    if any(k in probe for k in ("实施计划", "里程碑", "进度计划", "项目团队")):
        return "impl"
    if any(k in probe for k in ("资格审查", "营业执照", "同类业绩", "企业资质")):
        return "business"
    return "tech"


def estimate_chapter_target_words(
    title: str,
    node: dict | None = None,
    chapter_type: str | None = None,
) -> int:
    """按章节类型 × 二级子节点数动态计算目标字数。"""
    ctype = chapter_type if chapter_type in SECTION_SKELETONS else classify_chapter_type(title, node)
    spec = SECTION_SKELETONS.get(ctype, SECTION_SKELETONS["tech"])
    children_cnt = 0
    if isinstance(node, dict) and isinstance(node.get("children"), list):
        children_cnt = len([c for c in node["children"] if isinstance(c, dict)])
    estimated = int(spec["base_words"]) + children_cnt * int(spec["per_child_words"])
    if ctype == "cover":
        return max(150, min(400, estimated))
    if ctype == "index":
        return max(400, min(2000, estimated))
    if ctype in ("pricing", "form"):
        return max(500, min(8000, estimated))
    return max(1200, min(12000, estimated))


def estimate_leaf_target_words(
    leaf_title: str,
    leaf_node: dict | None,
    leaf_type: str,
    *,
    default_per_section: int = 1200,
) -> int:
    """为单个叶子小节计算合理的目标字数，避免封面/表单小节被强行灌水。"""
    if isinstance(leaf_node, dict):
        raw_tw = leaf_node.get("target_words")
        if isinstance(raw_tw, (int, float)) and int(raw_tw) >= 120:
            return int(raw_tw)
    if leaf_type == "cover":
        return 180
    if leaf_type == "index":
        return 500
    if leaf_type in ("pricing", "form"):
        return 750
    if leaf_type == "deviation":
        return 1200
    if leaf_type in ("business", "service"):
        return max(800, min(1600, int(default_per_section or 1200)))
    return max(1000, min(2200, int(default_per_section or 1400)))


# ─────────────────────────────────────────────
# 叶子小节拆分、标题防重编号与完整性校验
# ─────────────────────────────────────────────

_CN_DIGITS = ("零", "一", "二", "三", "四", "五", "六", "七", "八", "九")


def _int_to_cn(num: int) -> str:
    """将正整数（1~99）转为规范中文序号，超过 99 回退阿拉伯数字。"""
    if num <= 0 or num >= 100:
        return str(num)
    if num < 10:
        return _CN_DIGITS[num]
    tens, ones = divmod(num, 10)
    if tens == 1:
        return "十" if ones == 0 else f"十{_CN_DIGITS[ones]}"
    return f"{_CN_DIGITS[tens]}十" if ones == 0 else f"{_CN_DIGITS[tens]}十{_CN_DIGITS[ones]}"


_ALREADY_NUMBERED_HEADING_RE = re.compile(
    r"^(?:"
    r"(?:附件|格式|附表)\s*(?:\d+|[一二三四五六七八九十百零]+)"
    r"|第[一二三四五六七八九十百零\d]+[章节部分篇款条项]"
    r"|[一二三四五六七八九十百零]+\s*[、.．]"
    r"|[（(][一二三四五六七八九十百零\d]+[）)]"
    r"|\d+(?:\.\d+)+(?:\s|$|[^\d.])"
    r"|\d+\s*[、.．)]\s*\S"
    r")"
)
_HEADING_PREFIX_STRIP_RE = re.compile(
    r"^(?:#{1,6}\s*|"
    r"(?:附件|格式|附表)\s*(?:\d+|[一二三四五六七八九十百零]+)\s*[:：、.．\-—]?\s*|"
    r"第[一二三四五六七八九十百零\d]+[章节部分篇款条项]\s*|"
    r"[一二三四五六七八九十百零]+\s*[、.．]\s*|"
    r"[（(][一二三四五六七八九十百零\d]+[）)]\s*|"
    r"\d+(?:\.\d+)*\s*[、.．)]?\s*)"
)


def format_section_heading(title: str, index: int, *, depth: int = 2) -> str:
    """按规范生成子小节标题：原名已带序号/附件号时原样保留，否则按真实深度补齐序号，绝不双重编号。

    - depth <= 2: 一、
    - depth == 3: （一）
    - depth >= 4: 1. 
    """
    clean = re.sub(r"^#+\s*", "", (title or "").strip()).strip()
    if not clean:
        clean = f"小节{index + 1}"
    if _ALREADY_NUMBERED_HEADING_RE.match(clean):
        return clean
    cn = _int_to_cn(index + 1)
    if depth <= 2:
        return f"{cn}、{clean}"
    if depth == 3:
        return f"（{cn}）{clean}"
    return f"{index + 1}. {clean}"


def format_markdown_heading(heading_text: str, depth: int = 2) -> str:
    """按真实目录深度为标题添加对应数量的 Markdown `#` 前缀（L2 `## `、L3 `### `、L4 `#### `，上限 6 级）。"""
    clean = re.sub(r"^#+\s*", "", (heading_text or "").strip()).strip()
    if not clean:
        return ""
    level = max(2, min(int(depth or 2), 6))
    return f"{'#' * level} {clean}"


def _norm_heading_cmp(text: str) -> str:
    s = re.sub(r"^[#*\s]+", "", (text or "").strip()).rstrip("*#:： ")
    s_stripped = _HEADING_PREFIX_STRIP_RE.sub("", s).strip()
    return re.sub(r"[\s:：、.．\-—()（）【】\[\]]+", "", s_stripped or s).lower()


def strip_duplicate_section_heading(
    body: str,
    raw_title: str,
    formatted_heading: str = "",
    *,
    chapter_title: str = "",
) -> str:
    """若 LLM 正文首行重复输出了小节标题或章标题，剥离首行避免双重标题。"""
    if not body:
        return ""
    lines = body.splitlines()
    start = 0
    while start < len(lines) and not lines[start].strip():
        start += 1
    if start >= len(lines):
        return ""

    first = lines[start].strip()
    first_clean = re.sub(r"^[#*\s]+", "", first).rstrip("*# ").strip()
    candidates = [t for t in (raw_title, formatted_heading, chapter_title) if t]
    if chapter_title and raw_title:
        candidates.append(f"{chapter_title} - {raw_title}")
        candidates.append(f"{chapter_title}-{raw_title}")

    first_norm = _norm_heading_cmp(first_clean)
    is_dup = False
    for cand in candidates:
        c_clean = re.sub(r"^[#*\s]+", "", cand).rstrip("*# ").strip()
        if first_clean == c_clean:
            is_dup = True
            break
        c_norm = _norm_heading_cmp(c_clean)
        if first_norm and c_norm and first_norm == c_norm and len(first_clean) <= len(c_clean) + 12:
            is_dup = True
            break

    if is_dup:
        return "\n".join(lines[start + 1 :]).strip()
    return "\n".join(lines[start:]).strip()


def _clean_unit_node_id(raw: Any, fallback: str) -> str:
    if raw is None:
        return fallback
    s = str(raw).strip()
    if not s or s.lower() in ("null", "none", "undefined"):
        return fallback
    return s


def collect_generation_units(
    outline_node: dict | None,
    *,
    parent_format_locked: bool = False,
) -> list[dict[str, Any]]:
    """从一级章节大纲节点递归提取有序叶子小节清单（支持二级/三级/四级及任意深度的多层级展开）。

    - 当节点无 `children` 时作为叶子单元输出，`level` / `depth` 反映真实层级（2、3、4……）；
    - 记录完整祖先链：`ancestor_ids`、`ancestor_titles`、`ancestor_depths`、`ancestor_headings`（含 `#` 前缀）、
      `ancestor_plain_headings`，同时保留 `parent_id`、`parent_title`、`parent_group_title`、`group_heading` 向后兼容；
    - 跟踪已输出的 `ancestor_ids`，按需生成 `emit_group_headings`（含 `#` 前缀）与兼容字段 `emit_group_heading`。
    """
    if not isinstance(outline_node, dict):
        return []
    raw_children = outline_node.get("children")
    if not isinstance(raw_children, list):
        return []
    direct_children = [c for c in raw_children if isinstance(c, dict)]
    if not direct_children:
        return []

    root_locked = bool(parent_format_locked or outline_node.get("format_locked"))
    units: list[dict[str, Any]] = []
    emitted_ancestor_ids: set[str] = set()

    def _walk(
        nodes: list[dict[str, Any]],
        depth: int,
        parent_locked: bool,
        ancestors: list[dict[str, Any]],
        id_prefix: str,
    ) -> None:
        for s_idx, node in enumerate(nodes):
            fallback_id = f"{id_prefix}_{s_idx + 1}" if id_prefix else f"sub_{s_idx + 1}"
            node_id = _clean_unit_node_id(node.get("id"), fallback_id)
            default_label = f"小节{s_idx + 1}" if depth == 2 else f"子项{s_idx + 1}"
            node_title = str(node.get("title") or default_label).strip()
            node_locked = bool(parent_locked or node.get("format_locked"))
            plain_heading = format_section_heading(node_title, s_idx, depth=depth)
            md_heading = format_markdown_heading(plain_heading, depth=depth)

            sub_children = [c for c in (node.get("children") or []) if isinstance(c, dict)]
            if sub_children:
                next_ancestors = [
                    *ancestors,
                    {
                        "id": node_id,
                        "title": node_title,
                        "depth": depth,
                        "plain_heading": plain_heading,
                        "md_heading": md_heading,
                    },
                ]
                _walk(sub_children, depth + 1, node_locked, next_ancestors, node_id)
            else:
                ancestor_ids = [a["id"] for a in ancestors]
                ancestor_titles = [a["title"] for a in ancestors]
                ancestor_depths = [a["depth"] for a in ancestors]
                ancestor_headings = [a["md_heading"] for a in ancestors]
                ancestor_plain_headings = [a["plain_heading"] for a in ancestors]

                pending_md_headings: list[str] = []
                pending_plain_headings: list[str] = []
                for anc in ancestors:
                    if anc["id"] not in emitted_ancestor_ids:
                        emitted_ancestor_ids.add(anc["id"])
                        pending_md_headings.append(anc["md_heading"])
                        pending_plain_headings.append(anc["plain_heading"])

                direct_parent = ancestors[-1] if ancestors else None
                units.append({
                    "index": len(units),
                    "sub_node_id": node_id,
                    "title": node_title,
                    "level": depth,
                    "depth": depth,
                    "node": node,
                    "ancestor_ids": ancestor_ids,
                    "ancestor_titles": ancestor_titles,
                    "ancestor_depths": ancestor_depths,
                    "ancestor_headings": ancestor_headings,
                    "ancestor_plain_headings": ancestor_plain_headings,
                    "parent_id": direct_parent["id"] if direct_parent else None,
                    "parent_title": direct_parent["title"] if direct_parent else None,
                    "parent_group_title": direct_parent["title"] if direct_parent else None,
                    "group_heading": direct_parent["plain_heading"] if direct_parent else None,
                    "emit_group_headings": pending_md_headings,
                    "emit_group_heading": "\n\n".join(pending_plain_headings) or None,
                    "formatted_heading": plain_heading,
                    "markdown_heading": md_heading,
                    "sibling_index": s_idx,
                    "chapter_type": classify_chapter_type(node_title, node),
                    "format_locked": node_locked,
                })

    _walk(direct_children, depth=2, parent_locked=root_locked, ancestors=[], id_prefix="")
    return units


def is_valid_leaf_body(body: str | None, leaf_type: str = "form") -> bool:
    """判断单个叶子小节生成正文是否有效非空（剔除纯空白或极短残片）。"""
    cleaned = re.sub(r"\s+", "", str(body or ""))
    min_chars = 8 if leaf_type == "cover" else 12
    return len(cleaned) >= min_chars


# ─────────────────────────────────────────────
# 标准附件模板定位提取（问题4生成侧）
# ─────────────────────────────────────────────

_TOC_DOT_LINE_RE = re.compile(r"(?:[.·…\-_]{4,}|\s{4,})\s*\d+\s*$")
_TENDER_MAJOR_BOUNDARY_RE = re.compile(
    r"^(?:#{1,2}\s+\S|第[一二三四五六七八九十百零\d]+[章部分篇]\s*\S)"
)
_TENDER_ATTACH_HEADING_RE = re.compile(
    r"^(?:#{1,4}\s*)?(附件|格式|附表)\s*(\d+|[一二三四五六七八九十百零]+)(?:\s*[:：、.．\-—\s]|$)"
)
_FORMAT_SECTION_CUE_RE = re.compile(
    r"(?:投标文件(?:的)?格式|响应文件(?:的)?格式|投标文件组成|附件格式|格式附件|标书格式)"
)
_CN_NUM_MAP: dict[str, int] = {
    "零": 0, "一": 1, "二": 2, "三": 3, "四": 4,
    "五": 5, "六": 6, "七": 7, "八": 8, "九": 9, "十": 10,
}


def _parse_cn_or_int(raw: str) -> int | None:
    s = (raw or "").strip()
    if not s:
        return None
    if s.isdigit():
        return int(s)
    if s in _CN_NUM_MAP:
        return _CN_NUM_MAP[s]
    if "十" in s:
        parts = s.split("十", 1)
        tens = 1 if not parts[0] else _CN_NUM_MAP.get(parts[0], 0)
        ones = 0 if not parts[1] else _CN_NUM_MAP.get(parts[1], 0)
        val = tens * 10 + ones
        return val if val > 0 else None
    return None


def _extract_attach_num(title: str) -> tuple[str, int] | None:
    m = _TENDER_ATTACH_HEADING_RE.match((title or "").strip())
    if not m:
        return None
    n = _parse_cn_or_int(m.group(2))
    if n is None:
        return None
    return (m.group(1), n)


def extract_tender_attachment_template(
    tender_text: str,
    section_title: str,
    *,
    sibling_titles: list[str] | None = None,
    max_chars: int = 3500,
) -> str:
    """从招标文件原文精准定位并提取指定附件/表格的原始片段，用于保留原表头列名与字段顺序。"""
    if not tender_text or not section_title:
        return ""
    if "[[P:" in tender_text or "[[DOC:" in tender_text:
        from core.doc_engine.parsers.pdf_parser import strip_page_anchors

        clean_text = strip_page_anchors(tender_text)
    else:
        clean_text = tender_text

    lines = clean_text.splitlines()
    n = len(lines)
    if n == 0:
        return ""

    target_att = _extract_attach_num(section_title)
    target_core = _norm_heading_cmp(section_title)
    if not target_core and target_att is None:
        return ""

    # 1. 找到正文中的“投标文件格式/响应文件格式”起始位置（跳过前部目录）
    format_section_start = -1
    for idx, ln in enumerate(lines):
        st = ln.strip()
        if not st or len(st) > 80 or _TOC_DOT_LINE_RE.search(st):
            continue
        if _FORMAT_SECTION_CUE_RE.search(st):
            format_section_start = idx
            break

    # 2. 对所有非目录候选标题行打分，找到最匹配的附件/表格起始行
    best_idx = -1
    best_score = 0
    for idx, ln in enumerate(lines):
        st = ln.strip()
        if not st or len(st) > 100 or _TOC_DOT_LINE_RE.search(st):
            continue
        line_att = _extract_attach_num(st)
        line_core = _norm_heading_cmp(st)
        score = 0

        if target_att is not None and line_att is not None:
            if line_att[1] == target_att[1]:
                score += 70
                if target_core and line_core:
                    if target_core == line_core or target_core in line_core or line_core in target_core:
                        score += 45
                    else:
                        # 编号一致但标题明显冲突时降低误匹配分
                        overlap = sum(1 for ch in set(target_core) if ch in line_core)
                        if overlap < min(2, len(target_core)):
                            score -= 35
            else:
                # 不同编号的附件标题直接跳过
                continue
        elif target_core and line_core:
            if line_core == target_core and len(st) <= 60:
                score += 90
            elif len(target_core) >= 3 and target_core in line_core and len(st) <= 60:
                score += 62
            elif len(line_core) >= 3 and line_core in target_core and len(st) <= 50:
                score += 50

        if score <= 0:
            continue

        # 格式章内部或文档后半段加权
        if format_section_start >= 0 and idx >= format_section_start:
            score += 25
        elif idx >= n // 3:
            score += 10

        # 向后扫描 25 行，若出现表格线、填空位或法定函件特征加权
        window = "\n".join(lines[idx + 1 : min(n, idx + 26)])
        if any(
            cue in window
            for cue in ("|", "____", "___", "致：", "投标人", "盖章", "签字", "单价", "合价", "年  月  日", "承诺", "声明", "法定代表人", "委托代理人", "表")
        ):
            score += 20

        if score > best_score:
            best_score = score
            best_idx = idx

    if best_idx < 0 or best_score < 60:
        return ""

    # 3. 切片直到下一个同级附件/大章标题或兄弟小节标题或长度上限
    sibling_norms = {
        _norm_heading_cmp(s)
        for s in (sibling_titles or [])
        if s and _norm_heading_cmp(s) and _norm_heading_cmp(s) != target_core
    }
    collected: list[str] = [lines[best_idx]]
    total_len = len(lines[best_idx]) + 1
    for j in range(best_idx + 1, n):
        raw_ln = lines[j]
        st = raw_ln.strip()
        if st and j > best_idx + 1:
            if _TENDER_MAJOR_BOUNDARY_RE.match(st):
                break
            nxt_att = _extract_attach_num(st)
            if nxt_att is not None:
                if target_att is None or nxt_att[1] != target_att[1]:
                    break
            nxt_core = _norm_heading_cmp(st)
            if len(st) <= 60 and nxt_core and nxt_core in sibling_norms:
                break
        if total_len + len(raw_ln) + 1 > max_chars:
            break
        collected.append(raw_ln)
        total_len += len(raw_ln) + 1

    return "\n".join(collected).strip()


# ─────────────────────────────────────────────
# 跨章节分册作用域、证照主挂载规划与去重 + 插图防护（问题7生成侧）
# ─────────────────────────────────────────────

_VOLUME_TITLE_RE = re.compile(
    r"^(?:第[一二三四五六七八九十百零\d]+(?:部分|分册|卷)\s*)?"
    r"(?:资格(?:审查|证明)?文件|商务技术文件|商务(?:标)?文件|技术(?:标)?文件|"
    r"价格文件|报价文件|开标一览表分册|响应文件[（(][^）)]+[）)]|.+分册)$"
)

# 单实例证照槽位：同一分册内严禁重复贴图
SINGLE_INSTANCE_CERT_SLOTS: frozenset[str] = frozenset({
    "business_license",
    "bank_permit",
    "legal_rep_id_front",
    "legal_rep_id_back",
    "legal_rep_id_card",
    "authorized_rep_id_front",
    "authorized_rep_id_back",
    "authorized_rep_id_card",
    "iso_9001",
    "iso_14001",
    "iso_45001",
    "iso_27001",
    "iso_20000",
    "cmmi",
})

# 证照槽位 -> 小节语义亲和词（用于在同一分册内确定性分配唯一主挂载小节）
CERT_SLOT_AFFINITY_KEYWORDS: dict[str, tuple[tuple[str, int], ...]] = {
    "business_license": (
        ("营业执照", 100), ("基本资格", 85), ("主体资格", 80), ("工商", 70),
        ("三证合一", 70), ("法人证书", 60), ("资格证明", 45), ("企业概况", 30), ("企业资质", 25),
    ),
    "bank_permit": (
        ("开户许可", 100), ("基本存款账户", 100), ("基本户", 90), ("银行账户", 80),
        ("退还保证金", 65), ("开户银行", 65), ("财务", 25),
    ),
    "legal_rep_id_front": (
        ("法定代表人身份证明", 100), ("法人身份证明", 100), ("法定代表人资格", 95),
        ("法定代表人", 75), ("法人代表", 70), ("授权书", 30), ("授权委托书", 30),
    ),
    "legal_rep_id_back": (
        ("法定代表人身份证明", 100), ("法人身份证明", 100), ("法定代表人资格", 95),
        ("法定代表人", 75), ("法人代表", 70), ("授权书", 30), ("授权委托书", 30),
    ),
    "authorized_rep_id_front": (
        ("法定代表人授权书", 100), ("授权委托书", 100), ("授权书", 90),
        ("委托代理人", 85), ("授权代表", 85),
    ),
    "authorized_rep_id_back": (
        ("法定代表人授权书", 100), ("授权委托书", 100), ("授权书", 90),
        ("委托代理人", 85), ("授权代表", 85),
    ),
    "shareholder_id": (
        ("股东", 100), ("出资人", 95), ("股权", 90), ("关联关系", 65), ("控股", 65),
    ),
    "iso_9001": (
        ("iso9001", 100), ("iso 9001", 100), ("质量管理体系", 95), ("体系认证", 60),
        ("资质证书", 45), ("企业资质", 40),
    ),
    "iso_14001": (
        ("iso14001", 100), ("iso 14001", 100), ("环境管理体系", 95), ("体系认证", 55),
        ("资质证书", 40), ("企业资质", 35),
    ),
    "iso_45001": (
        ("iso45001", 100), ("iso 45001", 100), ("职业健康", 95), ("体系认证", 55),
        ("资质证书", 40), ("企业资质", 35),
    ),
    "iso_27001": (
        ("iso27001", 100), ("iso 27001", 100), ("信息安全管理体系", 95), ("信息安全认证", 80),
        ("体系认证", 55), ("资质证书", 40), ("企业资质", 35),
    ),
    "iso_20000": (
        ("iso20000", 100), ("iso 20000", 100), ("it服务管理", 95), ("信息技术服务管理", 95),
        ("体系认证", 55), ("资质证书", 40), ("企业资质", 35),
    ),
    "cmmi": (
        ("cmmi", 100), ("成熟度", 90), ("软件能力", 80), ("资质证书", 40), ("企业资质", 35),
    ),
    "audit_report": (
        ("审计报告", 100), ("财务审计", 100), ("财务状况", 85), ("财务报告", 85),
        ("财务报表", 80), ("财务", 55),
    ),
    "tax_social_proof": (
        ("完税", 100), ("税收", 95), ("社保", 100), ("社会保障", 95),
        ("依法缴纳", 90), ("纳税", 90),
    ),
    "credit_report": (
        ("信用记录", 100), ("信用中国", 100), ("无重大违法", 95), ("政府采购网", 90),
        ("信用查询", 95), ("失信", 85), ("诚信", 55), ("信誉", 50),
    ),
    "qualification_cert": (
        ("行业资质", 100), ("资质证书", 95), ("企业资质", 90), ("资质证明", 85),
        ("高新技术", 80), ("软著", 75), ("资质", 60),
    ),
}


def _extract_top_chapters_from_outline(outline_tree: dict | list | None) -> list[dict[str, Any]]:
    if isinstance(outline_tree, dict):
        raw = outline_tree.get("chapters") or []
    elif isinstance(outline_tree, list):
        raw = outline_tree
    else:
        raw = []
    return [n for n in raw if isinstance(n, dict)]


def is_independent_volume_node(node: dict[str, Any]) -> bool:
    """判断顶层大纲节点是否代表独立分册（如《资格文件》《商务技术文件》《价格文件》）。"""
    if not isinstance(node, dict):
        return False
    if node.get("is_volume") is True:
        return True
    title = str(node.get("title") or "").strip()
    if not title:
        return False
    return bool(_VOLUME_TITLE_RE.match(title))


def resolve_volume_scopes(
    outline_tree: dict | list | None,
) -> tuple[bool, dict[str, str]]:
    """识别大纲是否采用独立分册结构，并返回 `(is_multi_volume, chapter_title -> scope_id)`。

    - 若存在 `is_volume=True` 节点或 >=2 个顶层节点符合独立分册命名（如《资格文件》《商务技术文件》《价格文件》），
      按顶层分册完全隔离证照去重作用域，跨独立分册互不误删；
    - 否则所有顶层章节共享同一合并标书作用域 `__single_book__`，在全书范围内去重。
    """
    top_chapters = _extract_top_chapters_from_outline(outline_tree)
    if not top_chapters:
        return False, {}

    has_explicit_volume = any(ch.get("is_volume") is True for ch in top_chapters)
    volume_like_cnt = sum(1 for ch in top_chapters if is_independent_volume_node(ch))
    is_multi_volume = bool(has_explicit_volume or volume_like_cnt >= 2)

    scope_map: dict[str, str] = {}
    for idx, ch in enumerate(top_chapters):
        title = str(ch.get("title") or f"章节{idx + 1}").strip()
        if is_multi_volume:
            scope_map[title] = f"vol_{idx}:{title}"
        else:
            scope_map[title] = "__single_book__"
    return is_multi_volume, scope_map


def plan_cert_ownership(
    outline_tree: dict | list | None,
    *,
    available_slots: list[str] | None = None,
) -> dict[str, Any]:
    """在每个分册作用域内，为各单实例/标准证照槽位确定性规划唯一主挂载小节。"""
    top_chapters = _extract_top_chapters_from_outline(outline_tree)
    is_multi_volume, chapter_scope_map = resolve_volume_scopes(top_chapters)

    # 按作用域聚合所有候选小节（保留大纲先后顺序）
    scope_candidates: dict[str, list[dict[str, Any]]] = {}
    for idx, ch in enumerate(top_chapters):
        ch_title = str(ch.get("title") or f"章节{idx + 1}").strip()
        scope_id = chapter_scope_map.get(ch_title, "__single_book__")
        bucket = scope_candidates.setdefault(scope_id, [])

        units = collect_generation_units(ch)
        if units:
            for u in units:
                bucket.append({
                    "chapter_title": ch_title,
                    "section_title": u["title"],
                    "chapter_type": u["chapter_type"],
                    "is_leaf": True,
                    "display_ref": u["title"],
                })
        else:
            ctype = classify_chapter_type(ch_title, ch)
            bucket.append({
                "chapter_title": ch_title,
                "section_title": ch_title,
                "chapter_type": ctype,
                "is_leaf": False,
                "display_ref": ch_title,
            })

    target_slots = list(CERT_SLOT_AFFINITY_KEYWORDS.keys())
    if available_slots:
        for sk in available_slots:
            sk_norm = str(sk or "").strip().lower()
            if sk_norm and sk_norm not in target_slots and sk_norm in CERT_SLOT_AFFINITY_KEYWORDS:
                target_slots.append(sk_norm)

    scopes_result: dict[str, dict[str, Any]] = {}
    for scope_id, candidates in scope_candidates.items():
        slot_to_owner: dict[str, dict[str, Any]] = {}
        eligible = [
            c for c in candidates if c["chapter_type"] not in ("cover", "index", "pricing", "deviation")
        ]
        for slot_key in target_slots:
            kw_rules = CERT_SLOT_AFFINITY_KEYWORDS.get(slot_key) or ()
            best_cand: dict[str, Any] | None = None
            best_score = 0
            for cand in eligible:
                sec_t = cand["section_title"].lower()
                ch_t = cand["chapter_title"].lower()
                score = 0
                for kw, weight in kw_rules:
                    kl = kw.lower()
                    if kl in sec_t:
                        score = max(score, weight)
                    elif kl in ch_t and not cand["is_leaf"]:
                        score = max(score, int(weight * 0.7))
                if score > 0 and cand["is_leaf"]:
                    score += 5
                if score > best_score:
                    best_score = score
                    best_cand = cand
            if best_cand is not None and best_score > 0:
                slot_to_owner[slot_key] = {
                    "chapter_title": best_cand["chapter_title"],
                    "section_title": best_cand["section_title"],
                    "display_ref": best_cand["display_ref"],
                    "score": best_score,
                }

        # 复合别名与正反面槽位对齐同一主挂载节
        if "legal_rep_id_front" in slot_to_owner:
            slot_to_owner["legal_rep_id_card"] = dict(slot_to_owner["legal_rep_id_front"])
        if "authorized_rep_id_front" in slot_to_owner:
            slot_to_owner["authorized_rep_id_card"] = dict(slot_to_owner["authorized_rep_id_front"])

        scopes_result[scope_id] = {
            "slot_to_owner": slot_to_owner,
        }

    return {
        "is_multi_volume": is_multi_volume,
        "chapter_scope_map": chapter_scope_map,
        "scopes": scopes_result,
    }


def get_section_cert_constraints(
    cert_plan: dict[str, Any] | None,
    chapter_title: str,
    section_title: str | None = None,
) -> tuple[list[str], dict[str, str], str]:
    """查询某章节/子小节在其分册作用域内的证照挂载权限：
    返回 `(allowed_slots, forbidden_slot_to_owner_ref, scope_id)`。
    """
    if not isinstance(cert_plan, dict):
        return [], {}, "__single_book__"

    ch_clean = (chapter_title or "").strip()
    sec_clean = (section_title or ch_clean).strip()
    chapter_scope_map = cert_plan.get("chapter_scope_map") or {}
    scope_id = str(chapter_scope_map.get(ch_clean) or "__single_book__")
    scope_data = (cert_plan.get("scopes") or {}).get(scope_id) or {}
    slot_to_owner = scope_data.get("slot_to_owner") or {}

    allowed: list[str] = []
    forbidden: dict[str, str] = {}
    for slot_key, owner in slot_to_owner.items():
        if not isinstance(owner, dict):
            continue
        owner_ch = str(owner.get("chapter_title") or "").strip()
        owner_sec = str(owner.get("section_title") or "").strip()
        owner_ref = str(owner.get("display_ref") or owner_sec or owner_ch).strip()
        if owner_ch == ch_clean and (owner_sec == sec_clean or not section_title):
            allowed.append(slot_key)
        else:
            forbidden[slot_key] = owner_ref
    return allowed, forbidden, scope_id


def _cert_dedup_keys(slot_key: str, keyword: str = "") -> list[tuple[str, str]]:
    from services.company_vault import expand_cert_slot_keys

    expanded = expand_cert_slot_keys(slot_key)
    kw_norm = (keyword or "").strip().lower()
    keys: list[tuple[str, str]] = []
    for sk in expanded:
        if sk in SINGLE_INSTANCE_CERT_SLOTS:
            keys.append((sk, ""))
        else:
            keys.append((sk, kw_norm))
    return keys


def deduplicate_cert_placeholders_in_text(
    text: str,
    *,
    seen_keys: set[tuple[str, str]] | None = None,
    forbidden_slot_to_owner: dict[str, str] | None = None,
    current_section_title: str = "",
    seen_owner_map: dict[tuple[str, str], str] | None = None,
) -> tuple[str, list[dict[str, str]]]:
    """确定性后处理：将同分册内重复或非主挂载小节输出的 `[[证照:...]]` 替换为规范交叉引用文本。"""
    if not text or "[[证照" not in text:
        return str(text or ""), []

    from services.company_vault import CERT_PLACEHOLDER_RE, get_slot_label, parse_cert_tag_match

    active_seen = seen_keys if seen_keys is not None else set()
    active_owners = seen_owner_map if seen_owner_map is not None else {}
    forbidden = forbidden_slot_to_owner or {}
    replacements: list[dict[str, str]] = []

    def _repl(match: re.Match[str]) -> str:
        info = parse_cert_tag_match(match)
        slot_key = info["slot_key"]
        keyword = info["keyword"]
        keys = _cert_dedup_keys(slot_key, keyword)
        if not keys:
            return match.group(0)

        # 检查是否由本分册其他主挂载小节独占
        planned_owner = forbidden.get(slot_key)
        if not planned_owner:
            for sk, _ in keys:
                if sk in forbidden:
                    planned_owner = forbidden[sk]
                    break

        already_emitted = all(k in active_seen for k in keys)
        if planned_owner or already_emitted:
            owner_ref = planned_owner or next(
                (active_owners[k] for k in keys if k in active_owners and active_owners[k]),
                "",
            )
            label = get_slot_label(slot_key)
            if owner_ref and owner_ref != current_section_title:
                ref_text = f"（{label}原件扫描件详见本册《{owner_ref}》）"
            else:
                ref_text = f"（{label}原件扫描件详见本册对应资格附件）"
            replacements.append({
                "slot_key": slot_key,
                "section": current_section_title,
                "owner": owner_ref or "对应资格附件",
                "replacement": ref_text,
            })
            return ref_text

        for k in keys:
            active_seen.add(k)
            if current_section_title and k not in active_owners:
                active_owners[k] = current_section_title
        return match.group(0)

    processed = CERT_PLACEHOLDER_RE.sub(_repl, text)

    # 清理连续重复生成的同一交叉引用行（例如正反面身份证同时转引用到同一主小节）
    if replacements:
        dedup_lines: list[str] = []
        prev_ref: str | None = None
        for ln in processed.splitlines():
            st = ln.strip()
            is_ref_line = st.startswith("（") and st.endswith("）") and "原件扫描件详见本册" in st
            if is_ref_line and st == prev_ref:
                continue
            dedup_lines.append(ln)
            prev_ref = st if is_ref_line else None
        processed = "\n".join(dedup_lines)

    return processed, replacements


def deduplicate_volume_chapters(
    chapters: list[dict[str, Any]],
    outline_tree: dict | list | None = None,
) -> list[dict[str, Any]]:
    """跨章节分册作用域确定性证照去重：

    - 独立分册（如《资格文件》《商务技术文件》《价格文件》）互不干扰；
    - 同一分册/单册内，若计划主挂载章已实际输出该证照，则主挂载章保留原 `[[证照:...]]`，
      其他章的重复输出自动转为规范交叉引用；若计划主挂载章未输出，则首个输出章保留，后续章转引用。
    """
    if not chapters:
        return []

    from services.company_vault import CERT_PLACEHOLDER_RE, parse_cert_tag_match

    effective_outline = outline_tree
    if effective_outline is None:
        effective_outline = {"chapters": [{"title": str(c.get("title") or "")} for c in chapters]}

    cert_plan = plan_cert_ownership(effective_outline)
    chapter_scope_map = cert_plan.get("chapter_scope_map") or {}

    # 预扫描每个作用域内各章节实际包含的证照 key
    scope_actual_chapters: dict[str, dict[tuple[str, str], list[str]]] = {}
    for ch in chapters:
        ctitle = str(ch.get("title") or "").strip()
        content = str(ch.get("content") or "")
        scope_id = str(chapter_scope_map.get(ctitle) or "__single_book__")
        bucket = scope_actual_chapters.setdefault(scope_id, {})
        for m in CERT_PLACEHOLDER_RE.finditer(content):
            info = parse_cert_tag_match(m)
            for k in _cert_dedup_keys(info["slot_key"], info["keyword"]):
                ch_list = bucket.setdefault(k, [])
                if ctitle not in ch_list:
                    ch_list.append(ctitle)

    # 按作用域分别维护 seen 状态
    scope_seen: dict[str, set[tuple[str, str]]] = {}
    scope_owners: dict[str, dict[tuple[str, str], str]] = {}
    updated: list[dict[str, Any]] = []

    for ch in chapters:
        ctitle = str(ch.get("title") or "").strip()
        content = str(ch.get("content") or "")
        scope_id = str(chapter_scope_map.get(ctitle) or "__single_book__")
        seen_set = scope_seen.setdefault(scope_id, set())
        owner_map = scope_owners.setdefault(scope_id, {})

        # 仅当计划主挂载章在本次集合中实际输出了该证照时，才强制将更早出现的非主章转为交叉引用
        scope_plan = (cert_plan.get("scopes") or {}).get(scope_id) or {}
        slot_to_owner = scope_plan.get("slot_to_owner") or {}
        active_forbidden: dict[str, str] = {}
        actual_map = scope_actual_chapters.get(scope_id) or {}
        for sk, owner_info in slot_to_owner.items():
            if not isinstance(owner_info, dict):
                continue
            owner_ch = str(owner_info.get("chapter_title") or "").strip()
            owner_ref = str(owner_info.get("display_ref") or owner_ch).strip()
            if owner_ch and owner_ch != ctitle:
                owner_has_it = any(
                    owner_ch in (actual_map.get(k) or [])
                    for k in _cert_dedup_keys(sk)
                )
                if owner_has_it:
                    active_forbidden[sk] = owner_ref

        new_content, reps = deduplicate_cert_placeholders_in_text(
            content,
            seen_keys=seen_set,
            forbidden_slot_to_owner=active_forbidden,
            current_section_title=ctitle,
            seen_owner_map=owner_map,
        )
        item = dict(ch)
        item["content"] = new_content
        if reps:
            item["cert_dedup_replacements"] = reps
        updated.append(item)

    return updated


_STANDALONE_ILLUST_LINE_RE = re.compile(
    r"^\s*[\[【]\s*插图(?:位置)?(?:[：:][^\]】]{0,80})?\s*[\]】]\s*$"
)
_INLINE_ILLUST_TOKEN_RE = re.compile(
    r"[\[【]\s*插图(?:位置)?(?:[：:][^\]】]{0,80})?\s*[\]】]"
)
_FIG_CAPTION_AFTER_ILLUST_RE = re.compile(
    r"^\s*图\s*[\d一二三四五六七八九十]+(?:[\-—.．]\d+)*\s+\S"
)


def strip_disallowed_illustrations(text: str, chapter_type: str) -> str:
    """限制 `[插图位置：...]` 仅允许出现在 `tech`/`impl` 类小节，非技术/实施小节确定性剥离。"""
    if not text or chapter_type in ILLUSTRATION_ALLOWED_TYPES:
        return str(text or "")
    if "插图" not in text:
        return text

    out_lines: list[str] = []
    just_removed_illust = False
    for raw_ln in text.splitlines():
        if _STANDALONE_ILLUST_LINE_RE.match(raw_ln):
            just_removed_illust = True
            continue
        if just_removed_illust and _FIG_CAPTION_AFTER_ILLUST_RE.match(raw_ln):
            just_removed_illust = False
            continue
        if raw_ln.strip():
            just_removed_illust = False
        cleaned_ln = _INLINE_ILLUST_TOKEN_RE.sub("", raw_ln)
        out_lines.append(cleaned_ln)

    result = "\n".join(out_lines)
    result = re.sub(r"\n{3,}", "\n\n", result)
    return result.strip()


# ─────────────────────────────────────────────
# 项目目录清单、招标已知客观信息提取与企业占位符确定性归一化
# ─────────────────────────────────────────────

_EMPTY_FACT_SENTINELS: frozenset[str] = frozenset({
    "", "null", "none", "n/a", "na", "无", "暂无", "未提及", "未说明", "未明确",
    "不详", "未知", "待定", "待填写", "待填", "待补", "待补充", "-", "--", "—", "/", "无分包",
})
_BLANK_PLACEHOLDER_VALUE_RE = re.compile(
    r"(?:_{2,}|＿{2,}|【\s*(?:待补|待填|待填写|请填)|\[\s*(?:待补|待填|待填写|请填)|^\s*[Xx×?？]+\s*$)"
)
_INLINE_NEXT_LABEL_SPLIT_RE = re.compile(
    r"\s{2,}|\s+(?=(?:项目编号|招标编号|采购编号|标段|包号|采购人|招标人|招标代理|采购代理|预算|最高限价|交货期|工期|服务期|投标有效期|交货地点|实施地点|质保期)\s*[：:])"
)

_KNOWN_FACT_LABELS: tuple[tuple[str, str], ...] = (
    ("project_name", "项目名称"),
    ("project_code", "项目编号/招标编号"),
    ("procurement_unit", "采购人/招标人"),
    ("agency_name", "招标代理机构"),
    ("lot_no", "标段/包号"),
    ("budget_amount", "预算/最高限价"),
    ("delivery_period", "工期/交货期/服务期"),
    ("bid_validity", "投标有效期"),
    ("delivery_location", "交货/实施地点"),
    ("warranty_period", "质保期要求"),
    ("procurement_method", "采购方式"),
    ("bid_deadline", "投标截止时间"),
    ("opening_location", "开标地点"),
    ("deposit_amount", "投标保证金"),
)

_FACT_KEY_ALIASES: dict[str, tuple[str, ...]] = {
    "project_name": ("project_name", "项目名称", "采购项目名称", "招标项目名称"),
    "project_code": ("project_code", "项目编号", "招标编号", "采购编号", "招标文件编号", "文件编号", "bid_code"),
    "procurement_unit": ("procurement_unit", "采购人", "招标人", "采购单位", "采购人名称", "招标人名称", "unit_name", "采购单位名称", "buyer_name"),
    "agency_name": ("agency_name", "bidding_agency", "procurement_agency", "agency_unit", "招标代理机构", "采购代理机构", "代理机构", "招标代理", "采购代理", "代理机构名称"),
    "lot_no": ("lot_no", "标段", "标段号", "标段/包号", "包号", "分包号", "标包", "标段名称"),
    "budget_amount": ("budget_amount", "max_price", "budget_display", "预算金额", "采购预算", "最高限价", "最高投标限价", "招标控制价", "控制价", "预算/最高限价"),
    "delivery_period": ("delivery_period", "construction_period", "service_period", "performance_period", "工期", "交货期", "交货时间", "服务期", "服务期限", "供货期", "履约期限", "交付周期", "项目周期", "工期/交货期/服务期"),
    "bid_validity": ("bid_validity", "validity_period", "投标有效期", "响应有效期"),
    "delivery_location": ("delivery_location", "implementation_location", "project_location", "service_location", "location", "交货地点", "实施地点", "服务地点", "项目地点", "建设地点", "履约地点", "供货地点", "交货/实施地点"),
    "warranty_period": ("warranty_period", "质保期", "质量保证期", "免费质保期", "维保期", "免费维保期", "保修期", "质保期要求"),
    "procurement_method": ("procurement_method", "采购方式", "招标方式"),
    "bid_deadline": ("bid_deadline", "submission_deadline", "投标截止时间", "投标截止日期", "投标截止日", "开标时间"),
    "opening_location": ("opening_location", "开标地点", "递交地点"),
    "deposit_amount": ("deposit_amount", "bid_bond", "投标保证金", "保证金金额"),
}

_TENDER_FACT_PATTERNS: tuple[tuple[str, tuple[re.Pattern[str], ...]], ...] = (
    (
        "project_name",
        (
            re.compile(r"(?:^|[\n\r])\s*(?:采购|招标)?项目名称\s*[：:]\s*([^\n\r。；;]{2,90})"),
        ),
    ),
    (
        "project_code",
        (
            re.compile(r"(?:项目编号|招标编号|采购编号|招标文件编号)\s*[：:]\s*([A-Za-z0-9][A-Za-z0-9\-_/.()（）]{2,48})"),
            re.compile(r"(?:项目编号|招标编号|采购编号|招标文件编号)\s*[：:]\s*([^\s，。；;）)》】|]{3,48})"),
        ),
    ),
    (
        "procurement_unit",
        (
            re.compile(r"(?:^|[\n\r])\s*(?:采购人|招标人|采购单位)(?:名称)?\s*[：:]\s*([^\n\r，。；;|]{2,60})"),
        ),
    ),
    (
        "agency_name",
        (
            re.compile(r"(?:^|[\n\r])\s*(?:招标代理机构|采购代理机构|代理机构)(?:名称)?\s*[：:]\s*([^\n\r，。；;|]{2,60})"),
        ),
    ),
    (
        "lot_no",
        (
            re.compile(r"(?:^|[\n\r])\s*(?:标段(?:/包号|编号|号|名称)?|分包号|包号)\s*[：:]\s*([^\n\r，。；;|]{1,40})"),
        ),
    ),
    (
        "budget_amount",
        (
            re.compile(r"(?:最高(?:投标)?限价|招标控制价|采购预算|预算金额)\s*[：:为]\s*([^\n\r。；;|]{2,45})"),
        ),
    ),
    (
        "delivery_period",
        (
            re.compile(r"(?:^|[\n\r])\s*(?:工期|交货期|交货时间|服务期|服务期限|供货期|履约期限|交付周期|完工期)\s*[：:]\s*([^\n\r。；;|]{2,60})"),
            re.compile(r"(?:交货期|工期|服务期|供货期|履约期限)\s*[：:为]\s*([^\n\r，。；;|]{2,40})"),
            re.compile(r"(?:交货期|工期|服务期|供货期)\s*((?:合同签订后|自合同签订之日起|不超过)?\d+(?:\.\d+)?\s*(?:个?工作日|日历天|天|个月|月|年))"),
        ),
    ),
    (
        "bid_validity",
        (
            re.compile(r"投标有效期\s*[：:为]?\s*([^\n\r，。；;|]{2,50})"),
        ),
    ),
    (
        "delivery_location",
        (
            re.compile(r"(?:交货地点|实施地点|服务地点|项目地点|建设地点|履约地点|供货地点)\s*[：:]\s*([^\n\r，。；;|]{2,60})"),
        ),
    ),
    (
        "warranty_period",
        (
            re.compile(r"(?:免费)?(?:质保期|质量保证期|维保期|保修期)(?:要求)?\s*[：:为]\s*([^\n\r，。；;|]{2,50})"),
            re.compile(r"(?:免费)?(?:质保期|质量保证期|维保期|保修期)(?:要求)?\s*((?:不少于|不低于)?\d+(?:\.\d+)?\s*(?:年|个月|月|日历天|天)[^\n\r，。；;|]{0,16})"),
        ),
    ),
)


def _clean_fact_value(raw: Any, *, max_len: int = 120) -> str:
    """清洗客观项目元信息字段值，过滤 null/空白/下划线/待补占位。"""
    if raw is None or isinstance(raw, (bool, list, dict)):
        return ""
    s = str(raw).strip()
    if not s:
        return ""
    s = _INLINE_NEXT_LABEL_SPLIT_RE.split(s, maxsplit=1)[0].strip()
    s = s.strip("|｜ \t\r\n")
    # 剥离未成对的尾部括号（例如 "...建设项目（项目编号：..." 被切后残留的半括号）
    if s.endswith("）") and "（" not in s:
        s = s.rstrip("）").strip()
    if s.endswith(")") and "(" not in s:
        s = s.rstrip(")").strip()
    if "（项目编号" in s:
        s = s.split("（项目编号", 1)[0].strip()
    if "(项目编号" in s:
        s = s.split("(项目编号", 1)[0].strip()
    if not s or s.lower() in _EMPTY_FACT_SENTINELS or s in _EMPTY_FACT_SENTINELS:
        return ""
    if _BLANK_PLACEHOLDER_VALUE_RE.search(s):
        return ""
    return s[:max_len].strip()


def format_outline_directory_manifest(
    outline_tree: dict | list | None,
    *,
    current_chapter_title: str = "",
    max_chars: int = 3500,
) -> str:
    """将项目大纲树格式化为清晰的《本项目投标文件目录清单》，供索引表/偏离表/商务资信准确填入真实章节名。"""
    top_chapters = _extract_top_chapters_from_outline(outline_tree)
    if not top_chapters:
        return ""

    is_multi_volume, _ = resolve_volume_scopes(top_chapters)
    cur_clean = (current_chapter_title or "").strip()

    lines: list[str] = [
        f"{OUTLINE_MANIFEST_HEADER}（索引表、偏离表与证明材料交叉引用必须直接填入以下真实存在的章节或附件标题，严禁写「待填写」或模糊的「第X章」）"
    ]
    for c_idx, ch in enumerate(top_chapters):
        ch_title = str(ch.get("title") or f"第{c_idx + 1}章").strip()
        is_cur = bool(cur_clean and ch_title == cur_clean)
        cur_tag = "（当前分册）" if (is_cur and is_multi_volume) else ("（当前章节）" if is_cur else "")
        lines.append(f"{c_idx + 1}. {ch_title}{cur_tag}")

        def _append_manifest_children(children: list[Any], depth: int) -> None:
            valid = [c for c in (children or []) if isinstance(c, dict)]
            indent = "   " + "  " * (depth - 2)
            for idx_c, node in enumerate(valid):
                default_lbl = f"小节{idx_c + 1}" if depth == 2 else f"子项{idx_c + 1}"
                ntitle = str(node.get("title") or default_lbl).strip()
                nheading = format_section_heading(ntitle, idx_c, depth=depth)
                lines.append(f"{indent}- {nheading}")
                sub = node.get("children")
                if isinstance(sub, list) and sub and depth < 6:
                    _append_manifest_children(sub, depth + 1)

        _append_manifest_children(ch.get("children") or [], depth=2)

    # 按行安全截断，避免截断在标题中间
    kept: list[str] = []
    used = 0
    for ln in lines:
        add_len = len(ln) + (1 if kept else 0)
        if kept and used + add_len > max_chars:
            break
        kept.append(ln)
        used += add_len
    return "\n".join(kept).strip()


def extract_known_project_facts(
    *,
    project: Any = None,
    analysis_ctx: dict[str, Any] | None = None,
    analysis: Any = None,
    project_info_dict: dict[str, Any] | None = None,
    tender_text: str = "",
) -> dict[str, str]:
    """汇聚 Project、Analysis（project_info 及全部解读维度）与招标原文中的全部客观已知元信息。"""
    facts: dict[str, str] = {}

    def _set_if_empty(key: str, raw_val: Any, *, max_len: int = 120) -> None:
        if facts.get(key):
            return
        val = _clean_fact_value(raw_val, max_len=max_len)
        if val:
            facts[key] = val

    def _ingest_mapping(d: Any) -> None:
        if not isinstance(d, dict) or d.get("error"):
            return
        for canonical, aliases in _FACT_KEY_ALIASES.items():
            if facts.get(canonical):
                continue
            for alias in aliases:
                if alias in d:
                    _set_if_empty(canonical, d.get(alias))
                    if facts.get(canonical):
                        break

    # 1) 显式传入的 project_info_dict 优先
    if isinstance(project_info_dict, dict):
        _ingest_mapping(project_info_dict)

    # 2) Analysis 上下文（project_info + 全部解读维度 + _key_points）
    actx = analysis_ctx
    if actx is None and analysis is not None:
        from services.check.skills._passage_matcher import extract_analysis_context

        actx = extract_analysis_context(analysis)

    if isinstance(actx, dict):
        _ingest_mapping(actx.get("project_info"))
        _set_if_empty("budget_amount", actx.get("budget_display"))
        _set_if_empty("bid_deadline", actx.get("bid_deadline"))

        clean_dims = actx.get("clean_dims") if isinstance(actx.get("clean_dims"), dict) else {}
        for dim_name in ("project_info", "contract", "opening", "timeline", "buyer_info", "contacts"):
            dim_obj = clean_dims.get(dim_name)
            if isinstance(dim_obj, dict) and not dim_obj.get("error"):
                if dim_name == "buyer_info":
                    # buyer_info.address 仅作采购人地址，避免直接覆盖 delivery_location
                    _set_if_empty("procurement_unit", dim_obj.get("unit_name") or dim_obj.get("采购单位名称") or dim_obj.get("单位名称"))
                    _set_if_empty("agency_name", dim_obj.get("agency_name") or dim_obj.get("招标代理机构"))
                elif dim_name == "contacts":
                    _set_if_empty("agency_name", dim_obj.get("agency_name") or dim_obj.get("agency_unit") or dim_obj.get("代理机构") or dim_obj.get("招标代理机构") or dim_obj.get("采购代理机构"))
                else:
                    _ingest_mapping(dim_obj)

        deposit_dim = clean_dims.get("deposit")
        if isinstance(deposit_dim, dict) and not deposit_dim.get("error"):
            _set_if_empty("deposit_amount", deposit_dim.get("amount") or deposit_dim.get("金额"))

        tech_dim = clean_dims.get("technical")
        if isinstance(tech_dim, dict) and not tech_dim.get("error"):
            for k in ("delivery_period", "工期", "交货期", "服务期"):
                _set_if_empty("delivery_period", tech_dim.get(k))
            for k in ("warranty_period", "质保期", "维保期"):
                _set_if_empty("warranty_period", tech_dim.get(k))

        # 商业合同要点（_key_points.commercial_contract）
        for cc in actx.get("commercial_contract") or []:
            if not isinstance(cc, dict):
                continue
            topic = str(cc.get("topic") or "").strip()
            val = _clean_fact_value(cc.get("value") or cc.get("detail") or "")
            if not topic or not val:
                continue
            if any(w in topic for w in ("最高限价", "控制价", "限价", "预算")):
                _set_if_empty("budget_amount", val)
            elif any(w in topic for w in ("工期", "交货期", "交货时间", "服务期", "服务期限", "供货期", "实施周期", "履约期", "交付期", "完工")):
                _set_if_empty("delivery_period", val)
            elif "投标有效期" in topic or ("有效期" in topic and not any(ex in topic for ex in ("证书", "资质", "合同", "执照"))):
                _set_if_empty("bid_validity", val)
            elif any(w in topic for w in ("交货地点", "实施地点", "服务地点", "项目地点", "建设地点", "履约地点", "供货地点")):
                _set_if_empty("delivery_location", val)
            elif any(w in topic for w in ("质保", "维保", "保修", "质量保证")):
                _set_if_empty("warranty_period", val)
            elif any(w in topic for w in ("代理机构", "招标代理", "采购代理")):
                _set_if_empty("agency_name", val)
            elif "保证金" in topic:
                _set_if_empty("deposit_amount", val)

        # 递交与格式要点（_key_points.submission_format）
        for sf in actx.get("submission_format") or []:
            if not isinstance(sf, dict):
                continue
            topic = str(sf.get("topic") or "").strip()
            val = _clean_fact_value(sf.get("deadline_or_location") or sf.get("requirement") or "")
            if not topic or not val:
                continue
            if "投标有效期" in topic:
                _set_if_empty("bid_validity", val)
            elif any(w in topic for w in ("代理机构", "招标代理", "采购代理")):
                _set_if_empty("agency_name", val)
            elif any(w in topic for w in ("开标地点", "递交地点")):
                _set_if_empty("opening_location", val)
            elif any(w in topic for w in ("投标截止", "开标时间")):
                _set_if_empty("bid_deadline", val)

    # 3) Project ORM / dict 兜底（config 优先，project.name 兜底 project_name）
    if project is not None:
        cfg = project.get("config") if isinstance(project, dict) else getattr(project, "config", None)
        if isinstance(cfg, dict):
            if isinstance(cfg.get("project_info"), dict):
                _ingest_mapping(cfg["project_info"])
            if isinstance(cfg.get("cover"), dict):
                _ingest_mapping(cfg["cover"])
            if isinstance(cfg.get("bid_cover"), dict):
                _ingest_mapping(cfg["bid_cover"])
            _ingest_mapping(cfg)
        proj_name = project.get("name") if isinstance(project, dict) else getattr(project, "name", None)
        _set_if_empty("project_name", proj_name)

    # 4) 招标原文正则兜底（仅补足仍为空的字段）
    if tender_text:
        if "[[P:" in tender_text or "[[DOC:" in tender_text:
            from core.doc_engine.parsers.pdf_parser import strip_page_anchors

            clean_tender = strip_page_anchors(tender_text)
        else:
            clean_tender = tender_text
        # 优先扫描前 18000 字（涵盖招标公告、投标人须知前附表与项目概况）
        head_text = clean_tender[:18000]
        for field_key, patterns in _TENDER_FACT_PATTERNS:
            if facts.get(field_key):
                continue
            for pat in patterns:
                for m in pat.finditer(head_text):
                    cand = _clean_fact_value(m.group(1))
                    if cand:
                        facts[field_key] = cand
                        break
                if facts.get(field_key):
                    break

    return facts


def format_known_project_facts(
    facts: dict[str, Any] | str | None,
    *,
    include_header: bool = True,
) -> str:
    """将招标已知客观元信息格式化为标准提示块《本项目招标已知客观信息（可直接引用填入正文与表单）》。"""
    if not facts:
        return ""
    if isinstance(facts, str):
        cleaned = facts.strip()
        if not cleaned:
            return ""
        if include_header and PROJECT_FACTS_HEADER not in cleaned:
            return f"{PROJECT_FACTS_HEADER}\n{cleaned}"
        return cleaned
    if not isinstance(facts, dict):
        return ""

    normalized = extract_known_project_facts(project_info_dict=facts)
    if not normalized:
        return ""

    lines: list[str] = [PROJECT_FACTS_HEADER] if include_header else []
    for key, label in _KNOWN_FACT_LABELS:
        val = normalized.get(key)
        if val:
            lines.append(f"- {label}：{val}")
    if include_header and len(lines) <= 1:
        return ""
    return "\n".join(lines)


# ─────────────────────────────────────────────
# 确定性中文企业占位词归一化清洗（防模型偷懒写中文“待填写”）
# ─────────────────────────────────────────────

_PAGE_PLACEHOLDER_VARIANT_RE = re.compile(
    r"[【\[]\s*(?:待填写|待填|待补充|待补|请填写|请填入|填写|填入)\s*[：:]\s*(?:对应|所在)?页码\s*[】\]]"
)
_BRACKET_PREFIX_PLACEHOLDER_RE = re.compile(
    r"([【\[])\s*(?:待填写|待填|待补充|待补|请填写|请填入|请补充|此处填写|填写|填入)\s*[：: ]?\s*([^【】\[\]\n]{2,28}?)\s*([】\]])"
)
_BRACKET_SUFFIX_PLACEHOLDER_RE = re.compile(
    r"([【\[])\s*([^【】\[\]\n：:]{2,24}?)\s*[：: ]?\s*(?:待填写|待填|待补充|待补)\s*([】\]])"
)
_GENERIC_EMPTY_PH_TOKEN = r"(?:[【\[]\s*(?:待填写|待填|待补充|待补|请填写)\s*[】\]]|待填写|待补充|待补)"
_INLINE_KV_PLACEHOLDER_RE = re.compile(
    rf"(^|[\s，,；;])([^\n|｜：:【】\[\]{{}}]{{2,24}}?)\s*([：:])\s*{_GENERIC_EMPTY_PH_TOKEN}(?=$|[\s，,。；;）)])",
    re.MULTILINE,
)
_GENERIC_EMPTY_CELL_RE = re.compile(rf"^\s*{_GENERIC_EMPTY_PH_TOKEN}\s*$")
_TRAILING_STAMP_NOTE_RE = re.compile(r"[（(](?:盖章|公章|加盖公章|单位盖章|加盖单位公章)[）)]$")
_LEADING_FIELD_NOISE_RE = re.compile(
    r"^(?:请填写|请填入|请补充|填写|填入|补充|输入|我方|我公司|本公司|本单位|具体的|具体|真实|实际)+"
)

_OTHER_PARTY_OR_ROLE_EXCLUSIONS: tuple[str, ...] = (
    "采购人", "招标人", "甲方", "业主", "发包人", "代理机构", "招标代理", "采购代理",
    "监理", "评标", "评审", "收款", "保证金", "第三方", "发证", "制造商", "原厂",
    "分包", "联合体", "客户", "使用单位", "接收单位", "受托单位",
    "项目经理", "技术负责人", "项目负责人", "实施负责人", "运维负责人", "售后负责人",
    "售后联系人", "质量负责人", "安全负责人", "团队", "工程师", "专家", "股东", "出资人",
)
_NON_COMPANY_SCALAR_EXCLUSIONS: tuple[str, ...] = (
    "扫描件", "复印件", "原件", "照片", "图片", "附件", "证明", "证书", "报告",
    "签字", "签名", "签章", "手签", "盖章", "公章", "印章",
    "金额", "价格", "报价", "单价", "合价", "总价", "税率", "折扣", "页码", "章节",
    "有效期", "系统账号", "登录账号", "测试账号", "管理员账号", "业绩", "合同",
    "工期", "交货期", "服务期", "质保期", "投标日期", "开标",
    "项目名称", "项目编号", "招标编号", "标段", "包号", "实施地点", "交货地点", "或",
)

_CN_EXACT_PLACEHOLDER_MAP: dict[str, str] = {
    # 授权代表姓名（高于法定代表人，兼容“法定代表人授权代表”）
    "授权代表": "{{authorized_rep.name}}",
    "授权代表姓名": "{{authorized_rep.name}}",
    "委托代理人": "{{authorized_rep.name}}",
    "委托代理人姓名": "{{authorized_rep.name}}",
    "被授权人": "{{authorized_rep.name}}",
    "被授权人姓名": "{{authorized_rep.name}}",
    "授权委托人": "{{authorized_rep.name}}",
    "授权委托人姓名": "{{authorized_rep.name}}",
    "授权代理人": "{{authorized_rep.name}}",
    "授权代理人姓名": "{{authorized_rep.name}}",
    "投标人授权代表": "{{authorized_rep.name}}",
    "法定代表人授权代表": "{{authorized_rep.name}}",
    "法定代表人授权代理人": "{{authorized_rep.name}}",
    "投标代表": "{{authorized_rep.name}}",
    "投标代表姓名": "{{authorized_rep.name}}",
    # 法定代表人姓名
    "法定代表人": "{{legal_rep.name}}",
    "法定代表人姓名": "{{legal_rep.name}}",
    "法人代表": "{{legal_rep.name}}",
    "法人代表姓名": "{{legal_rep.name}}",
    "法人姓名": "{{legal_rep.name}}",
    "企业法定代表人": "{{legal_rep.name}}",
    "公司法定代表人": "{{legal_rep.name}}",
    "投标人法定代表人": "{{legal_rep.name}}",
    "单位法定代表人": "{{legal_rep.name}}",
    # 银行账号
    "银行账号": "{{company.bank_account}}",
    "基本户银行账号": "{{company.bank_account}}",
    "基本户账号": "{{company.bank_account}}",
    "基本存款账户账号": "{{company.bank_account}}",
    "基本存款账户银行账号": "{{company.bank_account}}",
    "开户账号": "{{company.bank_account}}",
    "开户银行账号": "{{company.bank_account}}",
    "开户行账号": "{{company.bank_account}}",
    "企业银行账号": "{{company.bank_account}}",
    "公司银行账号": "{{company.bank_account}}",
    "单位银行账号": "{{company.bank_account}}",
    "投标人银行账号": "{{company.bank_account}}",
    "对公账号": "{{company.bank_account}}",
    "对公银行账号": "{{company.bank_account}}",
    "银行账户": "{{company.bank_account}}",
    "银行账户号": "{{company.bank_account}}",
    "银行账户号码": "{{company.bank_account}}",
    "账号": "{{company.bank_account}}",
    # 开户银行
    "开户银行": "{{company.bank_name}}",
    "开户行": "{{company.bank_name}}",
    "开户银行名称": "{{company.bank_name}}",
    "开户行名称": "{{company.bank_name}}",
    "基本户开户银行": "{{company.bank_name}}",
    "基本户开户行": "{{company.bank_name}}",
    "基本存款账户开户行": "{{company.bank_name}}",
    "基本存款账户开户银行": "{{company.bank_name}}",
    "企业开户银行": "{{company.bank_name}}",
    "公司开户银行": "{{company.bank_name}}",
    "单位开户银行": "{{company.bank_name}}",
    "投标人开户银行": "{{company.bank_name}}",
    "投标人开户行": "{{company.bank_name}}",
    "银行名称": "{{company.bank_name}}",
    # 信用代码
    "统一社会信用代码": "{{company.credit_code}}",
    "社会信用代码": "{{company.credit_code}}",
    "统一信用代码": "{{company.credit_code}}",
    "企业信用代码": "{{company.credit_code}}",
    "信用代码": "{{company.credit_code}}",
    "营业执照号": "{{company.credit_code}}",
    "营业执照注册号": "{{company.credit_code}}",
    "纳税人识别号": "{{company.credit_code}}",
    # 注册资本/成立日期/企业类型/经营范围
    "注册资本": "{{company.registered_capital}}",
    "注册资金": "{{company.registered_capital}}",
    "企业注册资本": "{{company.registered_capital}}",
    "公司注册资本": "{{company.registered_capital}}",
    "企业注册资金": "{{company.registered_capital}}",
    "公司注册资金": "{{company.registered_capital}}",
    "成立日期": "{{company.established_date}}",
    "成立时间": "{{company.established_date}}",
    "企业成立日期": "{{company.established_date}}",
    "公司成立日期": "{{company.established_date}}",
    "注册成立日期": "{{company.established_date}}",
    "注册日期": "{{company.established_date}}",
    "企业类型": "{{company.company_type}}",
    "公司类型": "{{company.company_type}}",
    "单位类型": "{{company.company_type}}",
    "企业性质": "{{company.company_type}}",
    "单位性质": "{{company.company_type}}",
    "经济性质": "{{company.company_type}}",
    "经营范围": "{{company.business_scope}}",
    "企业经营范围": "{{company.business_scope}}",
    "公司经营范围": "{{company.business_scope}}",
    "营业范围": "{{company.business_scope}}",
    # 地址/电话/邮箱/官网/邮编
    "注册地址": "{{company.address}}",
    "企业注册地址": "{{company.address}}",
    "公司注册地址": "{{company.address}}",
    "企业地址": "{{company.address}}",
    "公司地址": "{{company.address}}",
    "单位地址": "{{company.address}}",
    "投标人地址": "{{company.address}}",
    "供应商地址": "{{company.address}}",
    "营业地址": "{{company.address}}",
    "办公地址": "{{company.address}}",
    "联系地址": "{{company.address}}",
    "通讯地址": "{{company.address}}",
    "详细地址": "{{company.address}}",
    "地址": "{{company.address}}",
    "联系电话": "{{company.phone}}",
    "企业联系电话": "{{company.phone}}",
    "公司联系电话": "{{company.phone}}",
    "单位联系电话": "{{company.phone}}",
    "投标人联系电话": "{{company.phone}}",
    "供应商联系电话": "{{company.phone}}",
    "企业电话": "{{company.phone}}",
    "公司电话": "{{company.phone}}",
    "单位电话": "{{company.phone}}",
    "投标人电话": "{{company.phone}}",
    "电话": "{{company.phone}}",
    "电话号码": "{{company.phone}}",
    "固定电话": "{{company.phone}}",
    "办公电话": "{{company.phone}}",
    "联系方式": "{{company.phone}}",
    "手机号码": "{{company.phone}}",
    "手机": "{{company.phone}}",
    "电子邮箱": "{{company.email}}",
    "企业电子邮箱": "{{company.email}}",
    "公司电子邮箱": "{{company.email}}",
    "单位电子邮箱": "{{company.email}}",
    "投标人电子邮箱": "{{company.email}}",
    "企业邮箱": "{{company.email}}",
    "公司邮箱": "{{company.email}}",
    "单位邮箱": "{{company.email}}",
    "投标人邮箱": "{{company.email}}",
    "联系邮箱": "{{company.email}}",
    "邮箱": "{{company.email}}",
    "邮箱地址": "{{company.email}}",
    "email": "{{company.email}}",
    "e-mail": "{{company.email}}",
    "企业官网": "{{company.website}}",
    "公司官网": "{{company.website}}",
    "企业网址": "{{company.website}}",
    "公司网址": "{{company.website}}",
    "官方网站": "{{company.website}}",
    "官网": "{{company.website}}",
    "网址": "{{company.website}}",
    "网站": "{{company.website}}",
    "邮政编码": "{{company.postal_code}}",
    "邮编": "{{company.postal_code}}",
    "企业邮编": "{{company.postal_code}}",
    "单位邮编": "{{company.postal_code}}",
    "公司邮编": "{{company.postal_code}}",
    # 企业简称与全称
    "企业简称": "{{company.short_name}}",
    "公司简称": "{{company.short_name}}",
    "单位简称": "{{company.short_name}}",
    "投标人简称": "{{company.short_name}}",
    "供应商简称": "{{company.short_name}}",
    "投标人名称": "{{company.name}}",
    "投标人全称": "{{company.name}}",
    "投标单位名称": "{{company.name}}",
    "投标单位全称": "{{company.name}}",
    "投标单位": "{{company.name}}",
    "投标人": "{{company.name}}",
    "供应商名称": "{{company.name}}",
    "供应商全称": "{{company.name}}",
    "企业名称": "{{company.name}}",
    "企业全称": "{{company.name}}",
    "公司名称": "{{company.name}}",
    "公司全称": "{{company.name}}",
    "单位名称": "{{company.name}}",
    "单位全称": "{{company.name}}",
    "响应人名称": "{{company.name}}",
    "响应人全称": "{{company.name}}",
    "申请人名称": "{{company.name}}",
    "竞标人名称": "{{company.name}}",
    "报价人名称": "{{company.name}}",
    "承诺人名称": "{{company.name}}",
    "承诺人": "{{company.name}}",
    "声明人名称": "{{company.name}}",
    "声明人": "{{company.name}}",
    "投标企业名称": "{{company.name}}",
    "投标公司名称": "{{company.name}}",
}
_OVERLY_GENERIC_KV_LABELS: frozenset[str] = frozenset({"地址", "电话", "手机", "账号", "联系方式"})


def _map_cn_field_to_placeholder(field_label: str, *, strict_generic: bool = False) -> str | None:
    """将中文企业/身份字段名安全映射到标准 {{company.*}} / {{legal_rep.*}} / {{authorized_rep.*}} 占位符。"""
    raw = (field_label or "").strip().strip("：:、，,。.;；-_【】[]《》\"' ")
    if not raw or len(raw) > 28:
        return None
    # 兼容 `投标人名称（盖章）` 这类标注公章的字段名，但保留单独 `盖章`/`公章` 被排除
    probe = _TRAILING_STAMP_NOTE_RE.sub("", raw).strip().strip("()（） ")
    if not probe:
        return None
    if any(ex in probe for ex in _OTHER_PARTY_OR_ROLE_EXCLUSIONS):
        return None
    if any(ex in probe for ex in _NON_COMPANY_SCALAR_EXCLUSIONS):
        return None

    cleaned = _LEADING_FIELD_NOISE_RE.sub("", probe).strip()
    norm = re.sub(r"[\s_\-()（）]+", "", cleaned or probe).lower()
    if not norm:
        return None
    if strict_generic and norm in _OVERLY_GENERIC_KV_LABELS:
        return None

    # 1) 人员身份证号/证件号（最高优先）
    if any(k in norm for k in ("法定代表人身份证", "法人代表身份证", "法人身份证", "法定代表人证件号", "法人证件号")):
        return "{{legal_rep.id_no}}"
    if any(k in norm for k in ("授权代表身份证", "委托代理人身份证", "被授权人身份证", "授权委托人身份证", "代理人身份证", "授权代表证件号", "委托代理人证件号", "被授权人证件号")):
        return "{{authorized_rep.id_no}}"

    # 2) 人员职务与电话
    if any(k in norm for k in ("法定代表人职务", "法定代表人职位", "法人代表职务", "法人职务", "法人职位")):
        return "{{legal_rep.title}}"
    if any(k in norm for k in ("法定代表人电话", "法定代表人联系电话", "法定代表人手机", "法定代表人联系方式", "法人代表电话", "法人电话", "法人联系电话", "法人手机", "法人联系方式")):
        return "{{legal_rep.phone}}"
    if any(k in norm for k in ("授权代表职务", "授权代表职位", "委托代理人职务", "委托代理人职位", "被授权人职务", "被授权人职位", "代理人职务")):
        return "{{authorized_rep.title}}"
    if any(k in norm for k in ("授权代表电话", "授权代表联系电话", "授权代表手机", "授权代表联系方式", "委托代理人电话", "委托代理人联系电话", "委托代理人手机", "委托代理人联系方式", "被授权人电话", "被授权人联系电话", "被授权人手机", "代理人电话", "代理人联系电话")):
        return "{{authorized_rep.phone}}"

    # 3) 精确字典映射
    return _CN_EXACT_PLACEHOLDER_MAP.get(norm)


def normalize_generated_placeholders(text: str, *, is_dark_bid: bool = False) -> str:
    """确定性后处理：规范化页码占位锚点，并在明标模式下将中文企业占位词归一化为标准 {{company.*}} / {{legal_rep.*}} / {{authorized_rep.*}}。

    - 暗标模式（is_dark_bid=True）：仅规范化页码锚点，绝不注入任何企业或人员占位符；
    - 明标模式（is_dark_bid=False）：将如 `【待填写：统一社会信用代码】`、`【待补：企业全称】`、`开户银行：待填写` 等
      确定性归一化为 `{{company.credit_code}}`、`{{company.name}}`、`{{company.bank_name}}`，
      严禁误改采购人/招标人/代理机构/保证金收款账户/项目经理等非投标人主体字段，也不触碰报价金额等商业待补项。
    """
    if not text:
        return ""

    # 0) 页码占位统一为导出器标准锚点（暗标/明标均安全）
    result = _PAGE_PLACEHOLDER_VARIANT_RE.sub("【待补：页码】", str(text))
    if is_dark_bid:
        return result

    # 1) 显式括号占位词：【待填写：统一社会信用代码】 / [待补：开户银行] / 【法人身份证号：待补】
    _bidder_explicit_cues = ("投标人", "投标单位", "供应商", "我方", "企业", "公司", "法定代表人", "授权代表", "法人")

    def _preceded_by_other_party(source_text: str, pos: int, label_text: str) -> bool:
        if any(cue in label_text for cue in _bidder_explicit_cues):
            return False
        clause_prefix = re.split(r"[\n，,。；;|｜]", source_text[:pos])[-1]
        return any(ex in clause_prefix for ex in _OTHER_PARTY_OR_ROLE_EXCLUSIONS)

    def _repl_bracket_prefix(m: re.Match[str]) -> str:
        # 配对校验避免跨括号误伤
        if (m.group(1) == "【" and m.group(3) != "】") or (m.group(1) == "[" and m.group(3) != "]"):
            return m.group(0)
        if _preceded_by_other_party(m.string, m.start(), m.group(2)):
            return m.group(0)
        ph = _map_cn_field_to_placeholder(m.group(2), strict_generic=False)
        return ph if ph is not None else m.group(0)

    def _repl_bracket_suffix(m: re.Match[str]) -> str:
        if (m.group(1) == "【" and m.group(3) != "】") or (m.group(1) == "[" and m.group(3) != "]"):
            return m.group(0)
        if _preceded_by_other_party(m.string, m.start(), m.group(2)):
            return m.group(0)
        ph = _map_cn_field_to_placeholder(m.group(2), strict_generic=False)
        return ph if ph is not None else m.group(0)

    if any(tok in result for tok in ("待填", "待补", "请填", "填写", "填入")):
        result = _BRACKET_PREFIX_PLACEHOLDER_RE.sub(_repl_bracket_prefix, result)
        result = _BRACKET_SUFFIX_PLACEHOLDER_RE.sub(_repl_bracket_suffix, result)

    # 2) 行内键值与 Markdown 表格水平键值清洗（按行检查，防止把采购人/代理机构/项目经理行误替为投标人信息）
    if any(tok in result for tok in ("待填", "待补", "请填")):
        out_lines: list[str] = []
        for raw_ln in result.splitlines():
            ln = raw_ln
            if not any(tok in ln for tok in ("待填", "待补", "请填")):
                out_lines.append(ln)
                continue

            has_other_party_ctx = any(ex in ln for ex in _OTHER_PARTY_OR_ROLE_EXCLUSIONS)
            st = ln.strip()
            if st.startswith("|") and st.endswith("|") and st.count("|") >= 3:
                parts = st.split("|")
                inner = parts[1:-1]
                changed = False
                for idx in range(len(inner) - 1):
                    if _GENERIC_EMPTY_CELL_RE.match(inner[idx + 1]):
                        label_cell = inner[idx].strip()
                        if has_other_party_ctx and not any(
                            bid_cue in label_cell for bid_cue in ("投标人", "投标单位", "供应商", "我方", "企业", "公司", "法定代表人", "授权代表")
                        ):
                            continue
                        ph = _map_cn_field_to_placeholder(label_cell, strict_generic=True)
                        if ph is not None:
                            inner[idx + 1] = f" {ph} "
                            changed = True
                if changed:
                    lead_ws = ln[: len(ln) - len(ln.lstrip())]
                    ln = lead_ws + "|" + "|".join(inner) + "|"
            else:
                def _repl_kv(m: re.Match[str]) -> str:
                    lbl = m.group(2).strip()
                    if has_other_party_ctx and not any(
                        bid_cue in lbl for bid_cue in ("投标人", "投标单位", "供应商", "我方", "企业", "公司", "法定代表人", "授权代表")
                    ):
                        return m.group(0)
                    ph = _map_cn_field_to_placeholder(lbl, strict_generic=True)
                    if ph is None:
                        return m.group(0)
                    return f"{m.group(1)}{m.group(2)}{m.group(3)}{ph}"

                ln = _INLINE_KV_PLACEHOLDER_RE.sub(_repl_kv, ln)

            out_lines.append(ln)
        result = "\n".join(out_lines)

    return result


def lint_bid_text(content: str) -> dict[str, Any]:
    """对生成的标书正文做确定性质量体检：禁用空话命中、量化/国标密度、【待补】与企业/证照占位符统计。"""
    from services.company_vault import (
        extract_cert_placeholders,
        extract_company_placeholders,
    )

    text = str(content or "")
    if not text.strip():
        return {
            "banned_hits": [],
            "banned_count": 0,
            "number_matches": 0,
            "number_density": 0.0,
            "placeholders": [],
            "placeholder_count": 0,
            "company_placeholders": [],
            "cert_placeholders": [],
            "has_table": False,
            "warnings": [],
        }

    banned_hits: list[dict[str, Any]] = []
    total_banned = 0
    for phrase in BANNED_PHRASES:
        cnt = text.count(phrase)
        if cnt > 0:
            banned_hits.append({"phrase": phrase, "count": cnt})
            total_banned += cnt

    num_matches = _NUMBER_OR_STANDARD_RE.findall(text)
    placeholders = _PLACEHOLDER_RE.findall(text)
    company_placeholders = extract_company_placeholders(text)
    cert_placeholders = extract_cert_placeholders(text)

    # 统计二级小节数（至少按 1 计）并计算每千字量化/国标密度
    lines = text.splitlines()
    sub_cnt = sum(1 for ln in lines if _SUBSECTION_HEADING_RE.match(ln.strip()))
    char_len = max(1, len(re.sub(r"\s+", "", text)))
    density_per_1k = round(len(num_matches) * 1000.0 / char_len, 2)
    has_table = any(ln.strip().count("|") >= 2 for ln in lines)

    warnings: list[str] = []
    if total_banned > 0:
        phrases_str = "、".join(h["phrase"] for h in banned_hits[:5])
        warnings.append(f"检测到 {total_banned} 处空洞套话（{phrases_str}），建议替换为量化指标或可验证方案")
    if char_len >= 400 and len(num_matches) == 0:
        warnings.append("正文缺少具体量化数字、时限指标或国家/行业标准号（如 GB/T、ISO）")
    if placeholders:
        warnings.append(f"正文中包含 {len(placeholders)} 处【待补】占位项，请在导出提交前据实补全")

    return {
        "banned_hits": banned_hits,
        "banned_count": total_banned,
        "number_matches": len(num_matches),
        "number_density": density_per_1k,
        "subsection_count": sub_cnt,
        "placeholders": placeholders,
        "placeholder_count": len(placeholders),
        "company_placeholders": company_placeholders,
        "cert_placeholders": cert_placeholders,
        "has_table": has_table,
        "warnings": warnings,
    }


_SELFCHECK_JSON_HINT_RE = re.compile(
    r'"(?:covered_score_items|missing_score_items|star_responses|placeholders)"'
)


def _scan_balanced_json_end(s: str, start: int) -> int | None:
    """扫描从 start ('{') 开始的花括号平衡闭合位置；若被 max_tokens 截断未闭合则返回 None。"""
    depth = 0
    in_str = False
    escape = False
    for idx in range(start, len(s)):
        ch = s[idx]
        if in_str:
            if escape:
                escape = False
            elif ch == "\\":
                escape = True
            elif ch == '"':
                in_str = False
            continue
        if ch == '"':
            in_str = True
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return idx + 1
    return None


def extract_selfcheck_block(raw_content: str) -> tuple[str, dict[str, Any] | None]:
    """从正文安全剥离 `<<<SELFCHECK>>>{...}`（兼容 `<<SELFCHECK>>` 及超长截断 JSON 块）。

    防护规则：
    - 合法 JSON 块（含 ```json 包裹）直接解析剥离；若 JSON 闭合后仍跟有实质正文（>= 30 字），保留后续正文；
    - 尾部因 max_tokens 截断或引号未转义导致 JSON 解析失败时，只要以 `{` 开头、命中自检字段键名、
      或尾部较短（<= 400 字）且前面已有实质正文（>= 20 字），均安全剥离，不再受 400 字长度硬门槛限制；
    - 若正文中残留多处 `<<<SELFCHECK>>>` 标记，循环清理干净；
    - 若标记误出现在文首且后面跟的是正常中文正文，绝不清空正文。
    """
    text = str(raw_content or "")
    matches = list(SELFCHECK_MARKER_RE.finditer(text))
    if not matches:
        return text, None

    m = matches[-1]
    clean_body = text[: m.start()].rstrip()
    raw_tail = text[m.end() :].strip()
    # 兼容模型把 JSON 裹在 ```json ... ``` 中的情况
    tail = re.sub(r"^```(?:json)?\s*", "", raw_tail, flags=re.IGNORECASE)
    tail_no_close_fence = re.sub(r"\s*```$", "", tail).strip()

    parsed: dict[str, Any] | None = None
    trailing_prose = ""
    if tail_no_close_fence:
        try:
            obj = json.loads(tail_no_close_fence)
            if isinstance(obj, dict):
                parsed = obj
        except Exception:
            try:
                decoder = json.JSONDecoder()
                brace_pos = tail.find("{")
                if brace_pos >= 0:
                    obj, end_pos = decoder.raw_decode(tail, brace_pos)
                    if isinstance(obj, dict):
                        parsed = obj
                        after = re.sub(r"^\s*```", "", tail[end_pos:]).strip()
                        trailing_prose = after
            except Exception:
                parsed = None

    if parsed is not None:
        result_body = (
            "\n\n".join(p for p in (clean_body, trailing_prose) if p).strip()
            if len(trailing_prose) >= 30
            else clean_body
        )
        if SELFCHECK_MARKER_RE.search(result_body):
            result_body, _ = extract_selfcheck_block(result_body)
        return result_body, parsed

    looks_like_selfcheck_json = bool(
        tail.lstrip().startswith("{") or _SELFCHECK_JSON_HINT_RE.search(tail)
    )
    if looks_like_selfcheck_json and (len(clean_body) >= 20 or _SELFCHECK_JSON_HINT_RE.search(tail)):
        brace_pos = tail.find("{")
        if brace_pos >= 0:
            end_pos = _scan_balanced_json_end(tail, brace_pos)
            if end_pos is not None:
                after = re.sub(r"^\s*```", "", tail[end_pos:]).strip()
                if len(after) >= 30:
                    trailing_prose = after
        result_body = (
            "\n\n".join(p for p in (clean_body, trailing_prose) if p).strip()
            if len(trailing_prose) >= 30
            else clean_body
        )
        if SELFCHECK_MARKER_RE.search(result_body):
            result_body, _ = extract_selfcheck_block(result_body)
        return result_body, None

    # 尾部无法解析成 JSON 且不含 JSON 特征：仅当标记确实处于末尾短残片且前面已有正文时剥离
    if len(clean_body) >= 20 and len(raw_tail) <= 400:
        if SELFCHECK_MARKER_RE.search(clean_body):
            clean_body, _ = extract_selfcheck_block(clean_body)
        return clean_body, None

    # 误现开头且无合法 JSON：绝不吞正文，返回原文
    return text, None


def strip_leaked_selfcheck(raw_content: str) -> str:
    """剥离历史落库或流式残片中可能泄漏的 `<<<SELFCHECK>>>` 自检块，仅返回干净正文。"""
    if not raw_content or "SELFCHECK" not in raw_content.upper():
        return str(raw_content or "")
    cleaned, _ = extract_selfcheck_block(raw_content)
    return cleaned


def verify_chapter_selfcheck(
    content: str,
    *,
    score_items: list[dict] | None = None,
    star_items: list[dict] | None = None,
    model_selfcheck: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """服务端复核章节正文的评分项覆盖与 ★/▲ 条款响应（不盲信模型自报）。"""
    from services.check.skills._passage_matcher import extract_query_keywords

    text = str(content or "")
    text_low = text.lower()
    placeholders = _PLACEHOLDER_RE.findall(text)

    verified_covered: list[dict[str, Any]] = []
    verified_missing: list[str] = []
    for sp in score_items or []:
        if not isinstance(sp, dict):
            continue
        sp_id = str(sp.get("id") or sp.get("sp_id") or "").strip()
        item_name = str(sp.get("item") or sp.get("name") or "").strip()
        if not sp_id and not item_name:
            continue
        kws = extract_query_keywords(
            [item_name, str(sp.get("full_score_criteria") or "")[:100]],
            max_keywords=8,
        )
        hit_cnt = sum(1 for kw in kws if kw.lower() in text_low)
        name_hit = bool(item_name and item_name.lower() in text_low)
        id_hit = bool(sp_id and sp_id.lower() in text_low)
        if name_hit or id_hit or hit_cnt >= max(1, min(2, len(kws))):
            verified_covered.append({"id": sp_id or item_name, "item": item_name, "verified": True})
        else:
            verified_missing.append(sp_id or item_name)

    verified_stars: list[dict[str, Any]] = []
    for mt in star_items or []:
        if not isinstance(mt, dict):
            continue
        req_id = str(mt.get("id") or mt.get("req_id") or "").strip()
        req = str(mt.get("requirement") or "").strip()
        clause = str(mt.get("clause_no") or "").strip()
        kws = extract_query_keywords([mt.get("module", ""), req[:120]], max_keywords=8)
        hit_cnt = sum(1 for kw in kws if kw.lower() in text_low)
        responded = (
            (bool(req_id) and req_id.lower() in text_low)
            or (bool(clause) and len(clause) >= 3 and clause.lower() in text_low)
            or hit_cnt >= max(1, min(2, len(kws)))
        )
        verified_stars.append({
            "id": req_id or clause or req[:20],
            "marker": str(mt.get("marker") or ""),
            "responded": responded,
        })

    result: dict[str, Any] = {
        "covered_score_items": verified_covered,
        "missing_items": verified_missing,
        "star_responses": verified_stars,
        "placeholders": placeholders,
        "server_verified": True,
    }
    if isinstance(model_selfcheck, dict):
        result["model_reported"] = model_selfcheck
    return result


def build_deviation_table_markdown(
    star_items: list[dict[str, Any]],
    *,
    include_all_scopes: bool = False,
) -> str:
    """根据全量 ★/▲ 条款列表确定性生成点对点偏离表草稿（无 12 条上限，避免替投标人盲目做实质性承诺）。"""
    if not star_items:
        return ""
    filtered = [
        mt for mt in star_items
        if isinstance(mt, dict)
        and (include_all_scopes or str(mt.get("scope") or "technical").lower() in ("", "technical"))
    ]
    rows_to_render = filtered if filtered else [mt for mt in star_items if isinstance(mt, dict)]
    if not rows_to_render:
        return ""

    lines = [
        "表1-1 实质性与重要条款点对点偏离响应表",
        "",
        "| 序号 | 条款号 | 招标要求 | 投标响应 | 偏离情况 | 偏离说明及佐证 | 对应页码 |",
        "| --- | --- | --- | --- | --- | --- | --- |",
    ]
    for idx, mt in enumerate(rows_to_render, start=1):
        clause = str(mt.get("clause_no") or mt.get("id") or f"条款{idx}").replace("|", "｜").strip()
        marker = str(mt.get("marker") or "").strip()
        req = str(mt.get("requirement") or "").replace("|", "｜").replace("\n", " ").strip()
        if marker and marker not in req:
            req = f"{marker}{req}"
        ev = str(mt.get("evidence_required") or "").replace("|", "｜").strip()
        resp_text = "【待补：填写我方实测指标或响应说明】"
        ev_note = f"需附佐证：【待补：{ev}】" if ev else "【待补：偏离说明及佐证材料】"
        lines.append(
            f"| {idx} | {clause} | {req} | {resp_text} | 【待确认：无偏离/正偏离】 | {ev_note} | 【待补：页码】 |"
        )
    return "\n".join(lines)


def _format_score_and_star_brief(
    score_items: list[dict] | None,
    star_items: list[dict] | None,
) -> str:
    parts: list[str] = []
    if score_items:
        lines = []
        for sp in score_items:
            if not isinstance(sp, dict):
                continue
            sp_id = str(sp.get("id") or sp.get("sp_id") or "").strip()
            item = str(sp.get("item") or sp.get("name") or "").strip()
            sc = sp.get("score", 0)
            crit = str(sp.get("full_score_criteria") or sp.get("criteria") or "").strip()
            if item:
                tag = f"[{sp_id}] " if sp_id else ""
                lines.append(f"- {tag}{item}（{sc}分）" + (f"：{crit[:120]}" if crit else ""))
        if lines:
            parts.append("【本章关联评分点（必须逐项回应）】\n" + "\n".join(lines))
    if star_items:
        lines = []
        for mt in star_items:
            if not isinstance(mt, dict):
                continue
            req_id = str(mt.get("id") or mt.get("req_id") or "").strip()
            mk = str(mt.get("marker") or "").strip()
            clause = str(mt.get("clause_no") or "").strip()
            req = str(mt.get("requirement") or "").strip()
            ev = str(mt.get("evidence_required") or "").strip()
            if req:
                tag = f"[{req_id}] " if req_id else ""
                lines.append(
                    f"- {tag}{mk}{clause} {req}" + (f"（佐证：{ev}）" if ev else "")
                )
        if lines:
            parts.append("【本章关联 ★/▲ 实质性条款（必须点对点应答）】\n" + "\n".join(lines))
    return "\n\n".join(parts)


def resolve_content_llm_params(
    llm: Any,
    mode: str,
    target_words: int = 3000,
    explicit_temperature: float | None = None,
) -> tuple[float | None, int]:
    """统一解析正文生成（流式/非流式共用）的 temperature 与 max_tokens（严格遵守 C1 温度裁定）。

    - 调用方显式传入 explicit_temperature 时优先使用；
    - 当 llm 为 AgentScopedLLM（hasattr(llm, "agent_key")）且未显式指定温度时，
      返回 temperature=None，100% 尊重用户在平台设置中配置的 Agent 温度（含 0.7）；
    - 当 llm 为裸 LLMGateway 或测试桩时，回退 MODE_TEMPERATURES[mode]。
    """
    mode_key = (mode or "A").strip().upper() or "A"
    mode_temp = MODE_TEMPERATURES.get(mode_key, 0.5)
    est_tokens = max(4096, min(16384, int(target_words * 1.8)))

    if hasattr(llm, "agent_key"):
        cfg = getattr(llm, "config", None)
        agent_max = int(getattr(cfg, "max_tokens", 8192) or 8192)
        effective_max = min(max(est_tokens, 4096), max(agent_max, 4096))
        effective_temp = float(explicit_temperature) if explicit_temperature is not None else None
        return effective_temp, effective_max

    effective_temp = float(explicit_temperature) if explicit_temperature is not None else mode_temp
    return effective_temp, min(est_tokens, 8192)


class ContentGenSkill(Skill):
    name = "content_gen"
    description = "正文生成(四模式：A知识库+大纲/B纯知识库/C纯大纲/D自由生成)，支持严格目录边界、按叶子小节逐节生成与完整性补齐、标准附件原表保留及跨章节证照/插图去重"
    category = "generate"
    version = "4.0.0"
    triggers = ["生成", "撰写", "写内容"]

    @classmethod
    def build_messages(
        cls,
        mode: str,
        title: str,
        chapter_outline: str = "",
        tender_context: str = "",
        kb_context: str = "",
        word_count: int = 3000,
        json_output: bool = False,
        user_supplement: str = "",
        revision_instruction: str = "",
        existing_content: str = "",
        revision_history: list[str] | None = None,
        chapter_type: str | None = None,
        score_items: list[dict] | None = None,
        star_items: list[dict] | None = None,
        include_selfcheck: bool = False,
        company_context: str = "",
        is_dark_bid: bool = False,
        *,
        strict_boundary: bool = False,
        is_leaf_subsection: bool = False,
        parent_title: str = "",
        sibling_titles: list[str] | None = None,
        tender_template_snippet: str = "",
        allowed_cert_slots: list[str] | None = None,
        forbidden_cert_slots: dict[str, str] | None = None,
        allow_illustration_placeholder: bool | None = None,
        outline_manifest: str = "",
        project_info: dict[str, Any] | str | None = None,
        scoped_context: dict[str, Any] | None = None,
        is_chapter_leaf_rewrite: bool = False,
    ) -> list[dict]:
        """按 UI 四模式语义构建对话消息（流式/非流式共用）。

        A=知识库+大纲（知识库作可选增强，缺失不报错）
        B=纯知识库（依赖 kb_context，缺失由调用方拦截）
        C=纯大纲（依据大纲展开，同时注入本章关联评分点与★条款）
        D=自由生成（凭专业经验撰写，同时注入本章关联评分点与★条款）
        json_output=True 时要求模型返回 JSON（非流式 collect_json 路径）。
        """
        word = int(word_count or 3000)

        if tender_context and ("[[P:" in tender_context or "[[DOC:" in tender_context):
            from core.doc_engine.parsers.pdf_parser import strip_page_anchors

            tender_context = strip_page_anchors(tender_context)

        has_scoped_match = bool(
            isinstance(scoped_context, dict)
            and scoped_context.get("matched")
            and str(scoped_context.get("scoped_text") or "").strip()
        )
        if has_scoped_match and "【用户指定招标范围原文" not in (tender_context or ""):
            scoped_label = str(scoped_context.get("summary_label") or "目标范围").strip()
            scoped_block = (
                f"【用户指定招标范围原文（{scoped_label}，最高优先级参考）】\n"
                f"{str(scoped_context['scoped_text']).strip()}"
            )
            tender_context = (
                f"{scoped_block}\n\n{tender_context}" if (tender_context or "").strip() else scoped_block
            )

        has_scoped_or_directive = bool(
            has_scoped_match
            or (tender_context and "【用户指定招标范围原文" in tender_context)
            or (revision_instruction or "").strip()
            or (user_supplement or "").strip()
        )

        # 解析章节类型骨架（纠偏历史误判为 tech 的封面/索引/报价/表单类）
        outline_node: dict | None = None
        if isinstance(chapter_outline, str) and chapter_outline.strip().startswith("{"):
            try:
                parsed_node = json.loads(chapter_outline)
                if isinstance(parsed_node, dict):
                    outline_node = parsed_node
            except Exception:
                outline_node = None

        classify_title = title
        if is_leaf_subsection and parent_title and title.startswith(f"{parent_title} - "):
            classify_title = title[len(parent_title) + 3 :].strip() or title

        strong_type = _classify_strong_title_type(classify_title)
        if chapter_type and str(chapter_type).strip().lower() in SECTION_SKELETONS:
            cand_type = str(chapter_type).strip().lower()
            if strong_type == "cover":
                resolved_type = "cover"
            elif cand_type == "tech" and strong_type is not None:
                resolved_type = strong_type
            else:
                resolved_type = cand_type
        else:
            resolved_type = classify_chapter_type(classify_title, outline_node)

        has_children = bool(
            isinstance(outline_node, dict)
            and isinstance(outline_node.get("children"), list)
            and any(isinstance(c, dict) for c in outline_node["children"])
        )
        is_format_locked = bool(
            isinstance(outline_node, dict)
            and (outline_node.get("format_locked") or outline_node.get("is_volume"))
        )
        is_strict_boundary = bool(
            strict_boundary
            or is_leaf_subsection
            or is_format_locked
            or has_children
            or resolved_type in STRICT_NON_TECH_TYPES
        )

        # 叶子小节或格式锁定节点使用精简边界骨架，绝不强行灌入无关的整章大表
        if is_leaf_subsection or (is_format_locked and resolved_type not in STRICT_NON_TECH_TYPES):
            skeleton_prompt = LEAF_SUBSECTION_SKELETONS.get(
                resolved_type, SECTION_SKELETONS[resolved_type]["prompt"]
            )
        else:
            skeleton_prompt = SECTION_SKELETONS[resolved_type]["prompt"]

        # 插图占位控制：仅允许 tech/impl 类小节出现 [插图位置：...]
        can_illustrate = (
            bool(allow_illustration_placeholder)
            if allow_illustration_placeholder is not None
            else (resolved_type in ILLUSTRATION_ALLOWED_TYPES)
        )
        if can_illustrate:
            illustration_rule = "在适当位置标注[插图位置]以便后续插入配图。"
            active_format_rules = FORMAT_RULES
        else:
            illustration_rule = ""
            active_format_rules = FORMAT_RULES_NO_ILLUST

        if resolved_type in STRICT_NON_TECH_TYPES:
            company_ph_hint = (
                "、投标人基础与身份字段统一使用标准 `{{company.*}}`/`{{legal_rep.*}}`/`{{authorized_rep.*}}` 占位符"
                if not is_dark_bid
                else ""
            )
            anti_fluff_rule = (
                "【反空话与格式保真硬约束】严禁使用空洞套话（如："
                + "、".join(BANNED_PHRASES[:8])
                + "）；忠实遵循本节表格/函件/封面/报价结构，凡上下文已提供的项目已知客观信息、企业公开档案与证照元数据、知识库真实资料必须直接如实填入"
                + company_ph_hint
                + "，严禁对已知事实偷懒写 `待填写`、`【待填写】` 或 `____`；仅所有上下文均未提供的商业决策或缺失公司数据时才填「【待补：具体字段名】」，严禁编造金额、编号、日期或强行插入无关技术标准号。"
            )
        else:
            anti_fluff_rule = (
                "【反空话与量化硬约束】严禁使用空洞套话（如："
                + "、".join(BANNED_PHRASES[:8])
                + "）；每个二级小节必须至少包含 1 处具体量化数字、时限指标、国家/行业标准号（如 GB/T、ISO）或明确责任岗位；"
                "凡上下文已提供的项目已知客观信息、企业公开档案/证照元数据与知识库资料必须如实填入，严禁偷懒写 `待填写`；"
                "凡企业档案与知识库中均未提供的公司专属事实（业绩、人名、证书/软著/检测报告编号、财务数值等）严禁编造，必须诚实填写「【待补：具体缺失的公司资料名】」。"
            )

        strict_boundary_block = ""
        if is_strict_boundary:
            sibs_clean = [str(s).strip() for s in (sibling_titles or []) if str(s).strip()]
            sib_note = (
                f"\n同章节其余并列子目录为：{'、'.join(sibs_clean[:16])}（由各自小节独立撰写，本节严禁越界代写）。"
                if sibs_clean
                else ""
            )
            strict_boundary_block = (
                "\n【严格目录边界硬约束（最高优先级）】\n"
                f"1. 本次仅撰写「{classify_title}」自身主题内容，严格忠于目录边界；\n"
                "2. 严禁擅自生成目录之外的新章节或无关大表，严禁在封面、目录索引、报价/价格、资格证明、承诺声明、标准附件中塞入技术方案、总体架构、需求理解、核心技术参数响应表或企业宣传套话；\n"
                "3. 若当前小节为封面类，仅输出规范简洁的投标分册封面要素（项目名称、项目编号、分册名称、投标人占位符、日期），绝不扩写长篇散文。"
                + sib_note
            )

        effective_score_items = [] if resolved_type in ("cover", "index") else (score_items or [])
        effective_star_items = [] if resolved_type in ("cover", "index", "pricing") else (star_items or [])
        brief_items_block = _format_score_and_star_brief(effective_score_items, effective_star_items)

        if mode == "A":
            if resolved_type in STRICT_NON_TECH_TYPES:
                lead = (
                    f'你是标书撰写专家。请严格围绕"{title}"的主题与招标文件规定格式撰写本节内容，'
                    f"精准填报必备要素或表格，不得偏题扩写无关技术方案或企业宣传套话，字数约{word}字。"
                )
            else:
                lead = (
                    f'你是标书撰写专家。请撰写"{title}"章节。'
                    f"内容必须针对本项目，逐点回应招标要求上下文中的具体参数指标、★/▲ 强制性与重要条款及本章对应的评分细则得分点，"
                    f"必要时主动使用标准 Markdown 表格列出技术参数响应表或评分要点对照表，确保不遗漏任何实质性条款与得分抓手；"
                    f"不得使用空洞的通用模板套话，字数约{word}字。"
                )
            system = (
                lead
                + ("有知识库参考资料时，优先引用其中的具体数据、案例与经验。" if kb_context else "")
                + "\n"
                + skeleton_prompt
                + strict_boundary_block
                + "\n"
                + anti_fluff_rule
                + "\n"
                + illustration_rule
                + active_format_rules
            )
            user_parts = []
            if chapter_outline:
                user_parts.append(f"本章节大纲：\n{chapter_outline}")
            if tender_context:
                tc_limit = 16000 if has_scoped_or_directive else 10000
                user_parts.append(f"招标要求与评分细则上下文：\n{tender_context[:tc_limit]}")
            if brief_items_block and (not tender_context or "SP-" not in tender_context):
                user_parts.append(brief_items_block)
            if kb_context:
                user_parts.append(f"知识库参考资料（优先使用）：\n{kb_context[:6000]}")
            user = "\n\n".join(user_parts)
        elif mode == "B":
            system = (
                f'你是标书撰写专家。基于提供的知识库参考资料撰写"{title}"章节，'
                f"整合改写为适合本项目的表述，不得直接复制原文，字数约{word}字。"
                + "\n"
                + skeleton_prompt
                + strict_boundary_block
                + "\n"
                + anti_fluff_rule
                + "\n"
                + illustration_rule
                + active_format_rules
            )
            user_parts = []
            if chapter_outline:
                user_parts.append(f"章节大纲（仅作结构参考）：\n{chapter_outline}")
            if tender_context and has_scoped_or_directive:
                user_parts.append(f"招标文件参考原文与要点（必须结合落实）：\n{tender_context[:12000]}")
            if brief_items_block:
                user_parts.append(brief_items_block)
            user_parts.append(f"参考材料：\n{kb_context[:6000]}")
            user = "\n\n".join(user_parts)
        elif mode == "C":
            system = (
                f'你是标书撰写专家。请严格依据给定大纲撰写"{title}"章节，'
                f"只对大纲条目做专业展开，不引入大纲之外的承诺或案例，同时确保完整回应本章关联的评分点与★条款，字数约{word}字。"
                + "\n"
                + skeleton_prompt
                + strict_boundary_block
                + "\n"
                + anti_fluff_rule
                + "\n"
                + illustration_rule
                + active_format_rules
            )
            user_parts = [f"章节大纲：\n{chapter_outline}"]
            if brief_items_block:
                user_parts.append(brief_items_block)
            if tender_context and (not brief_items_block or has_scoped_or_directive):
                tc_limit = 12000 if has_scoped_or_directive else 4000
                user_parts.append(f"本章关联招标原文与要点：\n{tender_context[:tc_limit]}")
            user = "\n\n".join(user_parts)
        elif mode == "D":
            system = (
                f'你是资深标书撰写专家。请凭专业经验自由撰写"{title}"章节，'
                f"突出专业性与说服力，并确保覆盖本章关联评分点与★条款，字数约{word}字。"
                + "\n"
                + skeleton_prompt
                + strict_boundary_block
                + "\n"
                + anti_fluff_rule
                + "\n"
                + illustration_rule
                + active_format_rules
            )
            user_parts = [f"章节标题：{title}"]
            if brief_items_block:
                user_parts.append(brief_items_block)
            if tender_context and (not brief_items_block or has_scoped_or_directive):
                tc_limit = 12000 if has_scoped_or_directive else 3000
                user_parts.append(f"本章关联招标原文与要点：\n{tender_context[:tc_limit]}")
            user = "\n\n".join(user_parts)
        else:
            raise ValueError(f"未知模式: {mode}（可选 A/B/C/D）")

        if has_scoped_match:
            scoped_label = str(scoped_context.get("summary_label") or "目标范围").strip()
            system += (
                f"\n【用户指定招标范围最高优先级约束】用户已明确要求参考/引用「{scoped_label}」，"
                "必须优先依据下方【用户指定招标范围原文】中的具体条款、技术参数、结构要求与约束逐点展开与落实，"
                "严禁忽略指定页码/文件原文而仅写泛泛套话。"
            )

        # 所有模式统一注入「公司专属事实反幻觉红线」（有据直填、无据严禁编造、精准标【待补】）
        system += "\n" + COMPANY_FACT_ANTI_HALLUCINATION_RULES

        # 注入【本项目招标已知客观信息（可直接引用填入正文与表单）】至全类型小节与四模式上下文首部
        project_facts_block = ""
        if project_info:
            project_facts_block = format_known_project_facts(project_info, include_header=True)
        elif tender_context and PROJECT_FACTS_HEADER not in tender_context:
            inferred_facts = extract_known_project_facts(tender_text=tender_context)
            if inferred_facts:
                project_facts_block = format_known_project_facts(inferred_facts, include_header=True)
        if project_facts_block and PROJECT_FACTS_HEADER not in user:
            user = "\n\n".join(p for p in (project_facts_block, user) if p)

        # 为 index / deviation / business 注入《本项目投标文件目录清单》，确保所在章节/附件交叉引用直接填写真实标题
        clean_manifest = (outline_manifest or "").strip()
        if clean_manifest and resolved_type in OUTLINE_MANIFEST_TYPES and OUTLINE_MANIFEST_HEADER not in user:
            user = "\n\n".join(p for p in (user, clean_manifest[:3800]) if p)

        # 评标/评分索引表补充评分细则条目作为对照行参考（不触发 selfcheck 或长文扩写）
        if (
            resolved_type == "index"
            and score_items
            and ("资格" not in classify_title or any(k in classify_title for k in ("评标", "评分", "评审")))
            and "SP-" not in user
            and "评分细则条目" not in user
        ):
            idx_sp_lines: list[str] = []
            for sp in score_items[:20]:
                if not isinstance(sp, dict):
                    continue
                sp_id = str(sp.get("id") or sp.get("sp_id") or "").strip()
                item_nm = str(sp.get("item") or sp.get("name") or "").strip()
                sc_val = sp.get("score", 0)
                crit = str(sp.get("full_score_criteria") or sp.get("criteria") or "").strip()
                if item_nm:
                    tag = f"[{sp_id}] " if sp_id else ""
                    idx_sp_lines.append(f"- {tag}{item_nm}（{sc_val}分）" + (f"：{crit[:100]}" if crit else ""))
            if idx_sp_lines:
                user = "\n\n".join(
                    p
                    for p in (
                        user,
                        "【本项目评分细则条目（供索引表逐行对标填入真实所在章节与明确响应结论）】\n"
                        + "\n".join(idx_sp_lines)[:2400],
                    )
                    if p
                )

        # 标准附件内嵌表格模板保留与对位填空硬约束（问题4生成侧）
        clean_tpl_snippet = (tender_template_snippet or "").strip()
        if clean_tpl_snippet:
            tpl_company_rule = (
                "投标人基础与身份字段一律填标准确定性占位符（如 `{{company.name}}`、`{{company.credit_code}}`、`{{company.address}}`、`{{company.phone}}`、`{{legal_rep.name}}`、`{{legal_rep.id_no}}`、`{{authorized_rep.name}}`、`{{company.bank_name}}`、`{{company.bank_account}}`），严禁写成中文 `待填写` 或 `____`；"
                if not is_dark_bid
                else "严禁出现任何可识别投标人身份的信息或企业占位符；"
            )
            system += (
                "\n【标准附件内嵌表格结构保留与对位填空硬约束】\n"
                "1. 必须严格沿用下方「招标文件原始附件/表格模板片段」中的表头列名、列数、字段顺序与法定函件句式，输出标准 Markdown 表格或规范函件；\n"
                "2. 严禁增删/合并/改名原始表头列，严禁将招标文件原始表格改写为大段散文；\n"
                "3. 对位填空规则：凡【本项目招标已知客观信息】中已给出的项目名称、项目编号、采购人、代理机构、标段、工期/交货期、投标有效期、质保期、实施地点等必须直接如实填入；"
                + tpl_company_rule
                + "业绩/人员/技术参数优先引用知识库真实资料填入；仅上下文均未提供的商业决策或缺失数据才填「【待补：具体字段名】」，严禁编造数据。"
            )
            user = "\n\n".join(
                p
                for p in (
                    user,
                    f"【招标文件原始附件/表格模板片段（必须严格保留原表头列名与字段顺序）】\n{clean_tpl_snippet[:3500]}",
                )
                if p
            )

        sup = (user_supplement or "").strip()
        rev = (revision_instruction or "").strip()
        existing = (existing_content or "").strip()
        history_list: list[str] = []
        seen_history: set[str] = set()
        for item in revision_history or []:
            if item is None:
                continue
            cleaned = str(item).strip()
            if not cleaned or (rev and cleaned == rev) or cleaned in seen_history:
                continue
            seen_history.add(cleaned)
            history_list.append(cleaned)
        extra_user_parts: list[str] = []

        if sup:
            system += (
                "用户已提供本章补充素材与特定要求，必须优先将其中的具体事实、技术参数、设备与团队配置、"
                "企业优势及量化履约承诺自然融入章节正文中，确保内容真实贴合、不遗漏重点。"
            )
            extra_user_parts.append(f"本章用户补充素材与特定要求（优先融入正文）：\n{sup[:6000]}")

        if history_list:
            history_block = "\n".join(
                f"{i + 1}. {item}" for i, item in enumerate(history_list[-12:])
            )
            if rev:
                system += (
                    "本章此前已历经多轮修改，请在严格落实「本轮最新修改建议」的同时，持续遵守「历次已确认的修改要求与风格约束」"
                    "（若本轮最新建议与某条历史约束直接冲突，以本轮最新建议为准；其余历史约束必须继续保持，严禁改了新要求却回退冲掉旧约束）。"
                )
                extra_user_parts.append(
                    "本章历次已生效的修改要求与约束（请持续保持遵守，与本轮冲突处以本轮为准）：\n"
                    + history_block
                )
            else:
                system += "本章存在用户此前设定的修改要求与约束，撰写时请一并严格遵守。"
                extra_user_parts.append(
                    "本章已生效的写作与修改约束（请严格遵守）：\n" + history_block
                )

        if rev:
            if existing:
                if is_leaf_subsection:
                    if is_chapter_leaf_rewrite:
                        system += (
                            "本次为整章按修改意见逐节精修中的单个小节任务：请先判断「用户修改/重写建议」是否涉及本小节；"
                            "若涉及，请在本小节已有原稿基础上严格逐条落实改动并保持篇幅充实；"
                            "若修改建议未涉及本小节，请完整保留本小节原稿的核心内容、量化指标、项目特定事实与标准表格，仅做必要衔接微调，严禁大幅删减或缩水！"
                            "仅输出本小节自身正文（不要重复输出本小节标题，更严禁输出同章其他小节内容）。"
                        )
                    else:
                        system += (
                            "本次为针对当前单个小节的定向改写与精修任务：请严格按照用户的修改意见逐条落实每一项改动，"
                            "仅输出本小节自身正文（不要重复输出本小节标题，更严禁输出同章其他小节内容），"
                            "同时保留本小节原稿中真实有效的项目特定事实、关键参数与标准表格。"
                        )
                    extra_user_parts.append(
                        f"当前小节已有正文（请在此原稿基础上按修改意见改写/保留本小节正文）：\n{existing[:20000]}"
                    )
                else:
                    system += (
                        "本次为基于当前章节已有正文的定向改写与精修任务：请严格按照用户的修改/重写建议逐条落实每一项改动，"
                        "同时保留原稿中真实有效的项目特定事实、关键参数与标准表格，输出完整、连贯、可直接入标的章节正文。"
                    )
                    extra_user_parts.append(
                        f"当前章节已有正文（请在此基础上按修改意见重写完整章节）：\n{existing[:30000]}"
                    )
                extra_user_parts.append(f"用户修改/重写建议（必须严格落实）：\n{rev[:4000]}")
            else:
                system += "用户给出了明确的写作要求与建议，必须严格逐条落实并在正文中充分体现。"
                extra_user_parts.append(f"用户写作要求与建议（必须严格落实）：\n{rev[:4000]}")
        elif existing:
            if is_leaf_subsection:
                system += (
                    "当前小节已有旧稿，请在参考并保留旧稿真实有效事实、关键参数与标准表格的基础上完善本小节正文"
                    "（不要重复输出本小节标题，更严禁输出同章其他小节内容）。"
                )
                extra_user_parts.append(f"当前小节已有正文参考：\n{existing[:20000]}")
            else:
                system += (
                    "当前章节已有旧稿，请在保留旧稿真实有效事实、关键参数与标准表格的基础上优化完善完整章节正文。"
                )
                extra_user_parts.append(f"当前章节已有正文参考：\n{existing[:30000]}")

        if extra_user_parts:
            user = "\n\n".join(([user] if user else []) + extra_user_parts)

        # 企业档案占位符规则、技术标暗标隔离与同册证照主挂载/去重约束
        if is_dark_bid:
            system += "\n" + DARK_BID_WRITING_RULES
        else:
            clean_company_ctx = (company_context or "").strip()
            system += "\n" + PLACEHOLDER_WRITING_RULES
            if resolved_type in ("cover", "pricing", "index"):
                system += "\n注意：封面、索引表与价格报价小节严禁嵌入任何 `[[证照:...]]` 原件扫描件贴图占位符。"
            else:
                if allowed_cert_slots:
                    allowed_tags = "、".join(f"`[[证照:{sk}]]`" for sk in allowed_cert_slots[:12])
                    system += (
                        f"\n【本小节主挂载证照原件】本小节为以下证照的本册唯一主挂载位置，可按需独占一行输出（每项仅一次）：{allowed_tags}。"
                    )
                if forbidden_cert_slots:
                    forb_items = [
                        f"`[[证照:{sk}]]`（已挂载于《{owner}》）"
                        for sk, owner in list(forbidden_cert_slots.items())[:14]
                    ]
                    system += (
                        "\n【跨章节证照去重硬约束】以下证照原件已分配给本册其他主小节，"
                        "本小节严禁再次输出对应 `[[证照:...]]` 标签；如需提及，仅用文字交叉引用"
                        "（如「（原件扫描件详见本册对应资格附件）」）："
                        + "、".join(forb_items)
                        + "。"
                    )
            if clean_company_ctx:
                user = "\n\n".join(
                    p for p in (user, clean_company_ctx[:4500]) if p
                )

        if json_output:
            if can_illustrate:
                system += (
                    ' 返回JSON: {"content": "章节正文内容", "word_count": 实际字数, '
                    '"illustration_suggestions": ["建议配图1描述", "建议配图2描述"], '
                    '"selfcheck": {"covered_score_items": [{"id": "SP-001", "section": "对应小节"}], '
                    '"missing_items": [], "star_responses": [{"id": "TP-001", "deviation": "无偏离"}], '
                    '"placeholders": []}}'
                )
            else:
                system += (
                    ' 返回JSON: {"content": "章节正文内容", "word_count": 实际字数, '
                    '"illustration_suggestions": [], '
                    '"selfcheck": {"covered_score_items": [], "missing_items": [], '
                    '"star_responses": [], "placeholders": []}}'
                )
        elif include_selfcheck and (effective_score_items or effective_star_items):
            system += (
                f"\n正文全部撰写完成后，在最后另起一行追加自检标记 `{SELFCHECK_DELIMITER}` 并紧跟单行 JSON："
                '{"covered_score_items":[{"id":"SP-001","section":"小节名"}],'
                '"missing_items":[],"star_responses":[{"id":"TP-001","deviation":"无偏离"}],"placeholders":[]}。'
            )

        return [
            {"role": "system", "content": system},
            {"role": "user", "content": user},
        ]

    @staticmethod
    def _select_subsection_items(
        sub_title: str,
        sub_outline: str,
        items: list[dict] | None,
        *,
        max_items: int = 4,
        allow_fallback: bool = True,
    ) -> list[dict]:
        """按子节标题与大纲关键词筛选该子节最相关的评分点或 ★ 条款，避免每节全量重复注入。"""
        if not items:
            return []
        if len(items) <= 2 and allow_fallback:
            return list(items)
        from services.check.skills._passage_matcher import extract_query_keywords

        kws = extract_query_keywords([sub_title, sub_outline[:300]], max_keywords=16)
        scored: list[tuple[int, dict]] = []
        for it in items:
            if not isinstance(it, dict):
                continue
            hay = " ".join(
                str(it.get(k) or "")
                for k in ("item", "name", "module", "requirement", "full_score_criteria", "suggested_section")
            ).lower()
            hits = sum(1 for kw in kws if kw.lower() in hay)
            if sub_title and sub_title.lower() in hay:
                hits += 5
            scored.append((hits, it))
        matched = [x for x in scored if x[0] > 0]
        matched.sort(key=lambda x: -x[0])
        if matched:
            return [x[1] for x in matched[:max_items]]
        if allow_fallback:
            return list(items[: min(2, max_items)])
        return []

    @classmethod
    def prepare_leaf_context(
        cls,
        *,
        mode: str,
        chapter_title: str,
        unit: dict[str, Any],
        all_unit_titles: list[str],
        tender_context: str = "",
        tender_raw_text: str = "",
        kb_context: str = "",
        score_items: list[dict] | None = None,
        star_items: list[dict] | None = None,
        user_supplement: str = "",
        written_summaries: list[str] | None = None,
        revision_instruction: str = "",
        existing_content: str = "",
        revision_history: list[str] | None = None,
        per_section_words: int = 1200,
        company_context: str = "",
        is_dark_bid: bool = False,
        cert_plan: dict[str, Any] | None = None,
        json_output: bool = True,
        include_selfcheck: bool = False,
        retry_hint: str = "",
        outline_tree: dict | list | None = None,
        outline_manifest: str = "",
        project_info: dict[str, Any] | str | None = None,
        scoped_context: dict[str, Any] | None = None,
        is_chapter_leaf_rewrite: bool = False,
    ) -> dict[str, Any]:
        """为单个叶子小节统一构建上下文、原始附件模板片段、证照挂载约束与 LLM 消息（流式/非流式/批量共用）。"""
        sub_title = str(unit["title"])
        leaf_node = unit["node"]
        leaf_type = str(unit["chapter_type"])
        sub_outline = json.dumps(leaf_node, ensure_ascii=False)
        leaf_words = estimate_leaf_target_words(
            sub_title, leaf_node, leaf_type, default_per_section=per_section_words
        )
        other_titles = [t for t in all_unit_titles if t != sub_title]

        allow_item_fallback = leaf_type not in STRICT_NON_TECH_TYPES
        if leaf_type == "cover":
            sub_scores = []
        elif leaf_type == "index":
            # 评标/评分索引表需要全量评分条目作为对照行参考（资格审查索引表主要依赖资格门槛）
            if score_items and ("资格" not in sub_title or any(k in sub_title for k in ("评标", "评分", "评审"))):
                sub_scores = list(score_items[:20])
            else:
                sub_scores = []
        else:
            sub_scores = cls._select_subsection_items(
                sub_title, sub_outline, score_items, max_items=4, allow_fallback=allow_item_fallback
            )
        sub_stars = (
            []
            if leaf_type in ("cover", "index", "pricing")
            else cls._select_subsection_items(
                sub_title, sub_outline, star_items, max_items=6, allow_fallback=allow_item_fallback
            )
        )

        # 表单/报价/索引/偏离/商务类小节自动定位提取招标文件原始附件/表格模板
        template_snippet = ""
        if leaf_type in TEMPLATE_DRIVEN_TYPES or unit.get("format_locked"):
            source_tender = tender_raw_text or tender_context
            template_snippet = extract_tender_attachment_template(
                source_tender,
                sub_title,
                sibling_titles=other_titles,
                max_chars=3500,
            )

        # 封面类仅保留项目概况头部，避免技术要求污染封面；若命中用户指定文件/页码范围原文，放宽切片预算防止截断
        has_scoped_block = bool(
            (isinstance(scoped_context, dict) and scoped_context.get("matched"))
            or (tender_context and "【用户指定招标范围原文" in tender_context)
        )
        if leaf_type == "cover":
            section_tender_ctx = (tender_context or "")[: (8000 if has_scoped_block else 1400)]
            leaf_kb_ctx = ""
        elif leaf_type in ("pricing", "form", "index"):
            section_tender_ctx = (tender_context or "")[: (12000 if has_scoped_block else 3200)]
            leaf_kb_ctx = kb_context
        else:
            section_tender_ctx = (tender_context or "")[: (12000 if has_scoped_block else 4500)]
            leaf_kb_ctx = kb_context

        # 为 index / deviation / business 叶子小节准备《本项目投标文件目录清单》
        effective_manifest = (outline_manifest or "").strip()
        if not effective_manifest and leaf_type in OUTLINE_MANIFEST_TYPES:
            if outline_tree is not None:
                effective_manifest = format_outline_directory_manifest(
                    outline_tree, current_chapter_title=chapter_title
                )
            elif all_unit_titles:
                effective_manifest = format_outline_directory_manifest(
                    {
                        "chapters": [
                            {
                                "title": chapter_title,
                                "children": [{"title": t} for t in all_unit_titles],
                            }
                        ]
                    },
                    current_chapter_title=chapter_title,
                )

        # 确保叶子小节获得完整的【本项目招标已知客观信息】（防止被 tender_context 切片截断）
        effective_project_info: dict[str, Any] | str | None = project_info
        if not effective_project_info and PROJECT_FACTS_HEADER not in section_tender_ctx:
            source_for_facts = tender_raw_text or tender_context
            if source_for_facts:
                extracted_facts = extract_known_project_facts(tender_text=source_for_facts)
                if extracted_facts:
                    effective_project_info = extracted_facts

        allowed_certs: list[str] = []
        forbidden_certs: dict[str, str] = {}
        if not is_dark_bid and cert_plan:
            allowed_certs, forbidden_certs, _ = get_section_cert_constraints(
                cert_plan, chapter_title, sub_title
            )

        ancestor_titles = [str(t).strip() for t in (unit.get("ancestor_titles") or []) if str(t or "").strip()]
        ancestor_hint = (
            f"本小节所属上级目录路径：{' > '.join(ancestor_titles)}"
            if ancestor_titles
            else ""
        )
        prev_summary = (
            "已撰写前序小节摘要（请保持衔接且严禁重复其他小节内容）：\n"
            + "\n".join((written_summaries or [])[-4:])
            if written_summaries
            else ""
        )
        combined_sup = "\n\n".join(p for p in (user_supplement, ancestor_hint, prev_summary, retry_hint) if p)

        messages = cls.build_messages(
            mode=mode,
            title=f"{chapter_title} - {sub_title}",
            chapter_outline=sub_outline,
            tender_context=section_tender_ctx,
            kb_context=leaf_kb_ctx,
            word_count=leaf_words,
            json_output=json_output,
            user_supplement=combined_sup,
            revision_instruction=revision_instruction,
            existing_content=existing_content,
            revision_history=revision_history,
            chapter_type=leaf_type,
            score_items=sub_scores,
            star_items=sub_stars,
            include_selfcheck=include_selfcheck,
            company_context=company_context,
            is_dark_bid=is_dark_bid,
            strict_boundary=True,
            is_leaf_subsection=True,
            parent_title=chapter_title,
            sibling_titles=other_titles,
            tender_template_snippet=template_snippet,
            allowed_cert_slots=allowed_certs,
            forbidden_cert_slots=forbidden_certs,
            allow_illustration_placeholder=(leaf_type in ILLUSTRATION_ALLOWED_TYPES),
            outline_manifest=effective_manifest,
            project_info=effective_project_info,
            scoped_context=scoped_context,
            is_chapter_leaf_rewrite=is_chapter_leaf_rewrite,
        )
        return {
            "messages": messages,
            "leaf_type": leaf_type,
            "leaf_words": leaf_words,
            "template_snippet": template_snippet,
            "allowed_certs": allowed_certs,
            "forbidden_certs": forbidden_certs,
            "sub_scores": sub_scores,
            "sub_stars": sub_stars,
        }

    @staticmethod
    async def _invoke_leaf_llm(
        llm: Any,
        messages: list[dict],
        *,
        temperature: float | None,
        max_tokens: int,
    ) -> str:
        """兼容 collect_json 与 stream_chat 两种网关/测试桩调用方式，返回原始正文字符串。"""
        call_kwargs: dict[str, Any] = {"messages": messages, "max_tokens": max_tokens}
        if temperature is not None:
            call_kwargs["temperature"] = temperature

        if hasattr(llm, "collect_json"):
            res = await llm.collect_json(**call_kwargs)
            if isinstance(res, dict):
                return str(res.get("content") or "").strip()
            if isinstance(res, str):
                return res.strip()
            return ""
        if hasattr(llm, "stream_chat"):
            chunks: list[str] = []
            async for ch in llm.stream_chat(**call_kwargs):
                if ch:
                    chunks.append(str(ch))
            return "".join(chunks).strip()
        raise RuntimeError("LLM 网关缺少 collect_json / stream_chat 方法")

    async def generate_by_sections(
        self,
        ctx: SkillContext,
        *,
        mode: str,
        chapter_title: str,
        children: list[dict],
        chapter_type: str,
        tender_context: str = "",
        kb_context: str = "",
        score_items: list[dict] | None = None,
        star_items: list[dict] | None = None,
        user_supplement: str = "",
        revision_instruction: str = "",
        revision_history: list[str] | None = None,
        per_section_words: int = 1200,
        company_context: str = "",
        is_dark_bid: bool = False,
        outline_node: dict | None = None,
        tender_raw_text: str = "",
        outline_tree: dict | list | None = None,
        cert_plan: dict[str, Any] | None = None,
        max_leaf_retries: int = 2,
        section_progress_callback: Any = None,
        cancel_event: Any = None,
        pre_seen_cert_keys: set[tuple[str, str]] | None = None,
        pre_seen_cert_owners: dict[tuple[str, str], str] | None = None,
        outline_manifest: str = "",
        project_info: dict[str, Any] | str | None = None,
        existing_leaf_contents: dict[int, str] | None = None,
        existing_preamble: str = "",
        scoped_context: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """按子目录/叶子小节逐节独立生成 + 完整性对账自动补齐（Completeness Guard）+ 证照/插图确定性去重。"""
        import asyncio
        from core.llm_gateway.gateway import is_fatal_llm_error

        effective_node = (
            outline_node
            if isinstance(outline_node, dict) and outline_node.get("children")
            else {"title": chapter_title, "children": children}
        )
        units = collect_generation_units(
            effective_node,
            parent_format_locked=bool(isinstance(outline_node, dict) and outline_node.get("format_locked")),
        )
        if not units:
            return {
                "content": "",
                "word_count": 0,
                "sectioned": True,
                "section_count": 0,
                "expected_section_count": 0,
                "completeness": {
                    "expected_sections": 0,
                    "completed_sections": 0,
                    "retried_sections": [],
                    "missing_sections": [],
                    "complete": True,
                },
                "illustration_suggestions": [],
            }

        effective_cert_plan = cert_plan
        if effective_cert_plan is None and not is_dark_bid:
            effective_cert_plan = plan_cert_ownership(
                outline_tree if outline_tree is not None else {"chapters": [effective_node]}
            )

        effective_outline_manifest = (outline_manifest or "").strip()
        if not effective_outline_manifest:
            effective_outline_manifest = format_outline_directory_manifest(
                outline_tree if outline_tree is not None else {"chapters": [effective_node]},
                current_chapter_title=chapter_title,
            )

        all_unit_titles = [str(u["title"]) for u in units]
        total_units = len(units)
        leaf_bodies: list[str | None] = [None] * total_units
        leaf_meta: list[dict[str, Any]] = [{} for _ in range(total_units)]
        written_summaries: list[str] = []
        retried_sections: list[str] = []
        explicit_temp = ctx.parameters.get("temperature")

        async def _emit_sub_progress(idx_1based: int, sub_title: str, status: str) -> None:
            if cancel_event is not None and cancel_event.is_set():
                raise asyncio.CancelledError("任务已取消")
            if section_progress_callback is not None:
                try:
                    await section_progress_callback(idx_1based, total_units, sub_title, status)
                except asyncio.CancelledError:
                    raise
                except Exception:
                    pass

        async def _generate_single_unit(idx: int, *, retry_hint: str = "") -> tuple[str, dict[str, Any]]:
            unit = units[idx]
            sub_title = str(unit["title"])
            leaf_type = str(unit["chapter_type"])
            prepared = self.prepare_leaf_context(
                mode=mode,
                chapter_title=chapter_title,
                unit=unit,
                all_unit_titles=all_unit_titles,
                tender_context=tender_context,
                tender_raw_text=tender_raw_text,
                kb_context=kb_context,
                score_items=score_items,
                star_items=star_items,
                user_supplement=user_supplement,
                written_summaries=written_summaries,
                revision_instruction=revision_instruction,
                existing_content=str((existing_leaf_contents or {}).get(idx) or ""),
                revision_history=revision_history,
                per_section_words=per_section_words,
                company_context=company_context,
                is_dark_bid=is_dark_bid,
                cert_plan=effective_cert_plan,
                json_output=hasattr(ctx.llm, "collect_json"),
                include_selfcheck=False,
                retry_hint=retry_hint,
                outline_tree=outline_tree,
                outline_manifest=effective_outline_manifest,
                project_info=project_info,
                scoped_context=scoped_context,
                is_chapter_leaf_rewrite=bool(revision_instruction.strip() and existing_leaf_contents),
            )
            temperature, max_tokens = resolve_content_llm_params(
                ctx.llm, mode, prepared["leaf_words"], explicit_temp
            )
            raw_body = await self._invoke_leaf_llm(
                ctx.llm,
                prepared["messages"],
                temperature=temperature,
                max_tokens=max_tokens,
            )
            clean_body, _ = extract_selfcheck_block(raw_body)
            clean_body = strip_duplicate_section_heading(
                clean_body,
                sub_title,
                unit["formatted_heading"],
                chapter_title=chapter_title,
            )
            clean_body = strip_disallowed_illustrations(clean_body, leaf_type)
            clean_body = normalize_generated_placeholders(clean_body, is_dark_bid=is_dark_bid)
            return clean_body, prepared

        # 第一轮：按大纲严格顺序逐小节独立生成
        for idx, unit in enumerate(units):
            sub_title = str(unit["title"])
            leaf_type = str(unit["chapter_type"])
            await _emit_sub_progress(idx + 1, sub_title, "generating")
            try:
                body, prepared = await _generate_single_unit(idx)
                leaf_meta[idx] = prepared
                if is_valid_leaf_body(body, leaf_type):
                    leaf_bodies[idx] = body
                    compact = re.sub(r"\s+", " ", body)[:140]
                    written_summaries.append(f"- {sub_title}: {compact}")
                    await _emit_sub_progress(idx + 1, sub_title, "done")
                else:
                    logger.warning(f"[逐节生成] 《{chapter_title}》子节 {idx + 1}/{total_units}「{sub_title}」首次产出为空或过短，待完整性对账重试")
            except asyncio.CancelledError:
                raise
            except Exception as leaf_exc:
                if is_fatal_llm_error(leaf_exc):
                    raise
                logger.warning(f"[逐节生成] 《{chapter_title}》子节 {idx + 1}/{total_units}「{sub_title}」首次生成异常，待完整性对账重试: {leaf_exc}")

        # 第二轮：完整性对账与缺漏重试（Completeness Guard，每节最多重试 max_leaf_retries 次）
        missing_indices = [
            idx
            for idx, unit in enumerate(units)
            if not is_valid_leaf_body(leaf_bodies[idx], str(unit["chapter_type"]))
        ]
        for idx in missing_indices:
            unit = units[idx]
            sub_title = str(unit["title"])
            leaf_type = str(unit["chapter_type"])
            if sub_title not in retried_sections:
                retried_sections.append(sub_title)
            for attempt in range(1, max(0, int(max_leaf_retries)) + 1):
                await _emit_sub_progress(idx + 1, sub_title, f"retrying_{attempt}")
                retry_hint = (
                    f"【缺漏小节自动补齐重试（第{attempt}次）】前次生成遗漏了「{sub_title}」，"
                    f"请务必围绕「{sub_title}」完整输出符合招标格式要求的实质正文/表格，不得留空或仅重复标题。"
                )
                try:
                    body, prepared = await _generate_single_unit(idx, retry_hint=retry_hint)
                    leaf_meta[idx] = prepared
                    if is_valid_leaf_body(body, leaf_type):
                        leaf_bodies[idx] = body
                        compact = re.sub(r"\s+", " ", body)[:140]
                        written_summaries.append(f"- {sub_title}: {compact}")
                        await _emit_sub_progress(idx + 1, sub_title, "done")
                        break
                except asyncio.CancelledError:
                    raise
                except Exception as retry_exc:
                    if is_fatal_llm_error(retry_exc):
                        raise
                    logger.warning(
                        f"[完整性对账] 《{chapter_title}》子节「{sub_title}」第 {attempt} 次重试异常: {retry_exc}"
                    )

        # 第三轮：按大纲严格顺序拼装，并做确定性证照去重与插图防护
        seen_cert_keys: set[tuple[str, str]] = (
            set(pre_seen_cert_keys) if pre_seen_cert_keys is not None else set()
        )
        seen_cert_owners: dict[tuple[str, str], str] = (
            dict(pre_seen_cert_owners) if pre_seen_cert_owners is not None else {}
        )
        section_texts: list[str] = []
        still_missing: list[str] = []
        all_cert_replacements: list[dict[str, str]] = []
        emitted_ancestor_ids: set[str] = set()

        for idx, unit in enumerate(units):
            sub_title = str(unit["title"])
            leaf_type = str(unit["chapter_type"])
            body = leaf_bodies[idx]
            if not is_valid_leaf_body(body, leaf_type):
                still_missing.append(sub_title)
                continue
            assert body is not None

            if not is_dark_bid:
                forbidden_certs = (leaf_meta[idx] or {}).get("forbidden_certs") or {}
                body, reps = deduplicate_cert_placeholders_in_text(
                    body,
                    seen_keys=seen_cert_keys,
                    forbidden_slot_to_owner=forbidden_certs,
                    current_section_title=sub_title,
                    seen_owner_map=seen_cert_owners,
                )
                if reps:
                    all_cert_replacements.extend(reps)
            body = strip_disallowed_illustrations(body, leaf_type)

            parts_for_unit: list[str] = []
            anc_ids = unit.get("ancestor_ids") or []
            anc_headings = unit.get("ancestor_headings") or []
            for a_id, a_heading in zip(anc_ids, anc_headings):
                if a_id not in emitted_ancestor_ids:
                    emitted_ancestor_ids.add(a_id)
                    parts_for_unit.append(str(a_heading))
            leaf_heading = str(
                unit.get("markdown_heading")
                or format_markdown_heading(str(unit["formatted_heading"]), int(unit.get("depth") or 2))
            )
            parts_for_unit.append(f"{leaf_heading}\n{body}")
            section_texts.append("\n\n".join(parts_for_unit))

        clean_preamble = (existing_preamble or "").strip()
        full_content = (
            f"{clean_preamble}\n\n" + "\n\n".join(section_texts)
            if (clean_preamble and section_texts)
            else (clean_preamble or "\n\n".join(section_texts))
        )
        return {
            "content": full_content,
            "word_count": len(full_content.strip()),
            "sectioned": True,
            "section_count": len(section_texts),
            "expected_section_count": total_units,
            "completeness": {
                "expected_sections": total_units,
                "completed_sections": len(section_texts),
                "retried_sections": retried_sections,
                "missing_sections": still_missing,
                "complete": len(still_missing) == 0,
            },
            "cert_dedup_replacements": all_cert_replacements,
            "illustration_suggestions": [],
        }

    async def generate_targeted_subsections(
        self,
        ctx: SkillContext,
        *,
        mode: str,
        chapter_title: str,
        outline_node: dict[str, Any],
        target_units: list[dict[str, Any]],
        existing_content: str = "",
        tender_context: str = "",
        tender_raw_text: str = "",
        kb_context: str = "",
        score_items: list[dict] | None = None,
        star_items: list[dict] | None = None,
        user_supplement: str = "",
        revision_instruction: str = "",
        revision_history: list[str] | None = None,
        per_section_words: int = 1200,
        company_context: str = "",
        is_dark_bid: bool = False,
        outline_tree: dict | list | None = None,
        cert_plan: dict[str, Any] | None = None,
        max_leaf_retries: int = 2,
        section_progress_callback: Any = None,
        cancel_event: Any = None,
        pre_seen_cert_keys: set[tuple[str, str]] | None = None,
        pre_seen_cert_owners: dict[tuple[str, str], str] | None = None,
        outline_manifest: str = "",
        project_info: dict[str, Any] | str | None = None,
        scoped_context: dict[str, Any] | None = None,
        target_source: str = "explicit",
        sub_context_loader: Any = None,
    ) -> dict[str, Any]:
        """多小节局部定向生成/重写：仅对目标小节调用 LLM，并无损回填至整章正文（其余小节与前言逐字不变）。"""
        import asyncio
        from core.llm_gateway.gateway import is_fatal_llm_error
        from services.generate.subsection_ops import (
            collect_subsection_units,
            parse_chapter_subsections,
            replace_or_insert_subsection,
        )

        all_sub_units = collect_subsection_units(outline_node)
        all_unit_titles = [str(u["title"]) for u in all_sub_units]
        working_full_md = strip_leaked_selfcheck(str(existing_content or ""))
        parsed_before = parse_chapter_subsections(working_full_md, outline_node)
        sub_by_id = {
            str(s["sub_node_id"]): s for s in (parsed_before.get("subsections") or [])
        }
        target_id_set = {str(u["sub_node_id"]) for u in target_units}

        effective_cert_plan = cert_plan
        if effective_cert_plan is None and not is_dark_bid:
            effective_cert_plan = plan_cert_ownership(
                outline_tree if outline_tree is not None else {"chapters": [outline_node]}
            )

        effective_outline_manifest = (outline_manifest or "").strip()
        if not effective_outline_manifest:
            effective_outline_manifest = format_outline_directory_manifest(
                outline_tree if outline_tree is not None else {"chapters": [outline_node]},
                current_chapter_title=chapter_title,
            )

        seen_cert_keys: set[tuple[str, str]] = (
            set(pre_seen_cert_keys) if pre_seen_cert_keys is not None else set()
        )
        seen_cert_owners: dict[tuple[str, str], str] = (
            dict(pre_seen_cert_owners) if pre_seen_cert_owners is not None else {}
        )
        written_summaries: list[str] = []
        for s in parsed_before.get("subsections") or []:
            if str(s.get("sub_node_id") or "") in target_id_set:
                continue
            if s.get("has_content"):
                compact = re.sub(r"\s+", " ", str(s.get("content") or "")).strip()[:140]
                if compact:
                    written_summaries.append(f"- {s['title']}: {compact}")
                if not is_dark_bid and "[[证照" in str(s.get("content") or ""):
                    from services.company_vault import CERT_PLACEHOLDER_RE, parse_cert_tag_match

                    for m in CERT_PLACEHOLDER_RE.finditer(str(s["content"])):
                        info = parse_cert_tag_match(m)
                        for k in _cert_dedup_keys(info["slot_key"], info["keyword"]):
                            seen_cert_keys.add(k)
                            seen_cert_owners.setdefault(k, str(s["title"]))

        total_targets = len(target_units)
        rev_text = (revision_instruction or "").strip()
        explicit_temp = ctx.parameters.get("temperature")
        retried_sections: list[str] = []
        missing_sections: list[str] = []
        updated_sub_ids: list[str] = []
        all_cert_replacements: list[dict[str, str]] = []

        async def _emit_target_progress(idx_1based: int, sub_title: str, status: str) -> None:
            if cancel_event is not None and cancel_event.is_set():
                raise asyncio.CancelledError("任务已取消")
            if section_progress_callback is not None:
                try:
                    await section_progress_callback(idx_1based, total_targets, sub_title, status)
                except asyncio.CancelledError:
                    raise
                except Exception:
                    pass

        for idx, unit in enumerate(target_units):
            if cancel_event is not None and cancel_event.is_set():
                raise asyncio.CancelledError("任务已取消")

            sub_id = str(unit["sub_node_id"])
            sub_title = str(unit["title"])
            leaf_type = str(unit["chapter_type"])
            old_sub_body = str((sub_by_id.get(sub_id) or {}).get("content") or "")
            unit_existing = old_sub_body if (rev_text and old_sub_body.strip()) else ""

            unit_tender_ctx = tender_context
            unit_tender_raw = tender_raw_text
            unit_scoped_ctx = scoped_context
            unit_scores = score_items
            unit_stars = star_items
            unit_kb_ctx = kb_context
            if sub_context_loader is not None:
                loaded = await sub_context_loader(unit)
                if isinstance(loaded, dict):
                    if loaded.get("tender_context") is not None:
                        unit_tender_ctx = str(loaded["tender_context"])
                    if loaded.get("tender_raw_text") is not None:
                        unit_tender_raw = str(loaded["tender_raw_text"])
                    if "scoped_context" in loaded:
                        unit_scoped_ctx = loaded["scoped_context"]
                    if loaded.get("score_items") is not None:
                        unit_scores = loaded["score_items"]
                    if loaded.get("star_items") is not None:
                        unit_stars = loaded["star_items"]
                    if loaded.get("kb_context"):
                        unit_kb_ctx = str(loaded["kb_context"])

            await _emit_target_progress(idx + 1, sub_title, "generating")
            leaf_body = ""
            leaf_prepared: dict[str, Any] = {}
            for attempt in range(max(0, int(max_leaf_retries)) + 1):
                if cancel_event is not None and cancel_event.is_set():
                    raise asyncio.CancelledError("任务已取消")
                retry_hint = ""
                if attempt > 0:
                    if sub_title not in retried_sections:
                        retried_sections.append(sub_title)
                    await _emit_target_progress(idx + 1, sub_title, f"retrying_{attempt}")
                    retry_hint = (
                        f"【缺漏小节自动补齐重试（第{attempt}次）】前次生成遗漏了「{sub_title}」，"
                        f"请务必围绕「{sub_title}」完整输出符合招标格式要求的实质正文/表格，不得留空或仅重复标题。"
                    )
                leaf_prepared = self.prepare_leaf_context(
                    mode=mode,
                    chapter_title=chapter_title,
                    unit=unit,
                    all_unit_titles=all_unit_titles,
                    tender_context=unit_tender_ctx,
                    tender_raw_text=unit_tender_raw,
                    kb_context=unit_kb_ctx,
                    score_items=unit_scores,
                    star_items=unit_stars,
                    user_supplement=user_supplement,
                    written_summaries=written_summaries,
                    revision_instruction=rev_text,
                    existing_content=unit_existing,
                    revision_history=revision_history,
                    per_section_words=per_section_words,
                    company_context=company_context,
                    is_dark_bid=is_dark_bid,
                    cert_plan=effective_cert_plan,
                    json_output=hasattr(ctx.llm, "collect_json"),
                    include_selfcheck=False,
                    retry_hint=retry_hint,
                    outline_tree=outline_tree,
                    outline_manifest=effective_outline_manifest,
                    project_info=project_info,
                    scoped_context=unit_scoped_ctx,
                    is_chapter_leaf_rewrite=False,
                )
                temperature, max_tokens = resolve_content_llm_params(
                    ctx.llm, mode, leaf_prepared["leaf_words"], explicit_temp
                )
                try:
                    raw_body = await self._invoke_leaf_llm(
                        ctx.llm,
                        leaf_prepared["messages"],
                        temperature=temperature,
                        max_tokens=max_tokens,
                    )
                    clean_body, _ = extract_selfcheck_block(raw_body)
                    clean_body = strip_duplicate_section_heading(
                        clean_body,
                        sub_title,
                        unit["formatted_heading"],
                        chapter_title=chapter_title,
                    )
                    clean_body = strip_disallowed_illustrations(clean_body, leaf_type)
                    clean_body = normalize_generated_placeholders(clean_body, is_dark_bid=is_dark_bid)
                    if is_valid_leaf_body(clean_body, leaf_type):
                        leaf_body = clean_body
                        break
                except asyncio.CancelledError:
                    raise
                except Exception as leaf_exc:
                    if is_fatal_llm_error(leaf_exc):
                        raise
                    logger.warning(
                        f"[定向多小节生成] 《{chapter_title}》目标小节 {idx + 1}/{total_targets}「{sub_title}」"
                        f"第 {attempt + 1} 次尝试异常: {leaf_exc}"
                    )

            if not is_valid_leaf_body(leaf_body, leaf_type):
                missing_sections.append(sub_title)
                continue

            if not is_dark_bid:
                forbidden_certs = leaf_prepared.get("forbidden_certs") or {}
                leaf_body, reps = deduplicate_cert_placeholders_in_text(
                    leaf_body,
                    seen_keys=seen_cert_keys,
                    forbidden_slot_to_owner=forbidden_certs,
                    current_section_title=sub_title,
                    seen_owner_map=seen_cert_owners,
                )
                if reps:
                    all_cert_replacements.extend(reps)
            leaf_body = strip_disallowed_illustrations(leaf_body, leaf_type).strip()

            splice_res = replace_or_insert_subsection(
                working_full_md,
                outline_node,
                sub_id,
                leaf_body,
                chapter_title=chapter_title,
            )
            working_full_md = splice_res["content"]
            updated_sub_ids.append(sub_id)
            compact = re.sub(r"\s+", " ", leaf_body)[:140]
            if compact:
                written_summaries.append(f"- {sub_title}: {compact}")
            await _emit_target_progress(idx + 1, sub_title, "done")

        return {
            "content": working_full_md,
            "word_count": len(working_full_md.strip()),
            "sectioned": True,
            "targeted_subsections": [str(u["sub_node_id"]) for u in target_units],
            "updated_sub_node_ids": updated_sub_ids,
            "targeted_source": target_source,
            "section_count": len(updated_sub_ids),
            "expected_section_count": total_targets,
            "completeness": {
                "expected_sections": total_targets,
                "completed_sections": len(updated_sub_ids),
                "retried_sections": retried_sections,
                "missing_sections": missing_sections,
                "complete": len(missing_sections) == 0,
            },
            "cert_dedup_replacements": all_cert_replacements,
            "illustration_suggestions": [],
        }

    async def execute(self, ctx: SkillContext) -> SkillResult:
        mode = str(ctx.parameters.get("mode", "A")).strip().upper() or "A"
        chapter_title = ctx.parameters.get("chapter_title", "")
        chapter_outline = ctx.parameters.get("chapter_outline", "")
        tender_context = ctx.parameters.get("tender_context", "")
        tender_raw_text = str(ctx.parameters.get("tender_raw_text") or "")
        outline_tree = ctx.parameters.get("outline_tree")
        outline_manifest = str(ctx.parameters.get("outline_manifest") or "")
        project_info = ctx.parameters.get("project_info")
        scoped_context = ctx.parameters.get("scoped_context")
        cert_plan = ctx.parameters.get("cert_plan")
        chapter_type_param = ctx.parameters.get("chapter_type")
        score_items = ctx.parameters.get("score_items")
        star_items = ctx.parameters.get("star_items") or ctx.parameters.get("mandatory_requirements")
        if not isinstance(score_items, list):
            score_items = []
        if not isinstance(star_items, list):
            star_items = []

        # 解析章节节点与目标字数
        outline_node: dict | None = None
        if isinstance(chapter_outline, dict):
            outline_node = chapter_outline
            chapter_outline = json.dumps(chapter_outline, ensure_ascii=False)
        elif isinstance(chapter_outline, str) and chapter_outline.strip().startswith("{"):
            try:
                parsed_n = json.loads(chapter_outline)
                if isinstance(parsed_n, dict):
                    outline_node = parsed_n
            except Exception:
                outline_node = None

        strong_type = _classify_strong_title_type(chapter_title)
        if chapter_type_param and str(chapter_type_param).strip().lower() in SECTION_SKELETONS:
            cand_type = str(chapter_type_param).strip().lower()
            if strong_type == "cover":
                resolved_type = "cover"
            elif cand_type == "tech" and strong_type is not None:
                resolved_type = strong_type
            else:
                resolved_type = cand_type
        else:
            resolved_type = classify_chapter_type(chapter_title, outline_node)

        raw_wc = ctx.parameters.get("word_count")
        word_count_target = (
            int(raw_wc)
            if raw_wc is not None and int(raw_wc) > 0
            else estimate_chapter_target_words(chapter_title, outline_node, resolved_type)
        )

        user_supplement = str(
            ctx.parameters.get("user_supplement")
            if ctx.parameters.get("user_supplement") is not None
            else (ctx.parameters.get("supplement") or "")
        )
        revision_instruction = str(ctx.parameters.get("revision_instruction") or "")
        existing_content = str(ctx.parameters.get("existing_content") or "")
        raw_target_sub_ids = ctx.parameters.get("target_sub_node_ids")
        target_sub_node_ids: list[str] | None = None
        if isinstance(raw_target_sub_ids, (list, tuple)):
            cleaned_tids = [str(x).strip() for x in raw_target_sub_ids if str(x or "").strip()]
            if cleaned_tids:
                target_sub_node_ids = cleaned_tids
        elif isinstance(raw_target_sub_ids, str) and raw_target_sub_ids.strip():
            cleaned_tids = [s.strip() for s in raw_target_sub_ids.split(",") if s.strip()]
            if cleaned_tids:
                target_sub_node_ids = cleaned_tids
        pre_seen_cert_keys = ctx.parameters.get("pre_seen_cert_keys")
        pre_seen_cert_owners = ctx.parameters.get("pre_seen_cert_owners")
        sub_context_loader = ctx.parameters.get("sub_context_loader")
        raw_revision_history = ctx.parameters.get("revision_history")
        revision_history = (
            list(raw_revision_history)
            if isinstance(raw_revision_history, (list, tuple))
            else None
        )
        enable_illustration = ctx.parameters.get("enable_illustration", False)
        raw_provider = str(ctx.parameters.get("illustration_provider", "") or "").strip()
        illustration_provider = "" if raw_provider.lower() == "default" else raw_provider
        illustration_model = str(ctx.parameters.get("illustration_model", "") or "").strip()
        illustration_size = ctx.parameters.get("illustration_size", "landscape_16_9")
        remove_watermark = bool(ctx.parameters.get("remove_watermark", True))
        company_context = str(ctx.parameters.get("company_context") or "")
        is_dark_bid = bool(ctx.parameters.get("is_dark_bid", False))
        section_progress_cb = ctx.parameters.get("section_progress_callback")
        cancel_event = ctx.parameters.get("cancel_event")
        max_leaf_retries = int(ctx.parameters.get("max_leaf_retries", 2) or 2)

        # 偏离表章节：若有全量 star_items 且未传修改重写指令或指定小节，可确定性生成完整点对点偏离表（无 12 条上限）
        if (
            resolved_type == "deviation"
            and star_items
            and not revision_instruction.strip()
            and not target_sub_node_ids
            and ctx.parameters.get("deterministic_deviation", False)
        ):
            table_md = build_deviation_table_markdown(star_items)
            lint_res = lint_bid_text(table_md)
            selfcheck_res = verify_chapter_selfcheck(
                table_md, score_items=score_items, star_items=star_items
            )
            return SkillResult(
                success=True,
                data={
                    "content": table_md,
                    "word_count": len(table_md.strip()),
                    "chapter_type": resolved_type,
                    "lint": lint_res,
                    "selfcheck": selfcheck_res,
                    "illustration_suggestions": [],
                },
            )

        # A/B 模式接通知识库：调用方未显式注入 kb_context 时全局检索兜底
        kb_context = ctx.parameters.get("kb_context", "") or ""
        if mode in ("A", "B") and not kb_context:
            from services.generate.skills.knowledge_assist_skill import (
                format_kb_context,
                search_all_knowledge,
            )

            query = f"{chapter_title} {str(chapter_outline)[:500]}".strip()
            kb_context = format_kb_context(await search_all_knowledge(query, top_k=5))

        if mode == "B" and not kb_context:
            return SkillResult(success=False, error=NO_KB_ERROR)

        # 0) 优先检测是否命中多小节局部定向生成/重写（显式 target_sub_node_ids 或自然语言点名特定小节）
        from services.generate.subsection_ops import (
            collect_subsection_units,
            extract_leaf_unit_existing_contents,
            resolve_target_subsection_units,
        )

        target_resolution = (
            resolve_target_subsection_units(
                outline_node,
                target_sub_node_ids=target_sub_node_ids,
                revision_instruction=revision_instruction,
            )
            if (isinstance(outline_node, dict) and ctx.parameters.get("allow_sectioned", True))
            else {"is_targeted": False, "target_units": [], "target_sub_node_ids": [], "source": "none"}
        )
        is_targeted_subs = bool(target_resolution.get("is_targeted"))

        # 只要存在 >=2 个子目录/叶子节点：首次生成走逐节模式；
        # 按意见重写已有正文时，若能按叶子标题匹配到至少一半以上非空子节，同样保持逐节重写（带各自旧正文），杜绝长章截断缩水！
        units = collect_generation_units(outline_node)
        children = (
            [c for c in (outline_node.get("children") or []) if isinstance(c, dict)]
            if isinstance(outline_node, dict)
            else []
        )
        is_targeted_rewrite = bool(revision_instruction.strip() and existing_content.strip())
        leaf_existing_map: dict[int, str] = {}
        leaf_existing_preamble = ""
        if (
            not is_targeted_subs
            and len(units) >= 2
            and is_targeted_rewrite
            and ctx.parameters.get("allow_sectioned", True)
        ):
            leaf_match = extract_leaf_unit_existing_contents(existing_content, outline_node, units)
            if leaf_match["can_leaf_rewrite"]:
                leaf_existing_map = leaf_match["by_index"]
                leaf_existing_preamble = leaf_match["preamble"]

        used_sectioned = False
        used_targeted_subs = False
        chapter_allows_illust = resolved_type in ILLUSTRATION_ALLOWED_TYPES

        effective_outline_manifest = outline_manifest.strip()
        if not effective_outline_manifest:
            manifest_src = (
                outline_tree
                if outline_tree is not None
                else ({"chapters": [outline_node]} if isinstance(outline_node, dict) else None)
            )
            if manifest_src is not None:
                effective_outline_manifest = format_outline_directory_manifest(
                    manifest_src, current_chapter_title=chapter_title
                )

        if is_targeted_subs and isinstance(outline_node, dict):
            used_sectioned = True
            used_targeted_subs = True
            target_units = list(target_resolution["target_units"])
            all_sub_units = collect_subsection_units(outline_node)
            chapter_allows_illust = any(
                u["chapter_type"] in ILLUSTRATION_ALLOWED_TYPES for u in all_sub_units
            )
            per_sec = max(600, word_count_target // max(len(all_sub_units), 1))
            result = await self.generate_targeted_subsections(
                ctx,
                mode=mode,
                chapter_title=chapter_title,
                outline_node=outline_node,
                target_units=target_units,
                existing_content=existing_content,
                tender_context=tender_context,
                tender_raw_text=tender_raw_text,
                kb_context=kb_context,
                score_items=score_items,
                star_items=star_items,
                user_supplement=user_supplement,
                revision_instruction=revision_instruction,
                revision_history=revision_history,
                per_section_words=per_sec,
                company_context=company_context,
                is_dark_bid=is_dark_bid,
                outline_tree=outline_tree,
                cert_plan=cert_plan,
                max_leaf_retries=max_leaf_retries,
                section_progress_callback=section_progress_cb,
                cancel_event=cancel_event,
                pre_seen_cert_keys=pre_seen_cert_keys,
                pre_seen_cert_owners=pre_seen_cert_owners,
                outline_manifest=effective_outline_manifest,
                project_info=project_info,
                scoped_context=scoped_context,
                target_source=str(target_resolution.get("source") or "explicit"),
                sub_context_loader=sub_context_loader,
            )
            if int(result.get("section_count") or 0) <= 0:
                return SkillResult(
                    success=False,
                    error="选中的目标小节未能生成有效正文，请重试",
                )
        elif (
            len(units) >= 2
            and (not is_targeted_rewrite or bool(leaf_existing_map))
            and ctx.parameters.get("allow_sectioned", True)
        ):
            used_sectioned = True
            chapter_allows_illust = any(
                u["chapter_type"] in ILLUSTRATION_ALLOWED_TYPES for u in units
            )
            per_sec = max(600, word_count_target // max(len(units), 1))
            result = await self.generate_by_sections(
                ctx,
                mode=mode,
                chapter_title=chapter_title,
                children=children,
                chapter_type=resolved_type,
                tender_context=tender_context,
                kb_context=kb_context,
                score_items=score_items,
                star_items=star_items,
                user_supplement=user_supplement,
                revision_instruction=revision_instruction,
                revision_history=revision_history,
                per_section_words=per_sec,
                company_context=company_context,
                is_dark_bid=is_dark_bid,
                outline_node=outline_node,
                tender_raw_text=tender_raw_text,
                outline_tree=outline_tree,
                cert_plan=cert_plan,
                max_leaf_retries=max_leaf_retries,
                section_progress_callback=section_progress_cb,
                cancel_event=cancel_event,
                outline_manifest=effective_outline_manifest,
                project_info=project_info,
                existing_leaf_contents=leaf_existing_map or None,
                existing_preamble=leaf_existing_preamble,
                scoped_context=scoped_context,
            )
        else:
            # 单节生成路径：自动提取招标附件原表模板 + 注入同册证照去重约束
            template_snippet = ""
            if resolved_type in TEMPLATE_DRIVEN_TYPES or (
                isinstance(outline_node, dict) and outline_node.get("format_locked")
            ):
                template_snippet = extract_tender_attachment_template(
                    tender_raw_text or tender_context,
                    chapter_title,
                    max_chars=3500,
                )

            effective_cert_plan = cert_plan
            if effective_cert_plan is None and outline_tree is not None and not is_dark_bid:
                effective_cert_plan = plan_cert_ownership(outline_tree)
            allowed_certs: list[str] = []
            forbidden_certs: dict[str, str] = {}
            if not is_dark_bid and effective_cert_plan:
                allowed_certs, forbidden_certs, _ = get_section_cert_constraints(
                    effective_cert_plan, chapter_title
                )

            effective_project_info = project_info
            if not effective_project_info and (tender_raw_text or tender_context) and PROJECT_FACTS_HEADER not in tender_context:
                inferred = extract_known_project_facts(tender_text=tender_raw_text or tender_context)
                if inferred:
                    effective_project_info = inferred

            try:
                messages = self.build_messages(
                    mode,
                    chapter_title,
                    chapter_outline,
                    tender_context,
                    kb_context,
                    word_count_target,
                    json_output=True,
                    user_supplement=user_supplement,
                    revision_instruction=revision_instruction,
                    existing_content=existing_content,
                    revision_history=revision_history,
                    chapter_type=resolved_type,
                    score_items=score_items,
                    star_items=star_items,
                    company_context=company_context,
                    is_dark_bid=is_dark_bid,
                    tender_template_snippet=template_snippet,
                    allowed_cert_slots=allowed_certs,
                    forbidden_cert_slots=forbidden_certs,
                    allow_illustration_placeholder=(resolved_type in ILLUSTRATION_ALLOWED_TYPES),
                    outline_manifest=effective_outline_manifest,
                    project_info=effective_project_info,
                    scoped_context=scoped_context,
                )
            except ValueError as e:
                return SkillResult(success=False, error=str(e))

            temperature, max_tokens = resolve_content_llm_params(
                ctx.llm, mode, word_count_target, ctx.parameters.get("temperature")
            )
            call_kwargs: dict[str, Any] = {"messages": messages, "max_tokens": max_tokens}
            if temperature is not None:
                call_kwargs["temperature"] = temperature
            result = await ctx.llm.collect_json(**call_kwargs)

            if isinstance(result, dict):
                raw_single = str(result.get("content") or "")
                single_clean, single_sc = extract_selfcheck_block(raw_single)
                single_clean = strip_disallowed_illustrations(single_clean, resolved_type)
                single_clean = normalize_generated_placeholders(single_clean, is_dark_bid=is_dark_bid)
                if not is_dark_bid and forbidden_certs:
                    single_clean, reps = deduplicate_cert_placeholders_in_text(
                        single_clean,
                        forbidden_slot_to_owner=forbidden_certs,
                        current_section_title=chapter_title,
                    )
                    if reps:
                        result = dict(result)
                        result["cert_dedup_replacements"] = reps
                result = dict(result)
                result["content"] = single_clean
                if single_sc and not isinstance(result.get("selfcheck"), dict):
                    result["selfcheck"] = single_sc

        if not isinstance(result, dict):
            return SkillResult(success=False, error=f"模型返回格式异常: {result!r:.200}")

        raw_body = str(result.get("content") or "")
        if used_targeted_subs:
            clean_body = raw_body
            inline_sc = None
        else:
            clean_body, inline_sc = extract_selfcheck_block(raw_body)
            if not used_sectioned:
                clean_body = strip_disallowed_illustrations(clean_body, resolved_type)
            clean_body = normalize_generated_placeholders(clean_body, is_dark_bid=is_dark_bid)
        model_sc = result.get("selfcheck") if isinstance(result.get("selfcheck"), dict) else inline_sc

        result = dict(result)
        result["content"] = clean_body
        result["word_count"] = len(clean_body.strip())
        result["chapter_type"] = resolved_type
        result["lint"] = lint_bid_text(clean_body)
        if score_items or star_items or model_sc:
            result["selfcheck"] = verify_chapter_selfcheck(
                clean_body,
                score_items=score_items,
                star_items=star_items,
                model_selfcheck=model_sc,
            )

        if enable_illustration and chapter_title and chapter_allows_illust:
            return await self._add_illustration(
                SkillResult(success=True, data=result), ctx, chapter_title,
                illustration_provider, illustration_size,
                model=illustration_model,
                remove_watermark=remove_watermark,
            )
        return SkillResult(success=True, data=result)

    async def _add_illustration(
        self,
        content_result: SkillResult,
        ctx: SkillContext,
        chapter_title: str,
        provider: str,
        image_size: str,
        model: str = "",
        remove_watermark: bool = True,
    ) -> SkillResult:
        try:
            from services.generate.skills.ai_image_skill import AiImageSkill

            normalized_provider = (
                "" if (provider or "").strip().lower() in ("", "default") else provider.strip()
            )
            image_params: dict[str, object] = {
                "prompt": f"Professional illustration for bidding document section: {chapter_title}",
                "provider_id": normalized_provider,
                "provider": normalized_provider,
                "image_size": image_size,
                "remove_watermark": remove_watermark,
                "chapter_title": chapter_title,
                "style_hint": "professional,business,technical,clean,diagram",
            }
            if (model or "").strip():
                image_params["model"] = model.strip()

            image_skill = AiImageSkill()
            image_ctx = SkillContext(
                project_id=ctx.project_id,
                db=ctx.db,
                llm=ctx.llm,
                parameters=image_params,
            )
            image_result = await image_skill.safe_execute(image_ctx)

            if image_result.success and image_result.data:
                if not content_result.data:
                    content_result.data = {}
                content_result.data["illustration"] = {
                    "image_url": image_result.data.get("image_url", ""),
                    "base64": image_result.data.get("base64", ""),
                    "provider": image_result.data.get("provider", ""),
                    "provider_id": image_result.data.get("provider_id", ""),
                    "provider_name": image_result.data.get("provider_name", ""),
                    "model": image_result.data.get("model", ""),
                    "image_protocol": image_result.data.get("image_protocol", ""),
                    "watermark_removed": image_result.data.get("watermark_removed", False),
                    "prompt": image_result.data.get("prompt", ""),
                }
            else:
                logger.info(f"Illustration generation skipped for '{chapter_title}': {image_result.error}")
                if not content_result.data:
                    content_result.data = {}
                content_result.data["illustration"] = None

        except Exception as e:
            logger.warning(f"Illustration generation failed for '{chapter_title}': {e}")
            if not content_result.data:
                content_result.data = {}
            content_result.data["illustration"] = None

        return content_result
