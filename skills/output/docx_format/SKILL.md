---
name: docx_format
description: 投标文件智能排版与版式合规检查（支持三节正式封面、罗马/阿拉伯分节页码与修订对比）
category: output
version: "2.0.0"
license: MIT
implementation: services.format.skills.docx_format_skill:DocxFormatSkill
metadata:
  author: BidMaster Pro
  triggers:
    - 排版
    - 格式化
    - 格式调整
---

# 智能排版技能

## 工作流程
1. **文档结构识别**：识别三节正式标书结构（封面节不编页码、目录节罗马数字页码、正文节阿拉伯数字从 1 起），同时兼容无封面单节文档。
2. **段落分类与模板应用**：结合 ONNX/规则分类器识别标题层级、正文、表题注与图题注，按项目模板（`通用标准标书` / `政府采购标书` / `工程建设标书` / 自定义模板）统一字体、字号、行距、页眉（项目名称）与页脚（第 X 页 共 Y 页）。
3. **版式合规检查与修订对比**：支持 `mode=format`（自动排版）与 `mode=check`（输出合规率与问题明细），并配套 `RevisionSkill` 生成带标准 Word `w:ins`/`w:del` 痕迹的双版本修订对比文档。

## 输出格式
JSON：包含 `output_path`（排版产出路径）、`compliance_rate`、`issues` 明细及排版告警信息。
