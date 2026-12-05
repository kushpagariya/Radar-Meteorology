import { useEffect, useRef, useState } from 'react';
import { Check, RotateCcw, SlidersHorizontal } from 'lucide-react';
import {
  DEMO_ELEVATIONS,
  formatDistance,
  POLAR_SCALES,
  SOURCE_FIELDS,
  TIMES,
  ZR_PRESETS,
  type ArchiveCatalog,
  type Field,
  type PolarKind,
  type Scan,
} from '../data';
import { isDay, type ViewState } from './state';
import { clockIn, setTimeZone, useTimeZone } from './timeZone';
import type { Uploaded } from './useBackend';

type Props = {
  state: ViewState;
  set: (patch: Partial<ViewState>) => void;
  scan: Scan | null;
  upload: Uploaded | undefined;
  catalog: ArchiveCatalog | null;
  sourceField: string;
  setSourceField: (v: string) => void;
  kind: PolarKind;
  sweep: number;
  setSweep: (v: number) => void;
  activeRange: number;
  onReset: () => void;
};

export default function ControlPanel({
  state,
  set,
  scan,
  upload,
  catalog,
  sourceField,
  setSourceField,
  kind,
  sweep,
  setSweep,
  activeRange,
  onReset,
}: Props) {
  const demo = state.source === 'demo';
  const day = isDay(state.source) ? catalog : null;
  const preset = ZR_PRESETS.find((p) => p.id === state.zr) ?? ZR_PRESETS[0];
  const showsRain = (kind === 'dbz' && state.field === 'rainfall') || state.view === 'accum';
  const fixedScale = state.view === 'accum' || (state.view === 'compare' && state.compareMode === 'diff');
  const decimalScale = kind === 'zdr' || kind === 'kdp';
  const minGap = decimalScale ? 0.5 : 1;
  const thresholdUnit = kind === 'zdr' ? 'dB' : kind === 'kdp' ? '°/km' : kind === 'vel' ? 'm/s' : 'dBZ';
  const tz = useTimeZone();
  const [resetDone, setResetDone] = useState(false);
  const resetTimer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(resetTimer.current), []);

  function handleReset() {
    onReset();
    setResetDone(true);
    window.clearTimeout(resetTimer.current);
    resetTimer.current = window.setTimeout(() => setResetDone(false), 2000);
  }

  return (
    <aside className="control-panel" aria-label="Scan settings">
      <div className="control-title">
        <SlidersHorizontal size={16} />
        <h2>Scan settings</h2>
      </div>
      {day && (
        <label>
          Radar field
          <select value={sourceField || 'DBZ'} onChange={(e) => setSourceField(e.target.value)}>
            {day.fields
              .filter((f) => f in SOURCE_FIELDS)
              .map((f) => (
                <option key={f} value={f}>
                  {SOURCE_FIELDS[f]}
                </option>
              ))}
          </select>
        </label>
      )}
      {!demo && !day && (
        <>
          <label>
            Source field
            <select value={sourceField} onChange={(e) => setSourceField(e.target.value)}>
              {upload?.fields.map((f) => (
                <option key={f.name} value={f.name}>
                  {f.name} ({f.units})
                </option>
              ))}
            </select>
          </label>
          <label>
            Sweep
            <select value={sweep} onChange={(e) => setSweep(Number(e.target.value))}>
              {Array.from({ length: upload?.sweeps || 1 }, (_, i) => (
                <option key={i} value={i}>
                  Sweep {i + 1}
                </option>
              ))}
            </select>
          </label>
        </>
      )}
      <label>
        Radar moment
        {kind === 'zdr' ? (
          <>
            <select value="zdr" disabled>
              <option value="zdr">Differential reflectivity · dB</option>
            </select>
            <span className="field-note">Drop shape (H/V ratio) · &gt; 0 dB = oblate rain</span>
          </>
        ) : kind === 'kdp' ? (
          <>
            <select value="kdp" disabled>
              <option value="kdp">Specific diff. phase · °/km</option>
            </select>
            <span className="field-note">Phase shift rate · high °/km = heavy liquid rain</span>
          </>
        ) : kind === 'vel' ? (
          <>
            <select value="vel" disabled>
              <option value="vel">Doppler velocity · m/s</option>
            </select>
            <span className="field-note">
              &lt; 0 inbound · &gt; 0 outbound
              {scan?.nyquist_velocity ? ` · Nyquist ±${scan.nyquist_velocity} m/s` : ''}
            </span>
          </>
        ) : (
          <select
            value={state.field}
            onChange={(e) => {
              const field = e.target.value as Field;
              set({ field, min: 0, max: field === 'rainfall' ? 50 : 60 });
            }}
          >
            <option value="reflectivity">Reflectivity · dBZ</option>
            <option value="rainfall">Rainfall rate · mm/hr</option>
          </select>
        )}
      </label>
      <div className="scan-time-block">
        <div className="scan-time-head">
          <span>Scan time</span>
          <div className="tz-toggle" role="group" aria-label="Time zone">
            {(['UTC', 'IST'] as const).map((z) => (
              <button key={z} type="button" aria-pressed={tz === z} onClick={() => setTimeZone(z)}>
                {z}
              </button>
            ))}
          </div>
        </div>
        <label className="scan-time-field">
          <span className="visually-hidden">Scan time in {tz}</span>
          <select
            value={state.time}
            disabled={!demo && !day}
            onChange={(e) => set({ time: Number(e.target.value) })}
          >
            {day ? (
              day.volumes.map((v, i) => (
                <option key={v.index} value={i}>
                  {clockIn(tz, v.start)}
                </option>
              ))
            ) : demo ? (
              TIMES.map((t, i) => (
                <option key={t} value={i}>
                  {t}:00
                </option>
              ))
            ) : (
              <option value={state.time}>{scan?.timestamp || 'Reading file…'}</option>
            )}
          </select>
        </label>
      </div>
      <label>
        Elevation angle
        <select
          value={state.elevation}
          disabled={
            (!demo && !day) || state.view === 'section' || state.view === 'maxz' || state.view === 'qvp'
          }
          onChange={(e) => set({ elevation: Number(e.target.value) })}
        >
          {day ? (
            day.fixed_angles.map((e) => (
              <option value={e} key={e}>
                {e.toFixed(1)}°
              </option>
            ))
          ) : demo ? (
            DEMO_ELEVATIONS.map((e) => (
              <option value={e} key={e}>
                {e.toFixed(1)}°
              </option>
            ))
          ) : (
            <option value={state.elevation}>{scan?.elevation.toFixed(2) ?? '—'}°</option>
          )}
        </select>
      </label>
      <label>
        Display range <span className="control-unit">{formatDistance(state.range)}</span>
        <input
          type="range"
          min={Math.min(0.1, activeRange)}
          max={activeRange}
          step={activeRange < 1 ? 0.001 : 0.1}
          value={state.range}
          onChange={(e) => set({ range: Number(e.target.value) })}
        />
        <span className="range-labels">
          <span>Near</span>
          <span>Full scan</span>
        </span>
      </label>
      {showsRain && (
        <>
          <label>
            Z–R relation
            <select
              value={state.zr}
              onChange={(e) => {
                const p = ZR_PRESETS.find((x) => x.id === e.target.value)!;
                set(p.id === 'custom' ? { zr: p.id } : { zr: p.id, a: p.a, b: p.b });
              }}
            >
              {ZR_PRESETS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
            <span className="field-note">
              a = {state.a}, b = {state.b} · {preset.note}
            </span>
          </label>
          {state.zr === 'custom' && (
            <div className="scale-inputs">
              <label>
                a
                <input
                  type="number"
                  value={state.a}
                  min={1}
                  max={2000}
                  step={10}
                  onChange={(e) => {
                    const a = Number(e.target.value);
                    if (a >= 1 && a <= 2000) set({ a });
                  }}
                />
              </label>
              <label>
                b
                <input
                  type="number"
                  value={state.b}
                  min={0.5}
                  max={3}
                  step={0.1}
                  onChange={(e) => {
                    const b = Number(e.target.value);
                    if (b >= 0.5 && b <= 3) set({ b });
                  }}
                />
              </label>
            </div>
          )}
        </>
      )}
      <div className="control-divider" />
      <div className="control-title">
        <h2>Display</h2>
      </div>
      {fixedScale ? (
        <p className="field-note scale-note">This view uses a fixed scale so results stay comparable.</p>
      ) : (
        <div className="scale-inputs">
          <label>
            Minimum
            <input
              type="number"
              value={state.min}
              min={kind === 'vel' ? -100 : -40}
              max={state.max - minGap}
              step={decimalScale ? 0.5 : 1}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v)) set({ min: Math.min(v, state.max - minGap) });
              }}
            />
          </label>
          <label>
            Maximum
            <input
              type="number"
              value={state.max}
              min={state.min + minGap}
              max={
                kind === 'zdr'
                  ? 20
                  : kind === 'kdp'
                    ? 40
                    : kind === 'vel'
                      ? 100
                      : state.field === 'rainfall'
                        ? 500
                        : 100
              }
              step={decimalScale ? 0.5 : 1}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v)) set({ max: Math.max(v, state.min + minGap) });
              }}
            />
          </label>
        </div>
      )}
      <label className="check-label">
        <input type="checkbox" checked={state.rings} onChange={(e) => set({ rings: e.target.checked })} />
        <span>Range rings</span>
      </label>
      <div className="threshold-row">
        <label className="check-label">
          <input
            type="checkbox"
            checked={state.threshold !== null}
            onChange={(e) => set({ threshold: e.target.checked ? POLAR_SCALES[kind].threshold : null })}
          />
          <span>{kind === 'vel' ? 'Highlight |v| ≥' : 'Highlight ≥'}</span>
        </label>
        <label className="inline-number">
          <span className="visually-hidden">Highlight threshold in {thresholdUnit}</span>
          <input
            type="number"
            value={state.threshold ?? POLAR_SCALES[kind].threshold}
            disabled={state.threshold === null}
            min={kind === 'zdr' ? -10 : kind === 'kdp' ? -5 : kind === 'vel' ? 0 : -20}
            max={kind === 'zdr' ? 15 : kind === 'kdp' ? 20 : 80}
            step={kind === 'kdp' ? 0.25 : kind === 'zdr' ? 0.5 : kind === 'vel' ? 2 : 5}
            onChange={(e) => {
              const v = Number(e.target.value);
              if (Number.isFinite(v)) set({ threshold: v });
            }}
          />
          <span className="control-unit">{thresholdUnit}</span>
        </label>
      </div>
      <button type="button" className="btn btn-outline reset-controls" onClick={handleReset}>
        <RotateCcw size={13} aria-hidden="true" />
        Reset settings
      </button>
      {resetDone && (
        <div className="reset-confirmation" role="status" aria-live="polite">
          <span className="reset-check" aria-hidden="true">
            <Check size={12} strokeWidth={2.5} />
          </span>
          <span>Settings successfully reset!</span>
        </div>
      )}
    </aside>
  );
}
