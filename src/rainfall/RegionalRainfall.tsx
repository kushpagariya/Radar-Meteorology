import type { RegionalAnalysisResponse, RegionSpec } from './rainfallTypes';

type Props = {
  regionA: RegionSpec;
  setRegionA: (r: RegionSpec) => void;
  regionB: RegionSpec;
  setRegionB: (r: RegionSpec) => void;
  compareEnabled: boolean;
  setCompareEnabled: (b: boolean) => void;
  data: RegionalAnalysisResponse | null;
  loading: boolean;
  error: string;
};

function RegionEditor({
  title,
  region,
  onChange,
}: {
  title: string;
  region: RegionSpec;
  onChange: (r: RegionSpec) => void;
}) {
  return (
    <div className="rain-panel-card">
      <header>
        <h3>{title}</h3>
        <select
          aria-label={`${title} selection type`}
          value={region.kind}
          onChange={(e) => {
            if (e.target.value === 'sector') {
              onChange({ kind: 'sector', az_min: 110, az_max: 160, range_min_km: 30, range_max_km: 100 });
            } else {
              onChange({ kind: 'bbox', lat_min: 17.5, lat_max: 18.2, lon_min: 73.4, lon_max: 74.1 });
            }
          }}
        >
          <option value="sector">Circular range sector</option>
          <option value="bbox">Geographic bounding box</option>
        </select>
      </header>
      {region.kind === 'sector' ? (
        <div className="rain-region-inputs">
          <label>
            Azimuth min (°)
            <input
              type="number"
              min={0}
              max={360}
              value={region.az_min}
              onChange={(e) => onChange({ ...region, az_min: Number(e.target.value) || 0 })}
            />
          </label>
          <label>
            Azimuth max (°)
            <input
              type="number"
              min={0}
              max={360}
              value={region.az_max}
              onChange={(e) => onChange({ ...region, az_max: Number(e.target.value) || 360 })}
            />
          </label>
          <label>
            Range min (km)
            <input
              type="number"
              min={0}
              max={190}
              value={region.range_min_km}
              onChange={(e) => onChange({ ...region, range_min_km: Number(e.target.value) || 0 })}
            />
          </label>
          <label>
            Range max (km)
            <input
              type="number"
              min={1}
              max={200}
              value={region.range_max_km}
              onChange={(e) => onChange({ ...region, range_max_km: Number(e.target.value) || 100 })}
            />
          </label>
        </div>
      ) : (
        <div className="rain-region-inputs">
          <label>
            Lat min (°N)
            <input
              type="number"
              step={0.05}
              value={region.lat_min}
              onChange={(e) => onChange({ ...region, lat_min: Number(e.target.value) })}
            />
          </label>
          <label>
            Lat max (°N)
            <input
              type="number"
              step={0.05}
              value={region.lat_max}
              onChange={(e) => onChange({ ...region, lat_max: Number(e.target.value) })}
            />
          </label>
          <label>
            Lon min (°E)
            <input
              type="number"
              step={0.05}
              value={region.lon_min}
              onChange={(e) => onChange({ ...region, lon_min: Number(e.target.value) })}
            />
          </label>
          <label>
            Lon max (°E)
            <input
              type="number"
              step={0.05}
              value={region.lon_max}
              onChange={(e) => onChange({ ...region, lon_max: Number(e.target.value) })}
            />
          </label>
        </div>
      )}
    </div>
  );
}

