import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const rendererSrcRoot = path.resolve(process.cwd(), 'renderer/src');

function readRenderer(relPath: string): string {
  return fs.readFileSync(path.join(rendererSrcRoot, relPath), 'utf8');
}

describe('C2 招标解读按建议定向补充与统一全局项目问答（InterpretPage + FloatingAssistant）', () => {
  it('InterpretPage 本地抽屉精简为纯粹「按建议补充/重解」，并保留快捷建议、同版本回退与唤起全局小助手', () => {
    const src = readRenderer('pages/InterpretPage.tsx');

    // 1) 本地抽屉聚焦按建议补充/重解，移除旧本地 qa 子页签
    assert.ok(src.includes('按建议补充/重解'));
    assert.ok(src.includes('向招标文件提问'));
    assert.ok(src.includes('REFINE_QUICK_PROMPTS'));
    assert.ok(src.includes('细化评分表加分项'));
    assert.ok(src.includes('重新核查资格与废标红线'));
    assert.ok(src.includes('补充商务付款与质保条款'));
    assert.strictEqual(src.includes('QA_QUICK_QUESTIONS'), false, '本地问答示例应已合并至全局 AI 小助手');
    assert.strictEqual(src.includes('assistantDrawerTab'), false, 'InterpretPage 抽屉不应再保留双页签切换态');
    assert.strictEqual(src.includes('/interpret/ask/'), false, '招标原文问答应统一走全局 project-chat 接口');
    assert.strictEqual(src.includes('/interpret/qa-history/'), false, '招标问答历史应统一走全局 project-history 接口');

    // 2) 保留按建议补充/重解与版本回退端点
    assert.ok(src.includes('/interpret/refine/'));
    assert.ok(src.includes('/restore'));

    // 3) 唤起全局 AI 小助手并实时同步页面上下文
    assert.ok(src.includes('OPEN_GLOBAL_ASSISTANT_EVENT'));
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

  it('AI 解读步骤 Tab 不显示「向招标文件提问」，且解读完成工作台按钮严格门控并派发全局小助手事件', () => {
    const src = readRenderer('pages/InterpretPage.tsx');

    // 1) 提取 currentStep === 'interpret' 区块，严禁出现提问按钮
    const interpretStepStart = src.indexOf("currentStep === 'interpret' && (");
    const doneStepStart = src.indexOf("currentStep === 'done' && renderDoneWorkbench()");
    assert.ok(interpretStepStart > 0 && doneStepStart > interpretStepStart, '应定位到 AI 解读步骤区块');
    const interpretStepBlock = src.slice(interpretStepStart, doneStepStart);
    assert.strictEqual(
      interpretStepBlock.includes('向招标文件提问'),
      false,
      'AI 解读步骤 Tab 下绝不能渲染「向招标文件提问」按钮',
    );

    // 2) openAssistantDrawer 与 openGlobalTenderQaAssistant 严格门控
    const openDrawerMatch = src.match(/const openAssistantDrawer = \(\) => \{[\s\S]*?\n  \};/);
    assert.ok(openDrawerMatch, '应存在 openAssistantDrawer 函数');
    assert.ok(openDrawerMatch[0].includes('if (!hasInterpretResult) return;'), 'openAssistantDrawer 必须在未完成解读时直接拦截');

    const openGlobalMatch = src.match(/const openGlobalTenderQaAssistant = \(\) => \{[\s\S]*?\n  \};/);
    assert.ok(openGlobalMatch, '应存在 openGlobalTenderQaAssistant 函数');
    assert.ok(
      openGlobalMatch[0].includes('canUseInterpretQa(hasInterpretResult, parsedDocCount)'),
      '向招标文件提问入口必须经 canUseInterpretQa 门控',
    );
    assert.ok(
      openGlobalMatch[0].includes('OPEN_GLOBAL_ASSISTANT_EVENT'),
      '点击向招标文件提问应派发 OPEN_GLOBAL_ASSISTANT_EVENT 唤起全局小助手',
    );

    // 3) renderDoneWorkbench 顶栏提问按钮受 !canUseInterpretQa 门控
    assert.ok(
      src.includes('disabled={!canUseInterpretQa(hasInterpretResult, parsedDocCount) || anyBusy}\n                    onClick={openGlobalTenderQaAssistant}'),
      '解读完成工作台顶栏提问按钮需加 canUseInterpretQa 门控并调用 openGlobalTenderQaAssistant',
    );

    // 4) 合并后的全局 FloatingAssistant 具备原文引用核验展示与 /interpret 未解读温和提示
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
