import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { api, type SharedFrame, type SharedProject } from '../api';
import { ArrowLeft, ChevronDown, ChevronRight, CollapseAll, Maximize, Minus, Plus } from '../components/icons';

/**
 * 公开只读分享页（/share/:token）。
 * 这一页故意不套登录守卫、不调用 /api/auth/me、不读取本地身份：
 * 拿到链接的人（含未登录、无 cookie 的浏览器）都能直接查看项目画板。
 *
 * 交互对齐正常项目画布页（用户要求）：左侧编组列表 + 可平移/缩放的画布 +
 * 双击进入只读详情。与正常页的差异 = 全部只读：
 * - 无属性面板（尺寸/颜色/字号/取色）、无切图下载、无评论
 * - 无删除/重命名/编组/拖动画板位置
 * 数据仍只走公开白名单接口（项目名 + 画板展示字段），不请求任何编辑面。
 */

/** 画板间距（与项目画布上传归位间距一致） */
const BOARD_GAP = 100;
/** 缩放范围（与项目画布页一致：2%–400%） */
const MIN_ZOOM = 0.02;
const MAX_ZOOM = 4;

interface Pos { x: number; y: number }

/** 视口状态：pan/zoom 必须合并为单一 state——滚轮缩放要在一个纯 updater 里同时算出两者；拆开会导致 updater 嵌套 updater（StrictMode 下双重调用使 pan 漂移） */
interface Viewport { pan: Pos; zoom: number }

