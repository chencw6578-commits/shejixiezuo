/**
 * 设计协作 · 导出向导（Figma 插件主线程）
 * 沙箱里没有 DOM / fetch：网络请求全部由 ui.html 的 iframe 发出；
 * 这里只负责读画板、导出 JSON、按倍率导出 PNG（base64）与读写 clientStorage 偏好。
 */
const PLUGIN_VERSION = '1.10.0';
const BUILD_DATE = '2026-12-05';
const SCHEMA_VERSION = 1;
const PREFS_KEY = 'designhub-plugin-prefs';
// 令牌单独存一份：偏好整包写入失败时（老版本字段不兼容等），令牌仍能被记住，
// 避免出现「每次启动都要重新粘贴令牌」。
const TOKEN_KEY = 'designhub-token';
// v1.5.9：manifest.json 里写死的固定插件 id。
// Figma 只在 manifest 存在 id 时才启用 clientStorage（否则报 "Cannot access client storage
// without a plugin ID"），而 clientStorage 是插件唯一能跨文件、跨会话、跨重启读回凭证的地方。
// 这里只是把 id 报给 UI 便于排查，实际隔离由 Figma 按 id 执行。
// ⚠️ id 一旦确定就不能改：改了等于换了一个插件，clientStorage 里的旧数据全部读不到。
const PLUGIN_ID = '1800000000000000001';
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
// 整板主图的软上限：base64 后体积 ×1.33，还要给画板 JSON / 切图留出请求体余量，
// 超过就降倍率重导，保证「一定有主图」比「主图更清晰」重要得多
const BOARD_IMAGE_MAX_BYTES = 3 * 1024 * 1024;
const ARTBOARD_TYPES = ['FRAME', 'COMPONENT', 'COMPONENT_SET', 'INSTANCE'];

// 不同阶段给 UI 不同的「静默上限」：读取节点 30 秒 / 单张切图 90 秒 / 单板上传 60 秒。
// exportAsync 是主线程同步阻塞的，这段时间发不出任何消息，用一个统一阈值会误杀。
const SILENCE_NODES_MS = 60000;
const SILENCE_IMAGE_MS = 120000;
// 任务代际：每次「导出并上传/重试」+1。旧代次的导出循环检测到代次变化立即放弃，
// 防止上次看门狗超时后主线程残留的导出任务与新任务并发抢占、叠加拖慢
let runGen = 0;
// 主线程是否正在执行导出任务（供 UI 心跳回声诊断「主线程卡死 vs 消息丢失」）
let busyExport = false;
// base64 分片：每片 256KB 源字节，取 3 的整数倍（262143）保证各片编码可直接拼接
const IMAGE_CHUNK_BYTES = 262143;
// 逐图层高清切图：单板上传的切片数上限（与服务端 MAX_SLICES_PER_REQUEST 对齐）
const MAX_SLICES_PER_BOARD = 120;
// 位图填充识别的递归深度上限：防止超深嵌套把导出卡住
const MAX_WALK_DEPTH = 24;
// v1.5.7 单次导出看门狗：实测（2026-11-15 上传停在 73%）某些矢量节点的 SVG 导出
// 会在 Figma 原生层挂起 >120 秒不返回，但主线程 JS 事件循环仍活着（ping 照回 pong、
// busy=true），只是发不出 progress；UI 只按 progress 计时就会误判「主线程无响应」。
const EXPORT_HEARTBEAT_MS = 8000;
const SVG_EXPORT_TIMEOUT_MS = 20000;
const PNG_SLICE_EXPORT_TIMEOUT_MS = 45000;
const BOARD_IMAGE_EXPORT_TIMEOUT_MS = 60000;

// 启动第一句就开窗：避免任何加载逻辑让用户觉得「点了没反应」
try {
  figma.showUI(__html__, { width: 480, height: 720, title: '设计协作 · 导出向导' });
} catch (err) {
  figma.notify('插件窗口打开失败：' + (err instanceof Error ? err.message : String(err)));
  throw err;
}

/** 序列化安全：Figma 的 Paint / Effect 等对象可能带内部字段 */
function safe(value) {
  if (value === undefined || value === null) return null;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch (err) {
    return null;
  }
}

function post(message) {
  try {
    figma.ui.postMessage(message);
  } catch (err) {
    // v1.5.0：postMessage 失败绝不能再静默——v1.4.x 的「120 秒无响应」就是
    // 大消息（board-exported 整棵画板 JSON）发送失败且无人知晓导致的。
    const detail = err instanceof Error ? err.message : String(err);
    const label = (message && message.type) || '未知消息';
    try { console.error('[plugin] postMessage failed:', label, detail); } catch (_) {}
    try { figma.notify('插件消息回传失败（' + label + '）：' + detail, { timeout: 8000 }); } catch (_) {}
  }
}

// Figma 里改变选中后自动同步列表（列表是选中项只读镜像，不需要用户在插件里勾选）
try {
  figma.on('selectionchange', () => {
    listBoards()
      .then((data) => post({ type: 'boards', ...data }))
      .catch(() => undefined);
  });
} catch (err) {
  // 旧版本 Figma 没有该事件时忽略，重新运行插件仍可同步
}

function reportError(err, prefix, requestId) {
  const message = (prefix ? prefix + '：' : '') + (err instanceof Error ? err.message : String(err));
  post({ type: 'error', requestId: requestId || undefined, message });
  figma.notify(message, { timeout: 6000 });
}

