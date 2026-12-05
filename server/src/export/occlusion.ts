/**
 * 整板裁剪的遮挡剔除。
 *
 * frames.thumb_url 是 Figma 整板 exportAsync 的「合成图」——所有图层按 z-order 叠好。
 * 直接按目标图层的 bbox 裁这块位图，会把绘制在它上方、但不属于它的兄弟图层
 * （Tab 栏、状态栏等）一起裁进去。这里按 nodes.id 的插入序（= z-order）找出
 * 这些上层图层，把它们与目标 bbox 的交集从裁剪结果里置为透明。
 *
 * 边界（如实说明）：被上层完全盖住的原始像素在合成图里根本不存在，
 * 这里只能剔除、不能还原；需要完整底图时应使用插件逐图层真切图。
 */
import { pool } from '../db.js';
import type { CropBounds } from './preset.js';

export interface OccluderNode {
  id: string | number;
  node_id: string;
  parent_id: string | null;
  name: string | null;
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean | null;
  type: string | null;
  props: {
    fills?: { visible?: boolean }[];
    strokes?: { visible?: boolean }[];
    text?: unknown;
    hasImageFill?: boolean;
  } | null;
  render_url?: string | null;
}

export interface OccluderRect {
  x: number;
  y: number;
  width: number;
  height: number;
  nodeId: string;
  name: string | null;
}

const paints = (list: { visible?: boolean }[] | undefined): boolean =>
  Array.isArray(list) && list.some((p) => p && p.visible !== false);

/** 只有真正会画像素的节点才算遮挡；GROUP/FRAME 空容器由它的子图层各自参与。 */
function hasPaint(n: OccluderNode): boolean {
  if (n.type === 'TEXT' || n.props?.text) return true;
  if (paints(n.props?.fills) || paints(n.props?.strokes)) return true;
  if (n.props?.hasImageFill || n.render_url) return true;
  return false;
}

function intersect(a: CropBounds, b: CropBounds): CropBounds | null {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.width, b.x + b.width);
  const y1 = Math.min(a.y + a.height, b.y + b.height);
  if (x1 <= x0 || y1 <= y0) return null;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/**
 * 纯函数：计算需要剔除的矩形（画板坐标系，单位 px）。
 * rows 必须按 id 升序（z-order）；目标自身及其子树永不剔除。
 */
export function occluderRects(
  rows: OccluderNode[],
  targetNodeId: string,
  bounds: CropBounds
): OccluderRect[] {
  const childrenOf = new Map<string, OccluderNode[]>();
  const byId = new Map<string, OccluderNode>();
  for (const n of rows) {
    byId.set(n.node_id, n);
    if (!n.parent_id) continue;
    const list = childrenOf.get(n.parent_id) ?? [];
    list.push(n);
    childrenOf.set(n.parent_id, list);
  }

  // 目标子树：DFS 插入序里，子树的最后一个 id 之后才是上层兄弟/祖先的后继。
  const subtree = new Set<string>([targetNodeId]);
  const stack = [targetNodeId];
  while (stack.length) {
    const id = stack.pop()!;
    for (const c of childrenOf.get(id) ?? []) {
      if (subtree.has(c.node_id)) continue;
      subtree.add(c.node_id);
      stack.push(c.node_id);
    }
  }
  let topOfSubtree = 0;
  for (const id of subtree) {
    const n = byId.get(id);
    if (n) topOfSubtree = Math.max(topOfSubtree, Number(n.id));
  }
  // 目标不在本画板节点表里：没有可靠的 z-order 基准，宁可不剔，避免误伤整张图。
  if (!topOfSubtree) return [];

  const out: OccluderRect[] = [];
  for (const n of rows) {
    if (subtree.has(n.node_id) || n.visible === false) continue;
    if (!(Number(n.id) > topOfSubtree)) continue; // 绘制在目标之前 = 下层，不能剔
    if (!(n.width > 0 && n.height > 0) || !hasPaint(n)) continue;
    const box: CropBounds = { x: n.x, y: n.y, width: n.width, height: n.height };
    const hit = intersect(bounds, box);
    if (!hit) continue;
    out.push({ ...hit, nodeId: n.node_id, name: n.name });
  }
  return out;
}

/** 从库里按 z-order 加载画板节点并算出遮挡矩形。 */
export async function loadOccluders(
  fileId: string,
  frameId: string,
  targetNodeId: string,
  bounds: CropBounds
): Promise<OccluderRect[]> {
  const { rows } = await pool.query<OccluderNode>(
    `SELECT id, node_id, parent_id, name, x, y, width, height, visible, type, props, render_url
     FROM nodes WHERE file_id = $1 AND frame_id = $2 ORDER BY id`,
    [fileId, frameId]
  );
  return occluderRects(rows, targetNodeId, bounds);
}

/**
 * 把遮挡矩形对应的输出像素置为全透明。返回实际修改的像素数（便于调用方记录）。
 * scale = 输出倍率，bounds = 裁剪框（画板坐标系）。
 */
export function applyOccluderMask(
  rgba: Buffer,
  W: number,
  H: number,
  bounds: CropBounds,
  scale: number,
  rects: OccluderRect[]
): number {
  let changed = 0;
  for (const r of rects) {
    const x0 = Math.max(0, Math.floor((r.x - bounds.x) * scale));
    const y0 = Math.max(0, Math.floor((r.y - bounds.y) * scale));
    const x1 = Math.min(W, Math.ceil((r.x + r.width - bounds.x) * scale));
    const y1 = Math.min(H, Math.ceil((r.y + r.height - bounds.y) * scale));
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const i = (y * W + x) * 4;
        if (i < 0 || i + 3 >= rgba.length) continue;
        if (rgba[i + 3] !== 0) changed++;
        rgba[i] = 0;
        rgba[i + 1] = 0;
        rgba[i + 2] = 0;
        rgba[i + 3] = 0;
      }
    }
  }
  return changed;
}
