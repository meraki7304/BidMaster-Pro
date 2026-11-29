---
name: content_gen
description: 投标文件正文生成（四模式 A/B/C/D、章节骨架、质量 Linter 与版本快照）
category: generate
version: "2.2.0"
license: MIT
implementation: services.generate.skills.content_gen_skill:ContentGenSkill
metadata:
  author: BidMaster Pro
  triggers:
    - 生成
    - 撰写
    - 写内容
---

# 正文生成技能

## 四种生成模式（与前端/Agent 工具完全一致）
- **A 模式（知识库+大纲）**：依据章节大纲与招标要求上下文撰写，知识库资料作可选增强（缺失不报错），逐点响应评分项与 ★/▲ 强制条款。
- **B 模式（纯知识库）**：严格基于知识库检索材料整合改写，缺失知识库资料时显式报错不静默降级。
- **C 模式（纯大纲）**：仅依据章节大纲与招标上下文展开，不引入外部知识库材料。
- **D 模式（自由生成）**：结合项目上下文与行业专业经验自由撰写。

## 标书质量增强
- 按 `chapter_type`（`business|tech|impl|service|deviation|form`）套用结构骨架并输出规范 Markdown 表格。
- 内置空话黑名单与 `lint_bid_text`（量化指标/标准号密度检测、`【待补】` 占位提醒）。
- 支持局部/全文扩写、润色、精简、量化（`POST /api/generate/{pid}/content/{cid}/expand`），保存正文时自动保留历史版本快照（`save_chapter_content`）。

## 输出格式
JSON: `{"content": "章节正文", "word_count": 实际字数}`（流式模式经 SSE 返回并可在 `done` 事件附带 `lint` 提示）。
