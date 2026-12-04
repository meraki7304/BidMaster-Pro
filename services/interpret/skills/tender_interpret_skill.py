from __future__ import annotations

import asyncio
import re

from core.skill_engine.base import Skill, SkillContext, SkillResult
from services.interpret.skills.key_points_skill import (
    build_topic_context,
    parse_document_blocks,
    scan_redline_lines,
    scan_starred_lines,
)

DIMENSIONS = [
    {
        "id": "project_info",
        "name": "项目信息",
        "prompt": "提取项目基本信息",
        "schema": {
            "project_name": "项目名称",
            "project_code": "项目编号/招标编号",
            "lot_no": "标段/包号（无分包时填null）",
            "procurement_method": "采购方式（公开招标/竞争性谈判/询价/单一来源等）",
            "budget_amount": "预算金额（含单位）",
            "max_limit_price": "最高限价/控制价及分项限价（含单位）",
            "procurement_unit": "采购人/招标人名称",
            "agency_name": "招标代理机构名称",
            "delivery_period": "工期/交货期/服务期",
            "project_location": "实施/交货地点",
            "sme_policy": "中小企业/监狱/残疾人扶持政策（是否专门面向及价格扣除比例）",
            "consortium_allowed": "是否接受联合体投标及要求",
            "import_allowed": "是否允许进口产品参与",
            "site_survey": "现场踏勘/标前答疑安排",
            "project_overview": "项目概况简述",
        },
    },
    {
        "id": "buyer_info",
        "name": "甲方信息",
        "prompt": "提取采购单位详细信息",
        "schema": {
            "unit_name": "采购单位名称",
            "address": "单位地址",
            "contact_person": "联系人",
            "contact_phone": "联系电话",
            "supervisor_dept": "主管部门",
        },
    },
    {
        "id": "qualification",
        "name": "资格要求",
        "prompt": "提取投标人资格要求",
        "schema": {
            "qualification_level": "资质等级要求",
            "registered_capital": "注册资金要求",
            "performance_requirement": "业绩要求",
            "personnel_requirement": "人员要求（项目经理等）",
            "equipment_requirement": "设备要求",
            "other_requirements": "其他资格要求",
        },
    },
    {
        "id": "technical",
        "name": "技术需求",
        "prompt": "提取技术参数、采购标的清单和实施服务要求",
        "schema": {
            "procurement_items": "核心采购标的/货物/模块清单（含名称、数量、单位、核心要求）",
            "technical_parameters": "主要技术参数列表",
            "technical_standards": "技术标准/规范",
            "deliverables": "交付物/成果清单",
            "team_requirements": "实施团队与驻场人员要求",
            "sla_and_training": "培训、售后运维与SLA要求",
            "service_requirements": "服务要求",
            "acceptance_criteria": "验收标准",
            "mandatory_params": "★▲标记的强制性参数",
        },
    },
    {
        "id": "scoring",
        "name": "评分细则",
        "prompt": "提取评分标准和权重",
        "schema": {
            "evaluation_method": "评标方法（综合评分法/最低评标价法等）",
            "business_weight": "商务分权重",
            "technical_weight": "技术分权重",
            "price_weight": "价格分权重",
            "scoring_items": "各项评分细则列表（每项含name、score数字满分值和description评判细则）",
        },
    },
    {
        "id": "disqualification",
        "name": "废标红线",
        "prompt": "提取废标条款和实质性要求",
        "schema": {
            "substantive_requirements": "实质性响应要求",
            "mandatory_conditions": "强制性条件",
            "disqualification_clauses": "废标条款列表（每项含description和clause_number）",
        },
    },
    {
        "id": "deposit",
        "name": "保证金",
        "prompt": "提取投标保证金、履约保证金及代理服务费信息",
        "schema": {
            "amount": "投标保证金金额",
            "payment_method": "缴纳形式（转账/保函等）",
            "deadline": "缴纳截止时间",
            "refund_conditions": "退还条件",
            "performance_bond": "履约保证金金额/比例与形式",
            "agency_fee": "招标代理服务费收费标准与承担方",
        },
    },
    {
        "id": "opening",
        "name": "开标要求",
        "prompt": "提取开标、投标有效期、份数装订及样品演示要求",
        "schema": {
            "opening_time": "开标时间",
            "opening_location": "开标地点",
            "bid_validity": "投标有效期",
            "copies_and_sealing": "正副本份数、电子/纸质递交及分册装订要求",
            "sample_or_demo": "样品递交/现场演示/述标答辩要求",
            "sealing_requirements": "密封要求",
            "submission_method": "递交方式",
            "submission_deadline": "投标截止时间",
        },
    },
    {
        "id": "evaluation",
        "name": "评标办法",
        "prompt": "提取评标方法和流程",
        "schema": {
            "method": "评标方法",
            "committee_composition": "评标委员会组成",
            "evaluation_process": "评标流程步骤列表",
        },
    },
    {
        "id": "commercial",
        "name": "商务评分",
        "prompt": "提取商务评分项",
        "schema": {
            "qualification_score": "企业资质评分",
            "performance_score": "业绩评分",
            "financial_score": "财务状况评分",
            "reputation_score": "信誉评分",
            "other_items": "其他商务评分项",
        },
    },
    {
        "id": "contract",
        "name": "合同条款",
        "prompt": "提取合同主要条款（含交货进度、知识产权与保密条款）",
        "schema": {
            "payment_terms": "付款方式",
            "delivery_and_schedule": "交货/服务进度节点",
            "breach_liability": "违约责任",
            "warranty_period": "质保期",
            "acceptance_standard": "验收标准",
            "ip_and_confidentiality": "知识产权与保密条款",
            "dispute_resolution": "争议解决方式",
        },
    },
    {
        "id": "risk",
        "name": "风险提示",
        "prompt": "识别招标文件中的风险点",
        "schema": {
            "exclusivity_clauses": "排他性条款",
            "biased_scoring": "倾向性评分",
            "unreasonable_requirements": "不合理要求",
            "potential_risks": "潜在风险列表（每项含description和type）",
        },
    },
    {
        "id": "competition",
        "name": "竞争态势",
        "prompt": "分析竞争态势",
        "schema": {
            "potential_competitors": "潜在竞争对手类型",
            "market_pattern": "市场格局分析",
            "competitive_advantages": "竞争优势点",
        },
    },
    {
        "id": "timeline",
        "name": "时间节点",
        "prompt": "提取所有关键时间节点",
        "schema": {
            "announcement_date": "公告日期",
            "clarification_deadline": "答疑/澄清截止日期",
            "bid_deadline": "投标截止日期",
            "opening_date": "开标日期",
            "contract_signing_date": "合同签订日期",
        },
    },
    {
        "id": "contacts",
        "name": "关键联系人",
        "prompt": "提取各方联系人信息",
        "schema": {
            "buyer_contact_person": "采购人联系人",
            "buyer_contact_info": "采购人联系方式",
            "agency_contact_person": "代理机构联系人",
            "agency_contact_info": "代理机构联系方式",
            "technical_contact_person": "技术联系人",
            "technical_contact_info": "技术联系方式",
        },
    },
]

