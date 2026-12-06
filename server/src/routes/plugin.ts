import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { createHash } from 'node:crypto';
import { pool } from '../db.js';
import { privateTeamStorage } from '../config.js';
import { getStorage } from '../storage/index.js';
import { PluginImportError, parsePluginExport } from '../figma/pluginImport.js';
import { newErrorId, userFacingFailure } from '../jobs/importFile.js';
import { encodeThumbnail } from '../util/imageEncode.js';
import { batchInsert } from '../util/batchInsert.js';
import { repairFileThumbs } from '../util/thumbRepair.js';

export const pluginRouter = Router();

/**
 * 插件侧报「上传失败」时，第一件事要能判断请求有没有到服务端：
 * 这里给 /api/plugin/* 打访问日志（方法、路径、状态码、耗时、Origin、请求体字节数）。
 */
pluginRouter.use((req: Request, res: Response, next: NextFunction) => {
  const started = Date.now();
  const origin = req.headers.origin ?? '-';
  res.on('finish', () => {
    const len = req.headers['content-length'] ?? '-';
    console.log(`[plugin] ${req.method} ${req.originalUrl} -> ${res.statusCode} ${Date.now() - started}ms origin=${origin} bytes=${len}`);
  });
  next();
});

/**
 * Figma 插件 UI 运行在沙箱 iframe，Origin 通常是 null（也可能是 figma.com）。
 * 没有跨域头时浏览器会直接报 Failed to fetch，因此这里显式允许 figma.com、null 与本地开发来源。
 */
function pluginCors(req: Request, res: Response, next: NextFunction) {
  const origin = (req.headers.origin ?? '').trim();
  const allowed =
    origin === '' ||
    origin === 'null' ||
    /^https:\/\/(www\.)?figma\.com$/i.test(origin) ||
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
  if (origin) {
    res.setHeader('Vary', 'Origin');
    if (allowed) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      res.setHeader('Access-Control-Max-Age', '86400');
    }
  }
  if (req.method === 'OPTIONS') {
    if (!allowed) return res.status(403).json({ error: '该来源未允许跨域访问 /api/plugin' });
    return res.status(204).end();
  }
  next();
}

// 预检必须在鉴权与 body 解析之前结束
pluginRouter.use(pluginCors);

// 插件逐画板上传，单张 PNG 可能到达数 MB：单独放宽解析上限（必须挂在全局 1mb 解析器之前）
pluginRouter.use(express.json({ limit: '40mb' }));

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLATFORMS = new Set(['ios', 'android', 'web']);
const SCALES = new Set([1, 2, 3]);
/** 单张位图上限：超过则跳过并给出可读提示（不阻断画板与节点落库） */
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** 单次请求最多画板数：位图很大，插件默认逐个上传 */
const MAX_BOARDS_PER_REQUEST = 12;

/** 令牌作用范围：team=仅创建时的团队；all=创建该令牌的账号下全部团队 */
type TokenScope = 'all' | 'team';

interface PluginCtx {
  teamId: string;
  teamName: string;
  tokenId: string;
  scope: TokenScope;
}

type PluginReq = Request & { pluginCtx?: PluginCtx };

const ctxOf = (req: Request): PluginCtx => (req as PluginReq).pluginCtx as PluginCtx;

/** 每个项目的插件导入设计稿共用一条记录，保证重复导入可原位更新 */
const pluginFileKey = (projectId: string) => `plugin:project:${projectId}`;

/** Bearer 导入令牌鉴权：只存哈希，撤销立即失效 */
async function pluginAuth(req: Request, res: Response, next: NextFunction) {
  try {
    const header = (req.header('authorization') ?? '').trim();
    const m = /^Bearer\s+(.+)$/i.exec(header);
    if (!m || !m[1].trim()) {
      return res.status(401).json({
        error: '缺少导入令牌：请在插件里填写网站「团队设置 → 导入令牌」生成的 imp_ 令牌',
      });
    }
    const token = m[1].trim();
    if (!/^imp_[A-Za-z0-9_-]{16,}$/.test(token)) {
      return res.status(401).json({ error: '导入令牌格式不正确（应以 imp_ 开头）' });
    }
    const hash = createHash('sha256').update(token).digest('hex');
    const { rows } = await pool.query<{
      id: string;
      team_id: string;
      team_name: string;
      scope: string;
    }>(
      `SELECT it.id, it.scope, t.id AS team_id, t.name AS team_name
       FROM import_tokens it JOIN teams t ON t.id = it.team_id
       WHERE it.hash = $1 AND it.revoked_at IS NULL LIMIT 1`,
      [hash]
    );
    if (!rows[0]) {
      return res.status(401).json({ error: '导入令牌无效或已撤销：请在网站「团队设置」重新生成' });
    }
    await pool.query('UPDATE import_tokens SET last_used_at = now() WHERE id = $1', [rows[0].id]);
    (req as PluginReq).pluginCtx = {
      teamId: rows[0].team_id,
      teamName: rows[0].team_name,
      tokenId: rows[0].id,
      scope: !privateTeamStorage && rows[0].scope === 'all' ? 'all' : 'team',
    };
    next();
  } catch (err) {
    const errId = newErrorId();
    console.error(`[plugin-api] auth failed ${errId}:`, err);
    res.status(502).json({ error: userFacingFailure(errId) });
  }
}