export default function RegionalRainfall({
  regionA,
  setRegionA,
  regionB,
  setRegionB,
  compareEnabled,
  setCompareEnabled,
  data,
  loading,
  error,
}: Props) {
  const tsA = data?.region_a.timeseries ?? [];
  const tsB = data?.region_b?.timeseries ?? [];
  const vals = [...tsA.map((p) => p.mean_mm_hr ?? 0), ...tsB.map((p) => p.mean_mm_hr ?? 0)];
  const maxY = Math.max(2, Math.ceil((vals.length ? Math.max(...vals) : 5) * 1.15));

  const w = 780,
    h = 185,
    pl = 48,
    pr = 20,
    pt = 16,
    pb = 28;
  const pw = w - pl - pr,
    ph = h - pt - pb;
  const X = (i: number, n: number) => pl + (n <= 1 ? pw / 2 : (i / (n - 1)) * pw);
  const Y = (v: number) => pt + ph - (Math.max(0, Math.min(maxY, v)) / maxY) * ph;

  const line = (pts: typeof tsA) => {
    let d = '';
    let brk = true;
    pts.forEach((p, i) => {
      if (p.mean_mm_hr == null) {
        brk = true;
        return;
      }
      d += `${brk ? 'M' : 'L'}${X(i, pts.length).toFixed(1)},${Y(p.mean_mm_hr).toFixed(1)} `;
      brk = false;
    });
    return d;
  };

  return (
    <div className="rain-section-stack">
      <div className="view-controls">
        <label className="check-label rain-inline-check">
          <input
            type="checkbox"
            checked={compareEnabled}
            onChange={(e) => setCompareEnabled(e.target.checked)}
          />
          Compare Region A vs Region B
        </label>
        {loading && <span className="rain-loading-tag">Analyzing regional gates &amp; beam heights…</span>}
      </div>

      {error && <div className="rain-warning-banner">{error}</div>}

      <div className={compareEnabled ? 'rain-two-col' : undefined}>
        <RegionEditor title="Region A" region={regionA} onChange={setRegionA} />
        {compareEnabled && <RegionEditor title="Region B" region={regionB} onChange={setRegionB} />}
      </div>

      {data && (
        <>
          <p className="rain-shared-note">Estimated rainfall at radar beam height; not surface rainfall.</p>
          <div className={data.region_b ? 'rain-two-col' : undefined}>
            {[
              { title: 'Region A summary', item: data.region_a },
              ...(data.region_b ? [{ title: 'Region B summary', item: data.region_b }] : []),
            ].map(({ title, item }) => (
              <div key={title} className="rain-panel-card">
                <header>
                  <h3>{title}</h3>
                  <span>
                    Beam: {item.region.beam_height_min_km ?? '—'}–{item.region.beam_height_max_km ?? '—'} km
                  </span>
                </header>
                <dl className="rain-kv-list">
                  <div>
                    <dt>Mean / Median rate</dt>
                    <dd>
                      {item.snapshot.statistics.mean_mm_hr ?? '—'} /{' '}
                      {item.snapshot.statistics.median_mm_hr ?? '—'} mm/h
                    </dd>
                  </div>
                  <div>
                    <dt>Max rain rate</dt>
                    <dd>{item.snapshot.statistics.max_mm_hr ?? '—'} mm/h</dd>
                  </div>
                  <div>
                    <dt>Accumulated mean / max</dt>
                    <dd>
                      {item.accumulation.mean_mm ?? '—'} / {item.accumulation.max_mm ?? '—'} mm
                    </dd>
                  </div>
                  <div>
                    <dt>Valid gate coverage</dt>
                    <dd>
                      {item.snapshot.valid_gate_count.toLocaleString()} /{' '}
                      {item.region.gate_count.toLocaleString()} ({item.snapshot.valid_gate_pct ?? '—'}%)
                    </dd>
                  </div>
                </dl>
              </div>
            ))}
          </div>

          <div className="rain-panel-card">
            <header>
              <h3>Regional mean rainfall rate vs time ({data.timezone})</h3>
              <span className="rain-legend-group">
                <span className="rain-legend-item">
                  <i className="rain-dot" style={{ background: '#1d5d64' }} /> Region A
                </span>
                {data.region_b && (
                  <span className="rain-legend-item">
                    <i className="rain-dot" style={{ background: '#d97706' }} /> Region B
                  </span>
                )}
                <span>· {data.volume_count} volumes</span>
              </span>
            </header>
            <svg viewBox={`0 0 ${w} ${h}`} className="mini-chart rain-wide-svg">
              {[0, 0.5, 1].map((t) => (
                <g key={t}>
                  <line x1={pl} y1={Y(maxY * t)} x2={w - pr} y2={Y(maxY * t)} className="grid" />
                  <text x={pl - 6} y={Y(maxY * t) + 3} textAnchor="end" fontSize="9.5">
                    {(maxY * t).toFixed(1)}
                  </text>
                </g>
              ))}
              <path d={line(tsA)} fill="none" stroke="#1d5d64" strokeWidth={2} />
              {data.region_b && <path d={line(tsB)} fill="none" stroke="#d97706" strokeWidth={2} />}
            </svg>
          </div>
        </>
      )}
    </div>
  );
}