export default function SharePage() {
  const { token = '' } = useParams();
  const [data, setData] = useState<SharedProject | null>(null);
  const [error, setError] = useState('');
  const [failed, setFailed] = useState<Set<string>>(new Set());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [openGroups, setOpenGroups] = useState<Set<string>>(new Set());
  const [detail, setDetail] = useState<SharedFrame | null>(null);

  // 画布视口状态：pan 为屏幕像素偏移，zoom 为缩放倍率（transform: translate+scale）
  const viewportRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<Viewport>({ pan: { x: 0, y: 0 }, zoom: 1 });
  const panDrag = useRef<{ sx: number; sy: number; ox: number; oy: number } | null>(null);

  // 详情视图独立的视口状态
  const detailViewportRef = useRef<HTMLDivElement>(null);
  const [detailView, setDetailView] = useState<Viewport>({ pan: { x: 0, y: 0 }, zoom: 1 });
  const detailDrag = useRef<{ sx: number; sy: number; ox: number; oy: number } | null>(null);

  // 表头「收起」= 一键收起全部展开编组（用户 12-06 澄清：不是收起整个侧栏列表）

  useEffect(() => {
    let alive = true;
    if (!token) {
      setError('分享链接不完整');
      return;
    }
    api
      .getSharedProject(token)
      .then((d) => { if (alive) setData(d); })
      .catch((e) => {
        if (alive) setError(e instanceof Error ? e.message : '分享链接无法打开');
      });
    return () => { alive = false; };
  }, [token]);

  const frames = data?.frames ?? [];

  // 编组结构（与项目画布页同口径：page_name 为空 = 未分组，key 统一 __none:global）
  const groups = useMemo(() => {
    const NONE = '__none:global';
    const map = new Map<string, { name: string; items: SharedFrame[] }>();
    for (const f of frames) {
      const key = f.page_name ?? NONE;
      const g = map.get(key) ?? { name: f.page_name ?? '未分组', items: [] };
      g.items.push(f);
      map.set(key, g);
    }
    return [...map.entries()]
      .sort(([a], [b]) => (a === NONE ? 1 : b === NONE ? -1 : 0))
      .map(([key, g]) => ({ key, ...g }));
    // 未分组固定排到最后（与画布页/详情页口径一致：编组在上，未分组兜底在下；用户 12-06 要求）
  }, [frames]);

  // 首轮全部展开（与项目画布页行为一致）
  useEffect(() => {
    if (groups.length === 0) return;
    setOpenGroups(new Set(groups.map((g) => g.key)));
  }, [groups.length]); // eslint-disable-line react-hooks/exhaustive-deps

  // 画板布局：全部有 canvas 坐标 → 按坐标摆；否则网格兜底（与上传兜底同款观感）
  const positions = useMemo(() => {
    const map = new Map<string, Pos>();
    if (frames.length === 0) return map;
    const allLocated = frames.every((f) => f.canvas_x != null && f.canvas_y != null);
    if (allLocated) {
      for (const f of frames) map.set(f.id, { x: f.canvas_x!, y: f.canvas_y! });
      return map;
    }
    let cx = 0;
    let cy = 0;
    for (const f of frames) {
      map.set(f.id, { x: cx, y: cy });
      cx += f.width + BOARD_GAP;
      if (cx > 6000) {
        cx = 0;
        cy += BOARD_GAP + f.height;
      }
    }
    return map;
  }, [frames]);

  // 内容包围盒（fit 用）
  const bounds = useMemo(() => {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const f of frames) {
      const p = positions.get(f.id);
      if (!p) continue;
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x + f.width);
      maxY = Math.max(maxY, p.y + f.height);
    }
    if (!Number.isFinite(minX)) return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
    return { minX, minY, maxX, maxY };
  }, [frames, positions]);

  /** 打开/尺寸变化时自适应贴合内容（与项目画布页 fit 同口径：内容起算 + 边距） */
  const fit = useCallback(() => {
    const vp = viewportRef.current;
    if (!vp || frames.length === 0) return;
    const w = bounds.maxX - bounds.minX;
    const h = bounds.maxY - bounds.minY;
    const z = Math.min((vp.clientWidth - 80) / w, (vp.clientHeight - 80) / h, 1);
    const zz = Math.max(z, MIN_ZOOM);
    setView({
      zoom: zz,
      pan: {
        x: (vp.clientWidth - w * zz) / 2 - bounds.minX * zz,
        y: (vp.clientHeight - h * zz) / 2 - bounds.minY * zz,
      },
    });
  }, [bounds, frames.length]);

  /** 工具条按钮缩放：以视口中心为中心（与项目画布页 zoomCenter 同口径），单一纯 updater 同时算出 pan+zoom */
  const zoomCenter = useCallback((z: number) => {
    const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));
    const vp = viewportRef.current;
    if (!vp) {
      setView((v) => ({ ...v, zoom: next }));
      return;
    }
    const cx = vp.clientWidth / 2;
    const cy = vp.clientHeight / 2;
    setView((v) => ({
      zoom: next,
      pan: {
        x: cx - (cx - v.pan.x) * (next / v.zoom),
        y: cy - (cy - v.pan.y) * (next / v.zoom),
      },
    }));
  }, []);

  useLayoutEffect(() => {
    if (data) fit();
  }, [data, fit]);

  // 窗口尺寸变化重新贴合
  useEffect(() => {
    const onResize = () => fit();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [fit]);

  // 滚轮缩放（以鼠标位置为中心）——单一纯 updater 同时算出新 zoom 与新 pan
  const onWheel = (e: React.WheelEvent) => {
    e.preventDefault();
    const rect = viewportRef.current?.getBoundingClientRect();
    if (!rect) return;
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    setView(({ pan: p, zoom: z }) => {
      const nz = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
      return {
        zoom: nz,
        pan: {
          x: mx - ((mx - p.x) * nz) / z,
          y: my - ((my - p.y) * nz) / z,
        },
      };
    });
  };

  // 画布拖拽平移
  const onDragStart = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    panDrag.current = { sx: e.clientX, sy: e.clientY, ox: view.pan.x, oy: view.pan.y };
  };
  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      const d = panDrag.current;
      if (!d) return;
      setView((v) => ({ ...v, pan: { x: d.ox + e.clientX - d.sx, y: d.oy + e.clientY - d.sy } }));
    };
    const onUp = () => { panDrag.current = null; };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, []);

  // 详情视图拖拽平移（独立监听）
  useEffect(() => {
    if (!detail) return;
    const onMove = (e: MouseEvent) => {
      const d = detailDrag.current;
      if (!d) return;
      setDetailView((v) => ({ ...v, pan: { x: d.ox + e.clientX - d.sx, y: d.oy + e.clientY - d.sy } }));
    };
    const onUp = () => { detailDrag.current = null; };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [detail]);

  // 侧栏选中项滚动定位（与画布页/详情页 reveal 同款：rAF + 容器内查找）
  const sidebarRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!selectedId) return;
    requestAnimationFrame(() => {
      const list = sidebarRef.current;
      const el = list?.querySelector<HTMLElement>(`[data-frame-id="${selectedId}"]`);
      if (!list || !el) return;
      const box = el.getBoundingClientRect();
      const boxAll = list.getBoundingClientRect();
      if (box.top < boxAll.top || box.bottom > boxAll.bottom) {
        list.scrollTop += box.top - boxAll.top - 8;
      }
    });
  }, [selectedId]);

  // Escape 关闭详情
  useEffect(() => {
    if (!detail) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setDetail(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [detail]);

  // 缩放快捷键：与项目画布页完全同款（+ / = / 小键盘加号 放大 ×1.25；- / 小键盘减号 缩小 ÷1.25）
  useEffect(() => {
    if (detail) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === '+' || e.key === '=' || e.code === 'Equal' || e.code === 'NumpadAdd') {
        e.preventDefault();
        zoomCenter(view.zoom * 1.25);
      } else if (e.key === '-' || e.code === 'Minus' || e.code === 'NumpadSubtract') {
        e.preventDefault();
        zoomCenter(view.zoom / 1.25);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [detail, view.zoom, zoomCenter]);

  // 详情打开时自适应整板
  const fitDetail = useCallback(() => {
    const vp = detailViewportRef.current;
    if (!vp || !detail) return;
    const z = Math.min((vp.clientWidth - 80) / detail.width, (vp.clientHeight - 80) / detail.height, 1);
    const zz = Math.max(z, MIN_ZOOM);
    setDetailView({
      zoom: zz,
      pan: {
        x: (vp.clientWidth - detail.width * zz) / 2,
        y: (vp.clientHeight - detail.height * zz) / 2,
      },
    });
  }, [detail]);

  useLayoutEffect(() => {
    if (detail) fitDetail();
  }, [detail, fitDetail]);

  // 详情滚轮缩放（以鼠标位置为中心）——单一纯 updater，与画布同款
  const onDetailWheel = (e: React.WheelEvent) => {
    e.preventDefault();
    const rect = detailViewportRef.current?.getBoundingClientRect();
    if (!rect) return;
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    setDetailView(({ pan: p, zoom: z }) => {
      const nz = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
      return {
        zoom: nz,
        pan: {
          x: mx - ((mx - p.x) * nz) / z,
          y: my - ((my - p.y) * nz) / z,
        },
      };
    });
  };

  const markFailed = (id: string) => setFailed((prev) => new Set(prev).add(id));
  const imgOk = (f: SharedFrame) => !!f.thumb_url && !failed.has(f.id);

  const openDetail = (f: SharedFrame) => {
    setDetail(f);
    setSelectedId(f.id);
  };

  const toggleGroup = (key: string) => {
    setOpenGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const renderBoard = (f: SharedFrame) => {
    const p = positions.get(f.id);
    const selected = selectedId === f.id;
    return (
      <div
        key={f.id}
        data-frame-id={f.id}
        className={`share-board${selected ? ' is-selected' : ''}`}
        style={{ left: p?.x ?? 0, top: p?.y ?? 0, width: f.width, height: f.height }}
        title={`${f.name}（双击查看详情）`}
        onClick={() => setSelectedId(f.id)}
        onDoubleClick={() => openDetail(f)}
      >
        {imgOk(f) ? (
          <img src={f.thumb_url!} alt={f.name} loading="lazy" draggable={false} onError={() => markFailed(f.id)} />
        ) : (
          <span className="share-board-fallback">{f.name}</span>
        )}
        <span className="share-board-label">{f.name}</span>
      </div>
    );
  };

  return (
    <div className="share-page">
      <header className="topbar share-topbar">
        <span className="crumb">{data ? data.project.name : '加载中…'}</span>
        <span className="spacer" />
        {data && <span className="crumb">{frames.length} 个画板 · 只读</span>}
      </header>

      {error && (
        <main className="share-stage">
          <div className="share-state">
            <h2>链接已失效</h2>
            <p>{error}</p>
            <p className="dim">请向项目成员索取新的分享链接。</p>
          </div>
        </main>
      )}
      {!error && !data && <main className="share-stage"><div className="share-state">加载中…</div></main>}
      {data && frames.length === 0 && (
        <main className="share-stage">
          <div className="share-state">
            <h2>暂无画板</h2>
            <p className="dim">该项目还没有可查看的设计稿。</p>
          </div>
        </main>
      )}

      {data && frames.length > 0 && (
        <div className="share-body">
          <aside className="share-sidebar">
            <div className="share-sidebar-head">
              <span className="share-sidebar-head-label">画板 · {frames.length}</span>
              <button
                type="button"
                className="share-sidebar-toggle"
                onClick={() => setOpenGroups(new Set())}
                title="收起全部编组"
                aria-label="收起全部编组"
              >
                <CollapseAll />
              </button>
            </div>
            <div className="share-sidebar-list" ref={sidebarRef}>
              {groups.map((g) => {
                const open = openGroups.has(g.key);
                return (
                  <div key={g.key} className="share-group">
                    <button type="button" className="share-group-row" onClick={() => toggleGroup(g.key)}>
                      <span className="share-caret">{open ? <ChevronDown /> : <ChevronRight />}</span>
                      <span className="share-group-name">{g.name}</span>
                      <span className="dim">{g.items.length}</span>
                    </button>
                    {open && g.items.map((f) => (
                      <button
                        key={f.id}
                        type="button"
                        data-frame-id={f.id}
                        className={`share-frame-row${selectedId === f.id ? ' is-current' : ''}`}
                        title={f.name}
                        onClick={() => setSelectedId(f.id)}
                        onDoubleClick={() => openDetail(f)}
                      >
                        <span className="share-frame-name">{f.name}</span>
                      </button>
                    ))}
                  </div>
                );
              })}
            </div>
            <div className="share-sidebar-tip">双击画板查看详情 · 拖动平移 · 滚轮缩放</div>
          </aside>

          <div
            className="share-viewport"
            ref={viewportRef}
            onWheel={onWheel}
            onMouseDown={onDragStart}
            onClick={(e) => { if (e.target === e.currentTarget) setSelectedId(null); }}
          >
            <div
              className="share-canvas-inner"
              style={{ transform: `translate(${view.pan.x}px, ${view.pan.y}px) scale(${view.zoom})` }}
            >
              {frames.map(renderBoard)}
            </div>
            {/* 底部缩放工具条：与项目画布页 zoombar 同款（复用全局 .zoombar 样式） */}
            <div className="zoombar" onMouseDown={(e) => e.stopPropagation()}>
              <button type="button" onClick={() => zoomCenter(view.zoom / 1.25)} title="缩小" aria-label="缩小">
                <Minus />
              </button>
              <span className="zoom-value">{Math.round(view.zoom * 100)}%</span>
              <button type="button" onClick={() => zoomCenter(view.zoom * 1.25)} title="放大" aria-label="放大">
                <Plus />
              </button>
              <button type="button" onClick={fit} title="适应画布">
                <Maximize />
                <span>适应</span>
              </button>
              <button type="button" onClick={() => zoomCenter(1)} title="缩放回到 100%">100%</button>
            </div>
          </div>
        </div>
      )}

      {detail && (
        <div className="share-detail" role="dialog" aria-modal="true">
          <div className="share-detail-head">
            <button type="button" className="share-detail-back" onClick={() => setDetail(null)} title="返回画布（Esc）">
              <ArrowLeft />
              返回
            </button>
            <strong>{detail.name}</strong>
            <span className="dim">{Math.round(detail.width)} × {Math.round(detail.height)}</span>
            <span className="share-readonly-badge">只读</span>
            <span className="spacer" />
            {/* 关闭详情只走「返回」按钮（lucide ArrowLeft 图标）与 Esc 键；右上角 ✕ 按钮按用户要求移除（12-06） */}
          </div>
          <div
            className="share-detail-viewport"
            ref={detailViewportRef}
            onWheel={onDetailWheel}
            onMouseDown={(e) => {
              if (e.button !== 0) return;
              detailDrag.current = { sx: e.clientX, sy: e.clientY, ox: detailView.pan.x, oy: detailView.pan.y };
            }}
          >
            <div
              className="share-detail-artboard"
              style={{
                width: detail.width,
                height: detail.height,
                transform: `translate(${detailView.pan.x}px, ${detailView.pan.y}px) scale(${detailView.zoom})`,
              }}
            >
              {imgOk(detail) ? (
                <img src={detail.thumb_url!} alt={detail.name} draggable={false} onError={() => markFailed(detail.id)} />
              ) : (
                <div className="share-lightbox-fallback">
                  <p>{detail.name}</p>
                  <p className="dim">{Math.round(detail.width)} × {Math.round(detail.height)} · 缩略图暂不可用</p>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