pluginRouter.use(pluginAuth);

/** 未归属团队的伪 ID：team_id IS NULL 的历史项目归到这里（仅「全部团队」令牌可见） */
const UNASSIGNED_TEAM = 'unassigned';

/** 令牌是否有权访问某个团队 */
async function teamAccess(
  rawTeamId: string,
  ctx: PluginCtx
): Promise<{ ok: true; teamId: string | null } | { ok: false; status: 404 | 403 }> {
  if (rawTeamId === UNASSIGNED_TEAM) {
    return ctx.scope === 'all' ? { ok: true, teamId: null } : { ok: false, status: 403 };
  }
  if (!UUID_RE.test(rawTeamId)) return { ok: false, status: 404 };
  if (ctx.scope === 'team' && rawTeamId !== ctx.teamId) return { ok: false, status: 403 };
  const t = await pool.query('SELECT 1 FROM teams WHERE id = $1', [rawTeamId]);
  return t.rows[0] ? { ok: true, teamId: rawTeamId } : { ok: false, status: 404 };
}

/** 项目访问：不存在 404；存在但令牌无权访问 403（不能伪装成空列表） */
async function projectAccess(
  projectId: string,
  ctx: PluginCtx
): Promise<
  | { ok: true; project: { id: string; name: string; team_id: string | null } }
  | { ok: false; status: 404 | 403 }
> {
  const { rows } = await pool.query<{ id: string; name: string; team_id: string | null }>(
    'SELECT id, name, team_id FROM projects WHERE id = $1',
    [projectId]
  );
  const project = rows[0];
  if (!project) return { ok: false, status: 404 };
  if (ctx.scope === 'all') return { ok: true, project };
  return project.team_id === ctx.teamId ? { ok: true, project } : { ok: false, status: 403 };
}

/** 越权固定文案：明确是权限问题，而不是「没有数据」 */
function forbidden(res: Response, what: '团队' | '项目' | '编组') {
  return res.status(403).json({
    error: `令牌无权访问该${what}（权限问题）：请在网站「团队设置」重新生成作用范围为「全部团队」的导入令牌`,
  });
}

