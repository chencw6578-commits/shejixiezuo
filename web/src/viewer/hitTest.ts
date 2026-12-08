/**
 * 画布命中解析（P0 命中修正 + P1 ⌥ 上钻）。
 *
 * 旧实现：每个图层一个 `.hotzone` div，按 nodes 数组序渲染（越靠后越在上），点击由 DOM
 * 命中最上面那个 div 决定。问题在于 Figma 常见的「全幅透明 Body frame」排在背景组之后，
 * 于是背景组的任何图层永远不可能成为命中的最上层——画板顶部有切图的背景，点了没反应。
 *
 * 新口径：
 *   1. 只有「真的画了像素」的节点才算命中候选（透明 FRAME / GROUP 只提供结构，不遮点击）；
 *   2. 命中后若该节点自身没有 Figma Export 预设，就近上溯到「带预设的祖先」
 *      （与 server/src/export/preset.ts 的 small / sameSize 豁免同口径）——
 *      切图是交付单位，点切图上的任意像素应当选中切图那一层；
 *   3. ⌥(Alt)+点击：在包含该点的候选里「逐级向外」走一步（面积更大的最近一层），
 *      到顶回到默认命中，便于查看 Html → Body / Header 这类结构层。
 *
 * 本文件是纯函数，不依赖 React / DOM，便于 tools/test-hit-resolve.cjs 直接测。
 */

/** 命中计算只需要的最小节点形状（LayerNode 可直接传入）。 */
export interface HitNode {
  node_id: string;
  parent_id: string | null;
  x: number;
  y: number;
  width: number;
  height: number;
  render_url?: string | null;
  props?: {
    opacity?: number;
    fills?: { visible?: boolean; opacity?: number }[];
    strokes?: { visible?: boolean; opacity?: number }[];
    effects?: unknown[];
    text?: { content?: string };
    exportPresets?: unknown[];
    hasImageFill?: boolean;
  } | null;
}

/** 边界容差：图层叠边、亚像素四舍五入后仍应算命中 */
const TOL = 0.5;
/** 上溯层数上限，与后端预设继承一致（防止畸形树无限走） */
const MAX_UP = 8;

/** 该节点是否在画面上画了任何像素。透明的结构容器返回 false。 */
export function paintsSomething(n: HitNode): boolean {
  const p = n.props;
  if (!p) return false;
  // 整层透明 = 看不见，不拦点击
  if ((p.opacity ?? 1) <= 0.01) return false;
  if (p.exportPresets && p.exportPresets.length > 0) return true;
  if (p.text && (p.text.content ?? '').length > 0) return true;
  if (n.render_url) return true;
  if (p.hasImageFill) return true;
  if (p.fills?.some((f) => f.visible !== false && (f.opacity ?? 1) > 0.01)) return true;
  if (p.strokes?.some((s) => s.visible !== false && (s.opacity ?? 1) > 0.01)) return true;
  if (p.effects && p.effects.length > 0) return true;
  return false;
}

function contains(n: HitNode, x: number, y: number): boolean {
  return (
    x >= n.x - TOL && y >= n.y - TOL &&
    x <= n.x + n.width + TOL && y <= n.y + n.height + TOL
  );
}

function encloses(outer: HitNode, inner: HitNode): boolean {
  return (
    outer.x <= inner.x + TOL && outer.y <= inner.y + TOL &&
    outer.x + outer.width >= inner.x + inner.width - TOL &&
    outer.y + outer.height >= inner.y + inner.height - TOL
  );
}

const areaOf = (n: HitNode) => Math.max(0, n.width) * Math.max(0, n.height);

/** 包含该点的全部节点，保持数组序（末尾 = z 最高 = 视觉最上层）。 */
export function hitStack(nodes: Iterable<HitNode>, x: number, y: number): HitNode[] {
  const out: HitNode[] = [];
  for (const n of nodes) if (contains(n, x, y)) out.push(n);
  return out;
}

/** 就近上溯到「带 Figma Export 预设」的祖先；口径与后端 attachPresetAncestors 一致。 */
export function markAncestor(
  n: HitNode,
  byId: Map<string, HitNode>
): HitNode | null {
  let cur = n.parent_id ? byId.get(n.parent_id) : undefined;
  let depth = 0;
  while (cur && depth++ < MAX_UP) {
    if (cur.props?.exportPresets && cur.props.exportPresets.length > 0) {
      // 同尺寸豁免：外层容器与内部同尺寸图片层（如 375×240 的背景组）视为同一元素
      const sameSize =
        Math.abs(cur.width - n.width) <= 2 && Math.abs(cur.height - n.height) <= 2;
      // 小图标豁免：祖先不大且不夸张地大于当前节点，避免点小元素误选大容器
      const small =
        cur.width <= 256 && cur.height <= 256 &&
        cur.width <= Math.max(64, n.width * 4) &&
        cur.height <= Math.max(64, n.height * 4);
      if (sameSize || small) return cur;
    }
    cur = cur.parent_id ? byId.get(cur.parent_id) : undefined;
  }
  return null;
}

function indexOf(nodes: Iterable<HitNode>): Map<string, HitNode> {
  const m = new Map<string, HitNode>();
  for (const n of nodes) m.set(n.node_id, n);
  return m;
}

/**
 * 单击命中：最上层「真画了东西」的节点；若它本身没打切图预设，就上溯到就近的切图祖先。
 * 返回 null 表示点在真正的空白处（既无内容也无切图）。
 */
export function resolveClick<N extends HitNode>(
  nodes: Iterable<N>,
  x: number,
  y: number,
  byId?: Map<string, N>
): N | null {
  const list = Array.isArray(nodes) ? nodes : [...nodes];
  const index = byId ?? (indexOf(list) as Map<string, N>);
  const stack = hitStack(list, x, y) as N[];
  for (let i = stack.length - 1; i >= 0; i--) {
    const n = stack[i];
    if (!paintsSomething(n)) continue;
    return (markAncestor(n, index as Map<string, HitNode>) as N | null) ?? n;
  }
  return null;
}

/**
 * ⌥+点击上钻：在当前点位的候选栈里，取「面积更大的最近外层」。
 * - 当前选中不在该点位时：先返回该点位的默认命中（第一次 ⌥ 点击不跳级）；
 * - 已经是最外层时：回到默认命中，形成可往复的循环。
 */
export function drillUp<N extends HitNode>(
  nodes: Iterable<N>,
  x: number,
  y: number,
  currentId: string | null | undefined,
  byId?: Map<string, N>
): N | null {
  const list = Array.isArray(nodes) ? nodes : [...nodes];
  const index = byId ?? (indexOf(list) as Map<string, N>);
  const stack = hitStack(list, x, y) as N[];
  const cur = currentId ? stack.find((n) => n.node_id === currentId) ?? null : null;
  if (!cur) return resolveClick(list, x, y, index);
  const base = areaOf(cur);
  const outer = stack
    .filter((n) => n.node_id !== cur.node_id && areaOf(n) > base + 0.5 && encloses(n, cur))
    .sort((a, b) => areaOf(a) - areaOf(b));
  if (outer.length) return outer[0];
  return resolveClick(list, x, y, index) ?? (stack[stack.length - 1] as N);
}
