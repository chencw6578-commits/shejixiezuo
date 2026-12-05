/**
 * 单图层切图解析：HTTP /api/assets/export 与 MCP get_assets 共用同一条链路。
 *
 * 优先顺序：插件上传的真实切图 → 就近真切图重采样 → 整板 PNG 裁剪 →
 * 本地近似渲染 / Figma REST 真实导出。全透明图绝不交付（Windows 缩略图会变黑块）。
 */
import { pool } from '../db.js';
import { downloadImage, getImages } from '../figma/client.js';
import { getStorage } from '../storage/index.js';
import { isLocalFile, renderLocalSlice } from './local.js';
import { cropSliceFromBoard, hasVisiblePixels, loadStoredAsset, upscaleRealSlice } from './crop.js';
import { resolveExportTarget } from './preset.js';

const FORMATS = new Set(['PNG', 'SVG', 'PDF', 'JPG']);
const CONTENT_TYPES: Record<string, string> = {
  PNG: 'image/png',
  SVG: 'image/svg+xml',
  JPG: 'image/jpeg',
  PDF: 'application/pdf',
};

const safeName = (name: string) => name.replace(/[\\/:*?"<>|]/g, '_').slice(0, 80) || 'asset';

/** 全透明 PNG 绝不交付：下载后在 Windows 缩略图里就是一块黑。非 PNG 沿用原逻辑。 */
export const usableSlice = (buf: Buffer) => buf.length > 0 && hasVisiblePixels(buf);

export class SliceError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

interface PreferredSlice { id: string; url: string; source: string }

/**
 * 精确命中插件按 Figma Export 预设上传的真实切图（source='figma'），
 * 或此前由「就近真切图放大」产生的缓存（source='upscaled'，同尺寸直接复用）。
 * 整板裁剪（source='crop'）只是兜底产物，绝不能当缓存命中。
 */
export async function findPreferredSlice(
  fileId: string, nodeId: string, format: string, scale: number
): Promise<PreferredSlice | null> {
  const { rows } = await pool.query<PreferredSlice>(
    `SELECT id, url, source FROM assets
     WHERE file_id = $1 AND node_id = $2 AND format = $3 AND scale = $4
       AND source IN ('figma', 'upscaled')
     ORDER BY CASE source WHEN 'figma' THEN 0 ELSE 1 END, created_at DESC
     LIMIT 1`,
    [fileId, nodeId, format, scale]
  );
  return rows[0] ?? null;
}

/**
 * 就近真实切图：精确倍率没有插件真切图时，找同节点同格式里
 * 「倍率 ≥ 目标的最小一张」降采样；没有高位源才退回放大兜底。
 * SVG 与倍率无关，任意一张都行。
 */
export async function findNearestRealSlice(
  fileId: string, nodeId: string, format: string, scale: number
): Promise<PreferredSlice | null> {
  if (format === 'SVG') {
    const { rows } = await pool.query<PreferredSlice>(
      `SELECT id, url, source FROM assets
       WHERE file_id = $1 AND node_id = $2 AND format = 'SVG' AND source = 'figma'
       ORDER BY created_at DESC LIMIT 1`,
      [fileId, nodeId]
    );
    return rows[0] ?? null;
  }
  const { rows } = await pool.query<PreferredSlice & { scale: number }>(
    `SELECT id, url, source, scale FROM assets
     WHERE file_id = $1 AND node_id = $2 AND format = $3 AND source = 'figma' AND scale BETWEEN 0.5 AND 4
     ORDER BY created_at DESC`,
    [fileId, nodeId, format]
  );
  if (!rows.length) return null;
  const higher = rows.filter((r) => r.scale >= scale).sort((a, b) => a.scale - b.scale);
  const lower = rows.filter((r) => r.scale < scale).sort((a, b) => b.scale - a.scale);
  const pick = higher[0] ?? lower[0];
  return pick ? { id: pick.id, url: pick.url, source: pick.source } : null;
}

export interface SliceAsset {
  id: string;
  url: string;
  format: string;
  scale: number;
  created_at?: string;
  size?: number;
  source?: string;
  resolvedFrom?: unknown;
  /** 整板裁剪兜底时，被上层遮挡图层置透明的统计；真切图路径不带此字段 */
  occluded?: { rects: number; pixels: number };
}

/**
 * 解析（必要时生成）一个图层的切图，返回可下载的 URL。
 * 抛 SliceError(status, message)，HTTP 路由直接映射为状态码。
 */
export async function resolveSliceAsset(
  fileId: string,
  nodeId: string,
  format = 'PNG',
  scale: number = 2,
  name?: string
): Promise<SliceAsset> {
  if (!FORMATS.has(format)) throw new SliceError(400, `不支持的格式: ${format}`);
  const s = Number(scale);
  if (!(s >= 0.5 && s <= 4)) throw new SliceError(400, 'scale 取值范围 0.5-4');

  const file = (
    await pool.query<{ figma_key: string; source: string }>(
      'SELECT figma_key, source FROM design_files WHERE id = $1',
      [fileId]
    )
  ).rows[0];
  if (!file) throw new SliceError(404, '文件不存在');

  const node = (
    await pool.query<{ props: { exportPresets?: unknown[] } | null; frame_id: string }>(
      'SELECT props, frame_id FROM nodes WHERE file_id = $1 AND node_id = $2 LIMIT 1',
      [fileId, nodeId]
    )
  ).rows[0];
  if (!node) throw new SliceError(404, '图层不存在');

  const ext = format.toLowerCase();
  const localOnly = isLocalFile(file.source, file.figma_key);
  const target = await resolveExportTarget(fileId, node.frame_id, nodeId);
  const resolvedFrom = target?.resolvedFrom ?? null;
  const assetNodeId = target?.nodeId ?? nodeId;

  // 1) 插件按 Figma Export 预设上传的真实切图 / 已缓存的放大图
  const real = await findPreferredSlice(fileId, assetNodeId, format, s);
  if (real) {
    try {
      const buf = await loadStoredAsset(real.url);
      if (usableSlice(buf)) {
        return { id: real.id, url: real.url, format, scale: s, size: buf.length, source: real.source, resolvedFrom };
      }
    } catch {
      // 存储文件丢失：继续走兜底，不把用户卡死
    }
  }

  // 1b) 就近真切图重采样（仅本地文件；Figma 直连走 REST 真矢量更好）
  if (!real && localOnly) {
    const near = await findNearestRealSlice(fileId, assetNodeId, format, s);
    if (near) {
      try {
        const buf = await loadStoredAsset(near.url);
        if (usableSlice(buf)) {
          if (format === 'SVG') {
            return { id: near.id, url: near.url, format, scale: s, size: buf.length, source: near.source, resolvedFrom };
          }
          const b = target?.bounds ?? (
            await pool.query<{ width: number; height: number }>(
              'SELECT width, height FROM nodes WHERE file_id = $1 AND node_id = $2 LIMIT 1',
              [fileId, nodeId]
            )
          ).rows[0];
          if (b && b.width > 0 && b.height > 0) {
            const up = await upscaleRealSlice(buf, b.width * s, b.height * s);
            if (up && usableSlice(up)) {
              const storage = await getStorage();
              const key = `assets/${fileId}/${Date.now()}-${safeName(name ?? nodeId)}${s !== 1 ? `@${s}x` : ''}.png`;
              const url = await storage.put(key, up, 'image/png');
              const { rows } = await pool.query(
                `INSERT INTO assets (file_id, frame_id, node_id, name, format, scale, url, source)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, 'upscaled') RETURNING id, url, format, scale, created_at`,
                [fileId, node.frame_id, assetNodeId, name ?? nodeId, format, s, url]
              );
              return { ...rows[0], size: up.length, source: 'upscaled', resolvedFrom };
            }
          }
        }
      } catch {
        // 就近放大失败：继续整板裁剪兜底
      }
    }
  }

  // 2) 从已保存的 Figma 原生整板 PNG 裁剪（本地文件）
  if (localOnly && format !== 'PDF') {
    const cropped = await cropSliceFromBoard(
      fileId, node.frame_id, assetNodeId, format, s, target?.bounds
    );
    if (cropped && usableSlice(cropped.buf)) {
      const storage = await getStorage();
      const key = `assets/${fileId}/${Date.now()}-${safeName(name ?? nodeId)}${s !== 1 ? `@${s}x` : ''}.${cropped.ext}`;
      const url = await storage.put(key, cropped.buf, cropped.contentType);
      const { rows } = await pool.query(
        `INSERT INTO assets (file_id, frame_id, node_id, name, format, scale, url, source)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'crop') RETURNING id, url, format, scale, created_at`,
        [fileId, node.frame_id, nodeId, name ?? nodeId, format, s, url]
      );
      return {
        ...rows[0], size: cropped.buf.length, source: 'crop', resolvedFrom,
        occluded: cropped.occluded ?? { rects: 0, pixels: 0 },
      };
    }
  }

  // 3a) 本地文件：服务端近似渲染
  if (localOnly) {
    if (format === 'PDF') throw new SliceError(400, '本地文件暂只支持 PNG / SVG / JPG 导出');
    const slice = await renderLocalSlice(fileId, node.frame_id, nodeId, format, s);
    if (!slice || !usableSlice(slice.buf)) {
      throw new SliceError(422, '该图层没有可用的源图（整板位图或插件上传的切图缺失），无法导出。请用 Figma 插件重新导入该画板或为该图层上传切图后重试。');
    }
    const storage = await getStorage();
    const key = `assets/${fileId}/${Date.now()}-${safeName(name ?? nodeId)}${s !== 1 ? `@${s}x` : ''}.${slice.ext}`;
    const storedUrl = await storage.put(key, slice.buf, slice.contentType);
    const { rows } = await pool.query(
      `INSERT INTO assets (file_id, node_id, name, format, scale, url)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, url, format, scale, created_at`,
      [fileId, nodeId, name ?? nodeId, format, s, storedUrl]
    );
    return { ...rows[0], size: slice.buf.length };
  }

  // 3b) 远程 Figma：REST images API 真实矢量导出
  const result = await getImages(file.figma_key, [nodeId], ext as 'png' | 'svg' | 'pdf' | 'jpg', s);
  const remoteUrl = result.images[nodeId];
  if (!remoteUrl) {
    throw new SliceError(502, `Figma 导出失败：${(result as { err?: string }).err ?? '节点不可导出'}`);
  }
  const buf = await downloadImage(remoteUrl);
  if (!usableSlice(buf)) throw new SliceError(422, 'Figma 返回了空白切图，请检查该图层的导出设置');
  const storage = await getStorage();
  const key = `assets/${fileId}/${Date.now()}-${safeName(name ?? nodeId)}${s !== 1 ? `@${s}x` : ''}.${ext}`;
  const storedUrl = await storage.put(key, buf, CONTENT_TYPES[format]);
  const { rows } = await pool.query(
    `INSERT INTO assets (file_id, node_id, name, format, scale, url)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, url, format, scale, created_at`,
    [fileId, nodeId, name ?? nodeId, format, s, storedUrl]
  );
  return { ...rows[0], size: buf.length };
}
