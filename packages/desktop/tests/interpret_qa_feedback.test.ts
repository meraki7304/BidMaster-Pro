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
