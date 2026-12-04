import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const rendererSrcRoot = path.resolve(process.cwd(), 'renderer/src');

function readRenderer(relPath: string): string {
  return fs.readFileSync(path.join(rendererSrcRoot, relPath), 'utf8');
}

describe('C2 招标解读统一重新解读与定向补充及全局项目问答（InterpretPage + FloatingAssistant）', () => {
  it('InterpretPage 将「按建议补充/重解」与「重新解读」合并为统一内联面板，移除独立抽屉与提问按钮并保留版本回退', () => {
    const src = readRenderer('pages/InterpretPage.tsx');

    // 1) 合并为统一「重新解读」内联面板（留空直接全量重解，填写建议按意见定向补充），移除独立抽屉与旧提问入口
    assert.strictEqual(src.includes('按建议补充/重解'), false, 'InterpretPage 应已将「按建议补充/重解」合并至统一「重新解读」入口');
    assert.strictEqual(src.includes('assistantDrawerOpen'), false, 'InterpretPage 不应再残留独立侧滑抽屉态');
    assert.strictEqual(src.includes('openAssistantDrawer'), false, 'InterpretPage 不应再残留 openAssistantDrawer');
    assert.ok(src.includes('showReinterpretBar'));
    assert.ok(src.includes('toggleReinterpretBar'));
    assert.ok(src.includes('handleUnifiedReinterpretSubmit'));
    assert.strictEqual(src.includes('向招标文件提问'), false, 'InterpretPage 应彻底移除独立的「向招标文件提问」按钮');
    assert.strictEqual(src.includes('openGlobalTenderQaAssistant'), false, 'InterpretPage 不应再残留唤起提问按钮辅助函数');
    assert.strictEqual(src.includes('OPEN_GLOBAL_ASSISTANT_EVENT'), false, 'InterpretPage 不应再单独派发全局提问唤起事件');
    assert.ok(src.includes('REFINE_QUICK_PROMPTS'));
    assert.ok(src.includes('细化评分表加分项'));
    assert.ok(src.includes('重新核查资格与废标红线'));
    assert.ok(src.includes('补充商务付款与质保条款'));
    assert.strictEqual(src.includes('QA_QUICK_QUESTIONS'), false, '本地问答示例应已合并至全局 AI 小助手');
    assert.strictEqual(src.includes('assistantDrawerTab'), false, 'InterpretPage 抽屉不应再保留双页签切换态');
    assert.strictEqual(src.includes('/interpret/ask/'), false, '招标原文问答应统一走全局 project-chat 接口');
    assert.strictEqual(src.includes('/interpret/qa-history/'), false, '招标问答历史应统一走全局 project-history 接口');

    // 2) 保留按建议定向补充与版本回退端点
    assert.ok(src.includes('/interpret/refine/'));
    assert.ok(src.includes('/restore'));

    // 3) 持续向全局常驻 AI 小助手同步页面上下文
    assert.ok(src.includes('useAssistantContextStore'));

    // 4) 同附件版本回退与跨版本 A7 只读门禁
    assert.ok(src.includes('isHistorySnapshotRestorable'));
    assert.ok(src.includes('当前附件版本 · 可回退'));
    assert.ok(src.includes('旧附件版本 · 仅只读'));
    assert.ok(src.includes('一键回退'));

    // 5) 交互安全守则：无原生 window.confirm，输入框快捷键防中文输入法误提交
    assert.strictEqual(src.includes('window.confirm'), false);
    assert.ok(src.includes('e.nativeEvent.isComposing'));
  });

  it('InterpretPage 顶栏统一「重新解读」单入口，招标原文引用核验能力完整承载于全局 FloatingAssistant', () => {
    const src = readRenderer('pages/InterpretPage.tsx');

    // 1) AI 解读步骤与解读完成工作台顶栏均不渲染「向招标文件提问」
    const interpretStepStart = src.indexOf("currentStep === 'interpret' && (");
    const doneStepStart = src.indexOf("currentStep === 'done' && renderDoneWorkbench()");
    assert.ok(interpretStepStart > 0 && doneStepStart > interpretStepStart, '应定位到 AI 解读步骤区块');
    const interpretStepBlock = src.slice(interpretStepStart, doneStepStart);
    assert.strictEqual(
      interpretStepBlock.includes('向招标文件提问'),
      false,
      'AI 解读步骤 Tab 下绝不能渲染「向招标文件提问」按钮',
    );

    const doneWorkbenchStart = src.indexOf('const renderDoneWorkbench = () => {');
    assert.ok(doneWorkbenchStart > 0, '应定位到 renderDoneWorkbench');
    const doneHeaderBlock = src.slice(doneWorkbenchStart, doneWorkbenchStart + 4500);
    assert.ok(doneHeaderBlock.includes('增补/重传文件'));
    assert.ok(doneHeaderBlock.includes('重新解读'));
    assert.ok(doneHeaderBlock.includes('onClick={toggleReinterpretBar}'));
    assert.strictEqual(
      doneHeaderBlock.includes('按建议补充/重解'),
      false,
      '解读完成工作台顶栏不应再并列展示独立的「按建议补充/重解」按钮',
    );
    assert.strictEqual(
      doneHeaderBlock.includes('向招标文件提问'),
      false,
      '解读完成工作台顶栏不应再渲染独立的「向招标文件提问」按钮',
    );

    // 2) handleUnifiedReinterpretSubmit 根据意见是否为空自动分流定向补充 / 全量重解
    const unifiedSubmitMatch = src.match(/const handleUnifiedReinterpretSubmit = async \(\) => \{[\s\S]*?\n  \};/);
    assert.ok(unifiedSubmitMatch, '应存在 handleUnifiedReinterpretSubmit 函数');
    assert.ok(
      unifiedSubmitMatch[0].includes('refineFeedback.trim() && hasInterpretResult'),
      '填写建议且已完成解读时才走定向补充，未完成解读或留空则走全量重解',
    );
    assert.ok(unifiedSubmitMatch[0].includes('handleRefineSubmit()'));
    assert.ok(unifiedSubmitMatch[0].includes('handleInterpret()'));

    // 3) 合并后的全局 FloatingAssistant 完整承载原文引用核验展示与 /interpret 未解读温和提示
    const floatingSrc = readRenderer('components/company/FloatingAssistant.tsx');
    assert.ok(floatingSrc.includes('招标原文引用片段'));
    assert.ok(floatingSrc.includes('原文已核验'));
    assert.ok(floatingSrc.includes('未完全匹配原文'));
    assert.ok(floatingSrc.includes('showInterpretUnreadyNotice'));
    assert.ok(floatingSrc.includes('companyApi.projectAssistantChat'));
    assert.ok(floatingSrc.includes('companyApi.getProjectAssistantHistory'));
    assert.ok(floatingSrc.includes('companyApi.clearProjectAssistantHistory'));
  });

  it('同版本历史快照回退判定遵循 A7 版本隔离底线', () => {
    const src = readRenderer('pages/InterpretPage.tsx');
    const fnMatch = src.match(
      /function isHistorySnapshotRestorable\([\s\S]*?\n\}/,
    );
    assert.ok(fnMatch, '应定义 isHistorySnapshotRestorable 纯函数');

    // 提取并在隔离作用域执行判定逻辑（剥离 TS 类型标注）
    const jsFnBody = fnMatch[0]
      .replace(/:\s*ArchivedAnalysisEntry/g, '')
      .replace(/:\s*string/g, '')
      .replace(/:\s*boolean/g, '');
    const evaluateRestorable = new Function(
      'entry',
      'currentTenderVersion',
      'hasDocuments',
      `${jsFnBody}\nreturn isHistorySnapshotRestorable(entry, currentTenderVersion, hasDocuments);`,
    ) as (
      entry: { tender_version: string; restorable?: boolean },
      currentTenderVersion: string,
      hasDocuments: boolean,
    ) => boolean;

    // 同版本 + 有文档 -> 可回退
    assert.strictEqual(
      evaluateRestorable({ tender_version: 'v1:abc123', restorable: true }, 'v1:abc123', true),
      true,
    );
    // 跨附件旧版本 -> 严禁回退
    assert.strictEqual(
      evaluateRestorable({ tender_version: 'v1:abc123', restorable: false }, 'v2:def456', true),
      false,
    );
    assert.strictEqual(
      evaluateRestorable({ tender_version: 'v1:abc123' }, 'v2:def456', true),
      false,
    );
    // 附件已全部删除 -> 严禁回退
    assert.strictEqual(
      evaluateRestorable({ tender_version: 'v1:abc123', restorable: true }, 'v1:abc123', false),
      false,
    );
    // 后端显式标记 restorable=false -> 严禁回退
    assert.strictEqual(
      evaluateRestorable({ tender_version: 'v1:abc123', restorable: false }, 'v1:abc123', true),
      false,
    );
  });
});