/** 读取节点缩放/旋转/圆角等可选属性 */
function copyVisual(node, out) {
  if ('rotation' in node) out.rotation = node.rotation;
  if ('opacity' in node) out.opacity = node.opacity;
  if ('visible' in node) out.visible = node.visible;
  if ('blendMode' in node) out.blendMode = node.blendMode;
  if ('cornerRadius' in node) out.cornerRadius = node.cornerRadius;
  if ('cornerRadii' in node) out.cornerRadii = safe(node.cornerRadii);
  if ('fills' in node) out.fills = safe(node.fills);
  if ('strokes' in node) out.strokes = safe(node.strokes);
  if ('strokeWeight' in node) out.strokeWeight = node.strokeWeight;
  if ('strokeAlign' in node) out.strokeAlign = node.strokeAlign;
  if ('effects' in node) out.effects = safe(node.effects);
  if ('clipsContent' in node) out.clipsContent = node.clipsContent;
}

/** 让出一次宏任务，避免大画板序列化把主线程整段占住 */
function nextTask() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** 代次检查：旧导出任务发现已有更新任务启动时立即放弃，不再抢主线程 */
function checkGen(ctx) {
  if (ctx && ctx.gen !== undefined && ctx.gen !== runGen) {
    const err = new Error('EXPORT_CANCELLED');
    err.cancelled = true;
    throw err;
  }
}

/** 时间戳（毫秒）：用于把每个阶段的真实耗时回传 UI */
function nowMs() {
  return Date.now();
}

/** 进度心跳：UI 收到后就把「无响应」计时重置为当前阶段的静默上限 */
function postProgress(ctx, stage, done, message, silenceMs) {
  if (!ctx || !ctx.requestId) return;
  post({
    type: 'progress',
    requestId: ctx.requestId,
    stage: stage,
    done: done,
    total: ctx.total || 1,
    message: message || '',
    silenceMs: silenceMs || SILENCE_NODES_MS,
  });
}

/**
 * v1.5.7：带心跳 + 硬超时的单次导出。
 * 复现场景：逐图层切图 1/6「ChevronRightOutline」的 SVG 导出卡住 ≥120 秒不返回，
 * 期间主线程仍可应答 ping（pong 正常、busy=true），但没有任何 progress 消息，
 * 于是 UI 的静默计时耗尽，把整板导出判成「主线程 120 秒没有响应」。
 * exportAsync 等待期间主线程事件循环是空闲的（pong 就是证据），所以这里可以用定时器：
 *   ① 每 8 秒补发一条 progress，让 UI 的静默计时不断续命；
 *   ② 单次导出设硬上限，超时就放弃这一份格式（PNG@4x 已保底），继续后续图层。
 * Figma 没有取消导出的 API：超时后底层 exportAsync 仍可能继续，迟到的结果会被丢弃。
 */
function exportWithWatchdog(node, opts, ctx, label, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let waited = 0;
    const beat = setInterval(() => {
      if (settled) return;
      waited += EXPORT_HEARTBEAT_MS;
      postProgress(ctx, 'images', (ctx && ctx.index) || 0,
        label + '（仍在导出，已等待 ' + Math.round(waited / 1000) + 's）…', SILENCE_IMAGE_MS);
    }, EXPORT_HEARTBEAT_MS);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      clearInterval(beat);
      const err = new Error('导出超时（' + Math.round(timeoutMs / 1000) + 's），已跳过该格式');
      err.exportTimeout = true;
      reject(err);
    }, timeoutMs);
    Promise.resolve()
      .then(() => node.exportAsync(opts))
      .then((bytes) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(beat);
        resolve(bytes);
      })
      .catch((err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(beat);
        reject(err);
      });
  });
}

/** 导出子树：字段与网站 schemaVersion 1 对应；每 300 个节点发一次心跳并让出事件循环 */
async function exportNodeAsync(node, parentId, ctx) {
  ctx.count = (ctx.count || 0) + 1;
  if (ctx.count % 100 === 0) {
    checkGen(ctx);
    postProgress(ctx, 'nodes', ctx.index, '读取节点…（已 ' + ctx.count + ' 个）', SILENCE_NODES_MS);
    await nextTask();
  }

  const out = {
    id: node.id,
    parentId: parentId || null,
    name: node.name,
    type: node.type,
    x: node.x,
    y: node.y,
    boardX: node.x,
    boardY: node.y,
    absoluteBoundingBox: safe(node.absoluteBoundingBox),
    width: node.width,
    height: node.height,
  };
  copyVisual(node, out);

  // 切图标记：图层在 Figma 里的 Export 预设。网站端解析与 REST 导入同款
  // （parseExportPresets 读 exportSettings 字段），漏掉这一项就会「无法识别切图」。
  if (Array.isArray(node.exportSettings) && node.exportSettings.length) {
    out.exportSettings = safe(node.exportSettings);
  }

  if ('characters' in node) {
    out.characters = node.characters;
    out.style = safe({
      fontFamily: node.fontName && node.fontName !== figma.mixed ? node.fontName.family : undefined,
      fontStyle: node.fontName && node.fontName !== figma.mixed ? node.fontName.style : undefined,
      fontSize: node.fontSize !== figma.mixed ? node.fontSize : undefined,
      fontWeight: node.fontWeight,
      lineHeightPx: node.lineHeight && node.lineHeight !== figma.mixed ? node.lineHeight.value : undefined,
      lineHeightUnit: node.lineHeight && node.lineHeight !== figma.mixed ? node.lineHeight.unit : undefined,
      letterSpacing: node.letterSpacing !== figma.mixed ? node.letterSpacing : undefined,
      textAlignHorizontal: node.textAlignHorizontal,
      textAlignVertical: node.textAlignVertical,
      textAutoResize: node.textAutoResize,
    });
  }

  if (Array.isArray(out.fills)) {
    const imagePaint = out.fills.find((f) => f && f.type === 'IMAGE' && f.visible !== false);
    if (imagePaint) {
      out.hasImageFill = true;
      out.imageFillNodeId = imagePaint.imageHash || null;
    }
  }

  out.children = [];
  if ('children' in node) {
    for (const child of node.children) {
      out.children.push(await exportNodeAsync(child, node.id, ctx));
    }
  }
  return out;
}