_CAMEL_TO_SNAKE_RE = re.compile(r"(?<!^)(?=[A-Z])")

_DIMENSION_KEY_MAP: dict[str, dict[str, str]] = {}
for _dim in DIMENSIONS:
    _key_map: dict[str, str] = {}
    for _k in _dim["schema"]:
        _key_map[_k] = _k
        _snake = _CAMEL_TO_SNAKE_RE.sub("_", _k).lower()
        if _snake != _k:
            _key_map[_snake] = _k
        _key_map[_k.lower()] = _k
    _DIMENSION_KEY_MAP[_dim["id"]] = _key_map

_CHINESE_KEY_MAP: dict[str, dict[str, str]] = {
    "project_info": {
        "项目名称": "project_name", "项目编号": "project_code", "招标编号": "project_code",
        "标段": "lot_no", "标段号": "lot_no", "包号": "lot_no", "分包号": "lot_no", "标包": "lot_no",
        "采购方式": "procurement_method", "预算金额": "budget_amount",
        "最高限价": "max_limit_price", "控制价": "max_limit_price", "最高投标限价": "max_limit_price",
        "拦标价": "max_limit_price", "分项限价": "max_limit_price",
        "采购人": "procurement_unit", "招标人": "procurement_unit",
        "采购人信息": "procurement_unit",
        "招标代理机构": "agency_name", "代理机构": "agency_name", "采购代理机构": "agency_name",
        "工期": "delivery_period", "交货期": "delivery_period", "服务期": "delivery_period",
        "工期/交货期/服务期": "delivery_period", "交付期": "delivery_period",
        "实施地点": "project_location", "交货地点": "project_location", "项目地点": "project_location",
        "实施/交货地点": "project_location",
        "中小企业政策": "sme_policy", "中小企业扶持政策": "sme_policy", "中小企业": "sme_policy",
        "联合体": "consortium_allowed", "联合体要求": "consortium_allowed", "是否接受联合体": "consortium_allowed",
        "进口产品": "import_allowed", "进口产品要求": "import_allowed", "是否允许进口": "import_allowed",
        "现场踏勘": "site_survey", "踏勘现场": "site_survey", "现场踏勘/答疑": "site_survey",
        "项目概况": "project_overview",
    },
    "buyer_info": {
        "单位名称": "unit_name", "采购单位名称": "unit_name", "地址": "address",
        "联系人": "contact_person", "联系电话": "contact_phone", "主管部门": "supervisor_dept",
        "procurementUnitName": "unit_name", "procurementUnitAddress": "address",
        "contactPerson": "contact_person", "contactInformation": "contact_phone",
        "principalDepartment": "supervisor_dept",
    },
    "qualification": {
        "资质等级": "qualification_level", "注册资金": "registered_capital",
        "业绩要求": "performance_requirement", "人员要求": "personnel_requirement",
        "设备要求": "equipment_requirement", "其他要求": "other_requirements",
        "项目经理": "personnel_requirement", "其他人员": "other_requirements",
    },
    "technical": {
        "采购标的": "procurement_items", "货物清单": "procurement_items", "设备清单": "procurement_items",
        "采购清单": "procurement_items", "采购标的/货物清单": "procurement_items",
        "技术参数": "technical_parameters", "技术标准": "technical_standards",
        "交付物": "deliverables", "交付物清单": "deliverables", "成果清单": "deliverables",
        "团队要求": "team_requirements", "团队与人员要求": "team_requirements",
        "驻场人员": "team_requirements", "人员配置": "team_requirements",
        "培训与售后运维SLA": "sla_and_training", "售后运维": "sla_and_training",
        "运维SLA": "sla_and_training", "培训要求": "sla_and_training", "SLA": "sla_and_training",
        "服务要求": "service_requirements", "验收标准": "acceptance_criteria",
        "强制性参数": "mandatory_params", "CA证书": "mandatory_params",
        "CA_certificate": "mandatory_params",
    },
    "scoring": {
        "评标方法": "evaluation_method", "商务分权重": "business_weight",
        "技术分权重": "technical_weight", "价格分权重": "price_weight",
        "评分细则": "scoring_items", "evaluation细则": "scoring_items",
        "business_weight": "business_weight", "technical_weight": "technical_weight",
        "price_weight": "price_weight",
        "评分标准": "scoring_items", "评分项": "scoring_items", "分数": "scoring_items",
        "分值": "scoring_items", "评分因素": "scoring_items", "评分内容": "scoring_items",
        "总分数": "scoring_items", "总分": "scoring_items", "商务分": "business_weight",
        "技术分": "technical_weight", "价格分": "price_weight", "报价分": "price_weight",
    },
    "disqualification": {
        "实质性要求": "substantive_requirements", "强制性条件": "mandatory_conditions",
        "废标条款": "disqualification_clauses",
        "non_compliance_will_be_disqualified": "disqualification_clauses",
    },
    "deposit": {
        "金额": "amount", "缴纳形式": "payment_method", "截止时间": "deadline",
        "退还条件": "refund_conditions",
        "履约保证金": "performance_bond", "履约保函": "performance_bond",
        "招标代理服务费": "agency_fee", "代理服务费": "agency_fee", "中标服务费": "agency_fee",
        "bidBondAmount": "amount", "bidBondPaymentForm": "payment_method",
        "bidBondDeadline": "deadline", "bidBondRefundConditions": "refund_conditions",
    },
    "opening": {
        "开标时间": "opening_time", "开标地点": "opening_location",
        "投标有效期": "bid_validity", "有效期": "bid_validity",
        "份数与分册装订要求": "copies_and_sealing", "正副本份数": "copies_and_sealing",
        "分册装订": "copies_and_sealing", "装订要求": "copies_and_sealing",
        "样品/演示/述标要求": "sample_or_demo", "样品要求": "sample_or_demo",
        "现场演示": "sample_or_demo", "述标答辩": "sample_or_demo",
        "密封要求": "sealing_requirements", "递交方式": "submission_method",
        "投标截止时间": "submission_deadline",
        "bidOpeningTime": "opening_time", "bidOpeningLocation": "opening_location",
        "sealingRequirements": "sealing_requirements",
        "submissionMethod": "submission_method",
    },
    "evaluation": {
        "评标方法": "method", "委员会组成": "committee_composition",
        "评标流程": "evaluation_process",
        "评标委员会组成": "committee_composition",
    },
    "commercial": {
        "企业资质分": "qualification_score", "资质评分": "qualification_score",
        "业绩分": "performance_score", "业绩评分": "performance_score",
        "财务状况分": "financial_score", "财务评分": "financial_score",
        "信誉分": "reputation_score", "信誉评分": "reputation_score",
        "其他评分项": "other_items",
    },
    "contract": {
        "付款方式": "payment_terms",
        "交货/服务进度要求": "delivery_and_schedule", "交货进度": "delivery_and_schedule",
        "服务进度": "delivery_and_schedule", "进度节点": "delivery_and_schedule",
        "违约责任": "breach_liability",
        "质保期": "warranty_period", "验收标准": "acceptance_standard",
        "知识产权与保密条款": "ip_and_confidentiality", "知识产权": "ip_and_confidentiality",
        "保密条款": "ip_and_confidentiality",
        "争议解决方式": "dispute_resolution", "争议解决": "dispute_resolution",
    },
    "risk": {
        "排他性条款": "exclusivity_clauses", "倾向性评分": "biased_scoring",
        "不合理要求": "unreasonable_requirements", "潜在风险": "potential_risks",
    },
    "competition": {
        "潜在竞争对手": "potential_competitors", "市场格局": "market_pattern",
        "竞争优势": "competitive_advantages",
        "market_market_pattern": "market_pattern",
    },
    "timeline": {
        "公告日期": "announcement_date", "答疑截止": "clarification_deadline",
        "澄清截止": "clarification_deadline", "投标截止": "bid_deadline",
        "开标日期": "opening_date", "合同签订": "contract_signing_date",
        "answer疑问截止_date": "clarification_deadline",
    },
    "contacts": {
        "采购人联系人": "buyer_contact_person", "采购人联系方式": "buyer_contact_info",
        "代理机构联系人": "agency_contact_person", "代理机构联系方式": "agency_contact_info",
        "技术联系人": "technical_contact_person", "技术联系方式": "technical_contact_info",
        "procuring_entity_contact_person": "buyer_contact_person",
        "procuring_entity_contact_info": "buyer_contact_info",
    },
}


