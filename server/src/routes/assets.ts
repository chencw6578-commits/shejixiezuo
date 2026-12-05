import JSZip from 'jszip';
import { Router } from 'express';
import { pool } from '../db.js';
import { downloadImage, getImages } from '../figma/client.js';
import { getStorage } from '../storage/index.js';
import { isLocalFile, renderLocalSlice } from '../export/local.js';
import { cropSliceFromBoard, hasVisiblePixels, loadStoredAsset, upscaleRealSlice } from '../export/crop.js';
import { resolveExportTarget, loadNodeIndex, resolveFromIndex } from '../export/preset.js';
import { requirePrivateAccess } from './privateAccess.js';

export const assetsRouter = Router();

/** 全透明 PNG 绝不交付：下载后在 Windows 缩略图里就是一块黑。非 PNG 沿用原逻辑。 */
const usableSlice = (buf: Buffer) => buf.length > 0 && hasVisiblePixels(buf);

const FORMATS = new Set(['PNG', 'SVG', 'PDF', 'JPG']);
const CONTENT_TYPES: Record<string, string> = {
  PNG: 'image/png',
  SVG: 'image/svg+xml',
  JPG: 'image/jpeg',
  PDF: 'application/pdf',
};

const safeName = (name: string) => name.replace(/[\\/:*?"<>|]/g, '_').slice(0, 80) || 'asset';

/**
 * 切图 zip 内的文件名：尽量保留 Figma 原图层名（与 Figma 命名一致）。
 * 只转义 ZIP 格式必需字符：
 *   - / 和 \ 是 ZIP 路径分隔符，原样会被 JSZip 当成子目录（图层名含 / 时导出成文件夹而非文件）
 *   - NUL 在 ZIP/文件系统里非法
 * 其余字符（含空格、括号、中文、: * ? 等）一律保留，且不做长度截断。
 * 仅用于导出文件名；存储 key（safeName）与 zip 包名不受影响。
 */
const sliceFileName = (name: string) =>
  String(name ?? '').replace(/[\\/\0]/g, '_').trim() || 'asset';

interface PreferredSlice { id: string; url: string; source: string }

/**
 * 精确命中插件按 Figma Export 预设上传的真实切图（source='figma'），
 * 或此前由「就近真切图放大」产生的缓存（source='upscaled'，同尺寸直接复用）。
 * 整板裁剪（source='crop'）只是兜底产物，绝不能当缓存命中——否则第一次
 * 裁错了尺寸/边缘，之后无论怎么修都会被那条旧记录锁死。
 * source='render' 是服务端近似渲染（常为全透明空白），同样不参与优先链。
 */
async function findPreferredSlice(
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
 * 「倍率 ≥ 目标的最小一张」降采样（源分辨率高于目标时永远比放大清晰——
 * 插件 v1.3.7 起逐图层上传 4x PNG，3x/2x/1x 全部从高分辨率源缩小）；
 * 没有高位源才退回「倍率 < 目标的最大一张」放大兜底。
 * SVG 与倍率无关，任意一张都行。
 */
async function findNearestRealSlice(
  fileId: string, nodeId: string, format: string, scale: number
): Promise<{ id: string; url: string; source: string } | null> {
  if (format === 'SVG') {
    const { rows } = await pool.query<{ id: string; url: string; source: string }>(
      `SELECT id, url, source FROM assets
       WHERE file_id = $1 AND node_id = $2 AND format = 'SVG' AND source = 'figma'
       ORDER BY created_at DESC LIMIT 1`,
      [fileId, nodeId]
    );
    return rows[0] ?? null;
  }
  const { rows } = await pool.query<{ id: string; url: string; source: string; scale: number }>(
    `SELECT id, url, source, scale FROM assets
     WHERE file_id = $1 AND node_id = $2 AND format = $3 AND source = 'figma' AND scale BETWEEN 0.5 AND 4
     ORDER BY created_at DESC`,
    [fileId, nodeId, format]
  );
  if (!rows.length) return null;
  // 同倍率多条时取最新（rows 已按 created_at DESC，stable sort 保序）
  const higher = rows.filter((r) => r.scale >= scale).sort((a, b) => a.scale - b.scale);
  const lower = rows.filter((r) => r.scale < scale).sort((a, b) => b.scale - a.scale);
  const pick = higher[0] ?? lower[0];
  return pick ? { id: pick.id, url: pick.url, source: pick.source } : null;
}

/** 导出单个图层切图 */
assetsRouter.post('/export', requirePrivateAccess('file', (req) => req.body?.fileId), async (req, res) => {
  const { fileId, nodeId, format = 'PNG', scale = 2, name } = req.body ?? {};
  if (!fileId || !nodeId) return res.status(400).json({ error: '缺少 fileId 或 nodeId' });
  if (!FORMATS.has(format)) return res.status(400).json({ error: `不支持的格式: ${format}` });
  const s = Number(scale);
  if (!(s >= 0.5 && s <= 4)) return res.status(400).json({ error: 'scale 取值范围 0.5-4' });

  const file = (
    await pool.query<{ figma_key: string; source: string }>(
      'SELECT figma_key, source FROM design_files WHERE id = $1',
      [fileId]
    )
  ).rows[0];
  if (!file) return res.status(404).json({ error: '文件不存在' });

  // 任意已导入图层均可导出切图（不再要求 Figma Export 预设）。
  // 设计标记的预设仍保留，供前端展示「一键按标记导出」快捷按钮。
  const node = (
    await pool.query<{ props: { exportPresets?: unknown[] } | null; frame_id: string }>(
      'SELECT props, frame_id FROM nodes WHERE file_id = $1 AND node_id = $2 LIMIT 1',
      [fileId, nodeId]
    )
  ).rows[0];
  if (!node) return res.status(404).json({ error: '图层不存在' });

  const ext = format.toLowerCase();
  const localOnly = isLocalFile(file.source, file.figma_key);

  // 把「用户点中的图层」解析成「Figma 真正标记要导出的图层」：
  // 点图标内部 Vector 时会落到带预设的父级 20×20 Frame，尺寸与四边才与设计一致。
  const target = await resolveExportTarget(fileId, node.frame_id, nodeId);
  const resolvedFrom = target?.resolvedFrom ?? null;

  // 1) 插件按 Figma Export 预设上传的真实切图：透明底、真矢量、尺寸完全按设计标记
  const real = await findPreferredSlice(fileId, target?.nodeId ?? nodeId, format, s);
  if (real) {
    try {
      const buf = await loadStoredAsset(real.url);
      if (usableSlice(buf)) {
        return res.json({
          id: real.id, url: real.url, format, scale: s,
          size: buf.length, source: real.source, resolvedFrom,
        });
      }
    } catch {
      // 存储文件丢失：继续走下面的兜底，不把用户卡死
    }
  }

  // 1b) 精确倍率没有真切图时，用同图层可用倍率最合适的真切图重采样（仅本地文件——
  //     Figma 直连的文件走第 3 步 REST 真矢量导出更好）：
  //     优先「倍率 ≥ 目标的最小一张」降采样（插件 v1.3.7 起逐图层上传 4x PNG），
  //     没有高位源才放大；透明底 + 图层精确边界，画质优于整板裁剪。
  //     SVG 是矢量，与倍率无关，任何倍率直接复用。
  if (!real && localOnly) {
    const near = await findNearestRealSlice(fileId, target?.nodeId ?? nodeId, format, s);
    if (near) {
      try {
        const buf = await loadStoredAsset(near.url);
        if (usableSlice(buf)) {
          if (format === 'SVG') {
            return res.json({
              id: near.id, url: near.url, format, scale: s,
              size: buf.length, source: near.source, resolvedFrom,
            });
          }
          const b = target?.bounds ??
            (await pool.query<{ width: number; height: number }>(
              'SELECT width, height FROM nodes WHERE file_id = $1 AND node_id = $2 LIMIT 1',
              [fileId, nodeId]
            )).rows[0];
          if (b && b.width > 0 && b.height > 0) {
            const up = await upscaleRealSlice(buf, b.width * s, b.height * s);
            if (up && usableSlice(up)) {
              const storage = await getStorage();
              const key = `assets/${fileId}/${Date.now()}-${safeName(name ?? nodeId)}${s !== 1 ? `@${s}x` : ''}.png`;
              const url = await storage.put(key, up, 'image/png');
              const { rows } = await pool.query(
                `INSERT INTO assets (file_id, frame_id, node_id, name, format, scale, url, source)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, 'upscaled') RETURNING id, url, format, scale, created_at`,
                [fileId, node.frame_id, target?.nodeId ?? nodeId, name ?? nodeId, format, s, url]
              );
              return res.json({ ...rows[0], size: up.length, source: 'upscaled', resolvedFrom });
            }
          }
        }
      } catch {
        // 就近放大失败：继续整板裁剪兜底
      }
    }
  }

  // 2) 插件/本地文件拿不到 Figma API：从已保存的 Figma 原生整板 PNG 裁剪。
  //    裁剪框用解析出的目标包围盒（有 Figma 标记时即标记图层的完整边界），
  //    而不是用户点中的内部子路径 bbox，避免把四角/描边切掉。
  if (localOnly && format !== 'PDF') {
    const cropped = await cropSliceFromBoard(
      fileId, node.frame_id, target?.nodeId ?? nodeId, format, s, target?.bounds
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
      return res.json({
        ...rows[0], size: cropped.buf.length, source: 'crop', resolvedFrom,
        occluded: cropped.occluded ?? { rects: 0, pixels: 0 },
      });
    }
  }

  // 3) 最后的兜底：服务端近似渲染（演示 / Sketch / PSD）或 Figma REST 真实导出
  if (localOnly) {
    if (format === 'PDF') return res.status(400).json({ error: '本地文件暂只支持 PNG / SVG / JPG 导出' });
    const slice = await renderLocalSlice(fileId, node.frame_id, nodeId, format, s);
    if (!slice || !usableSlice(slice.buf)) {
      // 源图缺失 + 服务端渲染画不出 VECTOR 时，宁可明确报错，也不交付全透明「黑图」
      return res.status(422).json({
        error: '该图层没有可用的源图（整板位图或插件上传的切图缺失），无法导出。请用 Figma 插件重新导入该画板或为该图层上传切图后重试。',
      });
    }
    const storage = await getStorage();
    const key = `assets/${fileId}/${Date.now()}-${safeName(name ?? nodeId)}${s !== 1 ? `@${s}x` : ''}.${slice.ext}`;
    const storedUrl = await storage.put(key, slice.buf, slice.contentType);
    const { rows } = await pool.query(
      `INSERT INTO assets (file_id, node_id, name, format, scale, url)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, url, format, scale, created_at`,
      [fileId, nodeId, name ?? nodeId, format, s, storedUrl]
    );
    return res.json({ ...rows[0], size: slice.buf.length });
  }

  const result = await getImages(file.figma_key, [nodeId], ext as 'png' | 'svg' | 'pdf' | 'jpg', s);
  const url = result.images[nodeId];
  if (!url) {
    return res.status(502).json({ error: `Figma 导出失败：${result.err ?? '节点不可导出'}` });
  }
  const buf = await downloadImage(url);
  if (!usableSlice(buf)) {
    return res.status(422).json({ error: 'Figma 返回了空白切图，请检查该图层的导出设置' });
  }
  const storage = await getStorage();
  const key = `assets/${fileId}/${Date.now()}-${safeName(name ?? nodeId)}${s !== 1 ? `@${s}x` : ''}.${ext}`;
  const storedUrl = await storage.put(key, buf, CONTENT_TYPES[format]);

  const { rows } = await pool.query(
    `INSERT INTO assets (file_id, node_id, name, format, scale, url)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, url, format, scale, created_at`,
    [fileId, nodeId, name ?? nodeId, format, s, storedUrl]
  );
  res.json({ ...rows[0], size: buf.length });
});

interface ZipTask {
  nodeId: string;
  name: string;
  format: string;
  scale: number;
  suffix: string;
}

const MAX_ZIP_TASKS = 600;

/**
 * 批量切图打包 zip。
 * mode = presets：按设计稿标记的导出预设导出有预设的图层
 * mode = all：画板内标记了切图（有导出预设）的图层按统一格式/倍率导出
 */
assetsRouter.post('/export-zip', requirePrivateAccess('file', (req) => req.body?.fileId), async (req, res) => {
  const { fileId, frameId, mode = 'presets', format = 'PNG', scale = 2 } = req.body ?? {};
  if (!fileId || !frameId) return res.status(400).json({ error: '缺少 fileId 或 frameId' });
  // 两种批量模式：presets=按 Figma 标记逐个导出；all=仅标记切图的图层按所选格式/倍率导出
  if (mode !== 'presets' && mode !== 'all') {
    return res.status(400).json({ error: `不支持的导出模式: ${mode}` });
  }
  if (!FORMATS.has(format)) {
    return res.status(400).json({ error: `不支持的格式: ${format}` });
  }
  const s = Number(scale);

  const file = (
    await pool.query<{ figma_key: string; name: string; source: string }>(
      'SELECT figma_key, name, source FROM design_files WHERE id = $1',
      [fileId]
    )
  ).rows[0];
  if (!file) return res.status(404).json({ error: '文件不存在' });

  const frame = (
    await pool.query<{ name: string }>('SELECT name FROM frames WHERE id = $1 AND file_id = $2', [
      frameId,
      fileId,
    ])
  ).rows[0];
  if (!frame) return res.status(404).json({ error: '画板不存在' });

  const nodes = (
    await pool.query<{ node_id: string; name: string; props: { exportPresets?: { format: string; suffix: string; scale: number }[] } }>(
      'SELECT node_id, name, props FROM nodes WHERE frame_id = $1',
      [frameId]
    )
  ).rows;

  // 生成导出任务
  const tasks: ZipTask[] = [];
  if (mode === 'presets') {
    for (const n of nodes) {
      for (const p of n.props?.exportPresets ?? []) {
        if (!FORMATS.has(p.format)) continue;
        tasks.push({ nodeId: n.node_id, name: n.name, format: p.format, scale: p.scale, suffix: p.suffix });
      }
    }
  } else {
    // 只导出标记了切图的图层（Figma 里设了导出预设 / exportPresets 非空），
    // 未标记的图层一律跳过——与画布上「切图标记」的判定口径一致。
    // 文件名主体 = Figma 原图层名，不再拼 @2x/@3x（用户要求导出名与 Figma 图层名一致）。
    for (const n of nodes) {
      if (!(n.props?.exportPresets?.length)) continue;
      tasks.push({ nodeId: n.node_id, name: n.name, format, scale: s, suffix: '' });
    }
  }
  if (tasks.length === 0) {
    return res.status(400).json({
      error: '该画板没有标记切图的图层，请在 Figma 中为需要导出的图层添加导出设置（Export）后重新导入',
    });
  }
  if (tasks.length > MAX_ZIP_TASKS) {
    return res.status(400).json({ error: `导出任务数 ${tasks.length} 超过上限 ${MAX_ZIP_TASKS}，请缩小范围` });
  }

  const zip = new JSZip();
  const usedNames = new Map<string, number>();
  const failures: string[] = [];
  let occludedSlices = 0;
  const localOnly = isLocalFile(file.source, file.figma_key);

  const addToZip = (t: ZipTask, buf: Buffer, ext: string) => {
    const base = sliceFileName(t.name);
    const n = (usedNames.get(base) ?? 0) + 1;
    usedNames.set(base, n);
    const filename = n > 1 ? `${base} (${n})${t.suffix}.${ext}` : `${base}${t.suffix}.${ext}`;
    zip.file(filename, buf);
  };

  // 三级优先链：插件真实切图 > 整板 PNG 裁剪 > 原渲染路径
  // 节点索引一次加载并按图层缓存，批量 600 个任务不会逐层查库。
  const nodeIndex = await loadNodeIndex(fileId, frameId);
  const targetCache = new Map<string, ReturnType<typeof resolveFromIndex>>();
  const targetOf = (nodeId: string) => {
    if (!targetCache.has(nodeId)) targetCache.set(nodeId, resolveFromIndex(nodeIndex, nodeId));
    return targetCache.get(nodeId) ?? null;
  };
  const resolved = new Map<number, { buf: Buffer; ext: string }>();
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i];
    const target = targetOf(t.nodeId);
    const real = await findPreferredSlice(fileId, target?.nodeId ?? t.nodeId, t.format, t.scale);
    if (real) {
      try {
        const buf = await loadStoredAsset(real.url);
        if (usableSlice(buf)) {
          resolved.set(i, { buf, ext: t.format.toLowerCase() });
          continue;
        }
      } catch {
        // 存储文件丢失：落到裁剪
      }
    }
    // 就近真切图放大（仅本地文件）：透明底优于整板裁剪放大；SVG 与倍率无关直接复用
    if (!real && localOnly && t.format !== 'PDF') {
      const near = await findNearestRealSlice(fileId, target?.nodeId ?? t.nodeId, t.format, t.scale);
      if (near) {
        try {
          const buf = await loadStoredAsset(near.url);
          if (usableSlice(buf)) {
            if (t.format === 'SVG') {
              resolved.set(i, { buf, ext: 'svg' });
              continue;
            }
            const b = target?.bounds ?? (() => {
              const n = nodeIndex.byId.get(t.nodeId);
              return n && n.width > 0 ? { width: n.width, height: n.height } : null;
            })();
            if (b && b.width > 0 && b.height > 0) {
              const up = await upscaleRealSlice(buf, b.width * t.scale, b.height * t.scale);
              if (up && usableSlice(up)) {
                resolved.set(i, { buf: up, ext: t.format.toLowerCase() });
                continue;
              }
            }
          }
        } catch {
          // 就近放大失败：落到整板裁剪
        }
      }
    }
    if (localOnly && t.format !== 'PDF') {
      const cropped = await cropSliceFromBoard(
        fileId, frameId, target?.nodeId ?? t.nodeId, t.format, t.scale, target?.bounds
      );
      if (cropped && usableSlice(cropped.buf)) {
        resolved.set(i, { buf: cropped.buf, ext: cropped.ext });
        if ((cropped.occluded?.pixels ?? 0) > 0) occludedSlices++;
      }
    }
  }
  const rest: ZipTask[] = [];
  tasks.forEach((t, i) => {
    const r = resolved.get(i);
    if (r) addToZip(t, r.buf, r.ext);
    else rest.push(t);
  });

  // 按 格式+倍率 分组，尽量减少 images API 调用（只处理未优先解析的任务）
  const byKey = new Map<string, ZipTask[]>();
  for (const t of rest) {
    const k = `${t.format}@${t.scale}`;
    const list = byKey.get(k) ?? [];
    list.push(t);
    byKey.set(k, list);
  }

  // 本地文件（演示 / Sketch / PSD）：逐图层服务端渲染
  if (localOnly) {
    for (const t of rest) {
      if (t.format === 'PDF') {
        failures.push(t.name);
        continue;
      }
      try {
        const slice = await renderLocalSlice(fileId, frameId, t.nodeId, t.format, t.scale);
        if (!slice || !usableSlice(slice.buf)) {
          failures.push(t.name);
          continue;
        }
        addToZip(t, slice.buf, slice.ext);
      } catch {
        failures.push(t.name);
      }
    }
    const entries = Object.keys(zip.files).length;
    if (entries === 0) {
      return res.status(502).json({ error: '本地渲染失败：画板中没有可导出的图层' });
    }
    const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    const zipName = encodeURIComponent(`${safeName(frame.name)}-slices.zip`);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${zipName}`);
    res.setHeader('X-Slice-Failures', String(failures.length));
    res.setHeader('X-Occluded-Slices', String(occludedSlices));
    return res.send(buf);
  }

  for (const [, group] of byKey) {
    const ext = group[0].format.toLowerCase();
    const gScale = group[0].scale;
    for (let i = 0; i < group.length; i += 50) {
      const chunk = group.slice(i, i + 50);
      let urls: Record<string, string | null>;
      try {
        const result = await getImages(
          file.figma_key,
          chunk.map((t) => t.nodeId),
          ext as 'png' | 'svg' | 'pdf' | 'jpg',
          gScale
        );
        urls = result.images;
      } catch {
        failures.push(...chunk.map((t) => t.name));
        continue;
      }
      // 限并发下载
      await Promise.all(
        chunk.map(async (t) => {
          const url = urls[t.nodeId];
          if (!url) {
            failures.push(t.name);
            return;
          }
          try {
            const buf = await downloadImage(url);
            const base = sliceFileName(t.name);
            const n = (usedNames.get(base) ?? 0) + 1;
            usedNames.set(base, n);
            const filename = n > 1 ? `${base} (${n})${t.suffix}.${ext}` : `${base}${t.suffix}.${ext}`;
            zip.file(filename, buf);
          } catch {
            failures.push(t.name);
          }
        })
      );
    }
  }

  const entries = Object.keys(zip.files).length;
  if (entries === 0) {
    return res.status(502).json({ error: 'Figma 导出失败，请稍后重试' });
  }

  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  const zipName = encodeURIComponent(`${safeName(frame.name)}-slices.zip`);
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${zipName}`);
  res.setHeader('X-Slice-Failures', String(failures.length));
  res.send(buf);
});

/**
 * 画板右键「下载设计稿」：交付插件导入时保存的 Figma 原生整板位图（通常 2x）。
 * thumb_url 已无损 WebP 化（像素与原 PNG 完全一致），为通用性自动转回 PNG 交付；
 * 本来就是 PNG 的直接原样返回，不重编码。sharp 不可用时回退为原始格式下载，不把用户卡死。
 */
assetsRouter.get('/frame/:frameId/download', requirePrivateAccess('frame', (req) => req.params.frameId), async (req, res) => {
  // frames.id 是 uuid 列：非 UUID 输入会让 Postgres 抛 22P02 且 Express 4 不接异步异常 → 请求挂死
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.frameId)) {
    return res.status(404).json({ error: '画板不存在' });
  }
  let frame: { name: string; thumb_url: string | null } | undefined;
  try {
    frame = (
      await pool.query<{ name: string; thumb_url: string | null }>(
        'SELECT name, thumb_url FROM frames WHERE id = $1 LIMIT 1',
        [req.params.frameId]
      )
    ).rows[0];
  } catch {
    return res.status(502).json({ error: '数据库查询失败，请稍后重试' });
  }
  if (!frame) return res.status(404).json({ error: '画板不存在' });
  if (!frame.thumb_url) return res.status(404).json({ error: '该画板没有已保存的整板位图，无法下载' });

  let buf: Buffer;
  try {
    buf = await loadStoredAsset(frame.thumb_url);
  } catch {
    return res.status(502).json({ error: '整板位图读取失败，请稍后重试' });
  }

  // PNG 签名（89504E47）：是 PNG 直接交付原文件；否则（无损 WebP 等）用 sharp 无损转 PNG
  const isPng = buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  let out = buf;
  let ext = 'png';
  let contentType = 'image/png';
  if (!isPng) {
    try {
      const sharp = (await import('sharp')).default;
      out = await sharp(buf).png({ compressionLevel: 9 }).toBuffer();
    } catch {
      out = buf;
      ext = frame.thumb_url.toLowerCase().includes('.webp') ? 'webp' : 'png';
      contentType = ext === 'webp' ? 'image/webp' : 'application/octet-stream';
    }
  }
  const filename = encodeURIComponent(`${safeName(frame.name)}.${ext}`);
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${filename}`);
  res.send(out);
});

/** 某文件的切图历史 */
assetsRouter.get('/file/:fileId', requirePrivateAccess('file', (req) => req.params.fileId), async (req, res) => {
  const { rows } = await pool.query<{ source: string; format: string; url: string }>(
    `SELECT id, node_id, name, format, scale, url, source, created_at
     FROM assets WHERE file_id = $1 ORDER BY created_at DESC LIMIT 200`,
    [req.params.fileId]
  );
  // 历史遗留的全透明 render 产物不再展示：点开会下载到一块「黑图」。
  // 只复查服务端近似渲染的小文件，插件真切图 / 裁剪 / 放大不重复读盘。
  const visible: typeof rows = [];
  for (const row of rows) {
    if (row.source === 'render' && (row.format === 'PNG' || row.format === 'JPG')) {
      try {
        if (!hasVisiblePixels(await loadStoredAsset(row.url))) continue;
      } catch {
        continue; // 源图已丢失，也不展示成死链
      }
    }
    visible.push(row);
  }
  res.json(visible);
});
