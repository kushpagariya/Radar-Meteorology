import { useEffect, useState } from 'react';
import type { DistributionResponse, PhaseProfileResponse, RainfallConfig, RegionSpec } from './rainfallTypes';

type Props = {
  date: string;
  volumeIndex: number;
  sweep: number;
  tz: 'UTC' | 'IST';
  config: RainfallConfig;
  regionA: RegionSpec;
};

export default function RainfallDistribution({ date, volumeIndex, sweep, tz, config, regionA }: Props) {
  const [subsetMode, setSubsetMode] = useState<'qc' | 'all_valid' | 'range' | 'region'>('qc');
  const [rangeLo, setRangeLo] = useState(5);
  const [rangeHi, setRangeHi] = useState(100);
  const [dist, setDist] = useState<DistributionResponse | null>(null);
  const [phaseAz, setPhaseAz] = useState<string>('');
  const [phase, setPhase] = useState<PhaseProfileResponse | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!date) return;
    const ctrl = new AbortController();
    setLoading(true);
    fetch('/api/analysis/rainfall/distribution', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ctrl.signal,
      body: JSON.stringify({
        date,
        volume_index: volumeIndex,
        sweep,
        tz,
        config,
        subset_mode: subsetMode,
        range_min_km: rangeLo,
        range_max_km: rangeHi,
        region: subsetMode === 'region' ? regionA : undefined,
      }),
    })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error('Failed distribution'))))
      .then((res: DistributionResponse) => setDist(res))
      .catch(() => undefined)
      .finally(() => setLoading(false));
    return () => ctrl.abort();
  }, [date, volumeIndex, sweep, tz, config, subsetMode, rangeLo, rangeHi, regionA]);

  useEffect(() => {
    if (!date) return;
    const ctrl = new AbortController();
    const azNum = phaseAz.trim() === '' ? null : Number(phaseAz);
    fetch('/api/analysis/rainfall/phase-profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ctrl.signal,
      body: JSON.stringify({
        date,
        volume_index: volumeIndex,
        sweep,
        tz,
        config,
        azimuth_deg: azNum !== null && Number.isFinite(azNum) ? azNum : null,
      }),
    })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error('Failed phase profile'))))
      .then((res: PhaseProfileResponse) => setPhase(res))
      .catch(() => undefined);
    return () => ctrl.abort();
  }, [date, volumeIndex, sweep, tz, config, phaseAz]);

  const maxPct = Math.max(10, ...(dist?.histogram.map((b) => b.pct_valid) ?? [10]));

  return (
    <div className="rain-section-stack">
      <div className="view-controls">
        <label>
          Gate subset:
          <select value={subsetMode} onChange={(e) => setSubsetMode(e.target.value as typeof subsetMode)}>
            <option value="qc">Quality-controlled gates</option>
            <option value="all_valid">All valid echo gates (unfiltered)</option>
            <option value="range">Selected range interval</option>
            <option value="region">Region A geometry</option>
          </select>
        </label>
        {subsetMode === 'range' && (
          <>
            <label>
              Min km
              <input
                type="number"
                value={rangeLo}
                min={0}
                max={180}
                onChange={(e) => setRangeLo(Number(e.target.value) || 0)}
              />
            </label>
            <label>
              Max km
              <input
                type="number"
                value={rangeHi}
                min={rangeLo + 1}
                max={200}
                onChange={(e) => setRangeHi(Math.max(rangeLo + 1, Number(e.target.value) || 100))}
              />
            </label>
          </>
        )}
        {loading && <span className="rain-loading-tag">Updating histogram…</span>}
      </div>

      {dist && (
        <div className="rain-two-col">
          <div className="rain-panel-card">
            <header>
              <h3>Rainfall rate histogram (% of valid gates)</h3>
              <span>
                Valid: {dist.counts.valid_gates.toLocaleString()} (
                {dist.counts.raining_valid_gates.toLocaleString()} raining +{' '}
                {dist.counts.zero_rain_valid_gates.toLocaleString()} zero) · Missing:{' '}
                {dist.counts.missing_gates.toLocaleString()}
              </span>
            </header>
            <svg viewBox="0 0 540 190" className="mini-chart" role="img" aria-label="Rainfall rate histogram">
              {dist.histogram.map((bin, i) => {
                const bw = 460 / dist.histogram.length;
                const x = 44 + i * bw;
                const bh = (bin.pct_valid / maxPct) * 125;
                const y = 148 - bh;
                return (
                  <g key={bin.label}>
                    <rect
                      x={x + 3}
                      y={y}
                      width={Math.max(4, bw - 6)}
                      height={bh}
                      rx={2}
                      fill="#1d5d64"
                      opacity={0.88}
                    />
                    <text x={x + bw / 2} y={Math.max(12, y - 4)} textAnchor="middle" fontSize="9">
                      {bin.pct_valid > 0 ? `${bin.pct_valid.toFixed(1)}%` : ''}
                    </text>
                    <text x={x + bw / 2} y={165} textAnchor="middle" fontSize="8.5">
                      {bin.label}
                    </text>
                  </g>
                );
              })}
              <line x1={40} y1={148} x2={516} y2={148} className="grid" />
              <text x={275} y={183} textAnchor="middle" fontSize="9.5">
                Rainfall intensity bin (mm/h)
              </text>
            </svg>
            <div className="rain-stat-pills">
              <span>Mean: {dist.statistics.mean_mm_hr ?? '—'} mm/h</span>
              <span>Median: {dist.statistics.median_mm_hr ?? '—'} mm/h</span>
              <span>P90: {dist.statistics.p90_mm_hr ?? '—'} mm/h</span>
              <span>P95: {dist.statistics.p95_mm_hr ?? '—'} mm/h</span>
              <span>Max: {dist.statistics.max_mm_hr ?? '—'} mm/h</span>
            </div>
          </div>

          <div className="rain-panel-card">
            <header>
              <h3>Intensity category coverage</h3>
              <span>{dist.algorithm.label}</span>
            </header>
            <table className="methods-table rain-compact-table">
              <thead>
                <tr>
                  <th>Category</th>
                  <th>Threshold (mm/h)</th>
                  <th>Gates</th>
                  <th>Valid %</th>
                  <th>Area (km²)</th>
                </tr>
              </thead>
              <tbody>
                {dist.intensity_distribution.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <span className="rain-swatch" style={{ background: c.color }} />
                      {c.label}
                    </td>
                    <td>{c.max_mm_hr == null ? `≥ ${c.min_mm_hr}` : `${c.min_mm_hr} – ${c.max_mm_hr}`}</td>
                    <td>{c.gate_count.toLocaleString()}</td>
                    <td>{c.pct_valid == null ? '—' : `${c.pct_valid}%`}</td>
                    <td>{c.area_km2 == null ? '—' : c.area_km2.toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {phase && (
        <div className="rain-panel-card">
          <header>
            <h3>
              Along-range phase QC &amp; experimental attenuation path ({phase.azimuth_deg.toFixed(1)}°)
            </h3>
            <div className="rain-inline-field">
              <label>
                Inspect azimuth (°)
                <input
                  type="number"
                  placeholder={`Auto (${phase.azimuth_deg.toFixed(1)}°)`}
                  min={0}
                  max={360}
                  step={1}
                  value={phaseAz}
                  onChange={(e) => setPhaseAz(e.target.value)}
                />
              </label>
            </div>
          </header>
          <p className="field-note">
            Baseline ΦDP(0): {phase.diagnostics.system_phidp_baseline_deg ?? '—'}° (
            {phase.diagnostics.baseline_source}) · Phase jumps flagged:{' '}
            {phase.diagnostics.phase_jump_gates.toLocaleString()} · Max ΔΦDP:{' '}
            {phase.diagnostics.max_delta_phidp_deg ?? '—'}° · Max experimental Ah:{' '}
            {phase.diagnostics.max_pia_ah_db ?? '—'} dB (unvalidated)
          </p>
          <PhaseProfileChart phase={phase} />
        </div>
      )}
    </div>
  );
}

function PhaseProfileChart({ phase }: { phase: PhaseProfileResponse }) {
  const ranges = phase.ranges_km;
  const maxR = Math.max(10, ranges[ranges.length - 1] ?? 170);
  const w = 780,
    h = 180,
    pl = 46,
    pr = 48,
    pt = 16,
    pb = 30;
  const pw = w - pl - pr,
    ph = h - pt - pb;
  const X = (r: number) => pl + (r / maxR) * pw;
  const Ydbz = (v: number) => pt + ph - ((Math.max(-10, Math.min(70, v)) + 10) / 80) * ph;
  const Yphi = (v: number) => pt + ph - (Math.max(0, Math.min(180, v)) / 180) * ph;

  const buildPath = (arr: (number | null)[] | null, yFn: (v: number) => number) => {
    if (!arr) return '';
    let d = '';
    arr.forEach((v, i) => {
      if (v === null) return;
      const cmd = i === 0 || arr[i - 1] === null ? 'M' : 'L';
      d += `${cmd}${X(ranges[i]).toFixed(1)},${yFn(v).toFixed(1)} `;
    });
    return d;
  };

  return (
    <svg
      viewBox={`0 0 ${w} ${h}`}
      className="mini-chart rain-wide-svg"
      role="img"
      aria-label="Along-ray DBZ and PHIDP profile"
    >
      {[0, 20, 40, 60].map((v) => (
        <g key={v}>
          <line x1={pl} y1={Ydbz(v)} x2={w - pr} y2={Ydbz(v)} className="grid" />
          <text x={pl - 6} y={Ydbz(v) + 3} textAnchor="end" fontSize="9">
            {v} dBZ
          </text>
        </g>
      ))}
      {[0, 60, 120, 180].map((v) => (
        <text key={v} x={w - pr + 6} y={Yphi(v) + 3} textAnchor="start" fontSize="9" fill="#b45309">
          {v}° Φ
        </text>
      ))}
      <path d={buildPath(phase.dbz, Ydbz)} fill="none" stroke="#1d5d64" strokeWidth={1.6} />
      {phase.diagnostics.attenuation_correction_applied && (
        <path
          d={buildPath(phase.dbz_corr, Ydbz)}
          fill="none"
          stroke="#16a34a"
          strokeWidth={1.6}
          strokeDasharray="4 3"
        />
      )}
      <path
        d={buildPath(phase.phidp_smooth ?? phase.phidp_raw, Yphi)}
        fill="none"
        stroke="#d97706"
        strokeWidth={1.5}
      />
      {[0, 0.25, 0.5, 0.75, 1].map((t) => (
        <text key={t} x={X(maxR * t)} y={h - 8} textAnchor="middle" fontSize="9">
          {Math.round(maxR * t)} km
        </text>
      ))}
      <text x={pl + 6} y={pt + 10} fontSize="9" fill="#1d5d64">
        — Raw DBZ
      </text>
      {phase.diagnostics.attenuation_correction_applied && (
        <text x={pl + 85} y={pt + 10} fontSize="9" fill="#16a34a">
          -- Corrected DBZ
        </text>
      )}
      <text x={pl + 190} y={pt + 10} fontSize="9" fill="#d97706">
        — Smoothed ΦDP
      </text>
    </svg>
  );
}