def _normalize_key(dim_id: str, key: str) -> str:
    key = key.strip().strip(":：")
    if not key:
        return key
    dim_key_map = _DIMENSION_KEY_MAP.get(dim_id, {})
    if key in dim_key_map:
        return dim_key_map[key]
    cn_map = _CHINESE_KEY_MAP.get(dim_id, {})
    if key in cn_map:
        return cn_map[key]
    snake = _CAMEL_TO_SNAKE_RE.sub("_", key).lower()
    if snake in dim_key_map:
        return dim_key_map[snake]
    if key.lower() in dim_key_map:
        return dim_key_map[key.lower()]
    return key


def _clean_value(value):
    if isinstance(value, str):
        # 只折叠非数字字符的异常重复；数字重复是合法值（如 100000 元），不能破坏
        value = re.sub(r"([^\d])\1{3,}", r"\1", value)
        value = re.sub(r"[zZ]{2,}", "", value)
        value = re.sub(r"D\d+D\d*", "", value)
        value = value.strip()
        if value and len(value) <= 1 and not value.isalnum():
            return None
    elif isinstance(value, dict):
        return {_normalize_key("", k): _clean_value(v) for k, v in value.items()}
    elif isinstance(value, list):
        return [_clean_value(item) for item in value]
    return value


def _is_empty_value(value) -> bool:
    return value is None or value == "" or value == [] or value == {}


