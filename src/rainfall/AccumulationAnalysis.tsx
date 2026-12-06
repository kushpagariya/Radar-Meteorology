import Plot from '../Plot';
import { PALETTE, steppedGradient, type Scan } from '../data';
import type { AccumulationResponse } from './rainfallTypes';

type Props = {
  data: AccumulationResponse | null;
  loading: boolean;
  error: string;
  rangeKm: number;
  rings: boolean;
  canvasRef: React.RefObject<HTMLCanvasElement | null>;
};

export default function AccumulationAnalysis({ data, loading, error, rangeKm, rings, canvasRef }: Props) {
  if (error) return <div className="rain-warning-banner">{error}</div>;

  const maxTop = data?.accumulation.max_mm ?? 0;
  const scaleMax = [12, 24, 48, 96, 192, 384].find((s) => s >= maxTop * 0.9) ?? 384;

  const scan: Scan | null = data
    ? {
        id: data.id,
        name: data.name,
        timestamp: data.timestamp,
        synthetic: false,
        latitude: data.latitude,
        longitude: data.longitude,
        elevation: data.elevation,
        azimuths: data.azimuths,
        ranges: data.ranges,
        values: data.values,
        field: 'accumulation',
        units: 'mm',
        source: data.accumulation.method,
        sweep: data.sweep,
      }
    : null;

  return (
    <div className="rain-section-stack">
      <div className="view-controls">
        <p>
          <strong>Trapezoidal numerical integration</strong> across actual scan intervals (
          {data?.accumulation.volume_count ?? 0} volumes, missing scans never treated as zero rain).
        </p>
        {loading && <span className="rain-loading-tag">Integrating rainfall depth…</span>}
      </div>

      {data?.accumulation.coverage_warning && (
        <div className="rain-warning-banner" role="alert">
          {data.accumulation.coverage_warning}
        </div>
      )}

      {scan && data && (
        <>
          <Plot
            scan={scan}
            units="mm"
            palette={PALETTE}
            range={rangeKm}
            min={0}
            max={scaleMax}
            rings={rings}
            label={`Accumulation (${data.accumulation.period_hours} h)`}
            canvasRef={canvasRef}
          />
          <div className="colorbar-row">
            <span>Accumulated rainfall depth (mm)</span>
            <div className="colorbar-group">
              <div className="colorbar" style={{ background: steppedGradient(PALETTE, 0, scaleMax) }} />
              <div className="colorbar-ticks">
                {[0, 0.25, 0.5, 0.75, 1].map((t) => (
                  <span key={t}>{Math.round(scaleMax * t)}</span>
                ))}
              </div>
            </div>
          </div>

          <div className="rain-cmp-stats">
            <div>
              <span>Period ({data.timezone})</span>
              <strong>
                {data.accumulation.period_hours} h ({data.accumulation.valid_intervals}/
                {data.accumulation.total_intervals} intervals)
              </strong>
            </div>
            <div>
              <span>Temporal coverage</span>
              <strong>{(data.accumulation.temporal_coverage_fraction * 100).toFixed(1)}%</strong>
            </div>
            <div>
              <span>Max / P95 accumulation</span>
              <strong>
                {data.accumulation.max_mm ?? '—'} / {data.accumulation.p95_mm ?? '—'} mm
              </strong>
            </div>
            <div>
              <span>Area-weighted mean depth</span>
              <strong>
                {data.accumulation.area_weighted_mean_mm ?? '—'} mm (
                {data.accumulation.accum_ge_0_1mm_area_km2} km² ≥ 0.1 mm)
              </strong>
            </div>
          </div>

          {data.accumulation.excluded_gaps.length > 0 && (
            <div className="rain-panel-card">
              <header>
                <h3>Excluded scan gaps (&gt; {data.accumulation.max_gap_minutes} min)</h3>
                <span>
                  {data.accumulation.excluded_gaps.length} gap(s) excluded from trapezoidal integration
                </span>
              </header>
              <table className="methods-table rain-compact-table">
                <thead>
                  <tr>
                    <th>Gap start ({data.timezone})</th>
                    <th>Gap end ({data.timezone})</th>
                    <th>Duration (min)</th>
                  </tr>
                </thead>
                <tbody>
                  {data.accumulation.excluded_gaps.map((g, i) => (
                    <tr key={i}>
                      <td>{g.start}</td>
                      <td>{g.end}</td>
                      <td>{g.minutes}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}
