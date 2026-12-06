import JSZip from 'jszip';
import { Router } from 'express';
import { pool } from '../db.js';
import { downloadImage, getImages } from '../figma/client.js';
import { isLocalFile, renderLocalSlice } from '../export/local.js';
import { cropSliceFromBoard, hasVisiblePixels, loadStoredAsset, upscaleRealSlice } from '../export/crop.js';
import { loadNodeIndex, resolveFromIndex } from '../export/preset.js';
import { findNearestRealSlice, findPreferredSlice, resolveSliceAsset, SliceError, usableSlice } from '../export/sliceAsset.js';
import { requirePrivateAccess } from './privateAccess.js';

export const assetsRouter = Router();

const FORMATS = new Set(['PNG', 'SVG', 'PDF', 'JPG']);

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

/** 导出单个图层切图 */
assetsRouter.post('/export', requirePrivateAccess('file', (req) => req.body?.fileId), async (req, res) => {
  const { fileId, nodeId, format = 'PNG', scale = 2, name } = req.body ?? {};
  if (!fileId || !nodeId) return res.status(400).json({ error: '缺少 fileId 或 nodeId' });
  try {
    return res.json(await resolveSliceAsset(fileId, nodeId, format, scale, name));
  } catch (err) {
    if (err instanceof SliceError) return res.status(err.status).json({ error: err.message });
    console.error('[assets/export]', err);
    return res.status(502).json({ error: '导出失败，请稍后重试' });
  }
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
  const { fileId, frameId, mode = 'presets', format = 'PNG', scale = 2, nodeIds, scales } = req.body ?? {};
  if (!fileId || !frameId) return res.status(400).json({ error: '缺少 fileId 或 frameId' });
  // 两种批量模式：presets=按 Figma 标记逐个导出；all=仅标记切图的图层按所选格式/倍率导出
  if (mode !== 'presets' && mode !== 'all') {
    return res.status(400).json({ error: `不支持的导出模式: ${mode}` });
  }
  if (!FORMATS.has(format)) {
    return res.status(400).json({ error: `不支持的格式: ${format}` });
  }
  const s = Number(scale);
  // 「查看所有切图」面板：nodeIds=只导出勾选的图层；scales=多倍率各导一个文件
  const onlyIds =
    Array.isArray(nodeIds) && nodeIds.length > 0 ? new Set(nodeIds.map((x: unknown) => String(x))) : null;
  const scaleList = Array.isArray(scales)
    ? [...new Set(scales.map(Number).filter((n) => Number.isFinite(n) && n > 0 && n <= 8))]
    : [];
  if (scaleList.length > 1 && mode !== 'all') {
    return res.status(400).json({ error: '多倍率导出仅支持 all 模式' });
  }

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
      if (onlyIds && !onlyIds.has(n.node_id)) continue;
      for (const p of n.props?.exportPresets ?? []) {
        if (!FORMATS.has(p.format)) continue;
        tasks.push({ nodeId: n.node_id, name: n.name, format: p.format, scale: p.scale, suffix: p.suffix });
      }
    }
  } else {
    // 只导出标记了切图的图层（Figma 里设了导出预设 / exportPresets 非空），
    // 未标记的图层一律跳过——与画布上「切图标记」的判定口径一致。
    // 文件名主体 = Figma 原图层名；多倍率时同图层会产生多个同名文件，加 @Nx 后缀防覆盖。
    for (const n of nodes) {
      if (!(n.props?.exportPresets?.length)) continue;
      if (onlyIds && !onlyIds.has(n.node_id)) continue;
      if (scaleList.length > 1) {
        for (const sc of scaleList) {
          tasks.push({ nodeId: n.node_id, name: n.name, format, scale: sc, suffix: `@${sc}x` });
        }
      } else {
        tasks.push({ nodeId: n.node_id, name: n.name, format, scale: scaleList.length === 1 ? scaleList[0] : s, suffix: '' });
      }
    }
  }
  if (tasks.length === 0) {
    return res.status(400).json({
      error: onlyIds
        ? '勾选的图层均未标记切图，无法导出'
        : '该画板没有标记切图的图层，请在 Figma 中为需要导出的图层添加导出设置（Export）后重新导入',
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

const FRAME_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 画板全部标记切图的图层清单（蓝湖式「查看所有切图」面板数据源）。
 * 口径与批量导出一致：props.exportPresets 非空的图层；每图层附最优真实切图（figma > upscaled > crop > render）
 * 作缩略图，没有的由前端显示占位（下载时服务端渲染兜底）。
 */
assetsRouter.get('/frame/:frameId/slices', requirePrivateAccess('frame', (req) => req.params.frameId), async (req, res) => {
  // frames.id 是 uuid 列：非 UUID 输入会让 Postgres 抛 22P02 且 Express 4 不接异步异常 → 请求挂死
  if (!FRAME_ID_RE.test(req.params.frameId)) {
    return res.status(404).json({ error: '画板不存在' });
  }
  const frame = (
    await pool.query<{ file_id: string; name: string }>(
      'SELECT file_id, name FROM frames WHERE id = $1 LIMIT 1',
      [req.params.frameId]
    )
  ).rows[0];
  if (!frame) return res.status(404).json({ error: '画板不存在' });

  const nodes = (
    await pool.query<{
      node_id: string;
      name: string;
      width: number;
      height: number;
      props: { exportPresets?: { format: string; suffix: string; scale: number }[] };
    }>('SELECT node_id, name, width, height, props FROM nodes WHERE frame_id = $1 ORDER BY id', [
      req.params.frameId,
    ])
  ).rows.filter((n) => n.props?.exportPresets?.length);

  // 同一图层可能存多条切图记录（不同格式/倍率/来源），每图层只留最优一条作缩略图
  const { rows: assetRows } = await pool.query<{
    node_id: string;
    format: string;
    scale: number;
    url: string;
    source: string;
    created_at: string;
  }>('SELECT node_id, format, scale, url, source, created_at FROM assets WHERE frame_id = $1', [
    req.params.frameId,
  ]);
  const ASSET_SOURCE_RANK: Record<string, number> = { figma: 4, upscaled: 3, crop: 2, render: 1 };
  const rank = (a: (typeof assetRows)[number]) => (ASSET_SOURCE_RANK[a.source] ?? 0) * 1000 + a.scale * 10;
  const best = new Map<string, (typeof assetRows)[number]>();
  for (const r of assetRows) {
    const cur = best.get(r.node_id);
    if (!cur || rank(r) > rank(cur) || (rank(r) === rank(cur) && new Date(r.created_at) > new Date(cur.created_at))) {
      best.set(r.node_id, r);
    }
  }

  const slices = nodes.map((n) => {
    const a = best.get(n.node_id);
    return {
      nodeId: n.node_id,
      name: n.name,
      width: n.width,
      height: n.height,
      presets: n.props?.exportPresets ?? [],
      thumb: a ? { url: a.url, format: a.format, scale: a.scale, source: a.source } : null,
    };
  });
  res.json({ frameName: frame.name, count: slices.length, slices });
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