/** 兼容 dynamic-page 的节点查找 */
async function getNodeById(id) {
  if (typeof figma.getNodeByIdAsync === 'function') return figma.getNodeByIdAsync(id);
  return figma.getNodeById(id);
}

/** dynamic-page 下只需加载当前页；不调用 loadAllPagesAsync，避免大文件整页加载卡死 */
async function ensurePageLoaded() {
  try {
    if (figma.currentPage && typeof figma.currentPage.loadAsync === 'function') {
      await figma.currentPage.loadAsync();
    }
  } catch (err) {
    // 页面已加载时可能抛错，忽略
  }
}

function isArtboard(node) {
  return ARTBOARD_TYPES.indexOf(node.type) >= 0;
}

async function listBoards() {
  await ensurePageLoaded();
  const selection = figma.currentPage.selection || [];
  // 只读镜像当前选中项：不再遍历整页 children，大文件也不会卡在「读取节点」
  const boards = selection.filter(isArtboard).map((node) => ({
    id: node.id,
    name: node.name,
    type: node.type,
    width: Math.round(node.width * 100) / 100,
    height: Math.round(node.height * 100) / 100,
    x: Math.round(node.x),
    y: Math.round(node.y),
    selected: true,
  }));
  return {
    ok: true,
    pageName: figma.currentPage.name,
    fileName: figma.root.name || 'Figma 文件',
    boards,
    selectionCount: selection.length,
  };
}

/** Uint8Array → base64（沙箱没有 btoa，手写编码） */
function bytesToBase64(bytes) {
  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += B64[(triple >> 18) & 63];
    out += B64[(triple >> 12) & 63];
    out += i + 1 < bytes.length ? B64[(triple >> 6) & 63] : '=';
    out += i + 2 < bytes.length ? B64[triple & 63] : '=';
  }
  return out;
}

function basePayload(artboards) {
  return {
    schemaVersion: SCHEMA_VERSION,
    generator: 'shejixiezuo-figma-plugin',
    pluginVersion: PLUGIN_VERSION,
    exportedAt: new Date().toISOString(),
    file: { name: figma.root.name || 'Figma 文件', pageName: figma.currentPage.name },
    artboards,
  };
}

/**
 * base64 分片回传：每片 256KB 源字节，片与片之间让出事件循环。
 * 一次性 postMessage 整个 base64（一张 2x 切图常有数 MB）会把主线程和消息序列化一起卡住，
 * 分片后每片只阻塞很短时间，心跳能持续发出。
 */
async function sendImageChunks(ctx, boardId, bytes, timings) {
  const total = Math.max(1, Math.ceil(bytes.length / IMAGE_CHUNK_BYTES));
  for (let seq = 0; seq < total; seq++) {
    const start = seq * IMAGE_CHUNK_BYTES;
    const end = Math.min(bytes.length, start + IMAGE_CHUNK_BYTES);
    const slice = typeof bytes.subarray === 'function' ? bytes.subarray(start, end) : bytes.slice(start, end);
    const t0 = nowMs();
    const data = bytesToBase64(slice);
    timings.base64Ms += nowMs() - t0;
    const t1 = nowMs();
    checkGen(ctx);
    post({ type: 'image-chunk', requestId: ctx.requestId, boardId: boardId, seq: seq, total: total, data: data });
    timings.postMs += nowMs() - t1;
    await nextTask();
  }
  return total;
}

/**
 * 图层子树内是否含位图填充（Paint type = IMAGE）：
 * 含 → 元素本质是位图，按 PNG @4x 导出（4x 源供 0.5–4x 任意倍率降采样）；
 * 不含 → 元素本质是矢量，除 PNG @4x 外再导一份真矢量 SVG（SVG 下载任意缩放清晰）。
 * fills 可能是 figma.mixed 或内部对象，读不到时按「无位图」处理（宁可多给矢量）。
 */
function hasImageFill(node, depth) {
  if (depth <= 0) return false;
  try {
    const fills = node.fills;
    if (Array.isArray(fills) && fills.some((f) => f && f.type === 'IMAGE')) return true;
  } catch (err) { /* 读不到填充信息，不当作位图 */ }
  if ('children' in node && Array.isArray(node.children)) {
    for (let i = 0; i < node.children.length; i++) {
      if (hasImageFill(node.children[i], depth - 1)) return true;
    }
  }
  return false;
}

