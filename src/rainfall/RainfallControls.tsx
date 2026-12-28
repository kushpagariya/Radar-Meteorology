import { SlidersHorizontal } from 'lucide-react';
import type { ArchiveCatalog } from '../data';
import { boundaryTag, clockIn, setTimeZone, useTimeZone } from '../dashboard/timeZone';
import type {
  BelowKdpPolicy,
  NegKdpPolicy,
  RainAlgo,
  RainfallConfig,
  RainfallMetadataResponse,
  RainView,
} from './rainfallTypes';

type Props = {
  config: RainfallConfig;
  setConfig: (updater: (prev: RainfallConfig) => RainfallConfig) => void;
  metadata: RainfallMetadataResponse | null;
  catalog: ArchiveCatalog | null;
  sweep: number;
  setSweep: (s: number) => void;
  volumeIndex: number;
  setVolumeIndex: (i: number) => void;
  startIndex: number;
  setStartIndex: (i: number) => void;
  endIndex: number;
  setEndIndex: (i: number) => void;
  windowPreset: string;
  onSelectWindowPreset: (preset: string) => void;
  onCustomRange: () => void;
  maxGapMinutes: number;
  setMaxGapMinutes: (m: number) => void;
  displayMin: number;
  displayMax: number;
  setDisplayRange: (min: number, max: number) => void;
  view: RainView;
};

