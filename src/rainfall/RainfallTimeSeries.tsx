import { useState } from 'react';
import { clockIn } from '../dashboard/timeZone';
import type { TimeSeriesMetric, TimeSeriesResponse } from './rainfallTypes';

type Props = {
  data: TimeSeriesResponse | null;
  loading: boolean;
  error: string;
  volumeIndex: number;
  onSelectVolume: (index: number) => void;
};

export default function RainfallTimeSeries({ data, loading, error, volumeIndex, onSelectVolume }: Props) {
  const [metric, setMetric] = useState<TimeSeriesMetric>('mean');
  const [showMethods, setShowMethods] = useState({ zr: true, kdp: true, hybrid: false });

  if (error) return <div className="rain-warning-banner">{error}</div>;

  const series = data?.series ?? [];
  const getVal = (m: 'zr' | 'kdp' | 'hybrid', pt: (typeof series)[number]) => {
    const sub = pt[m];
    return sub ? sub[metric] : null;
  };

  const allVals: number[] = [];
  series.forEach((pt) => {
    if (showMethods.zr) {
      const v = getVal('zr', pt);
      if (v != null) allVals.push(v);
    }
    if (showMethods.kdp) {
      const v = getVal('kdp', pt);
      if (v != null) allVals.push(v);
    }
    if (showMethods.hybrid) {
      const v = getVal('hybrid', pt);
      if (v != null) allVals.push(v);
    }
  });
  const maxY = Math.max(5, Math.ceil((allVals.length ? Math.max(...allVals) : 10) * 1.12));

  const w = 800,
    h = 240,
    pl = 50,
    pr = 24,
    pt = 18,
    pb = 36;
  const pw = w - pl - pr,
    ph = h - pt - pb;
  const X = (i: number) => pl + (series.length <= 1 ? pw / 2 : (i / (series.length - 1)) * pw);
  const Y = (v: number) => pt + ph - (Math.max(0, Math.min(maxY, v)) / maxY) * ph;

  const pathFor = (m: 'zr' | 'kdp' | 'hybrid') => {
    let d = '';
    let prevMissing = true;
    series.forEach((s, i) => {
      const v = getVal(m, s);
      if (v == null) {
        prevMissing = true;
        return;
      }
      d += `${prevMissing ? 'M' : 'L'}${X(i).toFixed(1)},${Y(v).toFixed(1)} `;
      prevMissing = false;
    });
    return d;
  };

  const classes = [
    { id: 'extreme', label: 'Extreme', color: '#bd1e24' },
    { id: 'very_heavy', label: 'Very heavy', color: '#efa348' },
    { id: 'heavy', label: 'Heavy', color: '#63b86d' },
    { id: 'moderate', label: 'Moderate', color: '#3594b7' },
    { id: 'light', label: 'Light', color: '#6ec2da' },
    { id: 'no_rain', label: 'No rain', color: '#d7eced' },
  ];

  return (
    <div className="rain-section-stack">
      <div className="view-controls">
        <div className="segmented" role="group" aria-label="Time-series statistic">
          {(['mean', 'median', 'max'] as const).map((m) => (
            <button key={m} type="button" aria-pressed={metric === m} onClick={() => setMetric(m)}>
              {m[0].toUpperCase() + m.slice(1)} rate
            </button>
          ))}
        </div>
        <label className="check-label rain-inline-check">
          <input
            type="checkbox"
            checked={showMethods.zr}
            onChange={(e) => setShowMethods((s) => ({ ...s, zr: e.target.checked }))}
          />
          <span className="rain-dot" style={{ background: '#1d5d64' }} /> Z–R
        </label>
        <label className="check-label rain-inline-check">
          <input
            type="checkbox"
            checked={showMethods.kdp}
            onChange={(e) => setShowMethods((s) => ({ ...s, kdp: e.target.checked }))}
          />
          <span className="rain-dot" style={{ background: '#b45309' }} /> R(KDP)
        </label>
        <label className="check-label rain-inline-check">
          <input
            type="checkbox"
            checked={showMethods.hybrid}
            onChange={(e) => setShowMethods((s) => ({ ...s, hybrid: e.target.checked }))}
          />
          <span className="rain-dot" style={{ background: '#6d28d9' }} /> Hybrid (Experimental)
        </label>
        {loading && <span className="rain-loading-tag">Computing time series across volumes…</span>}
      </div>

      {data && (
        <div className="rain-panel-card">
          <header>
            <h3>
              Rainfall rate vs time ({data.timezone} · {data.elevation_deg.toFixed(1)}°)
            </h3>
            <span>
              {data.volume_count} volumes · {data.span_hours} h ({data.start} → {data.end}) · Click a point to
              inspect scan
            </span>
          </header>
          <svg
            viewBox={`0 0 ${w} ${h}`}
            className="mini-chart rain-wide-svg"
            role="img"
            aria-label="Rainfall rate time series"
          >
            {[0, 0.25, 0.5, 0.75, 1].map((t) => {
              const v = maxY * t;
              return (
                <g key={t}>
                  <line x1={pl} y1={Y(v)} x2={w - pr} y2={Y(v)} className="grid" />
                  <text x={pl - 6} y={Y(v) + 3} textAnchor="end" fontSize="9.5">
                    {v.toFixed(0)}
                  </text>
                </g>
              );
            })}
            {showMethods.zr && <path d={pathFor('zr')} fill="none" stroke="#1d5d64" strokeWidth={2} />}
            {showMethods.kdp && <path d={pathFor('kdp')} fill="none" stroke="#b45309" strokeWidth={2} />}
            {showMethods.hybrid && (
              <path
                d={pathFor('hybrid')}
                fill="none"
                stroke="#6d28d9"
                strokeWidth={1.8}
                strokeDasharray="4 2"
              />
            )}

            {series.map((s, i) => {
              const isCur = s.volume_index === volumeIndex;
              const vActive = getVal(data.active_algorithm.algorithm, s);
              return (
                <g key={s.volume_index} className="clickable" onClick={() => onSelectVolume(s.volume_index)}>
                  {isCur && <line x1={X(i)} y1={pt} x2={X(i)} y2={pt + ph} className="cursor" />}
                  {vActive !== null && (
                    <circle
                      cx={X(i)}
                      cy={Y(vActive)}
                      r={isCur ? 4.5 : 2.8}
                      className={isCur ? 'dot current' : 'dot'}
                    />
                  )}
                  {(i % Math.max(1, Math.floor(series.length / 8)) === 0 || i === series.length - 1) && (
                    <text x={X(i)} y={h - 10} textAnchor="middle" fontSize="9">
                      {clockIn(data.timezone, s.timestamp).slice(0, 5)}
                    </text>
                  )}
                </g>
              );
            })}
            <text
              x={14}
              y={pt + ph / 2}
              transform={`rotate(-90 14 ${pt + ph / 2})`}
              textAnchor="middle"
              fontSize="9.5"
            >
              mm/h
            </text>
          </svg>
        </div>
      )}

      {data && series.length > 0 && (
        <div className="rain-panel-card">
          <header>
            <h3>Intensity category evolution over time (% of valid gates)</h3>
            <span>{data.active_algorithm.label}</span>
          </header>
          <div className="rain-cat-bars" role="img" aria-label="Category percentages across time">
            {series.map((ptItem) => (
              <button
                key={ptItem.volume_index}
                type="button"
                className={`rain-cat-col ${ptItem.volume_index === volumeIndex ? 'current' : ''}`}
                title={`${ptItem.timestamp} — click to select`}
                onClick={() => onSelectVolume(ptItem.volume_index)}
              >
                {classes.map((cls) => {
                  const pct = ptItem.categories[cls.id] ?? 0;
                  return (
                    <span
                      key={cls.id}
                      style={{ height: `${Math.max(0, pct)}%`, background: cls.color }}
                      title={`${cls.label}: ${pct}%`}
                    />
                  );
                })}
              </button>
            ))}
          </div>
          <div className="rain-cat-legend">
            {classes.map((cls) => (
              <span key={cls.id}>
                <i className="rain-swatch" style={{ background: cls.color }} />
                {cls.label}
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
