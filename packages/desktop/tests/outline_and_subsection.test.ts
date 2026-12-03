import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MAX_OUTLINE_LEVEL,
  canDemoteOutlineNode,
  canMoveOutlineNode,
  canPromoteOutlineNode,
  collectSubsectionUnits,
  demoteOutlineNode,
  flattenOutlineTree,
  moveOutlineNode,
  parseChapterSubsections,
  promoteOutlineNode,
  replaceOrInsertSubsection,
  resolveDragDropIntent,
  type OutlineTreeNode,
} from '../renderer/src/utils/outlineAndSubsection';

function makeSampleOutline(): OutlineTreeNode[] {
  return [
    {
      id: 'node_ch1',
      title: '第一章 技术方案',
      level: 1,
      chapter_type: 'tech',
      children: [
        { id: 'node_1_1', title: '1.1 需求理解', level: 2, children: [] },
        { id: 'node_1_2', title: '1.2 总体架构', level: 2, children: [] },
      ],
    },
    {
      id: 'node_ch2',
      title: '第二章 实施保障',
      level: 1,
      chapter_type: 'impl',
      children: [
        { id: 'node_2_1', title: '2.1 项目排期', level: 2, children: [] },
        {
          id: 'node_2_2',
          title: '2.2 应急预案',
          level: 2,
          children: [
            { id: 'node_2_2_1', title: '2.2.1 演练机制', level: 3, children: [] },
          ],
        },
      ],
    },
  ];
}

test('C1: 跨章节移动子节（2.2 移到 1.1 上方）完整保留节点与子树稳定 id 并修正 level', () => {
  const tree = makeSampleOutline();
  const next = moveOutlineNode(tree, 'node_2_2', 'node_1_1', 'before', MAX_OUTLINE_LEVEL);
  assert.ok(next);

  const ch1Children = next[0].children || [];
  const ch2Children = next[1].children || [];
  assert.deepEqual(
    ch1Children.map((c) => c.id),
    ['node_2_2', 'node_1_1', 'node_1_2'],
  );
  assert.equal(ch1Children[0].level, 2);
  assert.equal(ch1Children[0].children?.[0].id, 'node_2_2_1');
  assert.equal(ch1Children[0].children?.[0].level, 3);
  assert.deepEqual(
    ch2Children.map((c) => c.id),
    ['node_2_1'],
  );
});

test('C1: 升级（promote）与降级（demote）正确修正整棵子树层级并受最大 3 级保护', () => {
  const tree = makeSampleOutline();

  // 一级章不可升级；2.2 可升级为一级章且其子节点 2.2.1 同步变为 level 2
  assert.equal(canPromoteOutlineNode(tree, 'node_ch1'), false);
  assert.equal(canPromoteOutlineNode(tree, 'node_2_2'), true);

  const promoted = promoteOutlineNode(tree, 'node_2_2', MAX_OUTLINE_LEVEL);
  assert.ok(promoted);
  assert.deepEqual(
    promoted.map((c) => c.id),
    ['node_ch1', 'node_ch2', 'node_2_2'],
  );
  assert.equal(promoted[2].level, 1);
  assert.equal(promoted[2].children?.[0].id, 'node_2_2_1');
  assert.equal(promoted[2].children?.[0].level, 2);

  // 1.2 无子节点，可降级成为 1.1 的三级子节
  assert.equal(canDemoteOutlineNode(tree, 'node_1_2', MAX_OUTLINE_LEVEL), true);
  const demoted = demoteOutlineNode(tree, 'node_1_2', MAX_OUTLINE_LEVEL);
  assert.ok(demoted);
  assert.deepEqual(
    (demoted[0].children || []).map((c) => c.id),
    ['node_1_1'],
  );
  assert.equal(demoted[0].children?.[0].children?.[0].id, 'node_1_2');
  assert.equal(demoted[0].children?.[0].children?.[0].level, 3);

  // 2.2 带有三级子节点 2.2.1，降级到 2.1 下面会使 2.2.1 变成 level 4 -> 必须拒绝
  assert.equal(canDemoteOutlineNode(tree, 'node_2_2', MAX_OUTLINE_LEVEL), false);
  assert.equal(demoteOutlineNode(tree, 'node_2_2', MAX_OUTLINE_LEVEL), null);

  // 禁止把父节点移动到自身后代下面（防循环）
  assert.equal(canMoveOutlineNode(tree, 'node_ch2', 'node_2_2_1', 'inside', MAX_OUTLINE_LEVEL), false);
  assert.equal(moveOutlineNode(tree, 'node_ch2', 'node_2_2_1', 'inside', MAX_OUTLINE_LEVEL), null);
});

test('C1: 扁平化投影与拖拽落点判定（上方 / 下方 / 作为子节）', () => {
  const tree = makeSampleOutline();
  const flatAll = flattenOutlineTree(tree);
  assert.deepEqual(
    flatAll.map((item) => item.id),
    ['node_ch1', 'node_1_1', 'node_1_2', 'node_ch2', 'node_2_1', 'node_2_2', 'node_2_2_1'],
  );

  // 拖拽父节点 node_ch2 时自动折叠其自身子孙
  const flatDragging = flattenOutlineTree(tree, {}, 'node_ch2');
  assert.deepEqual(
    flatDragging.map((item) => item.id),
    ['node_ch1', 'node_1_1', 'node_1_2', 'node_ch2'],
  );

  // 向右缩进 deltaX >= 28 且不超最大层级 -> 判定为 inside
  const intentInside = resolveDragDropIntent(tree, 'node_1_2', 'node_2_1', {
    deltaX: 36,
    pointerYRatio: 0.5,
  });
  assert.deepEqual(intentInside, { targetId: 'node_2_1', position: 'inside' });

  // 悬停在顶部 20% -> 判定为 before
  const intentBefore = resolveDragDropIntent(tree, 'node_2_1', 'node_1_1', {
    deltaX: 0,
    pointerYRatio: 0.15,
  });
  assert.deepEqual(intentBefore, { targetId: 'node_1_1', position: 'before' });

  // 目标是三级叶子时不可作为子节放入，落点自动回落到 before / after
  const intentLeafTarget = resolveDragDropIntent(tree, 'node_1_2', 'node_2_2_1', {
    deltaX: 40,
    pointerYRatio: 0.6,
  });
  assert.deepEqual(intentLeafTarget, { targetId: 'node_2_2_1', position: 'after' });
});