// #region slice-candidates-pure (tools/test-slice-candidates.cjs 直接提取本段执行)
/** 图层自身 fills 是否含可见 IMAGE 填充（只看自身，不递归子树——避免把整组误判成位图） */
function hasOwnImageFill(node) {
  try {
    const fills = node.fills;
    return Array.isArray(fills) && fills.some(function (f) { return f && f.type === 'IMAGE'; });
  } catch (err) {
    return false;
  }
}

/**
 * 收集画板内需要真切图的图层（跳过画板自身）：
 *  ① 带 Figma Export 标记的图层（原有口径，与网站端「切图」一致）；
 *  ② 自身含 IMAGE 填充、但没打 Export 标记的图层——这类图层本质是位图，
 *     不导真切图就只能走整板裁剪，会把压在上层的兄弟图层一起裁进来。
 * Export 标记图层优先占额度；图片填充图层用剩余额度，超出写 warning 不静默丢。
 * 同一 node.id 只导一次；遍历深度受 maxDepth 限制。
 */
function collectSliceNodes(root, max, maxDepth, warnings) {
  const marked = [];
  const imageFilled = [];
  const seen = new Set();
  (function walk(node, depth) {
    if (depth > maxDepth) return;
    if (node !== root && node && node.id) {
      const hasMark = Array.isArray(node.exportSettings) && node.exportSettings.length > 0;
      if (hasMark) {
        if (!seen.has(node.id)) { seen.add(node.id); marked.push(node); }
      } else if (hasOwnImageFill(node) && !seen.has(node.id)) {
        // 先暂存，最后按剩余额度补齐；这样 Export 标记图层不会被先遇到的位图挤掉
        seen.add(node.id);
        imageFilled.push(node);
      }
    }
    if (node && 'children' in node && Array.isArray(node.children)) {
      for (let i = 0; i < node.children.length; i++) walk(node.children[i], depth + 1);
    }
  })(root, 0);

  const keptMarked = marked.slice(0, max);
  const room = Math.max(0, max - keptMarked.length);
  const picked = imageFilled.slice(0, room);
  if (Array.isArray(warnings)) {
    if (marked.length > max) {
      warnings.push('带 Export 标记的图层有 ' + marked.length + ' 个，超过单板上限 ' + max +
        '，已跳过 ' + (marked.length - max) + ' 个');
    }
    if (imageFilled.length > room) {
      warnings.push('图片填充图层有 ' + imageFilled.length + ' 个，剩余额度 ' + room +
        ' 张，已跳过 ' + (imageFilled.length - room) + ' 张（Export 标记图层优先）');
    }
  }
  return keptMarked.concat(picked);
}
// #endregion slice-candidates-pure

/** 单张切图分片回传：复用 image-chunk 通道，bufferKey = 请求id:slice:序号，UI 按此拼装。
 * 注意 requestId 传 ask 的请求 id（分片期间 UI 靠它重置「无响应」计时），bufferKey 单独携带 */
async function sendSliceChunks(ctx, bufferKey, bytes) {
  const total = Math.max(1, Math.ceil(bytes.length / IMAGE_CHUNK_BYTES));
  for (let seq = 0; seq < total; seq++) {
    const start = seq * IMAGE_CHUNK_BYTES;
    const end = Math.min(bytes.length, start + IMAGE_CHUNK_BYTES);
    const slice = typeof bytes.subarray === 'function' ? bytes.subarray(start, end) : bytes.slice(start, end);
    const data = bytesToBase64(slice);
    checkGen(ctx);
    post({ type: 'image-chunk', requestId: ctx.requestId, bufferKey: bufferKey, boardId: null, seq: seq, total: total, data: data });
    await nextTask();
  }
  return total;
}

/** 大文本分片回传（画板 JSON payload）：单条 postMessage 过大时会被 Figma 静默丢弃/失败
 * （v1.4.x 三轮 120 秒超时的根因），与图片一样按 ~256KB 分片走 image-chunk 通道。
 * 纯文本无需 base64，UI 按 bufferKey 把字符串片段 join 后 JSON.parse。
 * 边界保护：不把代理对（emoji 等）切成两半，否则序列化时孤立代理会损坏成 U+FFFD。
 * 先切完再发：total 必须等于真实片数，UI 才能准确判断「回传完整」。 */
async function sendStringChunks(ctx, bufferKey, str) {
  const parts = [];
  let start = 0;
  while (start < str.length) {
    let end = Math.min(str.length, start + IMAGE_CHUNK_BYTES);
    if (end < str.length) {
      const c = str.charCodeAt(end - 1);
      if (c >= 0xd800 && c <= 0xdbff) end -= 1; // 高代理落在片尾：回退一位，保住代理对
    }
    parts.push(str.slice(start, end));
    start = end;
  }
  const total = Math.max(1, parts.length);
  for (let seq = 0; seq < total; seq++) {
    checkGen(ctx);
    post({ type: 'image-chunk', requestId: ctx.requestId, bufferKey: bufferKey, boardId: null, seq: seq, total: total, data: parts[seq] || '' });
    await nextTask();
  }
  return total;
}

/**
 * 逐图层高清切图：按元素本性导出——纯矢量图层出 PNG@4x + 真矢量 SVG，
 * 位图图层出 PNG@4x。切片经由现有 POST /api/plugin/slices 入库（source='figma'），
 * 网站端任意倍率导出时优先从 4x 源降采样 / 直接复用矢量，不再放大 1x 位图。
 */
