---
name: tender_interpret
description: 15维度招标文件深度解读（含表格解析、页码定位与原文核验）
category: interpret
version: "2.0.0"
license: MIT
implementation: services.interpret.skills.tender_interpret_skill:TenderInterpretSkill
metadata:
  author: BidMaster Pro
  triggers:
    - 解读
    - 招标解读
    - 分析招标文件
---

# 招标文件解读技能

## 触发条件
当用户需要解读招标文件、提取关键信息、评分标准、★/▲ 强制性条款与废标红线时触发。

## 核心能力与工作流程
1. **高保真解析输入**：支持保留 Word 表格（Markdown 管道表）与 PDF `[[P:n]]` 页码锚点的招标文件全文。
2. **15 维度并发解读**：按关键词与章节结构召回上下文，提取项目信息（含标段/包号 `lot_no`）、资格要求、技术需求、评分标准、交付与售后等 15 个维度。
3. **关键要点与原文核验**：提取评分项（含 `max_score`、`score_tiers`、`price_formula`、`is_subjective`）、强制性参数（含 `scope`）与废标条款，全部附带 `source{quote, line_start, line_end, page, heading, verified}` 并执行 `verify_quotes()` 核验与 `score_sum_check` 总分校核。
4. **结构化落库**：通过 `services.interpret.persistence.upsert_analysis` 非破坏式合并落库至 `Analysis` 表。

## 输出格式
JSON 格式的 15 维度解读结果（含 `dimensions`、`sections`、评分矩阵与风险预警），按 Agent 配置走 `interpret` 专属模型路由。