def _fuzzy_match_key(dim_id: str, key: str) -> str | None:
    """兜底的模糊键名匹配：去空格/符号后做包含式比对。"""
    dim_key_map = _DIMENSION_KEY_MAP.get(dim_id, {})
    cn_map = _CHINESE_KEY_MAP.get(dim_id, {})
    compact = re.sub(r"[\s_\-\.]+", "", key).lower()
    if not compact:
        return None
    for candidate in list(dim_key_map.keys()) + list(cn_map.keys()):
        cand_compact = re.sub(r"[\s_\-\.]+", "", candidate).lower()
        if not cand_compact:
            continue
        if cand_compact in compact or compact in cand_compact:
            return dim_key_map.get(candidate) or cn_map.get(candidate)
    return None


def _normalize_dimension(dim_id: str, data: dict) -> dict:
    if not isinstance(data, dict) or "error" in data:
        return data
    schema_keys = set(DIMENSION_KEY_MAP.get(dim_id, {}).values()) if dim_id in {d["id"] for d in DIMENSIONS} else set()
    normalized: dict = {}
    other_fields: dict = {}
    for key, value in data.items():
        clean_key = _normalize_key(dim_id, key)
        if schema_keys and clean_key not in schema_keys and key not in schema_keys:
            # 精确映射失败 → 模糊匹配 → 仍失败则保留原始键，不再静默丢弃
            fuzzy = _fuzzy_match_key(dim_id, key)
            if fuzzy:
                clean_key = fuzzy
            else:
                if _clean_value(value) is not None:
                    other_fields[key] = _clean_value(value)
                continue
        if isinstance(value, dict):
            normalized[clean_key] = _normalize_dimension(dim_id, value)
        elif isinstance(value, list):
            normalized[clean_key] = [
                {_normalize_key(dim_id, k): _clean_value(v) for k, v in item.items()}
                if isinstance(item, dict) else _clean_value(item)
                for item in value
            ]
        else:
            normalized[clean_key] = _clean_value(value)
    if other_fields:
        normalized["other_fields"] = other_fields
    return normalized