test('C3: Markdown 小节切分与无损替换（仅替换 1.2，前言/1.1/1.3 与代码块逐字未变）', () => {
  const chapterNode: OutlineTreeNode = {
    id: 'ch_tech',
    title: '第一章 技术方案',
    level: 1,
    children: [
      { id: 's1', title: '1.1 需求理解', level: 2, children: [] },
      { id: 's2', title: '1.2 总体架构设计', level: 2, children: [] },
      { id: 's3', title: '1.3 安全保障方案', level: 2, children: [] },
    ],
  };

  const preamble = '本章前言：概述整体建设目标。';
  const sec1 = '## 1.1 需求理解\n需求正文内容。\n```bash\n# 1.2 总体架构设计\necho "code comment"\n```';
  const sec2Old = '## 1.2 总体架构设计\n旧架构正文。';
  const sec3 = '## 1.3 安全保障方案\n安全正文内容，保留全部细节。';
  const fullMd = `${preamble}\n\n${sec1}\n\n${sec2Old}\n\n${sec3}`;

  const parsed = parseChapterSubsections(fullMd, chapterNode);
  assert.equal(parsed.preamble, preamble);
  assert.equal(parsed.subsections.length, 3);
  // 代码块中的 `# 1.2 总体架构设计` 绝不能被误判为 1.2 标题
  assert.equal(parsed.subsections[0].content.includes('echo "code comment"'), true);
  assert.equal(parsed.subsections[1].content, '旧架构正文。');
  assert.equal(parsed.subsections[2].content, '安全正文内容，保留全部细节。');

  const spliced = replaceOrInsertSubsection(
    fullMd,
    chapterNode,
    's2',
    '## 1.2 总体架构设计\n新微服务双活架构，可用性 ≥ 99.99%。',
  );
  assert.equal(spliced.action, 'replaced');
  assert.equal(
    spliced.content,
    `${preamble}\n\n${sec1}\n\n## 1.2 总体架构设计\n新微服务双活架构，可用性 ≥ 99.99%。\n\n${sec3}`,
  );
});

test('C3: 空白缺失的中间小节 1.2 按大纲精确顺序插入 1.1 与 1.3 之间且沿用标题风格', () => {
  const chapterNode: OutlineTreeNode = {
    id: 'ch_tech',
    title: '第一章 技术方案',
    level: 1,
    children: [
      { id: 's1', title: '1.1 需求理解', level: 2, children: [] },
      { id: 's2', title: '1.2 总体架构设计', level: 2, children: [] },
      { id: 's3', title: '1.3 安全保障方案', level: 2, children: [] },
    ],
  };

  const sec1 = '## 1.1 需求理解\n1.1已有正文。';
  const sec3 = '## 1.3 安全保障方案\n1.3已有正文。';
  const partialMd = `${sec1}\n\n${sec3}`;

  const parsed = parseChapterSubsections(partialMd, chapterNode);
  assert.deepEqual(
    parsed.subsections.map((s) => s.has_content),
    [true, false, true],
  );

  const inserted = replaceOrInsertSubsection(partialMd, chapterNode, 's2', '1.2新补写正文。');
  assert.equal(inserted.action, 'inserted');
  assert.equal(inserted.content, `${sec1}\n\n## 1.2 总体架构设计\n1.2新补写正文。\n\n${sec3}`);
});

test('C3: 三级嵌套叶子小节收集与无损替换不重复组头', () => {
  const chapterNode: OutlineTreeNode = {
    id: 'ch_impl',
    title: '第二章 实施部署',
    level: 1,
    children: [
      {
        id: 'g1',
        title: '2.1 核心子系统',
        level: 2,
        children: [
          { id: 'g1_a', title: '2.1.1 采集子系统', level: 3, children: [] },
          { id: 'g1_b', title: '2.1.2 分析子系统', level: 3, children: [] },
        ],
      },
      { id: 's2', title: '2.2 验收标准', level: 2, children: [] },
    ],
  };

  const units = collectSubsectionUnits(chapterNode);
  assert.deepEqual(
    units.map((u) => [u.sub_node_id, u.level, u.parent_id]),
    [
      ['g1_a', 3, 'g1'],
      ['g1_b', 3, 'g1'],
      ['s2', 2, null],
    ],
  );

  const md = '## 2.1 核心子系统\n\n### 2.1.1 采集子系统\n采集原文。\n\n## 2.2 验收标准\n验收原文。';
  const inserted = replaceOrInsertSubsection(md, chapterNode, 'g1_b', '分析子系统补写内容。');
  assert.equal(inserted.action, 'inserted');
  // 组头 `## 2.1 核心子系统` 已存在，不得重复输出
  assert.equal((inserted.content.match(/## 2\.1 核心子系统/g) || []).length, 1);
  assert.equal(
    inserted.content,
    '## 2.1 核心子系统\n\n### 2.1.1 采集子系统\n采集原文。\n\n### 2.1.2 分析子系统\n分析子系统补写内容。\n\n## 2.2 验收标准\n验收原文。',
  );
});