/** 取（或创建）项目下共用的插件导入设计稿 */
async function ensurePluginFile(
  projectId: string,
  platform?: string,
  scale?: number
): Promise<string> {
  const key = pluginFileKey(projectId);
  const existing = await pool.query<{ id: string }>(
    'SELECT id FROM design_files WHERE project_id = $1 AND figma_key = $2 LIMIT 1',
    [projectId, key]
  );
  if (existing.rows[0]) {
    if (platform && scale) {
      await pool.query(
        `UPDATE design_files SET platform = $2, scale = $3, status = 'ready', error = NULL WHERE id = $1`,
        [existing.rows[0].id, platform, scale]
      );
    }
    return existing.rows[0].id;
  }
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO design_files (figma_key, name, version, status, source, project_id, platform, scale)
     VALUES ($1, 'Figma 插件导入', $2, 'ready', 'plugin', $3, $4, $5) RETURNING id`,
    [key, new Date().toISOString(), projectId, platform ?? null, scale ?? null]
  );
  return rows[0].id;
}

/** 按名称取编组，不存在则创建（同名复用，插件逐个画板上传时不会重复建组） */
async function ensureGroup(fileId: string, name: string): Promise<{ id: string; name: string }> {
  const found = await pool.query<{ id: string; name: string }>(
    'SELECT id, name FROM pages WHERE file_id = $1 AND name = $2 LIMIT 1',
    [fileId, name]
  );
  if (found.rows[0]) return found.rows[0];
  const next = await pool.query<{ next: number }>(
    'SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM pages WHERE file_id = $1',
    [fileId]
  );
  const inserted = await pool.query<{ id: string; name: string }>(
    `INSERT INTO pages (file_id, name, sort_order) VALUES ($1, $2, $3)
     ON CONFLICT (file_id, name) DO NOTHING RETURNING id, name`,
    [fileId, name, next.rows[0].next]
  );
  if (inserted.rows[0]) return inserted.rows[0];
  const again = await pool.query<{ id: string; name: string }>(
    'SELECT id, name FROM pages WHERE file_id = $1 AND name = $2 LIMIT 1',
    [fileId, name]
  );
  return again.rows[0];
}

/** GET /api/plugin/me → 令牌所属团队与作用范围 */
pluginRouter.get('/me', (req, res) => {
  const ctx = ctxOf(req);
  res.json({ teamId: ctx.teamId, teamName: ctx.teamName, scope: ctx.scope });
});

const PROJECT_LIST_SQL = `
  SELECT p.id, p.name, p.team_id,
         (SELECT count(*)::int FROM frames fr
          JOIN design_files df ON df.id = fr.file_id
          WHERE df.project_id = p.id) AS frame_count
  FROM projects p`;

/** GET /api/plugin/teams → 令牌可访问的团队（id / name / 项目数） */
pluginRouter.get('/teams', async (req, res) => {
  try {
    const ctx = ctxOf(req);
    const { rows } = await pool.query<{ id: string; name: string; project_count: number }>(
      `SELECT t.id, t.name,
              (SELECT count(*)::int FROM projects p WHERE p.team_id = t.id) AS project_count
       FROM teams t
       ${ctx.scope === 'team' ? 'WHERE t.id = $1' : ''}
       ORDER BY t.created_at DESC LIMIT 200`,
      ctx.scope === 'team' ? [ctx.teamId] : []
    );
    // 「全部团队」令牌额外带上未归属团队的历史项目
    if (ctx.scope === 'all') {
      const un = await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM projects WHERE team_id IS NULL'
      );
      if (un.rows[0].n > 0) {
        rows.push({ id: UNASSIGNED_TEAM, name: '未归属团队', project_count: un.rows[0].n });
      }
    }
    res.json(rows);
  } catch (err) {
    const errId = newErrorId();
    console.error(`[plugin-api] teams ${errId}:`, err);
    res.status(502).json({ error: userFacingFailure(errId) });
  }
});

/** GET /api/plugin/teams/:teamId/projects → 指定团队的项目（id / name / 画板数） */
pluginRouter.get('/teams/:teamId/projects', async (req, res) => {
  try {
    const ctx = ctxOf(req);
    const access = await teamAccess(req.params.teamId, ctx);
    if (!access.ok) {
      if (access.status === 403) return forbidden(res, '团队');
      return res.status(404).json({ error: '团队不存在' });
    }
    const { rows } = await pool.query(
      `${PROJECT_LIST_SQL}
       WHERE ${access.teamId === null ? 'p.team_id IS NULL' : 'p.team_id = $1'}
       ORDER BY p.created_at DESC LIMIT 200`,
      access.teamId === null ? [] : [access.teamId]
    );
    res.json(rows);
  } catch (err) {
    const errId = newErrorId();
    console.error(`[plugin-api] team projects ${errId}:`, err);
    res.status(502).json({ error: userFacingFailure(errId) });
  }
});

/** GET /api/plugin/projects → 兼容旧版：令牌可访问的全部项目 */
pluginRouter.get('/projects', async (req, res) => {
  try {
    const ctx = ctxOf(req);
    const { rows } = await pool.query(
      `${PROJECT_LIST_SQL}
       ${ctx.scope === 'team' ? 'WHERE p.team_id = $1' : ''}
       ORDER BY p.created_at DESC LIMIT 200`,
      ctx.scope === 'team' ? [ctx.teamId] : []
    );
    res.json(rows);
  } catch (err) {
    const errId = newErrorId();
    console.error(`[plugin-api] projects ${errId}:`, err);
    res.status(502).json({ error: userFacingFailure(errId) });
  }
});

/** GET /api/plugin/projects/:id/groups → 编组列表（含每组画板数）+ 未分组数量 */
pluginRouter.get('/projects/:id/groups', async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: '非法的项目 ID' });
  try {
    const ctx = ctxOf(req);
    const access = await projectAccess(req.params.id, ctx);
    if (!access.ok) {
      if (access.status === 403) return forbidden(res, '项目');
      return res.status(404).json({ error: '项目不存在' });
    }
    const project = access.project;
    const file = await pool.query<{ id: string }>(
      'SELECT id FROM design_files WHERE project_id = $1 AND figma_key = $2 LIMIT 1',
      [project.id, pluginFileKey(project.id)]
    );
    if (!file.rows[0]) {
      return res.json({ fileId: null, groups: [], ungrouped: 0 });
    }
    const fileId = file.rows[0].id;
    const groups = (
      await pool.query(
        `SELECT pg.id, pg.name, pg.sort_order,
                (SELECT count(*)::int FROM frames fr WHERE fr.page_id = pg.id) AS frame_count
         FROM pages pg WHERE pg.file_id = $1
         ORDER BY pg.sort_order, pg.created_at`,
        [fileId]
      )
    ).rows;
    const ungrouped = await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM frames WHERE file_id = $1 AND page_id IS NULL',
      [fileId]
    );
    res.json({ fileId, groups, ungrouped: ungrouped.rows[0].n });
  } catch (err) {
    const errId = newErrorId();
    console.error(`[plugin-api] groups ${errId}:`, err);
    res.status(502).json({ error: userFacingFailure(errId) });
  }
});

/** POST /api/plugin/projects/:id/groups → 新建编组（同名复用） */
pluginRouter.post('/projects/:id/groups', async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: '非法的项目 ID' });
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  if (!name) return res.status(400).json({ error: '请输入编组名称' });
  if (name.length > 50) return res.status(400).json({ error: '编组名称过长（最多 50 字）' });
  try {
    const ctx = ctxOf(req);
    const access = await projectAccess(req.params.id, ctx);
    if (!access.ok) {
      if (access.status === 403) return forbidden(res, '项目');
      return res.status(404).json({ error: '项目不存在' });
    }
    const project = access.project;
    const fileId = await ensurePluginFile(project.id);
    const group = await ensureGroup(fileId, name);
    res.status(201).json(group);
  } catch (err) {
    const errId = newErrorId();
    console.error(`[plugin-api] create group ${errId}:`, err);
    res.status(502).json({ error: userFacingFailure(errId) });
  }
});

/**
 * POST /api/plugin/import
 * body: {
 *   platform: 'ios' | 'android' | 'web',
 *   scale: 1 | 2 | 3,
 *   projectId, groupId? | newGroupName?,
 *   boards: [导出的画板节点...],
 *   images?: [{ nodeId, dataUrl }]
 * }
 * 同一个 Figma 节点 id 在项目的插件导入设计稿里重复出现时原位更新，不新增重复画板。
 */
pluginRouter.post('/import', async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const platform = typeof body.platform === 'string' ? body.platform : '';
  if (!PLATFORMS.has(platform)) {
    return res.status(400).json({ error: 'platform 必须是 ios / android / web' });
  }
  const scale = Number(body.scale);
  if (!SCALES.has(scale)) {
    return res.status(400).json({ error: 'scale 必须是 1 / 2 / 3' });
  }
  const projectId = typeof body.projectId === 'string' ? body.projectId.trim() : '';
  if (!UUID_RE.test(projectId)) return res.status(400).json({ error: '非法的项目 ID' });

  // 先校验令牌对项目的访问权：越权必须在任何数据校验之前返回 403
  try {
    const access = await projectAccess(projectId, ctxOf(req));
    if (!access.ok) {
      if (access.status === 403) return forbidden(res, '项目');
      return res.status(404).json({ error: '项目不存在' });
    }
  } catch (err) {
    const errId = newErrorId();
    console.error(`[plugin-api] import access ${errId}:`, err);
    return res.status(502).json({ error: userFacingFailure(errId) });
  }

  const boards = Array.isArray(body.boards) ? body.boards : [];
  if (!boards.length) return res.status(400).json({ error: '缺少画板数据（boards 不能为空）' });
  if (boards.length > MAX_BOARDS_PER_REQUEST) {
    return res.status(400).json({
      error: `单次最多 ${MAX_BOARDS_PER_REQUEST} 个画板：位图较大，请让插件逐个画板上传`,
    });
  }

  const rawImages = Array.isArray(body.images) ? body.images : [];

  let frames;
  let skipped = 0;
  try {
    const parsed = parsePluginExport({
      schemaVersion: 1,
      generator: 'shejixiezuo-figma-plugin',
      pluginVersion: body.pluginVersion,
      exportedAt: body.exportedAt,
      file: body.file,
      artboards: boards,
    });
    frames = parsed.frames;
    skipped = parsed.skipped;
  } catch (err) {
    if (err instanceof PluginImportError) return res.status(400).json({ error: err.message });
    const errId = newErrorId();
    console.error(`[plugin-api] parse failed ${errId}:`, err);
    return res.status(502).json({ error: userFacingFailure(errId) });
  }

  let fileId: string;
  let groupId: string | null = null;
  let groupName: string | null = null;
  try {
    fileId = await ensurePluginFile(projectId, platform, scale);

    const rawGroupId = typeof body.groupId === 'string' ? body.groupId.trim() : '';
    const rawGroupName = typeof body.newGroupName === 'string' ? body.newGroupName.trim() : '';
    if (rawGroupId) {
      if (!UUID_RE.test(rawGroupId)) return res.status(400).json({ error: '非法的编组 ID' });
      const pg = await pool.query<{ id: string; name: string }>(
        'SELECT id, name FROM pages WHERE id = $1 AND file_id = $2',
        [rawGroupId, fileId]
      );
      if (!pg.rows[0]) return res.status(404).json({ error: '编组不存在或不属于该项目的插件导入设计稿' });
      groupId = pg.rows[0].id;
      groupName = pg.rows[0].name;
    } else if (rawGroupName) {
      const name = rawGroupName.slice(0, 50);
      const group = await ensureGroup(fileId, name);
      groupId = group.id;
      groupName = group.name;
    }
  } catch (err) {
    const errId = newErrorId();
    console.error(`[plugin-api] prepare import ${errId}:`, err);
    return res.status(502).json({ error: userFacingFailure(errId) });
  }

  const warnings: string[] = [];
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const nextSort = await client.query<{ next: number }>(
      'SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM frames WHERE file_id = $1',
      [fileId]
    );
    const pageSorts = new Map<string, number>();
    const groupKey = groupId ?? '__none';
    /** 依次取目标编组内下一个排序号（未分组与具名编组分别计数） */
    const takePageSort = async () => {
      let next = pageSorts.get(groupKey);
      if (next === undefined) {
        const { rows } = await client.query<{ next: number }>(
          `SELECT COALESCE(MAX(page_sort), -1) + 1 AS next FROM frames
           WHERE file_id = $1 AND (($2::uuid IS NULL AND page_id IS NULL) OR page_id = $2::uuid)`,
          [fileId, groupId]
        );
        next = rows[0].next;
      }
      pageSorts.set(groupKey, next + 1);
      return next;
    };

    // 画布归位：项目第一个画板落 (0,0)，后续新画板排在项目已有内容右侧（+100px 间距、顶对齐）。
    // 不再直接采用 Figma 画布原始坐标——画板离 Figma 原点远时，项目画布打开是一片空白（用户 12-06 反馈）。
    // 重复上传的画板走 UPDATE 分支，canvas_x/canvas_y 保留不动（不覆盖手动拖好的位置）。
    const CANVAS_GAP = 100;
    const bbox = await client.query<{ min_x: number | null; min_y: number | null; max_x: number | null }>(
      `SELECT MIN(COALESCE(fr.canvas_x, fr.x)) AS min_x,
              MIN(COALESCE(fr.canvas_y, fr.y)) AS min_y,
              MAX(COALESCE(fr.canvas_x, fr.x) + fr.width) AS max_x
       FROM frames fr
       JOIN design_files df ON df.id = fr.file_id
       WHERE df.project_id = $1`,
      [projectId]
    );
    const hasPlacedContent = bbox.rows[0].max_x !== null;
    let cursorX = hasPlacedContent ? (bbox.rows[0].max_x as number) + CANVAS_GAP : 0;
    const cursorY = hasPlacedContent ? bbox.rows[0].min_y ?? 0 : 0;

    const nodeRows: unknown[][] = [];
    let nodeCount = 0;
    let frameCount = 0;

    for (const frame of frames) {
      const existing = await client.query<{ id: string; file_id: string }>(
        `SELECT fr.id, fr.file_id FROM frames fr
         JOIN design_files df ON df.id = fr.file_id
         WHERE df.project_id = $1 AND df.figma_key = $2 AND fr.node_id = $3 LIMIT 1`,
        [projectId, pluginFileKey(projectId), frame.nodeId]
      );

      let frameId: string;
      let frameFileId = fileId;
      if (existing.rows[0]) {
        frameFileId = existing.rows[0].file_id;
        const pageSort = await takePageSort();
        // 重复上传：x/y 同步 Figma 最新坐标（原始位置留档），但 canvas_x/canvas_y 保留不动，
        // 用户在平台画布上手动拖好的位置不被覆盖（用户 12-06 要求）
        await client.query(
          `UPDATE frames SET name = $2, page_name = $3, page_id = $4, page_sort = $5,
                  x = $6, y = $7, width = $8, height = $9, platform = $10, scale = $11
           WHERE id = $1`,
          [
            existing.rows[0].id,
            frame.name,
            groupName,
            groupId,
            pageSort,
            frame.x,
            frame.y,
            frame.width,
            frame.height,
            platform,
            scale,
          ]
        );
        await client.query('DELETE FROM nodes WHERE frame_id = $1', [existing.rows[0].id]);
        frameId = existing.rows[0].id;
      } else {
        const sortOrder = nextSort.rows[0].next + frameCount;
        const pageSort = await takePageSort();
        // 新画板画布坐标 = 布局游标（首个 (0,0)，后续依次右排）；x/y 保留 Figma 原始坐标留档
        const inserted = await client.query<{ id: string }>(
          `INSERT INTO frames (file_id, node_id, name, page_name, page_id, page_sort, x, y, canvas_x, canvas_y, width, height, sort_order, platform, scale)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id`,
          [
            fileId,
            frame.nodeId,
            frame.name,
            groupName,
            groupId,
            pageSort,
            frame.x,
            frame.y,
            cursorX,
            cursorY,
            frame.width,
            frame.height,
            sortOrder,
            platform,
            scale,
          ]
        );
        frameId = inserted.rows[0].id;
        cursorX += frame.width + CANVAS_GAP;
      }
      frameCount++;

      for (const layer of frame.layers) {
        nodeRows.push([
          frameFileId,
          frameId,
          layer.nodeId,
          layer.parentId,
          layer.name,
          layer.type,
          layer.x,
          layer.y,
          layer.width,
          layer.height,
          true,
          JSON.stringify(layer.props ?? {}),
          null,
        ]);
        nodeCount++;
      }
    }

    if (nodeRows.length > 0) {
      await batchInsert(
        client,
        `INSERT INTO nodes (file_id, frame_id, node_id, parent_id, name, type, x, y, width, height, visible, props, render_url)`,
        nodeRows
      );
    }

    await client.query('COMMIT');

    // 画板内容可能已更新：整板裁剪（crop）与由旧切图重采样而来的放大缓存（upscaled）
    // 一并失效，下次导出按新图重新生成——upscaled 是旧真切图内容的衍生缓存，
    // 不清理的话按非上传倍率下载会永久命中旧内容（用户 12-06 反馈重传后切图仍旧图）。
    await pool.query(`DELETE FROM assets WHERE file_id = $1 AND source IN ('crop', 'upscaled')`, [fileId]);

    // 位图：逐张解码落 storage，超 5MB 只跳过图片、不影响画板与节点
    const storage = await getStorage();
    for (const raw of rawImages) {
      if (!raw || typeof raw !== 'object') continue;
      const item = raw as Record<string, unknown>;
      const nodeId = typeof item.nodeId === 'string' ? item.nodeId : '';
      const dataUrl = typeof item.dataUrl === 'string' ? item.dataUrl : '';
      if (!nodeId || !dataUrl) continue;
      const frame = frames.find((f) => f.nodeId === nodeId);
      if (!frame) {
        warnings.push(`位图对应的画板 ${nodeId} 不在本次上传中，已忽略`);
        continue;
      }
      const b64 = dataUrl.replace(/^data:image\/(?:png|jpeg);base64,/i, '');
      const buf = Buffer.from(b64, 'base64');
      if (!buf.length) {
        warnings.push(`「${frame.name}」的位图为空，已跳过`);
        continue;
      }
      if (buf.length > MAX_IMAGE_BYTES) {
        const mb = (buf.length / 1024 / 1024).toFixed(1);
        warnings.push(`「${frame.name}」的位图 ${mb}MB 超过 5MB，已跳过（可降低倍率或关闭位图导出）`);
        continue;
      }
      const frameRow = await pool.query<{ id: string; file_id: string }>(
        `SELECT fr.id, fr.file_id FROM frames fr
         JOIN design_files df ON df.id = fr.file_id
         WHERE df.project_id = $1 AND df.figma_key = $2 AND fr.node_id = $3 LIMIT 1`,
        [projectId, pluginFileKey(projectId), nodeId]
      );
      if (!frameRow.rows[0]) continue;
      const targetFileId = frameRow.rows[0].file_id;
      // 无损 WebP：与 importFile.ts 缩略图链路同一编码层（像素逐字节一致，吸管安全；
      // sharp 不可用时回退 PNG）。此前这里硬编码 PNG，是「插件导入缩略图未省空间」的根因。
      const encoded = await encodeThumbnail(buf);
      // key 加内容指纹（与切图 778 行同款）：重传后内容变了 URL 必变，绕开 Vercel Blob
      // 同路径覆盖 + 一个月长缓存的「显示旧设计稿」问题；内容没变 URL 不变，不浪费缓存。
      const contentHash = createHash('md5').update(buf).digest('hex').slice(0, 8);
      const key = `files/${targetFileId}/frames/${nodeId}@${scale}x-${contentHash}.${encoded.ext}`;
      const url = await storage.put(key, encoded.data, encoded.contentType);
      await pool.query('UPDATE frames SET thumb_url = $2 WHERE id = $1', [frameRow.rows[0].id, url]);
      await pool.query(
        `DELETE FROM assets WHERE file_id = $1 AND node_id = $2 AND format IN ('PNG', 'WEBP') AND scale = $3`,
        [targetFileId, nodeId, scale]
      );
      await pool.query(
        `INSERT INTO assets (file_id, frame_id, node_id, name, format, scale, width, height, url)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          targetFileId,
          frameRow.rows[0].id,
          nodeId,
          frame.name,
          encoded.ext.toUpperCase(),
          scale,
          frame.width,
          frame.height,
          url,
        ]
      );
    }

    res.status(201).json({
      projectId,
      fileId,
      groupId,
      groupName,
      frameCount,
      nodeCount,
      skipped,
      warnings,
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    const errId = newErrorId();
    console.error(`[plugin-api] import failed ${errId}:`, err);
    res.status(502).json({ error: userFacingFailure(errId) });
  } finally {
    client.release();
  }
});

