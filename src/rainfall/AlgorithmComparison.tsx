import { useEffect, useState } from 'react';
import Plot from '../Plot';
import { DIVERGING, PALETTE, steppedGradient, type Scan } from '../data';
import type { CompareResponse, RainAlgo, RainfallConfig } from './rainfallTypes';

type Props = {
  date: string;
  volumeIndex: number;
  sweep: number;
  tz: 'UTC' | 'IST';
  configA: RainfallConfig;
  rangeKm: number;
  rings: boolean;
  displayMin: number;
  displayMax: number;
};

type ComparePresetB = 'kdp' | 'zr' | 'hybrid' | 'zr_att';

export default function AlgorithmComparison({
  date,
  volumeIndex,
  sweep,
  tz,
  configA,
  rangeKm,
  rings,
  displayMin,
  displayMax,
}: Props) {
  const [presetB, setPresetB] = useState<ComparePresetB>(configA.algorithm === 'kdp' ? 'zr' : 'kdp');
  const [mode, setMode] = useState<'side' | 'diff'>('side');
  const [data, setData] = useState<CompareResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!date) return;
    const ctrl = new AbortController();
    setLoading(true);
    setError('');

    const cfgB: RainfallConfig =
      presetB === 'zr_att'
        ? {
            ...configA,
            algorithm: 'zr',
            attenuation: { ...configA.attenuation, enabled: !configA.attenuation.enabled },
          }
        : { ...configA, algorithm: presetB as RainAlgo };

    fetch('/api/analysis/rainfall/compare', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ctrl.signal,
      body: JSON.stringify({
        date,
        volume_index: volumeIndex,
        sweep,
        tz,
        config_a: configA,
        config_b: cfgB,
      }),
    })
      .then(async (r) => {
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || 'Comparison failed');
        return r.json();
      })
      .then((res: CompareResponse) => setData(res))
      .catch((e) => {
        if (e.name !== 'AbortError') setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => setLoading(false));
    return () => ctrl.abort();
  }, [date, volumeIndex, sweep, tz, configA, presetB]);

  const toScan = (values: (number | null)[][], id: string, label: string, units = 'mm/h'): Scan => ({
    id,
    name: data?.name ?? '',
    timestamp: data?.timestamp ?? '',
    synthetic: false,
    latitude: data?.latitude ?? 17.92,
    longitude: data?.longitude ?? 73.6,
    elevation: data?.elevation ?? 0.5,
    azimuths: data?.azimuths ?? [],
    ranges: data?.ranges ?? [],
    values,
    field: id,
    units,
    source: label,
    sweep: data?.sweep ?? 0,
  });

  return (
    <div>
      <div className="view-controls">
        <div className="segmented" role="group" aria-label="Comparison display mode">
          <button type="button" aria-pressed={mode === 'side'} onClick={() => setMode('side')}>
            Side by side
          </button>
          <button type="button" aria-pressed={mode === 'diff'} onClick={() => setMode('diff')}>
            Difference (A − B)
          </button>
        </div>
        <label>
          Compare against B:
          <select value={presetB} onChange={(e) => setPresetB(e.target.value as ComparePresetB)}>
            <option value="kdp">R(KDP) Polarimetric</option>
            <option value="zr">Z–R Reflectivity</option>
            <option value="hybrid">Hybrid Z–ZDR–KDP (Experimental)</option>
            <option value="zr_att">Z–R (Toggle PIA Attenuation Correction)</option>
          </select>
        </label>
        {loading && <span className="rain-loading-tag">Computing co-registered comparison…</span>}
      </div>

      {error && <div className="rain-warning-banner">{error}</div>}

      {data && mode === 'side' && (
        <div className="compare-grid">
          <div>
            <span className="compare-label">A: {data.estimate_a.algorithm.label}</span>
            <Plot
              scan={toScan(data.estimate_a.values, 'cmp-a', 'Estimate A')}
              units="mm/h"
              palette={PALETTE}
              range={rangeKm}
              min={displayMin}
              max={displayMax}
              rings={rings}
            />
          </div>
          <div>
            <span className="compare-label">B: {data.estimate_b.algorithm.label}</span>
            <Plot
              scan={toScan(data.estimate_b.values, 'cmp-b', 'Estimate B')}
              units="mm/h"
              palette={PALETTE}
              range={rangeKm}
              min={displayMin}
              max={displayMax}
              rings={rings}
            />
          </div>
        </div>
      )}

      {data && mode === 'diff' && (
        <div>
          <Plot
            scan={toScan(data.difference.values, 'cmp-diff', 'Difference A - B', 'mm/h')}
            units="mm/h"
            palette={DIVERGING}
            range={rangeKm}
            min={-25}
            max={25}
            rings={rings}
            label="Difference A − B (mm/h)"
          />
          <div className="colorbar-row">
            <span>Difference A − B (mm/h)</span>
            <div className="colorbar-group">
              <div className="colorbar" style={{ background: steppedGradient(DIVERGING, -25, 25) }} />
              <div className="colorbar-ticks">
                {[-25, -12.5, 0, 12.5, 25].map((v) => (
                  <span key={v}>{v}</span>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {data && (
        <div className="rain-cmp-stats">
          <div>
            <span>Identical volume &amp; sweep</span>
            <strong>
              {data.timestamp} · {data.elevation.toFixed(1)}°
            </strong>
          </div>
          <div>
            <span>Common valid gates</span>
            <strong>{data.difference.statistics.common_valid_gates.toLocaleString()}</strong>
          </div>
          <div>
            <span>Mean bias (A − B)</span>
            <strong>
              {data.difference.statistics.mean_diff_mm_hr == null
                ? '—'
                : `${data.difference.statistics.mean_diff_mm_hr >= 0 ? '+' : ''}${data.difference.statistics.mean_diff_mm_hr} mm/h`}
            </strong>
          </div>
          <div>
            <span>RMSE / MAE</span>
            <strong>
              {data.difference.statistics.rmse_mm_hr ?? '—'} / {data.difference.statistics.mae_mm_hr ?? '—'}{' '}
              mm/h
            </strong>
          </div>
        </div>
      )}
    </div>
  );
}
