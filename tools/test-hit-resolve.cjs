// 验证 web/src/viewer/hitTest.ts（P0 命中修正 / P1 ⌥ 上钻）。
// 直接编译真实实现来跑，避免测试副本与实现漂移。
// 用例数据取自「租小六_app / 我的1.1（375×812）」的真实图层几何与顺序。
const fs = require('fs');
const path = require('path');
const esbuild = require('../web/node_modules/esbuild');

const tsPath = path.join(__dirname, '..', 'web', 'src', 'viewer', 'hitTest.ts');
const src = fs.readFileSync(tsPath, 'utf8');
const { code } = esbuild.transformSync(src, { loader: 'ts', format: 'cjs', target: 'node18' });
const mod = { exports: {} };
new Function('exports', 'require', 'module', code)(mod.exports, require, mod);
const { resolveClick, drillUp, paintsSomething } = mod.exports;

// --- 真实节点（数组序 = parse.ts 前序 DFS 的入库顺序，末尾 = 最上层）---
const PRESET = [{ format: 'PNG', suffix: '', scale: 1 }];
const n = (node_id, parent_id, name, type, x, y, width, height, props = {}, render_url = null) =>
  ({ node_id, parent_id, name, type, x, y, width, height, render_url, props });

const nodes = [
  // 顶部背景组：整块 375×240 有 Figma 导出预设（切图就在这一层）
  n('536:869', null, 'Mask group', 'GROUP', 0, 0, 375, 240, { opacity: 1, fills: [], exportPresets: PRESET }, 'slices/536_869/4x.png'),
  n('536:870', '536:869', 'Rectangle 41', 'RECTANGLE', 0, 0, 375, 240, { opacity: 1, fills: [{ visible: true }] }),
  n('536:871', '536:869', 'Rectangle 40', 'RECTANGLE', 0, 0, 375, 240, { opacity: 0.8, fills: [{ visible: true }] }, 'slices/536_871/4x.png'),
  // 全幅透明 Body frame：旧实现里排在背景之后，把背景永久压住
  n('536:872', null, 'Html → Body', 'FRAME', 0, 0, 375, 812, { opacity: 1, fills: [] }),
  n('536:873', '536:872', 'Frame 126', 'FRAME', 0, 0, 375, 44, { opacity: 1, fills: [] }),
  n('536:874', '536:873', 'iOS 状态栏', 'INSTANCE', 0, 0, 375, 44, { opacity: 1, fills: [] }),
  n('536:875', '536:872', 'Top Gradient Profile Header', 'FRAME', 0, 44, 375, 132, { opacity: 1, fills: [] }),
  n('536:876', '536:875', 'User Info Row', 'FRAME', 16, 88, 343, 64, { opacity: 1, fills: [] }),
  n('536:877', '536:876', 'Frame 142', 'FRAME', 16, 88, 145, 64, { opacity: 1, fills: [] }),
  n('536:878', '536:877', 'Ellipse 25', 'ELLIPSE', 16, 88, 64, 64, { opacity: 1, fills: [] }, 'slices/536_878/4x.png'),
  n('536:879', '536:877', 'Container', 'FRAME', 88, 96.5, 73, 47, { opacity: 1, fills: [] }),
  n('536:880', '536:879', 'Heading 1', 'FRAME', 88, 96.5, 73, 25, { opacity: 1, fills: [] }),
  n('536:881', '536:880', '小明同学', 'TEXT', 88, 96.5, 73, 25, { opacity: 1, fills: [], text: { content: '小明同学' } }),
  n('536:884', '536:876', 'sz', 'FRAME', 335, 108, 24, 24, { opacity: 1, fills: [], exportPresets: PRESET }, 'slices/536_884/4x.png'),
  n('536:885', '536:884', 'Vector', 'VECTOR', 338.04, 110.02, 17.91, 19.96, { opacity: 1, fills: [] }),
  n('536:887', '536:872', 'Main Content Stack', 'FRAME', 0, 176, 375, 644, { opacity: 1, fills: [] }),
  n('536:888', '536:887', 'Section - Card 1', 'FRAME', 12, 176, 351, 92, { opacity: 1, fills: [{ visible: true }] }),
  n('536:889', '536:888', 'Frame 143', 'FRAME', 28, 192, 106.33, 60, { opacity: 1, fills: [] }),
  n('536:890', '536:889', 'wdsc', 'FRAME', 65.17, 195, 32, 32, { opacity: 1, fills: [], exportPresets: PRESET }, 'slices/536_890/4x.png'),
  n('536:891', '536:890', 'Vector', 'VECTOR', 68.17, 200, 27, 22, { opacity: 1, fills: [{ visible: true }] }),
];