async function exportSlices(rootNode, ctx, timings) {
  const warnings = [];
  const nodes = collectSliceNodes(rootNode, MAX_SLICES_PER_BOARD, MAX_WALK_DEPTH, warnings);
  const slices = [];
  // v1.5.7：某张矢量 SVG 一旦导出超时，本次导出后续图层就不再尝试 SVG（PNG@4x 照常），
  // 避免每个矢量都等满超时、把整板拖成几分钟。
  let svgDisabled = false;
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    checkGen(ctx);
    const label = '逐图层切图 ' + (i + 1) + '/' + nodes.length + '：「' + n.name + '」';
    // 自身有 IMAGE 填充即按位图处理（只导 PNG@4x）；避免子节点恰好无位图时被误导成 SVG
    const vector = !hasOwnImageFill(n) && !hasImageFill(n, MAX_WALK_DEPTH);
    const wanted = vector && !svgDisabled
      ? [['PNG', 4], ['SVG', 1]]
      : [['PNG', 4]];
    for (let w = 0; w < wanted.length; w++) {
      const format = wanted[w][0];
      const scale = wanted[w][1];
      try {
        postProgress(ctx, 'images', ctx.index, label + '（' + format + ' 导出中）…', SILENCE_IMAGE_MS);
        await nextTask();
        const t0 = nowMs();
        const bytes = await exportWithWatchdog(n,
          { format: format, constraint: { type: 'SCALE', value: scale } },
          ctx, label + '（' + format + '）',
          format === 'SVG' ? SVG_EXPORT_TIMEOUT_MS : PNG_SLICE_EXPORT_TIMEOUT_MS);
        timings.exportMs += nowMs() - t0;
        if (!bytes || !bytes.length) {
          warnings.push('「' + n.name + '」的 ' + format + ' 切图导出为空，已跳过');
          continue;
        }
        if (bytes.length > MAX_IMAGE_BYTES) {
          warnings.push('「' + n.name + '」的 ' + format + ' 切图 ' + (bytes.length / 1024 / 1024).toFixed(1) + 'MB 超过 5MB，已跳过');
          continue;
        }
        postProgress(ctx, 'images', ctx.index, label + '（' + format + ' 回传中）…', SILENCE_IMAGE_MS);
        const bufferKey = ctx.requestId + ':slice:' + slices.length;
        const chunks = await sendSliceChunks(ctx, bufferKey, bytes);
        slices.push({ key: bufferKey, nodeId: n.id, name: n.name, format: format, scale: scale, chunks: chunks });
      } catch (err) {
        if (format === 'SVG' && err && err.exportTimeout) {
          svgDisabled = true;
          warnings.push('「' + n.name + '」的 SVG 导出超时，已跳过；本次导出后续图层不再尝试 SVG（PNG@4x 不受影响）');
        } else {
          warnings.push('「' + n.name + '」的 ' + format + ' 切图导出失败：' + (err instanceof Error ? err.message : String(err)));
        }
      }
      await nextTask();
    }
  }
  if (!nodes.length) warnings.push('该画板没有带 Figma Export 标记、也没有图片填充的图层，未生成逐图层切图');
  return { slices: slices, warnings: warnings };
}