DIMENSION_KEY_MAP = _DIMENSION_KEY_MAP


class TenderInterpretSkill(Skill):
    name = "tender_interpret"
    description = "15维度招标文件解读"
    category = "interpret"
    version = "3.2.0"
    triggers = ["解读", "招标解读", "分析招标文件"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        document_text = ctx.parameters.get("document_text", "")
        if not document_text:
            return SkillResult(success=False, error="文档内容为空")

        max_concurrent = ctx.parameters.get("max_concurrent", 3)
        semaphore = asyncio.Semaphore(max_concurrent)
        results = {}
        progress_cb = ctx.parameters.get("progress_callback") or ctx.progress_callback
        cancel_event = ctx.parameters.get("cancel_event")
        done_count = 0
        total = len(DIMENSIONS)

        if cancel_event is not None and cancel_event.is_set():
            raise asyncio.CancelledError("任务已取消")

        # 预先切块并确定性扫描一次全书，供 15 个维度共享，避免重复扫描长标书
        doc_blocks = parse_document_blocks(document_text)
        starred_hits = scan_starred_lines(document_text, context_lines=3)
        redline_hits = scan_redline_lines(document_text, context_lines=3)

        async def _report_progress():
            nonlocal done_count
            done_count += 1
            if cancel_event is not None and cancel_event.is_set():
                raise asyncio.CancelledError("任务已取消")
            if progress_cb:
                try:
                    await progress_cb(self.name, "progress", {
                        "done": done_count, "total": total,
                    })
                except asyncio.CancelledError:
                    raise
                except Exception:
                    pass

        from core.llm_gateway.gateway import is_fatal_llm_error

        fatal_error: str | None = None

        async def interpret_dimension(dim: dict):
            nonlocal fatal_error
            if cancel_event is not None and cancel_event.is_set():
                raise asyncio.CancelledError("任务已取消")
            if fatal_error is not None:
                return dim["id"], {"error": fatal_error}
            async with semaphore:
                if cancel_event is not None and cancel_event.is_set():
                    raise asyncio.CancelledError("任务已取消")
                if fatal_error is not None:
                    return dim["id"], {"error": fatal_error}
                prompt = self._build_prompt(
                    dim,
                    document_text,
                    blocks=doc_blocks,
                    starred_hits=starred_hits,
                    redline_hits=redline_hits,
                )
                schema_keys = list(dim["schema"].keys())
                example_json = "{\n" + ",\n".join(
                    f'  "{k}": null' for k in schema_keys
                ) + "\n}"
                messages = [
                    {
                        "role": "system",
                        "content": (
                            f"你是招标文件分析专家，专门提取{dim['name']}信息。\n"
                            "严格要求：\n"
                            f"1. 必须只返回以下{len(schema_keys)}个字段，字段名必须完全一致（英文snake_case）：\n"
                            + "\n".join(f'   - "{k}": {v}' for k, v in dim["schema"].items())
                            + "\n"
                            "2. 禁止使用中文作为字段名，禁止使用camelCase字段名\n"
                            "3. 字段值必须从招标文件原文中准确提取，不要编造或猜测\n"
                            "4. 必须保留具体数字（金额及单位如万元、分值、天数、比例、规格参数）、精确条款号/章节号、完整资质证书与检测报告名称，避免笼统概括\n"
                            "5. 如果文件中确实未提及某项信息，对应字段填null\n"
                            "6. 所有文本内容必须逐字准确复制，不要出现任何字符重复、乱码、截断\n"
                            "7. 不要添加任何Schema中未定义的额外字段\n"
                            f"\n请输出JSON对象，返回格式示例：\n{example_json}"
                        ),
                    },
                    {"role": "user", "content": prompt},
                ]
                # 单维度失败不再一次定生死：重试2次（共3次尝试），退避递增；
                # 但命中致命配置/鉴权/额度错误时立即熔断，不再无意义等待或消耗重试
                last_error: Exception | None = None
                for attempt in range(3):
                    if cancel_event is not None and cancel_event.is_set():
                        raise asyncio.CancelledError("任务已取消")
                    if fatal_error is not None:
                        return dim["id"], {"error": fatal_error}
                    try:
                        result = await ctx.llm.collect_json(
                            messages=messages, temperature=0.0,
                        )
                        await _report_progress()
                        return dim["id"], _normalize_dimension(dim["id"], result)
                    except asyncio.CancelledError:
                        raise
                    except Exception as e:
                        last_error = e
                        if is_fatal_llm_error(e):
                            if fatal_error is None:
                                fatal_error = str(e)
                            break
                        if attempt < 2:
                            delay = 1.5 * (attempt + 1)
                            if cancel_event is not None:
                                if cancel_event.is_set():
                                    raise asyncio.CancelledError("任务已取消")
                                try:
                                    await asyncio.wait_for(cancel_event.wait(), timeout=delay)
                                    raise asyncio.CancelledError("任务已取消")
                                except asyncio.TimeoutError:
                                    pass
                            else:
                                await asyncio.sleep(delay)
                await _report_progress()
                return dim["id"], {"error": str(last_error)}

        tasks = [interpret_dimension(dim) for dim in DIMENSIONS]
        completed = await asyncio.gather(*tasks, return_exceptions=True)

        if cancel_event is not None and cancel_event.is_set():
            raise asyncio.CancelledError("任务已取消")

        first_error: str | None = fatal_error
        for item in completed:
            if isinstance(item, asyncio.CancelledError):
                raise item
            if isinstance(item, Exception):
                if first_error is None:
                    first_error = str(item)
                continue
            dim_id, result = item
            results[dim_id] = result
            if isinstance(result, dict) and "error" in result and first_error is None:
                first_error = str(result.get("error") or "未知错误")

        from services.interpret.persistence import has_valid_clean_dimensions

        if not has_valid_clean_dimensions(results):
            err_detail = first_error or "未提取到任何有效维度字段"
            return SkillResult(
                success=False,
                error=err_detail if fatal_error else f"招标解读全部维度调用失败：{err_detail}",
                data={"dimensions": results},
            )

        format_spec = None
        try:
            from services.generate.skills.outline_gen_skill import extract_tender_format_spec

            raw_spec = extract_tender_format_spec(document_text, max_chars=4000)
            format_spec = {
                "has_strict_format": bool(raw_spec.get("has_strict_format")),
                "volumes": list(raw_spec.get("volumes") or []),
                "required_chapters": list(raw_spec.get("required_chapters") or []),
                "required_attachments": list(raw_spec.get("required_attachments") or []),
                "format_tree": list(raw_spec.get("format_tree") or []),
            }
        except Exception:
            format_spec = None

        result_data: dict = {"dimensions": results}
        if format_spec is not None:
            result_data["format_spec"] = format_spec

        return SkillResult(
            success=True,
            data=result_data,
        )

    def _build_prompt(
        self,
        dimension: dict,
        text: str,
        *,
        blocks=None,
        starred_hits=None,
        redline_hits=None,
    ) -> str:
        relevant_text = self._extract_relevant_text(
            dimension["id"],
            text,
            blocks=blocks,
            starred_hits=starred_hits,
            redline_hits=redline_hits,
        )
        schema_keys = list(dimension["schema"].keys())
        return (
            f"请从以下招标文件内容中{dimension['prompt']}，并以JSON格式返回结果。\n\n"
            f"必须只返回以下字段：{', '.join(schema_keys)}\n"
            f"字段名必须使用英文snake_case格式，禁止使用中文或camelCase。\n\n"
            f"招标文件内容：\n{relevant_text}\n\n"
            "重要提醒：\n"
            "- 必须精确提取具体数字（含单位）、条款号、资质/证书全称及★/▲参数要求，严禁笼统概括\n"
            "- 逐字准确复制原文内容，不要出现任何字符重复或乱码\n"
            "- 未提及的字段填null\n"
            "- 不要添加额外字段"
        )

    def _extract_relevant_text(
        self,
        dim_id: str,
        text: str,
        *,
        blocks=None,
        starred_hits=None,
        redline_hits=None,
    ) -> str:
        dim_configs: dict[str, dict] = {
            "project_info": {
                "keywords": [
                    "项目", "招标", "采购", "预算", "最高限价", "控制价", "分项限价", "编号", "标段", "包号",
                    "公告", "万元", "代理机构", "工期", "交货期", "服务期", "地点", "中小企业", "小微企业",
                    "联合体", "进口", "踏勘", "答疑",
                ],
                "headings": ["招标公告", "项目概况", "前附表", "投标人须知", "采购公告"],
                "include_head_chars": 4000,
            },
            "buyer_info": {
                "keywords": ["采购人", "招标人", "甲方", "联系人", "地址", "电话", "主管部门"],
                "headings": ["招标公告", "采购人", "联系方式", "前附表"],
                "include_head_chars": 3000,
            },
            "qualification": {
                "keywords": ["资格", "资质", "注册资金", "业绩", "人员要求", "社保", "项目经理", "联合体", "证书"],
                "headings": ["资格要求", "投标人资格", "资格审查", "招标公告", "前附表"],
                "include_redlines": True,
                "include_head_chars": 2500,
            },
            "technical": {
                "keywords": [
                    "技术", "参数", "标准", "验收", "★", "▲", "☆", "△", "※", "强制性", "性能", "规格",
                    "检测报告", "采购标的", "货物清单", "设备清单", "数量", "交付物", "成果", "团队",
                    "驻场", "培训", "售后", "运维", "SLA", "响应时间",
                ],
                "headings": ["采购需求", "技术需求", "技术参数", "技术规格", "技术标准", "服务要求", "货物清单", "设备清单"],
                "include_starred": True,
            },
            "deposit": {
                "keywords": [
                    "保证金", "保函", "投标保证", "保证金额", "退还", "账户",
                    "履约保证金", "履约保函", "代理服务费", "中标服务费", "收费标准", "承担",
                ],
                "headings": ["投标保证金", "履约保证金", "代理服务费", "前附表", "投标人须知", "招标公告"],
                "include_redlines": True,
                "include_head_chars": 2500,
            },
            "timeline": {
                "keywords": ["截止", "开标", "公告", "时间", "日期", "日前", "答疑", "澄清", "签订", "踏勘"],
                "headings": ["招标公告", "前附表", "开标", "答疑", "时间"],
                "include_head_chars": 3500,
            },
            "scoring": {
                "keywords": ["评分", "分值", "分数", "权重", "评标", "得分", "加分", "扣分", "价格分", "技术分", "商务分", "报价"],
                "headings": ["评标办法", "评分标准", "评分细则", "评审标准", "评分表", "打分表"],
            },
            "disqualification": {
                "keywords": ["废标", "无效", "无效标", "拒绝", "实质性", "否决", "★", "▲", "强制"],
                "headings": ["废标", "无效投标", "符合性审查", "资格审查", "实质性", "评标办法"],
                "include_starred": True,
                "include_redlines": True,
            },
            "opening": {
                "keywords": [
                    "开标", "递交", "密封", "投标截止", "正本", "副本", "电子标", "CA", "签字", "盖章",
                    "投标有效期", "有效期", "装订", "分册", "样品", "演示", "述标", "答辩",
                ],
                "headings": ["开标", "投标文件", "密封", "递交", "前附表", "招标公告", "样品", "演示"],
                "include_head_chars": 3000,
            },
            "risk": {
                "keywords": ["排他", "倾向", "不合理", "风险", "限制", "指定", "品牌", "型号", "原厂", "★", "▲", "违约"],
                "headings": ["采购需求", "技术参数", "评标办法", "合同", "资格要求", "前附表"],
                "include_starred": True,
                "include_redlines": True,
            },
            "contract": {
                "keywords": [
                    "付款", "违约", "质保", "验收标准", "争议", "工期", "交货期", "履约", "保修",
                    "进度", "里程碑", "知识产权", "著作权", "版权", "保密", "涉密",
                ],
                "headings": ["合同", "付款", "违约", "质保", "验收", "商务条款", "知识产权", "保密"],
            },
            "commercial": {
                "keywords": ["商务", "资质分", "业绩分", "财务", "信誉", "认证", "评分", "分值"],
                "headings": ["评标办法", "商务评分", "评分标准", "评分细则"],
            },
            "evaluation": {
                "keywords": ["评标", "评审", "综合评分", "最低评标价", "评标委员会", "流程"],
                "headings": ["评标办法", "评标委员会", "评标程序", "评审办法"],
            },
            "competition": {
                "keywords": ["竞争", "市场", "对手", "资质", "业绩", "预算", "技术"],
                "headings": ["项目概况", "采购需求", "资格要求", "评标办法"],
                "include_head_chars": 2500,
            },
            "contacts": {
                "keywords": ["联系人", "电话", "地址", "代理机构", "邮箱", "传真", "采购人"],
                "headings": ["招标公告", "联系方式", "联系人", "代理机构"],
                "include_head_chars": 3500,
            },
        }
        cfg = dim_configs.get(dim_id)
        if not cfg:
            return text[:38000]

        return build_topic_context(
            text=text,
            keywords=cfg["keywords"],
            heading_keywords=cfg.get("headings"),
            budget=38000,
            include_starred=bool(cfg.get("include_starred", False)),
            include_redlines=bool(cfg.get("include_redlines", False)),
            include_head_chars=int(cfg.get("include_head_chars", 0)),
            table_boost=True,
            blocks=blocks,
            starred_hits=starred_hits,
            redline_hits=redline_hits,
        )