const cases = [];
const check = (title, actual, expected) => cases.push({ title, actual, expected });

// 1) 用户报的那一处：顶部背景（有切图）现在必须能选中，且选中切图所在的层
check('点背景空白 (30,60) 选中切图层 Mask group', resolveClick(nodes, 30, 60)?.name, 'Mask group');
check('点状态栏区域 (200,30) 仍落到切图层（旧实现被 iOS 状态栏抢走）', resolveClick(nodes, 200, 30)?.name, 'Mask group');
check('点背景右侧空白 (300,165) 仍选中切图层', resolveClick(nodes, 300, 165)?.name, 'Mask group');
// 2) 空气容器不拦点击：白卡有填充，选中它自己
check('点白卡 (250,210) 选中 Section - Card 1', resolveClick(nodes, 250, 210)?.name, 'Section - Card 1');
check('点白卡右半 (300,200) 也归白卡（背景在其后、不抢）', resolveClick(nodes, 300, 200)?.name, 'Section - Card 1');
// 3) 正常元素照旧
check('点头像 (48,100) 选中 Ellipse 25', resolveClick(nodes, 48, 100)?.name, 'Ellipse 25');
check('点昵称 (100,110) 选中文字层', resolveClick(nodes, 100, 110)?.name, '小明同学');
// 4) 小图标：命中路径上溯到打过导出预设的图标容器（与尺寸徽标同口径）
check('点图标内部向量 (80,210) 上溯到图标容器 wdsc', resolveClick(nodes, 80, 210)?.name, 'wdsc');
// 5) 真空白（既无内容也无切图）
check('点空白 (30,700) 不选中', resolveClick(nodes, 30, 700), null);
// 6) ⌥ 上钻：Mask group → 全幅 Body frame（旧实现里点不到的结构层）→ 回到命中
const up1 = drillUp(nodes, 30, 60, '536:869');
check('⌥ 上钻一层 得到 Html → Body', up1?.name, 'Html → Body');
const up2 = drillUp(nodes, 30, 60, up1 && up1.node_id);
check('⌥ 到顶后回到默认命中 Mask group', up2?.name, 'Mask group');
check('⌥ 无当前选中时先给默认命中', drillUp(nodes, 30, 60, null)?.name, 'Mask group');
const up3 = drillUp(nodes, 250, 210, '536:888');
check('⌥ 从白卡上钻到 Main Content Stack', up3?.name, 'Main Content Stack');

// 7) 可见性判定：透明/无填充的层一律不算内容
const paint = [
  ['无填充空 frame', { props: { opacity: 1, fills: [] } }, false],
  ['透明 fill', { props: { opacity: 1, fills: [{ visible: true, opacity: 0 }] } }, false],
  ['隐藏 fill', { props: { opacity: 1, fills: [{ visible: false }] } }, false],
  ['整层 opacity=0', { props: { opacity: 0, fills: [{ visible: true }] } }, false],
  ['有文字', { props: { opacity: 1, fills: [], text: { content: 'x' } } }, true],
  ['有导出预设', { props: { opacity: 1, fills: [], exportPresets: PRESET } }, true],
  ['有渲染图', { render_url: 'a.png', props: { opacity: 1, fills: [] } }, true],
  ['图片填充', { props: { opacity: 1, fills: [], hasImageFill: true } }, true],
  ['只有描边', { props: { opacity: 1, fills: [], strokes: [{ visible: true }] } }, true],
  ['只有阴影', { props: { opacity: 1, fills: [], effects: [{}] } }, true],
];
for (const [title, extra, expected] of paint) {
  check('可见性：' + title, paintsSomething({ node_id: 'x', parent_id: null, x: 0, y: 0, width: 1, height: 1, ...extra }), expected);
}

// --- 输出 ---
let fail = 0;
for (const c of cases) {
  const ok = c.actual === c.expected;
  if (!ok) fail++;
  console.log((ok ? 'PASS | ' : 'FAIL | ') + c.title + (ok ? '' : `\n       got=${JSON.stringify(c.actual)} expect=${JSON.stringify(c.expected)}`));
}
console.log(`\n--- ${cases.length - fail} PASS / ${fail} FAIL ---`);
process.exit(fail ? 1 : 0);