/** 导出单个画板（JSON + 可选 PNG），逐板发进度心跳，供向导逐个上传 */
async function exportBoard(boardId, scale, includeImage, includeSlices, ctx) {
  const index = (ctx && ctx.index) || 0;
  const timings = { loadMs: 0, serializeMs: 0, exportMs: 0, base64Ms: 0, postMs: 0, totalMs: 0 };
  const startedAt = nowMs();
  postProgress(ctx, 'nodes', index, '读取节点…', SILENCE_NODES_MS);

  const tLoad = nowMs();
  await ensurePageLoaded();
  const node = await getNodeById(boardId);
  timings.loadMs = nowMs() - tLoad;

  if (!node) return { ok: false, message: `找不到画板 ${boardId}，请重新打开插件刷新画板列表`, timings };
  if (!isArtboard(node)) return { ok: false, message: `「${node.name}」不是画板（${node.type}）`, timings };

  const tSerialize = nowMs();
  const artboard = await exportNodeAsync(node, null, Object.assign({}, ctx, { count: 0 }));
  timings.serializeMs = nowMs() - tSerialize;
  const payload = basePayload([artboard]);
  // v1.5.0：画板 JSON 不再随 board-exported 单条回传——单条大 postMessage 会被 Figma
  // 静默丢弃/失败（主线程看起来空闲、UI 永远等不到 board-exported → 120 秒超时）。
  // 改为分片走 image-chunk 通道，board-exported 只带元数据。
  let payloadChunks = 0;
  let payloadKey = null;
  let payloadError = null;
  try {
    postProgress(ctx, 'nodes', index, '回传画板数据…', SILENCE_NODES_MS);
    await nextTask();
    const payloadJson = JSON.stringify(payload);
    payloadKey = ctx.requestId + ':payload';
    payloadChunks = await sendStringChunks(ctx, payloadKey, payloadJson);
  } catch (err) {
    payloadError = err instanceof Error ? err.message : String(err);
  }
  postProgress(ctx, 'nodes', index + 1, '已读取「' + node.name + '」（' + timings.serializeMs + 'ms）', SILENCE_NODES_MS);
  await nextTask();

  let image = null;
  let imageChunks = 0;
  let imageBytes = 0;
  let imageSkipped = null;
  if (includeImage) {
    // 整板位图只管画布主图/缩略图，2x 封顶已经足够清晰；过去直接跟用户选的切图倍率
    // （常选 4x），大画板 PNG 轻松逼近 5MB 单图上限，一旦超限整张主图被丢弃 →
    // 平台没有主图，只能退到矢量近似，描边图标被画成色块、线条互相叠压，
    // 看起来就是「图标变多、混乱」（2026-12-08 用户反馈）。
    // 现在：2x 封顶，仍超 3MB（base64 后要过平台 4.5MB 请求体上限）再降 1x 重试一次。
    const boardScale = Math.min(scale, 2);
    const boardLabel = '第 ' + (index + 1) + ' / ' + (ctx.total || 1) + ' 张：' + node.name +
      '（' + Math.round(node.width) + '×' + Math.round(node.height) + ' @' + boardScale + 'x）';
    // 先在导出前发一条：UI 立刻显示「正在导出第 N 张（1229×883 @2x）…」
    postProgress(ctx, 'images', index, '正在导出' + boardLabel + '…', SILENCE_IMAGE_MS);
    await nextTask();

    const tExport = nowMs();
    const exportBoardPng = (sc) =>
      exportWithWatchdog(node, {
        format: 'PNG',
        constraint: { type: 'SCALE', value: sc },
      }, ctx, '整板位图（PNG @' + sc + 'x）', BOARD_IMAGE_EXPORT_TIMEOUT_MS);
    try {
      let bytes = await exportBoardPng(boardScale);
      if (bytes.length > BOARD_IMAGE_MAX_BYTES && boardScale > 1) {
        // 主图不能因为「太大」就丢：降倍率再导一次，缩略图/画布主图 1x 也远好过没有
        postProgress(ctx, 'images', index, '整板图偏大，降为 1x 重导…', SILENCE_IMAGE_MS);
        bytes = await exportBoardPng(1);
      }
      timings.exportMs = nowMs() - tExport;
      imageBytes = bytes.length;
      if (bytes.length > MAX_IMAGE_BYTES) {
        imageSkipped = `位图 ${(bytes.length / 1024 / 1024).toFixed(1)}MB 超过 5MB，已跳过图片`;
      } else {
        postProgress(ctx, 'images', index, '切图已生成（' + timings.exportMs + 'ms，' +
          (bytes.length / 1024).toFixed(0) + 'KB），正在分片回传…', SILENCE_IMAGE_MS);
        imageChunks = await sendImageChunks(ctx, node.id, bytes, timings);
      }
    } catch (err) {
      timings.exportMs = nowMs() - tExport;
      imageSkipped = `位图导出失败：${err instanceof Error ? err.message : String(err)}`;
    }
    postProgress(ctx, 'images', index + 1,
      '已导出' + boardLabel + '（' + timings.exportMs + 'ms）', SILENCE_NODES_MS);
  }

  // 逐图层高清切图：矢量元素导真矢量 SVG，位图/矢量统一导 4x PNG（降采样永远比放大清晰）
  let slices = [];
  let sliceWarnings = [];
  if (includeSlices) {
    postProgress(ctx, 'images', index, '开始逐图层高清切图…', SILENCE_NODES_MS);
    await nextTask();
    const sliceResult = await exportSlices(node, ctx, timings);
    slices = sliceResult.slices;
    sliceWarnings = sliceResult.warnings;
    postProgress(ctx, 'images', index,
      slices.length ? '已生成 ' + slices.length + ' 张逐图层切图' : '无逐图层切图', SILENCE_NODES_MS);
    await nextTask();
  }

  timings.totalMs = nowMs() - startedAt;
  console.log('[timing] board=' + node.name + ' ' + JSON.stringify(timings));
  // 图片不再塞进这一条消息，改由 image-chunk 分片，UI 侧拼装
  return {
    ok: true,
    boardId: node.id,
    name: node.name,
    width: Math.round(node.width * 100) / 100,
    height: Math.round(node.height * 100) / 100,
    payload: null,
    payloadChunks: payloadChunks,
    payloadKey: payloadKey,
    payloadError: payloadError,
    image: null,
    imageChunks,
    imageBytes,
    imageSkipped,
    slices,
    sliceWarnings,
    timings,
  };
}

/** 仅导出 JSON（不上传）：合并多个画板为一份 payload，逐板发心跳 */
async function exportBoardsJson(boardIds, ctx) {
  await ensurePageLoaded();
  const ids = Array.isArray(boardIds) && boardIds.length ? boardIds : figma.currentPage.selection.filter(isArtboard).map((n) => n.id);
  const total = ids.length;
  const artboards = [];
  for (let i = 0; i < total; i++) {
    postProgress(ctx, 'nodes', i, '读取第 ' + (i + 1) + ' / ' + total + ' 个画板…', SILENCE_NODES_MS);
    const node = await getNodeById(ids[i]);
    if (node && isArtboard(node)) {
      artboards.push(await exportNodeAsync(node, null, Object.assign({}, ctx, { count: 0 })));
    }
    postProgress(ctx, 'nodes', i + 1, '已读取第 ' + (i + 1) + ' 个画板', SILENCE_NODES_MS);
    await nextTask();
  }
  if (!artboards.length) return { ok: false, message: '没有可导出的画板' };
  // v1.5.0：与 import 路径一致，payload 分片回传，避免单条大 postMessage 被静默丢弃
  let payloadChunks = 0;
  let payloadKey = null;
  let payloadError = null;
  try {
    postProgress(ctx, 'nodes', total, '回传画板数据…', SILENCE_NODES_MS);
    await nextTask();
    payloadKey = (ctx.requestId || 'json') + ':payload';
    payloadChunks = await sendStringChunks(ctx, payloadKey, JSON.stringify(basePayload(artboards)));
  } catch (err) {
    payloadError = err instanceof Error ? err.message : String(err);
  }
  return { ok: true, payload: null, payloadChunks: payloadChunks, payloadKey: payloadKey, payloadError: payloadError };
}