/**
 * POST /api/plugin/slices
 * 插件按 Figma Export 预设逐图层 exportAsync 得到的真实切图（透明底、真矢量、尺寸按设计标记）。
 * 与 /import 分开上传，避免位图把画板导入请求撑爆；切图失败只记 warning，不影响画板入库。
 * body: { projectId, slices: [{ nodeId, name?, format, scale, dataUrl }] }
 */
const SLICE_FORMATS = new Set(['PNG', 'SVG', 'JPG', 'PDF']);
const SLICE_MIME: Record<string, string> = {
  PNG: 'image/png', SVG: 'image/svg+xml', JPG: 'image/jpeg', PDF: 'application/pdf',
};
const MAX_SLICES_PER_REQUEST = 120;

pluginRouter.post('/slices', async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const projectId = typeof body.projectId === 'string' ? body.projectId.trim() : '';
  if (!UUID_RE.test(projectId)) return res.status(400).json({ error: '非法的项目 ID' });

  try {
    const access = await projectAccess(projectId, ctxOf(req));
    if (!access.ok) {
      if (access.status === 403) return forbidden(res, '项目');
      return res.status(404).json({ error: '项目不存在' });
    }
  } catch (err) {
    const errId = newErrorId();
    console.error(`[plugin-api] slices access ${errId}:`, err);
    return res.status(502).json({ error: userFacingFailure(errId) });
  }

  const slices = Array.isArray(body.slices) ? body.slices : [];
  if (!slices.length) return res.status(400).json({ error: '缺少切图数据（slices 不能为空）' });
  if (slices.length > MAX_SLICES_PER_REQUEST) {
    return res.status(400).json({ error: `单次最多 ${MAX_SLICES_PER_REQUEST} 张切图，请分批上传` });
  }

  try {
    const fileRow = await pool.query<{ id: string }>(
      'SELECT id FROM design_files WHERE project_id = $1 AND figma_key = $2 LIMIT 1',
      [projectId, pluginFileKey(projectId)]
    );
    if (!fileRow.rows[0]) {
      return res.status(404).json({ error: '该项目还没有插件导入的设计稿，请先导入画板' });
    }
    const fileId = fileRow.rows[0].id;
    const storage = await getStorage();
    let saved = 0;
    const warnings: string[] = [];

    for (const raw of slices) {
      if (!raw || typeof raw !== 'object') continue;
      const item = raw as Record<string, unknown>;
      const nodeId = typeof item.nodeId === 'string' ? item.nodeId.trim() : '';
      const format = typeof item.format === 'string' ? item.format.trim().toUpperCase() : '';
      const scale = Number(item.scale);
      const dataUrl = typeof item.dataUrl === 'string' ? item.dataUrl : '';
      const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : nodeId;
      if (!nodeId || !SLICE_FORMATS.has(format) || !(scale >= 0.5 && scale <= 4) || !dataUrl) {
        warnings.push(`切图参数不合法（nodeId=${nodeId || '-'} format=${format || '-'} scale=${scale}），已跳过`);
        continue;
      }
      const buf = Buffer.from(dataUrl.replace(/^data:[^;]+;base64,/, ''), 'base64');
      if (!buf.length) {
        warnings.push(`「${name}」的切图为空，已跳过`);
        continue;
      }
      if (buf.length > MAX_IMAGE_BYTES) {
        warnings.push(`「${name}」的切图 ${(buf.length / 1024 / 1024).toFixed(1)}MB 超过 5MB，已跳过`);
        continue;
      }
      const nodeRow = await pool.query<{ frame_id: string | null }>(
        'SELECT frame_id FROM nodes WHERE file_id = $1 AND node_id = $2 LIMIT 1',
        [fileId, nodeId]
      );
      if (!nodeRow.rows[0]) {
        warnings.push(`切图对应的图层 ${nodeId} 不在已导入节点中，已忽略`);
        continue;
      }
      // Figma 节点 id 含 ":" / ";"，Windows 下会被当成 NTFS 流分隔符，必须净化
      const safeId = nodeId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 90);
      const ext = format.toLowerCase();
      // 存储路径带内容指纹：重传且内容有变化时产生新 URL，浏览器/Vercel CDN 的旧缓存
      // 自动作废（Vercel Blob 同路径覆盖不换 URL、默认缓存一个月，旧图会一直命中缓存，
      // 用户重传后下载到的还是旧切图）；内容没变则 hash 相同、URL 不变，缓存仍然友好。
      const contentHash = createHash('md5').update(buf).digest('hex').slice(0, 8);
      const key = `files/${fileId}/slices/${safeId}/${scale}x-${contentHash}.${ext}`;
      const url = await storage.put(key, buf, SLICE_MIME[format]);
      // 同一图层同格式同倍率重复导入时原位替换，不留旧图
      await pool.query(
        `DELETE FROM assets WHERE file_id = $1 AND node_id = $2 AND format = $3 AND scale = $4 AND source = 'figma'`,
        [fileId, nodeId, format, scale]
      );
      await pool.query(
        `INSERT INTO assets (file_id, frame_id, node_id, name, format, scale, url, source)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'figma')`,
        [fileId, nodeRow.rows[0].frame_id, nodeId, name, format, scale, url]
      );
      saved++;
    }
    res.status(201).json({ saved, warnings });
  } catch (err) {
    const errId = newErrorId();
    console.error(`[plugin-api] slices failed ${errId}:`, err);
    res.status(502).json({ error: userFacingFailure(errId) });
  }
});

