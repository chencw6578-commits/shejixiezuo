import { useEffect, useState } from 'react';
import { api } from '../api';

interface Props {
  fileId: string;
  frameId: string;
  onClose: () => void;
}

interface SliceItem {
  nodeId: string;
  name: string;
  width: number;
  height: number;
  presets: { format: string; suffix: string; scale: number }[];
  thumb: { url: string; format: string; scale: number; source: string } | null;
}

/** 蓝湖式倍率勾选：标准点 @1x / 视网膜 @2x / 高清视网膜 @3x，默认勾选 2x+3x（三端主流交集，2026-12-06 调研） */
const SCALE_ROWS = [
  { value: '1', label: '标准点 @1x' },
  { value: '2', label: '视网膜 @2x' },
  { value: '3', label: '高清视网膜 @3x' },
];

/**
 * 「查看所有切图」滑出面板（参考蓝湖）：
 * 全选 + 已选计数 + 缩略图列表（真实切图，无真切图的显示占位）+ 底部下载配置。
 * 下载走 export-zip（nodeIds + scales 多倍率），服务端打包成 zip。
 */
export default function SlicesPanel({ fileId, frameId, onClose }: Props) {
  const [slices, setSlices] = useState<SliceItem[] | null>(null);
  const [loadError, setLoadError] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [format, setFormat] = useState('PNG');
  // 倍率默认全部不勾选（2026-12-06 用户要求）：批量下载前需手动勾选
  const [checkedScales, setCheckedScales] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    api
      .frameSlices(frameId)
      .then((r) => {
        if (!alive) return;
        setSlices(r.slices);
        setSelected(new Set(r.slices.map((s) => s.nodeId)));
      })
      .catch((e) => {
        if (!alive) return;
        setLoadError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      alive = false;
    };
  }, [frameId]);

  const toggle = (nodeId: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(nodeId)) next.delete(nodeId);
      else next.add(nodeId);
      return next;
    });
  const allSelected = !!slices && slices.length > 0 && selected.size === slices.length;
  const toggleAll = () =>
    setSelected((prev) => (allSelected ? new Set() : new Set((slices ?? []).map((s) => s.nodeId))));
  const toggleScale = (v: string) =>
    setCheckedScales((prev) => (prev.includes(v) ? prev.filter((x) => x !== v) : [...prev, v]));

  const isSvg = format === 'SVG' || format === 'PDF';
  const download = async () => {
    if (!selected.size || (!isSvg && !checkedScales.length)) return;
    setBusy(true);
    setError('');
    try {
      await api.exportZip({
        fileId,
        frameId,
        mode: 'all',
        format,
        nodeIds: [...selected],
        ...(isSvg ? {} : { scales: checkedScales.map(Number) }),
      });
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="slices-backdrop" onClick={onClose} />
      <aside className="slices-panel" aria-label="查看所有切图">
        <header className="slices-head">
          <h3>切图</h3>
          <button className="slices-close" onClick={onClose} title="关闭">
            ×
          </button>
        </header>
        {loadError ? (
          <p className="err small slices-msg">{loadError}</p>
        ) : !slices ? (
          <p className="dim small slices-msg">加载中…</p>
        ) : slices.length === 0 ? (
          <p className="dim small slices-msg">
            该画板还没有标记切图的图层。请在 Figma 中为需要导出的图层添加导出设置（Export）后用插件重新导入。
          </p>
        ) : (
          <>
            <div className="slices-select-all">
              <label className="scale-row">
                <input type="checkbox" checked={allSelected} onChange={toggleAll} />
                <span>全选</span>
              </label>
              <span className="dim">已选 {selected.size} 个切图</span>
            </div>
            <div className="slices-list">
              {slices.map((s) => (
                <label key={s.nodeId} className="slice-item">
                  <input
                    type="checkbox"
                    checked={selected.has(s.nodeId)}
                    onChange={() => toggle(s.nodeId)}
                  />
                  {s.thumb ? (
                    <img className="slice-thumb" src={s.thumb.url} alt={s.name} loading="lazy" />
                  ) : (
                    <span className="slice-thumb slice-thumb-empty" title="还没有真实切图，下载时服务端渲染">
                      未生成
                    </span>
                  )}
                  <span className="slice-meta">
                    <span className="slice-name" title={s.name}>{s.name}</span>
                    <span className="dim">
                      {Math.round(s.width)}px × {Math.round(s.height)}px
                    </span>
                  </span>
                </label>
              ))}
            </div>
            <footer className="slices-foot">
              <div className="slices-config">
                <span className="dim">下载切图样式</span>
                <select value={format} onChange={(e) => setFormat(e.target.value)}>
                  <option>PNG</option>
                  <option>SVG</option>
                  <option>JPG</option>
                  <option>PDF</option>
                </select>
              </div>
              <div className={`scale-list${isSvg ? ' disabled' : ''}`}>
                {SCALE_ROWS.map((r) => (
                  <label key={r.value} className="scale-row">
                    <input
                      type="checkbox"
                      checked={checkedScales.includes(r.value)}
                      disabled={isSvg}
                      onChange={() => toggleScale(r.value)}
                    />
                    <span>{r.label}</span>
                  </label>
                ))}
              </div>
              {error && <p className="err small slices-msg">{error}</p>}
              <button
                className="primary-btn export-download"
                disabled={busy || selected.size === 0 || (!isSvg && checkedScales.length === 0)}
                onClick={() => void download()}
                title={selected.size === 0 ? '先勾选要下载的切图' : undefined}
              >
                {busy ? '打包中…' : `下载 ${selected.size} 个切图`}
              </button>
            </footer>
          </>
        )}
      </aside>
    </>
  );
}