export default function RainfallControls({
  config,
  setConfig,
  metadata,
  catalog,
  sweep,
  setSweep,
  volumeIndex,
  setVolumeIndex,
  startIndex,
  setStartIndex,
  endIndex,
  setEndIndex,
  windowPreset,
  onSelectWindowPreset,
  onCustomRange,
  maxGapMinutes,
  setMaxGapMinutes,
  displayMin,
  displayMax,
  setDisplayRange,
  view,
}: Props) {
  const tz = useTimeZone();
  const vols = catalog?.volumes ?? [];
  const zrPresets = metadata?.zr_presets ?? [];
  const kdpPresets = metadata?.kdp_presets ?? [];

  const updateAlgo = (algorithm: RainAlgo) => setConfig((c) => ({ ...c, algorithm }));

  return (
    <aside className="control-panel rainfall-controls" aria-label="Rainfall analysis configuration">
      <div className="control-title">
        <SlidersHorizontal size={16} />
        <h2>Analysis configuration</h2>
      </div>

      {/* A. Basic configuration (always visible) */}
      <label>
        Estimation algorithm
        <select value={config.algorithm} onChange={(e) => updateAlgo(e.target.value as RainAlgo)}>
          <option value="zr">Reflectivity Z–R (Z = a R^b)</option>
          <option value="kdp">Specific Differential Phase R(KDP)</option>
          <option value="hybrid">Hybrid Polarimetric Z–ZDR–KDP (Experimental)</option>
        </select>
      </label>

      {config.algorithm === 'zr' && (
        <label>
          Z–R preset
          <select
            value={config.zr.preset}
            onChange={(e) => {
              const p = zrPresets.find((x) => x.id === e.target.value);
              setConfig((c) => ({
                ...c,
                zr: {
                  ...c.zr,
                  preset: e.target.value,
                  a: p && e.target.value !== 'custom' ? p.a : c.zr.a,
                  b: p && e.target.value !== 'custom' ? p.b : c.zr.b,
                },
              }));
            }}
          >
            {zrPresets.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label} ({p.a}, {p.b})
              </option>
            ))}
          </select>
        </label>
      )}

      {config.algorithm === 'kdp' && (
        <label>
          R(KDP) preset
          <select
            value={config.kdp.preset}
            onChange={(e) => {
              const p = kdpPresets.find((x) => x.id === e.target.value);
              setConfig((c) => ({
                ...c,
                kdp: {
                  ...c.kdp,
                  preset: e.target.value,
                  a: p && e.target.value !== 'custom' ? p.a : c.kdp.a,
                  b: p && e.target.value !== 'custom' ? p.b : c.kdp.b,
                },
              }));
            }}
          >
            {kdpPresets.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label} ({p.a}, {p.b})
              </option>
            ))}
          </select>
        </label>
      )}

      {config.algorithm === 'hybrid' && (
        <div className="rain-calib-note">
          <strong>Uncalibrated framework:</strong> Verify local ZDR bias and DSD fit before quantitative use.
        </div>
      )}

      <div className="control-divider" />

      <div className="scan-time-block">
        <div className="scan-time-head">
          <span>Scan &amp; window</span>
          <div className="tz-toggle" role="group" aria-label="Time zone">
            {(['UTC', 'IST'] as const).map((z) => (
              <button key={z} type="button" aria-pressed={tz === z} onClick={() => setTimeZone(z)}>
                {z}
              </button>
            ))}
          </div>
        </div>
        <label className="scan-time-field">
          Active volume ({tz})
          <select
            value={volumeIndex}
            disabled={!vols.length}
            onChange={(e) => setVolumeIndex(Number(e.target.value))}
          >
            {vols.map((v, i) => (
              <option key={v.name} value={i}>
                {clockIn(tz, v.start)}
                {boundaryTag(tz, v.start, catalog?.date)} · {v.stats.max_dbz ?? '—'} dBZ
              </option>
            ))}
          </select>
        </label>
      </div>

      <label>
        Elevation sweep
        <select value={sweep} disabled={!catalog} onChange={(e) => setSweep(Number(e.target.value))}>
          {(catalog?.fixed_angles ?? [0.5]).map((ang, i) => (
            <option key={`${i}-${ang}`} value={i}>
              Sweep {i + 1} · {ang.toFixed(1)}°
            </option>
          ))}
        </select>
      </label>

      {(view === 'timeseries' || view === 'accumulation' || view === 'region') && (
        <div className="rain-subbox">
          <label>
            Temporal period
            <select value={windowPreset} onChange={(e) => onSelectWindowPreset(e.target.value)}>
              <option value="1h">Last 1 hour</option>
              <option value="3h">Last 3 hours</option>
              <option value="6h">Last 6 hours</option>
              <option value="12h">Last 12 hours</option>
              <option value="24h">Full day (24h)</option>
              <option value="custom">Custom start / end time</option>
            </select>
          </label>
          <div className="scale-inputs">
            <label>
              Start
              <select
                value={startIndex}
                disabled={!vols.length}
                onChange={(e) => {
                  onCustomRange();
                  setStartIndex(Math.min(Number(e.target.value), endIndex));
                }}
              >
                {vols.map((v, i) => (
                  <option key={v.name} value={i}>
                    {clockIn(tz, v.start).slice(0, 5)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              End
              <select
                value={endIndex}
                disabled={!vols.length}
                onChange={(e) => {
                  onCustomRange();
                  setEndIndex(Math.max(Number(e.target.value), startIndex));
                }}
              >
                {vols.map((v, i) => (
                  <option key={v.name} value={i}>
                    {clockIn(tz, v.start).slice(0, 5)}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {view === 'accumulation' && (
            <label>
              Max scan gap <span className="control-unit">min</span>
              <input
                type="number"
                min={5}
                max={240}
                step={5}
                value={maxGapMinutes}
                onChange={(e) => setMaxGapMinutes(Math.max(5, Number(e.target.value) || 15))}
              />
            </label>
          )}
        </div>
      )}

      <div className="control-divider" />

      {/* B. Quality Control & Attenuation (collapsible) */}
      <details className="rain-details">
        <summary>
          <span>Quality control &amp; attenuation</span>
          <span className="rain-summary-meta">
            {config.attenuation.enabled ? 'PIA on' : `ρHV≥${config.qc.min_rhohv}`}
          </span>
        </summary>
        <div className="rain-details-body">
          <div className="scale-inputs">
            <label>
              Min ρHV
              <input
                type="number"
                step={0.05}
                min={0}
                max={1}
                value={config.qc.min_rhohv}
                onChange={(e) =>
                  setConfig((c) => ({ ...c, qc: { ...c.qc, min_rhohv: Number(e.target.value) || 0 } }))
                }
              />
            </label>
            <label>
              Min SQI
              <input
                type="number"
                step={0.05}
                min={0}
                max={1}
                value={config.qc.min_sqi}
                onChange={(e) =>
                  setConfig((c) => ({ ...c, qc: { ...c.qc, min_sqi: Number(e.target.value) || 0 } }))
                }
              />
            </label>
          </div>
          <div className="scale-inputs">
            <label>
              Min DBZ
              <input
                type="number"
                step={1}
                min={-30}
                max={45}
                value={config.qc.min_dbz}
                onChange={(e) =>
                  setConfig((c) => ({ ...c, qc: { ...c.qc, min_dbz: Number(e.target.value) || 0 } }))
                }
              />
            </label>
            <label>
              Max range <span className="control-unit">km</span>
              <input
                type="number"
                step={5}
                min={10}
                max={200}
                value={config.qc.range_max_km}
                onChange={(e) =>
                  setConfig((c) => ({
                    ...c,
                    qc: {
                      ...c.qc,
                      range_max_km: Math.max(c.qc.range_min_km + 5, Number(e.target.value) || 170),
                    },
                  }))
                }
              />
            </label>
          </div>
          <label className="check-label">
            <input
              type="checkbox"
              checked={config.kdp.use_kdp_consistency}
              onChange={(e) =>
                setConfig((c) => ({
                  ...c,
                  kdp: { ...c.kdp, use_kdp_consistency: e.target.checked },
                }))
              }
            />
            Empirical KDP–DBZ spike filter
          </label>
          {config.kdp.use_kdp_consistency && (
            <div className="scale-inputs">
              <label>
                KDP ≥ (°/km)
                <input
                  type="number"
                  step={0.1}
                  min={0.05}
                  max={5}
                  value={config.kdp.kdp_consistency_kdp_min}
                  onChange={(e) =>
                    setConfig((c) => ({
                      ...c,
                      kdp: {
                        ...c.kdp,
                        kdp_consistency_kdp_min: Math.max(0.05, Number(e.target.value) || 0.5),
                      },
                    }))
                  }
                />
              </label>
              <label>
                Min DBZ
                <input
                  type="number"
                  step={1}
                  min={-10}
                  max={45}
                  value={config.kdp.kdp_min_dbz_for_high_kdp}
                  onChange={(e) =>
                    setConfig((c) => ({
                      ...c,
                      kdp: { ...c.kdp, kdp_min_dbz_for_high_kdp: Number(e.target.value) || 20 },
                    }))
                  }
                />
              </label>
            </div>
          )}
          <label className="check-label">
            <input
              type="checkbox"
              checked={config.attenuation.phase_qc_enabled}
              onChange={(e) =>
                setConfig((c) => ({
                  ...c,
                  attenuation: { ...c.attenuation, phase_qc_enabled: e.target.checked },
                }))
              }
            />
            PHIDP jump continuity filter (≤{config.attenuation.max_phase_jump_deg}°)
          </label>
          {config.attenuation.phase_qc_enabled && (
            <label>
              Max phase jump <span className="control-unit">deg</span>
              <input
                type="number"
                step={5}
                min={5}
                max={180}
                value={config.attenuation.max_phase_jump_deg}
                onChange={(e) =>
                  setConfig((c) => ({
                    ...c,
                    attenuation: {
                      ...c.attenuation,
                      max_phase_jump_deg: Math.min(180, Math.max(5, Number(e.target.value) || 25)),
                    },
                  }))
                }
              />
            </label>
          )}
          <label className="check-label">
            <input
              type="checkbox"
              checked={config.attenuation.enabled}
              onChange={(e) =>
                setConfig((c) => ({ ...c, attenuation: { ...c.attenuation, enabled: e.target.checked } }))
              }
            />
            Experimental ΦDP PIA correction (Z + γ·ΔΦ)
          </label>
          {config.attenuation.enabled && (
            <div className="scale-inputs">
              <label>
                γ (dB/deg)
                <input
                  type="number"
                  step={0.02}
                  min={0}
                  max={1.5}
                  value={config.attenuation.gamma_pia_db_per_deg}
                  onChange={(e) =>
                    setConfig((c) => ({
                      ...c,
                      attenuation: { ...c.attenuation, gamma_pia_db_per_deg: Number(e.target.value) || 0 },
                    }))
                  }
                />
              </label>
              <label>
                β (ZDR)
                <input
                  type="number"
                  step={0.01}
                  min={0}
                  max={0.5}
                  value={config.attenuation.beta_pia_db_per_deg}
                  onChange={(e) =>
                    setConfig((c) => ({
                      ...c,
                      attenuation: { ...c.attenuation, beta_pia_db_per_deg: Number(e.target.value) || 0 },
                    }))
                  }
                />
              </label>
            </div>
          )}
        </div>
      </details>

      {/* C. Display Scale & Classification (collapsible) */}
      <details className="rain-details">
        <summary>
          <span>Display scale &amp; classification</span>
          <span className="rain-summary-meta">
            {displayMin}–{displayMax}
          </span>
        </summary>
        <div className="rain-details-body">
          <div className="scale-inputs">
            <label>
              Min mm/h
              <input
                type="number"
                step={1}
                min={0}
                max={Math.max(0, displayMax - 1)}
                value={displayMin}
                onChange={(e) => setDisplayRange(Math.max(0, Number(e.target.value) || 0), displayMax)}
              />
            </label>
            <label>
              Max mm/h
              <input
                type="number"
                step={5}
                min={displayMin + 1}
                max={300}
                value={displayMax}
                onChange={(e) =>
                  setDisplayRange(displayMin, Math.max(displayMin + 1, Number(e.target.value) || 60))
                }
              />
            </label>
          </div>
          <div className="rain-class-editor">
            {config.intensity_classes.slice(1).map((cls, idx) => (
              <div key={cls.id} className="rain-class-row">
                <i style={{ background: cls.color }} />
                <span>{cls.label}</span>
                <input
                  type="number"
                  step={0.5}
                  min={0.1}
                  aria-label={`${cls.label} minimum threshold`}
                  value={cls.min_mm_hr}
                  onChange={(e) => {
                    const nextVal = Math.max(0.1, Number(e.target.value) || 0.1);
                    setConfig((c) => {
                      const next = c.intensity_classes.map((item) => ({ ...item }));
                      const realIdx = idx + 1;
                      next[realIdx].min_mm_hr = nextVal;
                      next[realIdx - 1].max_mm_hr = nextVal;
                      return { ...c, intensity_classes: next };
                    });
                  }}
                />
              </div>
            ))}
          </div>
        </div>
      </details>

      {/* D. Custom Algorithm Parameters (collapsible) */}
      <details className="rain-details">
        <summary>
          <span>Custom algorithm parameters</span>
          <span className="rain-summary-meta">
            {config.algorithm === 'zr'
              ? `${config.zr.a}, ${config.zr.b}`
              : config.algorithm === 'kdp'
                ? `${config.kdp.a}, ${config.kdp.b}`
                : `KDP ${config.hybrid.kdp_switch}`}
          </span>
        </summary>
        <div className="rain-details-body">
          {config.algorithm === 'zr' && (
            <>
              <div className="scale-inputs">
                <label>
                  Coeff a
                  <input
                    type="number"
                    step={5}
                    min={1}
                    max={5000}
                    value={config.zr.a}
                    onChange={(e) =>
                      setConfig((c) => ({
                        ...c,
                        zr: { ...c.zr, preset: 'custom', a: Math.max(1, Number(e.target.value) || 200) },
                      }))
                    }
                  />
                </label>
                <label>
                  Exp b
                  <input
                    type="number"
                    step={0.05}
                    min={0.3}
                    max={3.5}
                    value={config.zr.b}
                    onChange={(e) =>
                      setConfig((c) => ({
                        ...c,
                        zr: { ...c.zr, preset: 'custom', b: Math.max(0.3, Number(e.target.value) || 1.6) },
                      }))
                    }
                  />
                </label>
              </div>
              <label>
                Zero-rain threshold <span className="control-unit">dBZ</span>
                <input
                  type="number"
                  step={1}
                  min={-20}
                  max={30}
                  value={config.zr.rain_dbz_min}
                  onChange={(e) =>
                    setConfig((c) => ({ ...c, zr: { ...c.zr, rain_dbz_min: Number(e.target.value) || 0 } }))
                  }
                />
              </label>
            </>
          )}

          {config.algorithm === 'kdp' && (
            <>
              <div className="scale-inputs">
                <label>
                  Coeff a
                  <input
                    type="number"
                    step={0.5}
                    min={0.5}
                    max={300}
                    value={config.kdp.a}
                    onChange={(e) =>
                      setConfig((c) => ({
                        ...c,
                        kdp: { ...c.kdp, preset: 'custom', a: Math.max(0.5, Number(e.target.value) || 19.6) },
                      }))
                    }
                  />
                </label>
                <label>
                  Exp b
                  <input
                    type="number"
                    step={0.01}
                    min={0.3}
                    max={2.5}
                    value={config.kdp.b}
                    onChange={(e) =>
                      setConfig((c) => ({
                        ...c,
                        kdp: {
                          ...c.kdp,
                          preset: 'custom',
                          b: Math.max(0.3, Number(e.target.value) || 0.815),
                        },
                      }))
                    }
                  />
                </label>
              </div>
              <label>
                Min KDP threshold <span className="control-unit">°/km</span>
                <input
                  type="number"
                  step={0.05}
                  min={0}
                  max={5}
                  value={config.kdp.kdp_rain_min}
                  onChange={(e) =>
                    setConfig((c) => ({
                      ...c,
                      kdp: { ...c.kdp, kdp_rain_min: Math.max(0, Number(e.target.value) || 0) },
                    }))
                  }
                />
              </label>
              <label>
                Negative KDP policy
                <select
                  value={config.kdp.neg_kdp_policy}
                  onChange={(e) =>
                    setConfig((c) => ({
                      ...c,
                      kdp: { ...c.kdp, neg_kdp_policy: e.target.value as NegKdpPolicy },
                    }))
                  }
                >
                  <option value="mask">Mask negative KDP as invalid (Recommended)</option>
                  <option value="zero">Clamp small noise [-0.3, 0) to 0 mm/h</option>
                  <option value="abs_experimental">Magnitude |KDP| (Experimental)</option>
                </select>
              </label>
              <label>
                Below KDP floor [0, min)
                <select
                  value={config.kdp.below_kdp_min_policy}
                  onChange={(e) =>
                    setConfig((c) => ({
                      ...c,
                      kdp: { ...c.kdp, below_kdp_min_policy: e.target.value as BelowKdpPolicy },
                    }))
                  }
                >
                  <option value="zero">Assign 0 mm/h (valid below sensitivity floor)</option>
                  <option value="mask">Mask gates below KDP threshold</option>
                </select>
              </label>
            </>
          )}

          {config.algorithm === 'hybrid' && (
            <>
              <div className="scale-inputs">
                <label>
                  KDP switch <span className="control-unit">°/km</span>
                  <input
                    type="number"
                    step={0.05}
                    min={0.05}
                    max={5}
                    value={config.hybrid.kdp_switch}
                    onChange={(e) =>
                      setConfig((c) => ({
                        ...c,
                        hybrid: { ...c.hybrid, kdp_switch: Math.max(0.05, Number(e.target.value) || 0.3) },
                      }))
                    }
                  />
                </label>
                <label>
                  ZDR min <span className="control-unit">dB</span>
                  <input
                    type="number"
                    step={0.1}
                    min={-1}
                    max={4}
                    value={config.hybrid.zdr_min_db}
                    onChange={(e) =>
                      setConfig((c) => ({
                        ...c,
                        hybrid: { ...c.hybrid, zdr_min_db: Number(e.target.value) || 0 },
                      }))
                    }
                  />
                </label>
              </div>
              <label className="check-label">
                <input
                  type="checkbox"
                  checked={config.hybrid.fallback_to_zr}
                  onChange={(e) =>
                    setConfig((c) => ({ ...c, hybrid: { ...c.hybrid, fallback_to_zr: e.target.checked } }))
                  }
                />
                Fall back to Z–R when ZDR &lt; threshold
              </label>
            </>
          )}
        </div>
      </details>
    </aside>
  );
}
