import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const rendererSrcRoot = path.resolve(process.cwd(), 'renderer/src');

function readRenderer(relPath: string): string {
  return fs.readFileSync(path.join(rendererSrcRoot, relPath), 'utf8');
}

describe('C2 招标解读按建议定向补充与招标原文追问问答（InterpretPage）', () => {
  it('InterpretPage 落地双模式交互抽屉、快捷建议 chip、原文引用核验与同版本回退入口', () => {
    const src = readRenderer('pages/InterpretPage.tsx');

    // 1) 双模式入口与抽屉
    assert.ok(src.includes('按建议补充/重解'));
    assert.ok(src.includes('向招标文件提问'));
    assert.ok(src.includes('招标解读交互助手'));
    assert.ok(src.includes('REFINE_QUICK_PROMPTS'));
    assert.ok(src.includes('细化评分表加分项'));
    assert.ok(src.includes('重新核查资格与废标红线'));
    assert.ok(src.includes('补充商务付款与质保条款'));
    assert.ok(src.includes('QA_QUICK_QUESTIONS'));

    // 2) 直接复用现有 api 实例对接后端 C2 端点，不改 api.ts
    assert.ok(src.includes('/interpret/refine/'));
    assert.ok(src.includes('/interpret/ask/'));
    assert.ok(src.includes('/interpret/qa-history/'));
    assert.ok(src.includes('/restore'));

    // 3) 原文引用可展开核对与核验标识
    assert.ok(src.includes('招标原文引用片段'));
    assert.ok(src.includes('原文已核验'));
    assert.ok(src.includes('未完全匹配原文'));
    assert.ok(src.includes('清空当前会话'));

    // 4) 同附件版本回退与跨版本 A7 只读门禁
    assert.ok(src.includes('isHistorySnapshotRestorable'));
    assert.ok(src.includes('当前附件版本 · 可回退'));
    assert.ok(src.includes('旧附件版本 · 仅只读'));
    assert.ok(src.includes('一键回退'));

    // 5) 交互安全守则：无原生 window.confirm，输入框快捷键防中文输入法误提交
    assert.strictEqual(src.includes('window.confirm'), false);
    assert.ok(src.includes('e.nativeEvent.isComposing'));
  });

  it('AI 解读步骤 Tab 已移除「向招标文件提问」按钮，且全部提问入口严格门控 hasInterpretResult', () => {
    const src = readRenderer('pages/InterpretPage.tsx');

    // 1) 提取 currentStep === 'interpret' 区块，严禁出现提问按钮或打开 qa 抽屉调用
    const interpretStepStart = src.indexOf("currentStep === 'interpret' && (");
    const doneStepStart = src.indexOf("currentStep === 'done' && renderDoneWorkbench()");
    assert.ok(interpretStepStart > 0 && doneStepStart > interpretStepStart, '应定位到 AI 解读步骤区块');
    const interpretStepBlock = src.slice(interpretStepStart, doneStepStart);
    assert.strictEqual(
      interpretStepBlock.includes('向招标文件提问'),
      false,
      'AI 解读步骤 Tab 下绝不能再渲染「向招标文件提问」按钮',
    );
    assert.strictEqual(
      interpretStepBlock.includes("openAssistantDrawer('qa')"),
      false,
      'AI 解读步骤 Tab 下绝不能再触发 openAssistantDrawer("qa")',
    );

    // 2) openAssistantDrawer 与 TabsTrigger 严格门控 hasInterpretResult
    const openDrawerMatch = src.match(/const openAssistantDrawer = \(tab: AssistantDrawerTab\) => \{[\s\S]*?\n  \};/);
    assert.ok(openDrawerMatch, '应存在 openAssistantDrawer 函数');
    assert.ok(openDrawerMatch[0].includes('if (!hasInterpretResult) return;'), 'openAssistantDrawer 必须在未完成解读时直接拦截');

    assert.ok(
      src.includes('<TabsTrigger value="qa" className="flex-1" disabled={!hasInterpretResult}>'),
      '抽屉 qa 页签触发器必须受 !hasInterpretResult 禁用门控',
    );
    assert.ok(
      src.includes('请先完成一次全量 AI 解读后再使用定向补充或向招标文件提问。'),
      '未完成解读时的提示文案应禁止引导用户切去提问',
    );
    assert.strictEqual(
      src.includes('当前可切换到「向招标文件提问」直接查询已解析原文'),
      false,
      '应彻底删除诱导未完成解读时直接提问的旧提示文案',
    );

    // 3) renderDoneWorkbench 顶栏提问按钮与抽屉 qa 交互控件均受 !hasInterpretResult 禁用门控
    assert.ok(
      src.includes('disabled={!hasInterpretResult || anyBusy}\n                    onClick={() => openAssistantDrawer(\'qa\')}'),
      '解读完成工作台顶栏提问按钮需加 !hasInterpretResult 门控',
    );
    assert.ok(src.includes('disabled={!hasInterpretResult || qaAsking || parsedDocCount === 0}'));
    assert.ok(src.includes('disabled={!hasInterpretResult || qaAsking || !qaInput.trim() || parsedDocCount === 0}'));
    assert.ok(src.includes('canUseInterpretQa(hasInterpretResult, parsedDocCount)'));

    // 4) restoreProjectState 仅在 hasAnyAnalysis 为真时才加载 loadQaHistory
    const restoreStart = src.indexOf('const restoreProjectState = useCallback(');
    const hasAnyAnalysisBranch = src.indexOf('if (hasAnyAnalysis) {', restoreStart);
    assert.ok(restoreStart > 0 && hasAnyAnalysisBranch > restoreStart);
    const beforeHasAny = src.slice(restoreStart, hasAnyAnalysisBranch);
    assert.strictEqual(
      beforeHasAny.includes('loadQaHistory('),
      false,
      'restoreProjectState 在判定 hasAnyAnalysis 前不得无条件调用 loadQaHistory',
    );
    const afterHasAny = src.slice(hasAnyAnalysisBranch, hasAnyAnalysisBranch + 400);
    assert.ok(afterHasAny.includes('loadQaHistory(projectId, reqSeq)'), '有解读结果时应正常加载问答历史');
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
