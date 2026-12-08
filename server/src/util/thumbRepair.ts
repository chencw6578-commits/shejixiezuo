/**
 * 整板主图「切图补洞」修复。
 *
 * 背景：Figma 插件用 node.exportAsync 导出整板 PNG 时，某些图层（典型：带组件
 * 属性/变体的实心图标）在整板渲染中会丢失，表现为画板上出现空白；但这些图层
 * 的「逐图层切图」单独 exportAsync 时内容正常。画布主图（frames.thumb_url）是
 * 一份位图，前端只负责显示，无法在渲染环节把丢失的图标补回来。
 *
 * 本模块用已入库的真实切图（assets.source='figma'）按图层坐标贴回整板图，重建
 * 一份完整主图。安全约束：
 *  1. 空白闸门：任一目标切图全透明（无可见像素）→ 整份中止，不写任何数据，
 *     把问题退回 Figma 源头修复（避免拿一张同样空白的切图去「补」空白）。
 *  2. 只补「带 export 标记」的图层（与画布虚线框/批量切图同一口径），不碰散图。
 *  3. 坐标倍率由 resolveBoardScale 判定（只认整数倍或≈1x），不依赖可能写错的
 *     frames.scale；倍率不可信时放弃补洞（主图带留白时按比值缩放会把切图推偏成重影）。
 *  4. 幂等：已修复过的画板（thumb_url 指向 @repaired 对象）默认跳过。
 *  5. 先写新对象 → 改库 → 保留旧对象，任何一步失败都不会让主图指向空地址。
 */
import sharp from 'sharp';
import { createHash } from 'node:crypto';
import { pool } from '../db.js';
import { type Storage } from '../storage/index.js';
import { loadStoredAsset, hasVisiblePixels } from '../export/crop.js';
import { occluderRects, type OccluderNode } from '../export/occlusion.js';
import { encodeThumbnail } from './imageEncode.js';

export interface RepairOptions {
  /** 已修复过的画板是否强制重跑（默认跳过） */
  force?: boolean;
  /** 只处理这些 frame id；不传则处理 file 下全部画板 */
  frameIds?: string[];
}

export interface FrameRepairReport {
  frameId: string;
  frameName: string;
  status: 'repaired' | 'skipped' | 'aborted' | 'failed';
  /** 实际贴回的切图数 */
  patched: number;
  /** 参与合成的目标切图总数 */
  targets: number;
  /** 因空白被跳过的切图数 */
  blankSkipped?: number;
  /** 因「上层有遮挡」被跳过的目标：贴回会盖住叠在它上面的内容（如 banner 上的 Tab 栏） */
  overlaySkipped?: string[];
  /** 因「整板图该处已有内容」被跳过的目标：再贴一次就是图标/文字重影 */
  existingSkipped?: string[];
  reason?: string;
}

export interface RepairSummary {
  fileId: string;
  frames: FrameRepairReport[];
  repaired: number;
  skipped: number;
  aborted: number;
  failed: number;
  changedUrls: string[];
}

const REPAIRED_MARK = '@repaired.';

interface SliceRow {
  node_id: string;
  name: string | null;
  url: string;
  x: number;
  y: number;
  width: number;
  height: number;
  props: unknown;
}

/**
 * 判断一个图层是否为「带 export 标记的切图节点」。
 * 与 Canvas.sliceNodes / assets 导出口径一致：props.exportPresets 非空。
 */
function hasExportPreset(props: unknown): boolean {
  if (!props || typeof props !== 'object') return false;
  const presets = (props as Record<string, unknown>).exportPresets;
  return Array.isArray(presets) && presets.length > 0;
}

