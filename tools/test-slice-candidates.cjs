/**
 * 验证插件 collectSliceNodes 的切图候选筛选（v1.9.1）：
 *   从 figma-plugin/code.js 的 #region slice-candidates-pure 段直接提取源码执行，
 *   测的是真实部署的代码，不是复制品。
 * 覆盖：Export 标记 / 自身 IMAGE 填充 / 子树位图不误判 / 去重 / 额度截断 / 深度限制。
 */
const fs = require('fs');
const path = require('path');

const CODE = fs.readFileSync(path.join(__dirname, '..', 'figma-plugin', 'code.js'), 'utf8');
const m = CODE.match(/\/\/ #region slice-candidates-pure[^\n]*\n([\s\S]*?)\n\/\/ #endregion slice-candidates-pure/);
if (!m) {
  console.error('FAIL | 未找到 slice-candidates-pure 提取段');
  process.exit(1);
}
// 用 new Function 执行提取出的纯函数（段内只用 Set/Array，不依赖 figma 全局）
const factory = new Function(m[1] + '\nreturn { hasOwnImageFill: hasOwnImageFill, collectSliceNodes: collectSliceNodes };');
const { hasOwnImageFill, collectSliceNodes } = factory();

let fail = 0;
let pass = 0;
function check(name, got, expect) {
  const ok = JSON.stringify(got) === JSON.stringify(expect);
  if (!ok) {
    fail++;
    console.log('FAIL | ' + name + ' | got=' + JSON.stringify(got) + ' expect=' + JSON.stringify(expect));
  } else {
    pass++;
    console.log('PASS | ' + name);
  }
}
const ids = (nodes) => nodes.map((n) => n.id);
const rect = (id, fills, extra) => Object.assign({ id: id, fills: fills, children: [] }, extra || {});
const IMAGE = [{ type: 'IMAGE', visible: true }];
const SOLID = [{ type: 'SOLID', visible: true, color: { r: 1, g: 1, b: 1 } }];

// --- hasOwnImageFill：只看自身，不递归 ---
check('自身 IMAGE 填充 = true', hasOwnImageFill(rect('a', IMAGE)), true);
check('自身纯色填充 = false', hasOwnImageFill(rect('b', SOLID)), false);
check('无 fills = false', hasOwnImageFill(rect('c', undefined)), false);
check('IMAGE 不可见仍算图片填充（与 hasImageFill 口径一致）',
  hasOwnImageFill(rect('d', [{ type: 'IMAGE', visible: false }])), true);
check('fills 非数组 = false', hasOwnImageFill(rect('e', { type: 'IMAGE' })), false);

// --- collectSliceNodes：基础筛选 ---
const banner = rect('root', [], { exportSettings: [] });
const marked = rect('1', SOLID, { exportSettings: [{ format: 'PNG', constraint: { type: 'SCALE', value: 2 } }] });
const img = rect('2:106', IMAGE, { exportSettings: [] });   // Rectangle 7 场景：无标记，图片填充
const solid = rect('3', SOLID, { exportSettings: [] });
banner.children = [marked, img, solid];
check('Export 标记 + 自身 IMAGE 填充都入选，纯色图层不入选',
  ids(collectSliceNodes(banner, 120, 24, [])), ['1', '2:106']);

// --- 子树含 IMAGE 填充：父容器不误判，但有标记的父仍入选 ---
const parentNoMark = rect('p', [], { children: [rect('child', IMAGE)] });
const parentWithMark = rect('q', [], { children: [rect('child2', IMAGE)], exportSettings: [{ format: 'PNG' }] });
check('子树有图片填充但父自身无标记 → 父不入选，子入选',
  ids(collectSliceNodes(rect('r', [], { children: [parentNoMark] }), 120, 24, [])), ['child']);
check('父有 Export 标记 → 父入选（子也入选，两者都导）',
  ids(collectSliceNodes(rect('r2', [], { children: [parentWithMark] }), 120, 24, [])), ['q', 'child2']);

// --- 画板自身不入选 ---
const rootMarked = rect('board', IMAGE, { exportSettings: [{ format: 'PNG' }] });
check('画板自身即使有标记/图片填充也不入选', ids(collectSliceNodes(rootMarked, 120, 24, [])), []);

// --- 去重：同一 id 只出一次 ---
const dupA = rect('same', IMAGE, { exportSettings: [] });
const dupB = rect('same', IMAGE, { exportSettings: [] });
check('同一 node.id 只导一次', ids(collectSliceNodes(rect('r3', [], { children: [dupA, dupB] }), 120, 24, [])), ['same']);

// --- 优先级：Export 标记优先，图片填充用剩余额度 ---
const manyMarked = Array.from({ length: 3 }, (_, i) => rect('m' + i, SOLID, { exportSettings: [{ format: 'PNG' }] }));
const manyImg = Array.from({ length: 4 }, (_, i) => rect('i' + i, IMAGE));
const rootP = rect('rp', [], { children: manyMarked.concat(manyImg) });
const warns = [];
check('额度=5：3 个标记优先 + 2 个图片填充', ids(collectSliceNodes(rootP, 5, 24, warns)), ['m0', 'm1', 'm2', 'i0', 'i1']);
check('图片填充超额时写入 warning', warns.length === 1 && /图片填充图层有 4 个，剩余额度 2 张，已跳过 2 张/.test(warns[0]), true);

// --- 标记图层自身超额：图片填充全被挤掉 ---
const rootQ = rect('rq', [], { children: manyMarked.concat(manyImg) });
const warnsQ = [];
check('额度=2：只保留 2 个标记图层', ids(collectSliceNodes(rootQ, 2, 24, warnsQ)), ['m0', 'm1']);
check('标记超额时写入 warning', warnsQ.length === 2 && /Export 标记的图层有 3 个/.test(warnsQ[0]), true);

// --- 深度限制 ---
const deepRoot = rect('dr', []);
let cur = deepRoot;
for (let i = 0; i < 5; i++) { const n = rect('d' + i, IMAGE); cur.children.push(n); cur = n; }
check('maxDepth=2 截断深层节点', ids(collectSliceNodes(deepRoot, 120, 2, [])), ['d0', 'd1']);

// --- max=0 不崩、不误报 ---
const warnsZero = [];
check('max=0 返回空', ids(collectSliceNodes(rootP, 0, 24, warnsZero)), []);
check('max=0 两条 warning 都在', warnsZero.length === 2, true);

console.log(fail ? fail + ' FAIL' : '全部 ' + pass + ' PASS');
process.exit(fail ? 1 : 0);
