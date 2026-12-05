// 整板裁剪遮挡剔除的单测：先 npm run vercel-build 生成 server/dist。
import assert from 'node:assert/strict';
import { occluderRects, applyOccluderMask } from '../server/dist/export/occlusion.js';

let pass = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { pass++; console.log('PASS | ' + name); }
  else { throw new Error('FAIL | ' + name + (detail ? ' | ' + detail : '')); }
};

const painted = { fills: [{ visible: true }] };
const node = (id, nodeId, parentId, x, y, width, height, props, extra = {}) => ({
  id, node_id: nodeId, parent_id: parentId, name: nodeId,
  x, y, width, height, visible: true, type: 'RECTANGLE', props, ...extra,
});

// 按 nodes.id 插入序（z-order）：0 在目标下面，3+ 在目标上面。
const rows = [
  node(0, 'behind', null, 0, 0, 375, 220, painted),
  node(1, 'target', null, 0, 0, 375, 220, painted),
  node(2, 'child', 'target', 0, 0, 100, 50, painted),
  node(3, 'tabs', null, 15, 152, 345, 212, { fills: [] }, { type: 'GROUP' }),
  node(4, 'tab-bg', 'tabs', 15, 152, 345, 48, painted),
  node(5, 'tab-text', 'tabs', 53, 166, 36, 25, {}, { type: 'TEXT' }),
  node(6, 'hidden', null, 0, 0, 375, 50, painted, { visible: false }),
  node(7, 'outside', null, 0, 300, 100, 50, painted),
  node(8, 'empty-group', null, 0, 0, 375, 220, { fills: [] }, { type: 'GROUP' }),
];
const bounds = { x: 0, y: 0, width: 375, height: 220 };
const rects = occluderRects(rows, 'target', bounds);

ok('只剔除上层有绘制内容的相交图层', rects.length === 2, JSON.stringify(rects));
ok('Tab 白底矩形被识别', rects.some((r) => r.nodeId === 'tab-bg' && r.y === 152 && r.height === 48));
ok('Tab 文字被识别', rects.some((r) => r.nodeId === 'tab-text'));
ok('下层图层不误剔', !rects.some((r) => r.nodeId === 'behind'));
ok('目标子树不误剔', !rects.some((r) => r.nodeId === 'child'));
ok('不可见图层不误剔', !rects.some((r) => r.nodeId === 'hidden'));
ok('不相交图层不误剔', !rects.some((r) => r.nodeId === 'outside'));
ok('纯容器组不误剔', !rects.some((r) => r.nodeId === 'tabs' || r.nodeId === 'empty-group'));
ok('目标不在画板时不给 z-order 基准，宁可不剔', occluderRects(rows, 'missing', bounds).length === 0);

// 像素掩码：@1x 矩形 (2,3)-(6,5) 共 8 px 置透明，其余保留。
const W = 10, H = 10;
const rgba = Buffer.alloc(W * H * 4, 255);
const changed = applyOccluderMask(rgba, W, H, bounds, 1, [
  { x: 2, y: 3, width: 4, height: 2, nodeId: 'tab-bg', name: null },
]);
ok('掩码只改目标像素', changed === 8, 'changed=' + changed);
ok('掩码内 alpha=0', rgba[(3 * W + 2) * 4 + 3] === 0 && rgba[(4 * W + 5) * 4 + 3] === 0);
ok('掩码外 alpha=255', rgba[(2 * W + 2) * 4 + 3] === 255 && rgba[(5 * W + 2) * 4 + 3] === 255);

// @2x 坐标换算：画板 (1,1)-(2,2) → 输出像素 (2,2)-(4,4)。
const rgba2 = Buffer.alloc(10 * 10 * 4, 255);
const changed2 = applyOccluderMask(rgba2, 10, 10, { x: 0, y: 0, width: 5, height: 5 }, 2, [
  { x: 1, y: 1, width: 1, height: 1, nodeId: 'tab', name: null },
]);
ok('@2x 坐标按倍率换算', changed2 === 4 && rgba2[(2 * 10 + 2) * 4 + 3] === 0 && rgba2[(2 * 10 + 1) * 4 + 3] === 255);

console.log('总计 ' + pass + ' PASS / 0 FAIL');