async function loadPrefs() {
  // v1.5.9 存储探针：Figma 只在 manifest.json 存在 id 时才启用 clientStorage，
  // 否则报 "Cannot access client storage without a plugin ID"（官方论坛确认的行为）。
  // 插件 UI 跑在 data: URL 的 iframe 里，origin=null，浏览器本地存储与 cookie 都用不了；
  // 文档 pluginData 又只跟着当前文件走。因此 clientStorage 是唯一能跨文件、跨会话、
  // 跨重启读回凭证的地方——manifest 里少了 id，令牌就必然每次都要重填。
  // 现在 manifest 已写死固定 id，这里的探针用来确认 Figma 是否真的接受了它。
  const probe = { clientOk: false, clientErr: '', pluginIdMissing: false, manifestId: PLUGIN_ID };
  try {
    await figma.clientStorage.setAsync('__probe__', { t: Date.now() });
    const back = await figma.clientStorage.getAsync('__probe__');
    probe.clientOk = !!(back && back.t);
  } catch (err) {
    const msg = String((err && err.message) || err);
    probe.clientErr = msg;
    if (/plugin ID/i.test(msg)) probe.pluginIdMissing = true;
  }
  // v1.5.8 三路恢复 + 令牌单独读：
  //   clientStorage（按插件 ID 隔离，跨文件、私有）
  //   文档根 pluginData（随文件保存，跨会话）
  //   当前页 pluginData（根不可写时的兜底）
  // 令牌另外从 TOKEN_KEY 读：偏好整包读失败也不影响令牌恢复。
  const prefs = {};
  const src = { client: false, doc: false, page: false };
  let token = '';
  let tokenSrc = '';

  const pick = (p) => { if (p && typeof p === 'object') Object.assign(prefs, p); };
  const takeToken = (p, from) => {
    if (!token && p && typeof p.token === 'string' && /^imp_/.test(p.token)) {
      token = p.token;
      tokenSrc = from;
    }
  };

  try {
    const p = await figma.clientStorage.getAsync(PREFS_KEY);
    if (p && typeof p === 'object') { pick(p); src.client = true; takeToken(p, 'client'); }
  } catch (err) {
    console.warn('[prefs] clientStorage 读取失败：' + ((err && err.message) || err));
  }
  try {
    const t = await figma.clientStorage.getAsync(TOKEN_KEY);
    if (typeof t === 'string' && /^imp_/.test(t)) { token = t; tokenSrc = 'client'; }
  } catch (err) { /* clientStorage 不可用时忽略 */ }

  try {
    const raw = figma.root.getPluginData(PREFS_KEY);
    if (raw) {
      const docPrefs = JSON.parse(raw);
      if (docPrefs && typeof docPrefs === 'object') { pick(docPrefs); src.doc = true; takeToken(docPrefs, 'doc'); }
    }
  } catch (err) {
    console.warn('[prefs] 文档内偏好读取失败：' + ((err && err.message) || err));
  }
  try {
    const raw = figma.root.getPluginData(TOKEN_KEY);
    if (typeof raw === 'string' && /^imp_/.test(raw) && !token) { token = raw; tokenSrc = 'doc'; }
  } catch (err) { /* 忽略 */ }

  try {
    const raw = figma.currentPage.getPluginData(PREFS_KEY);
    if (raw) {
      const pagePrefs = JSON.parse(raw);
      if (pagePrefs && typeof pagePrefs === 'object') { pick(pagePrefs); src.page = true; takeToken(pagePrefs, 'page'); }
    }
  } catch (err) {
    console.warn('[prefs] 页面内偏好读取失败：' + ((err && err.message) || err));
  }
  try {
    const raw = figma.currentPage.getPluginData(TOKEN_KEY);
    if (typeof raw === 'string' && /^imp_/.test(raw) && !token) { token = raw; tokenSrc = 'page'; }
  } catch (err) { /* 忽略 */ }

  if (token) prefs.token = token;
  return { prefs, src, probe, tokenSrc: tokenSrc };
}