export interface CompositeInput {
  buf: Buffer;
  name: string;
  /** 相对画板左上角的设计坐标 */
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CompositePlan {
  layers: { input: Buffer; left: number; top: number; name: string }[];
  blankNames: string[];
  /** 整板图该处「已经有内容」而跳过的目标（贴回会造成重影） */
  existingNames: string[];
  failedNames: string[];
}

export interface PlainCheckOptions {
  /** 与区域主色相差多少（单通道最大差，0-255）算作「有内容」像素 */
  tolerance?: number;
  /** 「有内容」像素占比超过该比例即判定区域非空白 */
  noiseRatio?: number;
}

/**
 * 判断整板图上某个矩形区域是否「空白 / 单色」。
 *
 * 用途：补洞只能贴到真正的空洞上。若整板图该处已经画着内容（典型：插件把
 * 「图标 + 文字」当整块切图导出，整板图本身也正常渲染了这段内容），再贴一次
 * 就是同一内容画两遍——文字笔画叠加变厚（看起来「莫名加粗」）、图标叠出多份。
 * 所以贴回前必须先问：这块地方现在是空的吗？
 *
 * 判定：区域内非透明像素相对均值的单通道偏离 > tolerance 的比例超过
 * noiseRatio 就认为「有内容」。整块透明（真空洞）或无透明像素偏离（纯色底）
 * 都算空白。小图标（约占 bbox 4%）也能被识别出来。
 */
export async function regionLooksPlain(
  board: Buffer,
  left: number,
  top: number,
  width: number,
  height: number,
  opts: PlainCheckOptions = {}
): Promise<boolean> {
  const tolerance = opts.tolerance ?? 28;
  const noiseRatio = opts.noiseRatio ?? 0.015;
  const meta = await sharp(board).metadata();
  const bw = meta.width ?? 0;
  const bh = meta.height ?? 0;
  if (!bw || !bh) return true;
  const x = Math.max(0, Math.round(left));
  const y = Math.max(0, Math.round(top));
  const w = Math.min(Math.round(width), bw - x);
  const h = Math.min(Math.round(height), bh - y);
  if (w <= 0 || h <= 0) return true; // 完全落在画板外：没有内容可覆盖
  const { data, info } = await sharp(board)
    .extract({ left: x, top: y, width: w, height: h })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const ch = info.channels;
  const total = info.width * info.height;
  if (!total) return true;
  let sr = 0, sg = 0, sb = 0, opaque = 0;
  for (let i = 0; i < total; i++) {
    if (data[i * ch + 3] < 16) continue;
    sr += data[i * ch];
    sg += data[i * ch + 1];
    sb += data[i * ch + 2];
    opaque++;
  }
  if (!opaque) return true; // 整块透明 = 真空洞
  const mr = sr / opaque, mg = sg / opaque, mb = sb / opaque;
  let deviating = 0;
  for (let i = 0; i < total; i++) {
    if (data[i * ch + 3] < 16) continue; // 透明像素视为「没有内容」
    const d = Math.max(
      Math.abs(data[i * ch] - mr),
      Math.abs(data[i * ch + 1] - mg),
      Math.abs(data[i * ch + 2] - mb)
    );
    if (d > tolerance) deviating++;
  }
  return deviating / total <= noiseRatio;
}

/**
 * 纯合成规划（不碰 DB / 存储，便于单测）：验空白、算实测倍率与坐标、缩放切图。
 * scale 由调用方按「整板解码宽 / frame.width」传入。
 * 传入 board 时额外做「该处已有内容」闸门：非空白区域不贴（避免重影）。
 */
export async function buildCompositeLayers(
  boardWidth: number,
  boardHeight: number,
  scale: number,
  slices: CompositeInput[],
  board?: Buffer
): Promise<CompositePlan> {
  const layers: { input: Buffer; left: number; top: number; name: string }[] = [];
  const blankNames: string[] = [];
  const existingNames: string[] = [];
  const failedNames: string[] = [];
  for (const t of slices) {
    if (!hasVisiblePixels(t.buf)) {
      blankNames.push(t.name);
      continue;
    }
    const left = Math.round(t.x * scale);
    const top = Math.round(t.y * scale);
    const w = Math.max(1, Math.round(t.width * scale));
    const h = Math.max(1, Math.round(t.height * scale));
    if (left >= boardWidth || top >= boardHeight || left + w <= 0 || top + h <= 0) continue;
    // 内容闸门：整板图这块地方已经画着东西 → 贴回就是重影，跳过
    if (board && !(await regionLooksPlain(board, left, top, w, h))) {
      existingNames.push(t.name);
      continue;
    }
    const sized = await sharp(t.buf).resize(w, h, { fit: 'fill', kernel: 'lanczos3' }).png().toBuffer();
    layers.push({ input: sized, left, top, name: t.name });
  }
  return { layers, blankNames, existingNames, failedNames };
}

export interface OverlaySkipInfo {
  nodeId: string;
  name: string | null;
  /** 与目标 bbox 相交的上层绘制图层数 */
  occluders: number;
}

/**
 * 纯函数：把目标切图分成「可安全贴回」与「上层有遮挡应跳过」两组。
 *
 * 贴回是把切图按 bbox 直接覆盖整板图；若目标上方还绘制着别的图层（典型：
 * banner 图片被 Tab 栏、状态栏叠着），贴回会把这些上层内容盖掉，画板上
 * 「凭空消失」一块内容。这类目标宁可放弃补洞也不破坏画面——真正在整板
 * 导出中丢失内容的图层（实心图标）上方通常没有遮挡，不受影响。
 *
 * nodes 必须按 id 升序（z-order）；目标不在节点表里时视为无遮挡
 * （与 occlusion.ts 的口径一致：没有 z-order 基准就不做判定）。
 */
export function splitTargetsByOverlay(
  nodes: OccluderNode[],
  targets: SliceRow[]
): { patch: SliceRow[]; skipped: OverlaySkipInfo[] } {
  const patch: SliceRow[] = [];
  const skipped: OverlaySkipInfo[] = [];
  for (const t of targets) {
    const rects = occluderRects(
      nodes,
      t.node_id,
      { x: t.x, y: t.y, width: t.width, height: t.height }
    );
    if (rects.length) skipped.push({ nodeId: t.node_id, name: t.name, occluders: rects.length });
    else patch.push(t);
  }
  return { patch, skipped };
}

/**
 * 由「整板图尺寸 + 画板尺寸」推断像素倍率。
 *
 * 关键教训（2026-12-08 用户报「重新上传后图标变多」）：主图尺寸并不总是
 * 画板尺寸的整数倍。Figma 导出 / 服务端出图都可能在四周留 12~24px 空白，
 * 此时 boardWidth/frame.width 会得到 1.064 这种非整数「倍率」。直接拿来乘
 * 坐标，切图就会被推到 x*1.064、y*1.064 —— 相当于把同一内容画到偏右下 6.4%
 * 的位置，视觉上就是「图标/文字变多、错位重影」（实测偏移正是坐标的 6.4%）。
 *
 * 因此只接受两种可信倍率：
 *  1. 整数倍率（1x/2x/3x/4x…），允许 3% 误差；
 *  2. 两轴都接近 1 且偏差 < 15% —— 视为同一尺寸（导出留白），倍率取 1。
 * 其余情况返回 null：宁可放弃补洞，也不能把整张主图贴坏。
 */
export function resolveBoardScale(
  boardWidth: number,
  boardHeight: number,
  frameWidth: number,
  frameHeight: number
): number | null {
  if (!(boardWidth > 0) || !(boardHeight > 0) || !(frameWidth > 0) || !(frameHeight > 0)) return null;
  const rx = boardWidth / frameWidth;
  const ry = boardHeight / frameHeight;
  const near = (a: number, b: number, tol: number) => Math.abs(a - b) <= tol;
  const snapped = Math.round((rx + ry) / 2);
  if (snapped >= 1 && near(rx, snapped, snapped * 0.03) && near(ry, snapped, snapped * 0.03)) {
    return snapped;
  }
  // 非整数但两轴都贴近 1：主图带留白（如 399×824 对 375×812），按 1x 定位
  if (near(rx, 1, 0.15) && near(ry, 1, 0.15)) return 1;
  return null;
}

/**
 * 合成单张画板。返回该画板的处理报告；任何异常收敛为 status='failed'，不影响其他画板。
 */
export async function repairFrameThumb(
  fileId: string,
  frameId: string,
  storage: Storage,
  opts: RepairOptions = {}
): Promise<FrameRepairReport> {
  const frameRes = await pool.query<{
    id: string; name: string; thumb_url: string | null; width: number; height: number;
  }>(
    `SELECT fr.id, fr.name, fr.thumb_url, fr.width, fr.height
     FROM frames fr WHERE fr.id = $1 AND fr.file_id = $2 LIMIT 1`,
    [frameId, fileId]
  );
  const frame = frameRes.rows[0];
  if (!frame) {
    return { frameId, frameName: '-', status: 'failed', patched: 0, targets: 0, reason: '画板不存在' };
  }
  if (!frame.thumb_url) {
    return { frameId, frameName: frame.name, status: 'skipped', patched: 0, targets: 0, reason: '画板无主图，无法补洞' };
  }
  if (!opts.force && frame.thumb_url.includes(REPAIRED_MARK)) {
    return { frameId, frameName: frame.name, status: 'skipped', patched: 0, targets: 0, reason: '已修复过（可 force 重跑）' };
  }
  if (!(frame.width > 0) || !(frame.height > 0)) {
    return { frameId, frameName: frame.name, status: 'failed', patched: 0, targets: 0, reason: '画板尺寸非法' };
  }

  // 目标图层：有 export 标记的图层，且存在 figma 来源的 PNG 切图
  const sliceRes = await pool.query<SliceRow>(
    `SELECT a.node_id, a.name, a.url, n.x, n.y, n.width, n.height, n.props
     FROM assets a
     JOIN nodes n ON n.frame_id = a.frame_id AND n.node_id = a.node_id AND n.file_id = a.file_id
     WHERE a.frame_id = $1 AND a.file_id = $2 AND a.source = 'figma' AND a.format = 'PNG'
     ORDER BY n.id`,
    [frameId, fileId]
  );
  const targets = sliceRes.rows.filter((r) => hasExportPreset(r.props)) as SliceRow[];
  if (!targets.length) {
    return { frameId, frameName: frame.name, status: 'skipped', patched: 0, targets: 0, reason: '没有带 export 标记的真实切图' };
  }

  // ---- 遮挡闸门 ----
  // 目标上方还绘制着其他内容时，贴回切图会把这些上层内容盖掉（画板上凭空
  // 消失一块）。这类目标跳过：宁可少补一个图标，也不能让画板显示残缺。
  const nodeRows = (
    await pool.query<OccluderNode>(
      `SELECT id, node_id, parent_id, name, x, y, width, height, visible, type, props, render_url
       FROM nodes WHERE file_id = $1 AND frame_id = $2 ORDER BY id`,
      [fileId, frameId]
    )
  ).rows;
  const { patch, skipped } = splitTargetsByOverlay(nodeRows, targets);
  const skippedNames = skipped.map((s) => `「${s.name ?? s.nodeId}」(${s.occluders} 个上层图层)`);
  if (!patch.length) {
    return {
      frameId, frameName: frame.name, status: 'skipped', patched: 0, targets: targets.length,
      overlaySkipped: skippedNames,
      reason: `全部 ${targets.length} 个目标的上层都有遮挡内容，为保护画板显示跳过贴回`,
    };
  }

  let boardBuf: Buffer;
  let boardMeta: { width: number; height: number };
  try {
    boardBuf = await loadStoredAsset(frame.thumb_url);
    const meta = await sharp(boardBuf).metadata();
    if (!meta.width || !meta.height) throw new Error('主图解码失败');
    boardMeta = { width: meta.width, height: meta.height };
  } catch (err) {
    return { frameId, frameName: frame.name, status: 'failed', patched: 0, targets: targets.length, reason: `主图读取失败：${err instanceof Error ? err.message : String(err)}` };
  }
  // 实测倍率：不依赖 frames.scale（历史数据可能写错），但必须过 resolveBoardScale——
  // 主图带留白时 boardWidth/frame.width 会得到 1.064 这类假倍率，直接乘坐标会把
  // 切图整体推偏（实测偏移正好是坐标的 6.4%），形成「图标/文字变多」的重影。
  const scale = resolveBoardScale(boardMeta.width, boardMeta.height, frame.width, frame.height);
  if (scale === null) {
    return {
      frameId, frameName: frame.name, status: 'skipped', patched: 0, targets: targets.length,
      reason: `主图尺寸 ${boardMeta.width}×${boardMeta.height} 与画板 ${Math.round(frame.width)}×${Math.round(frame.height)} 不成整数倍，无法安全定位切图，已放弃补洞`,
    };
  }

  // ---- 空白闸门 ----
  // 逐张验像素：空白切图跳过（不能拿空白图去补空白）；若目标切图「全部」空白，
  // 说明这批切图整体不可用 → 整份中止并把问题退回 Figma 源头，不写入任何数据。
  // 个别历史空图不应拖垮整张画板，所以只在「全部空白」时才 aborted。
  const compositeInputs: CompositeInput[] = [];
  const failedNames: string[] = [];
  for (const t of patch) {
    let sliceBuf: Buffer;
    try {
      sliceBuf = await loadStoredAsset(t.url);
    } catch (err) {
      failedNames.push(`「${t.name ?? t.node_id}」${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    compositeInputs.push({
      buf: sliceBuf,
      name: t.name ?? t.node_id,
      x: t.x, y: t.y, width: t.width, height: t.height,
    });
  }
  const { layers, blankNames, existingNames } = await buildCompositeLayers(
    boardMeta.width, boardMeta.height, scale, compositeInputs, boardBuf
  );

  const usable = layers.length;
  if (usable === 0) {
    if (blankNames.length === patch.length) {
      return {
        frameId, frameName: frame.name, status: 'aborted', patched: 0, targets: targets.length,
        blankSkipped: blankNames.length, overlaySkipped: skippedNames.length ? skippedNames : undefined,
        reason: `全部 ${patch.length} 张可贴回切图均为全透明空白，已中止（需回 Figma 检查图层导出设置）`,
      };
    }
    if (existingNames.length === patch.length) {
      return {
        frameId, frameName: frame.name, status: 'skipped', patched: 0, targets: targets.length,
        existingSkipped: existingNames,
        overlaySkipped: skippedNames.length ? skippedNames : undefined,
        reason: `整板图这 ${patch.length} 处都已有内容，贴回只会造成图标/文字重影，已全部跳过（主图本身无需补洞）`,
      };
    }
    const reason = failedNames.length
      ? `目标切图全部读取失败：${failedNames.slice(0, 3).join('；')}`
      : '所有切图都在画板外，无需补洞';
    return {
      frameId, frameName: frame.name, status: 'skipped', patched: 0, targets: targets.length,
      blankSkipped: blankNames.length, existingSkipped: existingNames.length ? existingNames : undefined,
      overlaySkipped: skippedNames.length ? skippedNames : undefined, reason,
    };
  }

  try {
    const composed = await sharp(boardBuf)
      .composite(layers.map((l) => ({ input: l.input, left: l.left, top: l.top })))
      .png()
      .toBuffer();
    const encoded = await encodeThumbnail(composed);
    // key 加内容指纹：修复重建的主图内容变了 URL 必变，绕开 Blob 同路径覆盖 + 长缓存
    const contentHash = createHash('md5').update(composed).digest('hex').slice(0, 8);
    const key = `files/${fileId}/frames/${frame.id}@repaired-${contentHash}.${encoded.ext}`;
    const newUrl = await storage.put(key, encoded.data, encoded.contentType);
    await pool.query('UPDATE frames SET thumb_url = $1 WHERE id = $2 AND file_id = $3', [newUrl, frameId, fileId]);
    return {
      frameId, frameName: frame.name, status: 'repaired',
      patched: layers.length, targets: targets.length,
      blankSkipped: blankNames.length,
      existingSkipped: existingNames.length ? existingNames : undefined,
      overlaySkipped: skippedNames.length ? skippedNames : undefined,
      reason: [
        skippedNames.length
          ? `已贴回 ${layers.length} 张；${skippedNames.length} 张因上层有遮挡跳过（保护画板显示）`
          : undefined,
        existingNames.length
          ? `${existingNames.length} 张因整板图该处已有内容跳过（避免图标/文字重影）`
          : undefined,
      ].filter(Boolean).join('；') || undefined,
    };
  } catch (err) {
    return { frameId, frameName: frame.name, status: 'failed', patched: 0, targets: targets.length, reason: `合成写入失败：${err instanceof Error ? err.message : String(err)}` };
  }
}

/** 修复一个设计文件下的画板（可指定 frameIds）。 */
export async function repairFileThumbs(
  fileId: string,
  storage: Storage,
  opts: RepairOptions = {}
): Promise<RepairSummary> {
  let ids = opts.frameIds;
  if (!ids) {
    const r = await pool.query<{ id: string }>('SELECT id FROM frames WHERE file_id = $1 ORDER BY sort_order, id', [fileId]);
    ids = r.rows.map((x) => x.id);
  }
  const frames: FrameRepairReport[] = [];
  const changedUrls: string[] = [];
  for (const id of ids) {
    const report = await repairFrameThumb(fileId, id, storage, opts);
    frames.push(report);
    if (report.status === 'repaired') {
      const u = await pool.query<{ thumb_url: string | null }>('SELECT thumb_url FROM frames WHERE id = $1', [id]);
      if (u.rows[0]?.thumb_url) changedUrls.push(u.rows[0].thumb_url);
    }
  }
  return {
    fileId,
    frames,
    repaired: frames.filter((f) => f.status === 'repaired').length,
    skipped: frames.filter((f) => f.status === 'skipped').length,
    aborted: frames.filter((f) => f.status === 'aborted').length,
    failed: frames.filter((f) => f.status === 'failed').length,
    changedUrls,
  };
}

export { REPAIRED_MARK };
