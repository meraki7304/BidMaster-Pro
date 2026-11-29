---
name: compliance_check
description: 投标文件合规性检查（串联关键词窗口召回、20项废标自查与五维风险评分）
category: check
version: "2.0.0"
license: MIT
implementation: services.check.skills.compliance_check_skill:ComplianceCheckSkill
metadata:
  author: BidMaster Pro
  triggers:
    - 合规
    - 合规性
    - 硬性要求
---

# 合规性检查技能

## 检查逻辑
1. **空文本拦截与精准召回**：拒绝空招标/投标文本（400），使用关键词窗口召回与 `Analysis` 契约上下文替代硬截断。
2. **逐条对照核查**：围绕招标文件资格要求、★/▲ 实质性参数与废标红线逐项比对投标响应，标记合规/偏离/缺失状态。
3. **联动终审与风险量化**：结果通过 `services.check.persistence.save_check_report` 落库，供 `FullCheckSkill`、20 项自查清单（`pass/fail/pending/manual` 四态与 `can_submit` 判定）及五维综合风险评分（含废标/强制项一票否决）汇总使用。

## 输出格式
JSON：包含 `total_requirements`、`compliant`、`non_compliant`、`has_critical_issues`、`risk_level` 与 `items` 明细列表。