async function savePrefs(prefs) {
  // v1.5.9 三路保存 + 令牌单独存一份。
  // 关键点：偏好整包写失败时令牌仍能单独写住 → 下次启动不用重新粘贴。
  // 另记 tokenIn：让 UI 能区分「已存进本地（跨文件都算）」与「只存进当前文件」。
  const result = {
    client: false, doc: false, page: false,
    clientErr: '', docErr: '', pageErr: '',
    tokenSaved: false, tokenCleared: false,
    // v1.5.9：令牌最终落到哪一路（client 优先，其次 doc，最后 page）。
    // client = 跨文件、跨会话、跨重启都读得到；doc/page 只在当前文件里有效。
    tokenIn: '',
  };
  const token = typeof prefs.token === 'string' && /^imp_/.test(prefs.token) ? prefs.token : '';
  try {
    await figma.clientStorage.setAsync(PREFS_KEY, prefs);
    result.client = true;
  } catch (err) {
    result.clientErr = String((err && err.message) || err);
    console.warn('[prefs] clientStorage 保存失败：' + result.clientErr);
  }
  try {
    figma.root.setPluginData(PREFS_KEY, JSON.stringify(prefs));
    result.doc = true;
  } catch (err) {
    result.docErr = String((err && err.message) || err);
    console.warn('[prefs] 文档内偏好保存失败：' + result.docErr);
  }
  try {
    figma.currentPage.setPluginData(PREFS_KEY, JSON.stringify(prefs));
    result.page = true;
  } catch (err) {
    result.pageErr = String((err && err.message) || err);
    console.warn('[prefs] 页面内偏好保存失败：' + result.pageErr);
  }

  // 令牌单独写：任一通道成功即可；令牌为空时顺手清掉三路残留。
  if (token) {
    try {
      await figma.clientStorage.setAsync(TOKEN_KEY, token);
      result.tokenSaved = true;
      result.tokenIn = result.tokenIn || 'client';
    } catch (err) { /* clientStorage 不可用时忽略 */ }
    try {
      figma.root.setPluginData(TOKEN_KEY, token);
      result.tokenSaved = true;
      result.tokenIn = result.tokenIn || 'doc';
    } catch (err) { /* 忽略 */ }
    try {
      figma.currentPage.setPluginData(TOKEN_KEY, token);
      result.tokenSaved = true;
      result.tokenIn = result.tokenIn || 'page';
    } catch (err) { /* 忽略 */ }
  } else {
    try { await figma.clientStorage.setAsync(TOKEN_KEY, ''); } catch (err) { /* 忽略 */ }
    try { figma.root.setPluginData(TOKEN_KEY, ''); } catch (err) { /* 忽略 */ }
    try { figma.currentPage.setPluginData(TOKEN_KEY, ''); } catch (err) { /* 忽略 */ }
    result.tokenCleared = true;
  }
  return result;
}

figma.ui.onmessage = async (msg) => {
  const type = msg && msg.type;
  // 心跳回声：UI 每 10 秒 ping 一次，主线程立即回 pong——
  // 用于诊断「无响应」到底是主线程卡死（pong 停止）还是消息链路问题（pong 正常）
  if (type === 'ping') {
    post({ type: 'pong', t: msg.t, gen: runGen, busy: busyExport, pluginVersion: PLUGIN_VERSION });
    return;
  }
  try {
    if (type === 'ready') {
      const { prefs, src, probe } = await loadPrefs();
      post({
        type: 'boot',
        pluginVersion: PLUGIN_VERSION,
        buildDate: BUILD_DATE,
        pluginId: PLUGIN_ID,
        fileName: figma.root.name || 'Figma 文件',
        pageName: figma.currentPage.name,
      });
      post({ type: 'prefs', prefs, src, probe });
      post({ type: 'boards', ...(await listBoards()) });
      return;
    }
    if (type === 'list-boards') {
      post({ type: 'boards', requestId: msg.requestId, ...(await listBoards()) });
      return;
    }
    if (type === 'export-board') {
      const scale = [1, 2, 3, 4].indexOf(Number(msg.scale)) >= 0 ? Number(msg.scale) : 2;
      const ctx = { requestId: msg.requestId, index: Number(msg.index) || 0, total: Number(msg.total) || 1, count: 0, gen: ++runGen };
      busyExport = true;
      let result;
      try {
        result = await exportBoard(msg.boardId, scale, !!msg.includeImage, !!msg.includeSlices, ctx);
      } finally {
        busyExport = false;
      }
      post({ type: 'board-exported', requestId: msg.requestId, ...result });
      return;
    }
    if (type === 'export-json') {
      const ctx = { requestId: msg.requestId, index: 0, total: Array.isArray(msg.boardIds) ? msg.boardIds.length : 0 };
      const result = await exportBoardsJson(msg.boardIds, ctx);
      post({ type: 'json-result', requestId: msg.requestId, ...result });
      return;
    }
    if (type === 'save-prefs') {
      const result = await savePrefs(msg.prefs && typeof msg.prefs === 'object' ? msg.prefs : {});
      post({ type: 'prefs-saved', result });
      return;
    }
    if (type === 'notify') {
      if (typeof msg.message === 'string' && msg.message) figma.notify(msg.message);
      return;
    }
    if (type === 'resize') {
      const width = Number(msg.width) || 480;
      const height = Number(msg.height) || 720;
      figma.ui.resize(width, height);
      return;
    }
    if (type === 'close') {
      figma.closePlugin();
    }
  } catch (err) {
    // 旧任务被新任务取代：静默放弃，不弹错误（对应 ask 已被 UI 超时拒绝）
    if (err && err.cancelled) return;
    // 必须把真实异常回传 UI，否则界面只会报「主线程无响应」
    reportError(err, '操作失败', (msg && msg.requestId) || null);
  }
};