/**
 * 整板主图修复：用已上传的真实切图补回 Figma 整板导出时丢失的图层（如实心图标）。
 * 幂等；已有 @repaired 主图默认跳过，传 force=true 强制重跑。
 * 空白闸门在 util/thumbRepair 内：目标切图全空则整份中止，不写任何数据。
 */
pluginRouter.post('/repair-thumbs', async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const projectId = typeof body.projectId === 'string' ? body.projectId.trim() : '';
  if (!UUID_RE.test(projectId)) return res.status(400).json({ error: '非法的项目 ID' });
  const force = body.force === true;
  const frameIdsRaw = Array.isArray(body.frameIds) ? body.frameIds : null;
  const frameIds = frameIdsRaw
    ? frameIdsRaw.filter((v): v is string => typeof v === 'string' && UUID_RE.test(v))
    : undefined;

  try {
    const access = await projectAccess(projectId, ctxOf(req));
    if (!access.ok) {
      if (access.status === 403) return forbidden(res, '项目');
      return res.status(404).json({ error: '项目不存在' });
    }
  } catch (err) {
    const errId = newErrorId();
    console.error(`[plugin-api] repair-thumbs access ${errId}:`, err);
    return res.status(502).json({ error: userFacingFailure(errId) });
  }

  try {
    const fileRow = await pool.query<{ id: string }>(
      'SELECT id FROM design_files WHERE project_id = $1 AND figma_key = $2 LIMIT 1',
      [projectId, pluginFileKey(projectId)]
    );
    if (!fileRow.rows[0]) {
      return res.status(404).json({ error: '该项目还没有插件导入的设计稿，请先导入画板' });
    }
    const storage = await getStorage();
    const summary = await repairFileThumbs(fileRow.rows[0].id, storage, { force, frameIds });
    res.json(summary);
  } catch (err) {
    const errId = newErrorId();
    console.error(`[plugin-api] repair-thumbs failed ${errId}:`, err);
    return res.status(502).json({ error: userFacingFailure(errId) });
  }
});

/** 兜底：未匹配的 /api/plugin 路径统一返回 JSON，避免落进 SPA 的 index.html */
pluginRouter.use((_req, res) => res.status(404).json({ error: 'not found' }));
