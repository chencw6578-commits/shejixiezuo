// 验证整板主图「切图补洞」的遮挡闸门：
// 上层有遮挡内容的目标切图必须跳过贴回（否则画板上叠在它上面的内容会被盖掉，
// 典型：banner 真切图贴回后把 Tab 栏 / 状态栏 / 定位文字盖没了）；
// 无遮挡的目标照常贴回。直接测 build 后的 dist 产物。
const { splitTargetsByOverlay } = await import('../dist/util/thumbRepair.js');

let pass = 0, fail = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { pass++; console.log('PASS | ' + name); }
  else { fail++; console.log('FAIL | ' + name + (detail ? ' | ' + detail : '')); }
};

const N = (over) => ({
  id: 0, node_id: '', parent_id: null, name: null,
  x: 0, y: 0, width: 0, height: 0,
  visible: true, type: 'RECTANGLE', props: null, render_url: null,
  ...over,
});
const PAINT = { fills: [{ visible: true }] };
const T = (node_id, name, x, y, width, height) => ({ node_id, name, x, y, width, height, props: { exportPresets: [{ format: 'PNG' }] } });

// 真实画板结构（首页1.1 顶部）：banner 组 + 图片填充矩形，上层兄弟是 iOS 状态栏与 Tab 白卡
const bannerBoard = [
  N({ id: 1, node_id: 'banner', name: 'banner', x: 0, y: 0, width: 375, height: 220, type: 'GROUP', props: { fills: [] } }),
  N({ id: 2, node_id: '217:106', parent_id: 'banner', name: 'Rectangle 7', x: 0, y: 0, width: 375, height: 220, props: { hasImageFill: true, fills: [{ visible: true }] } }),
  N({ id: 3, node_id: 'sb', name: 'iOS状态栏', x: 0, y: 0, width: 375, height: 44, type: 'INSTANCE', props: { fills: [] } }),
  N({ id: 4, parent_id: 'sb', node_id: '941', name: '9:41', x: 33, y: 17, width: 28, height: 11, type: 'TEXT', props: { text: { content: '9:41' }, fills: [] } }),
  N({ id: 5, node_id: 'tabs', name: 'Group 11', x: 15, y: 152, width: 345, height: 212, type: 'GROUP', props: { fills: [] } }),
  N({ id: 6, parent_id: 'tabs', node_id: 'tabbg', name: 'Tab 白底', x: 15, y: 152, width: 345, height: 212, props: PAINT }),
];

// ---- 用例 1：banner 目标上层有状态栏文字 + Tab 白底 → 必须跳过 ----
{
  const { patch, skipped } = splitTargetsByOverlay(bannerBoard, [T('217:106', 'Rectangle 7', 0, 0, 375, 220)]);
  ok('banner 目标被判定有遮挡', patch.length === 0 && skipped.length === 1);
  ok('遮挡计数=2(9:41 + Tab白底)', skipped[0] && skipped[0].occluders === 2, JSON.stringify(skipped));
  ok('跳过记录带图层名', skipped[0] && skipped[0].name === 'Rectangle 7');
}

// ---- 用例 2：无遮挡的小图标 → 照常贴回 ----
{
  const board = [
    ...bannerBoard,
    N({ id: 10, node_id: 'icon-a', name: '地图找房图标', x: 20, y: 600, width: 44, height: 44, props: PAINT }),
    N({ id: 11, node_id: 'sb2', name: '另一个状态栏', x: 0, y: 0, width: 375, height: 44, type: 'INSTANCE', props: { fills: [] } }),
  ];
  const { patch, skipped } = splitTargetsByOverlay(board, [T('icon-a', '地图找房图标', 20, 600, 44, 44)]);
  ok('无遮挡目标进入贴回组', patch.length === 1 && patch[0].node_id === 'icon-a');
  ok('无遮挡目标不产生跳过记录', skipped.length === 0, JSON.stringify(skipped));
}

