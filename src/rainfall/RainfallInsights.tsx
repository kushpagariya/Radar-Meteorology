import { Activity, ShieldCheck, Sliders } from 'lucide-react';
import type { AccumulationResponse, RainfallEstimateResponse, TimeSeriesResponse } from './rainfallTypes';

type Props = {
  estimate: RainfallEstimateResponse | null;
  timeseries: TimeSeriesResponse | null;
  accumulation: AccumulationResponse | null;
  onOpenMethods: () => void;
};

export default function RainfallInsights({ estimate, timeseries, accumulation, onOpenMethods }: Props) {
  if (!estimate) return null;
  const st = estimate.statistics;
  const qc = estimate.qc;
  const doc = estimate.algorithm;

  return (
    <section className="insight-grid rain-insights-summary" aria-label="Scientific rainfall summary">
      <div className="insight-card">
        <header>
          <h2>
            <Activity size={15} />
            Rainfall estimation statistics
          </h2>
          <span className="insight-meta">Estimated precipitation · {estimate.elevation.toFixed(1)}°</span>
        </header>
        <dl className="rain-kv-list">
          <div>
            <dt>Mean / Median rate</dt>
            <dd>{st.mean_mm_hr == null ? 'Unavailable' : `${st.mean_mm_hr} / ${st.median_mm_hr} mm/h`}</dd>
          </div>
          <div>
            <dt>Max / P90 / P95</dt>
            <dd>
              {st.max_mm_hr == null
                ? 'Unavailable'
                : `${st.max_mm_hr} / ${st.p90_mm_hr} / ${st.p95_mm_hr} mm/h`}
            </dd>
          </div>
          <div>
            <dt>Raining-gate mean (&gt;0)</dt>
            <dd>{st.raining_mean_mm_hr == null ? 'Unavailable' : `${st.raining_mean_mm_hr} mm/h`}</dd>
          </div>
          <div>
            <dt>Accumulation max / area-mean</dt>
            <dd>
              {accumulation
                ? `${accumulation.accumulation.max_mm ?? '—'} / ${accumulation.accumulation.area_weighted_mean_mm ?? '—'} mm`
                : '—'}
            </dd>
          </div>
        </dl>
      </div>

      <div className="insight-card">
        <header>
          <h2>
            <ShieldCheck size={15} />
            Data quality &amp; gate accounting
          </h2>
          <span className="insight-meta">
            {qc.valid_pct_of_observed == null
              ? 'Coverage & QC'
              : `${qc.valid_pct_of_observed}% echo survival`}
          </span>
        </header>
        <dl className="rain-kv-list">
          <div>
            <dt>Total sweep gates</dt>
            <dd>{qc.total_gates.toLocaleString()}</dd>
          </div>
          <div>
            <dt>Valid gates (Raining / Zero)</dt>
            <dd>
              {qc.valid_gates.toLocaleString()} ({qc.raining_gates.toLocaleString()} /{' '}
              {qc.zero_rain_gates.toLocaleString()})
            </dd>
          </div>
          <div>
            <dt>Rejected by QC</dt>
            <dd>{qc.rejected_gates.toLocaleString()}</dd>
          </div>
          <div>
            <dt>Missing / masked NetCDF gates</dt>
            <dd>{qc.missing_gates.toLocaleString()}</dd>
          </div>
        </dl>
      </div>

      <div className="insight-card rain-card-wide">
        <header>
          <h2>
            <Sliders size={15} />
            Algorithm &amp; processing provenance
          </h2>
          <span className="insight-meta">{estimate.timezone}</span>
        </header>
        <div className="rain-prov-grid">
          <div>
            <span>Method &amp; equation</span>
            <strong>
              {doc.label} — <code>{doc.equation}</code>
            </strong>
          </div>
          <div>
            <span>Attenuation correction</span>
            <strong>
              {estimate.attenuation.attenuation_correction_applied
                ? `Experimental PIA (γ=${estimate.attenuation.gamma_pia_db_per_deg}, max Ah=${estimate.attenuation.max_pia_ah_db ?? '—'} dB)`
                : 'Disabled (uncorrected reflectivity)'}
            </strong>
          </div>
          <div>
            <span>QC thresholds</span>
            <strong>
              ρHV ≥ {estimate.config.qc.min_rhohv} · SQI ≥ {estimate.config.qc.min_sqi} · DBZ ≥{' '}
              {estimate.config.qc.min_dbz} · {estimate.config.qc.range_min_km}–
              {estimate.config.qc.range_max_km} km
            </strong>
          </div>
          <div>
            <span>Volumes &amp; interval</span>
            <strong>
              {timeseries
                ? `${timeseries.volume_count} volumes (${timeseries.start} → ${timeseries.end})`
                : `1 volume (${estimate.timestamp})`}
            </strong>
          </div>
        </div>
        <p className="field-note rain-prov-note">
          Uncalibrated radar estimate; no independent gauge validation.{' '}
          <button type="button" className="text-button" onClick={onOpenMethods}>
            Data &amp; Methodology
          </button>
        </p>
      </div>
    </section>
  );
}