// ---- 用例 3：目标自身子树不算遮挡（上层但属于目标内部）----
{
  const board = [
    N({ id: 1, node_id: 'grp', name: '组件组', x: 100, y: 100, width: 80, height: 80, type: 'GROUP', props: { fills: [] } }),
    N({ id: 2, parent_id: 'grp', node_id: 'grp-child', name: '组件内容', x: 100, y: 100, width: 80, height: 80, props: PAINT }),
  ];
  const { patch, skipped } = splitTargetsByOverlay(board, [T('grp', '组件组', 100, 100, 80, 80)]);
  ok('子树内容不判为遮挡', patch.length === 1 && skipped.length === 0);
}

// ---- 用例 4：不可见图层 / 无绘制内容的纯容器不算遮挡 ----
{
  const board = [
    N({ id: 1, node_id: 'hidden-top', name: '隐藏层', x: 0, y: 0, width: 375, height: 220, visible: false, props: PAINT }),
    N({ id: 2, node_id: 'empty-group', name: '空容器', x: 0, y: 0, width: 375, height: 220, type: 'GROUP', props: { fills: [] } }),
    N({ id: 3, node_id: 'no-paint', name: '无绘制矩形', x: 0, y: 0, width: 375, height: 220, props: { fills: [{ visible: false }] } }),
    N({ id: 4, node_id: 'victim', name: '目标', x: 0, y: 0, width: 375, height: 220, props: PAINT }),
  ];
  const { patch, skipped } = splitTargetsByOverlay(board, [T('victim', '目标', 0, 0, 375, 220)]);
  ok('不可见/无绘制/空容器不误判为遮挡', patch.length === 1 && patch[0].node_id === 'victim' && skipped.length === 0);
}

// ---- 用例 5：下层（id 更小）不算遮挡 ----
{
  const board = [
    N({ id: 1, node_id: 'under', name: '下层内容', x: 0, y: 0, width: 375, height: 220, props: PAINT }),
    N({ id: 2, node_id: 'target', name: '目标', x: 0, y: 0, width: 375, height: 220, props: PAINT }),
  ];
  const { patch, skipped } = splitTargetsByOverlay(board, [T('target', '目标', 0, 0, 375, 220)]);
  ok('绘制在目标之前的图层不算遮挡', patch.length === 1 && skipped.length === 0);
}

// ---- 用例 6：目标不在节点表里 → 不判定，宁可照贴（与 occlusion 口径一致）----
{
  const { patch, skipped } = splitTargetsByOverlay(bannerBoard, [T('ghost', '幽灵图层', 0, 0, 375, 220)]);
  ok('目标不在节点表时视为无遮挡', patch.length === 1 && skipped.length === 0);
}

// ---- 用例 7：混合分组，且部分跳过时两个列表互不串 ----
{
  const board = [
    ...bannerBoard,
    N({ id: 10, node_id: 'icon-b', name: '无遮挡图标', x: 300, y: 700, width: 40, height: 40, props: PAINT }),
  ];
  const { patch, skipped } = splitTargetsByOverlay(board, [
    T('217:106', 'Rectangle 7', 0, 0, 375, 220),
    T('icon-b', '无遮挡图标', 300, 700, 40, 40),
  ]);
  ok('混合场景：贴回组只含无遮挡目标', patch.length === 1 && patch[0].node_id === 'icon-b');
  ok('混合场景：跳过组只含被遮挡目标', skipped.length === 1 && skipped[0].nodeId === '217:106');
}

// ---- 用例 8：相交才算遮挡（上层存在但 bbox 不相交）----
{
  const board = [
    N({ id: 1, node_id: 'above-far', name: '远处上层', x: 0, y: 500, width: 375, height: 100, props: PAINT }),
    N({ id: 2, node_id: 't2', name: '目标', x: 0, y: 0, width: 375, height: 220, props: PAINT }),
  ];
  const { patch, skipped } = splitTargetsByOverlay(board, [T('t2', '目标', 0, 0, 375, 220)]);
  ok('bbox 不相交的上层不算遮挡', patch.length === 1 && skipped.length === 0);
}

console.log(fail ? fail + ' FAIL' : '全部 ' + pass + ' PASS');
process.exit(fail ? 1 : 0);
