import { useEffect, useMemo, useState } from 'react';
import { MapPin, X } from 'lucide-react';
import { Histogram, TimeSeries } from '../charts';
import {
  beamHeight,
  demoScan,
  histogram,
  nearestGate,
  POLAR_META,
  rainRate,
  scanStats,
  TIMES,
  valueAt,
  VELOCITY_PALETTE,
  type ArchiveCatalog,
  type PolarKind,
  type Scan,
} from '../data';
import { dayOf, isDay, type ViewState } from './state';
import { clockIn, dateTimeIn, useTimeZone } from './timeZone';

export default function Insights({
  state,
  set,
  scan,
  transform,
  units,
  kind,
  catalog,
}: {
  state: ViewState;
  set: (patch: Partial<ViewState>) => void;
  scan: Scan | null;
  transform: (v: number) => number;
  units: string;
  kind: PolarKind;
  catalog: ArchiveCatalog | null;
}) {
  const tz = useTimeZone();
  const demo = state.source === 'demo';
  const dualPol = kind !== 'dbz';
  const absThreshold = kind === 'vel';
  const meta = POLAR_META[kind];
  const dist = meta.dist;
  const stats = useMemo(
    () => (scan ? scanStats(scan, state.threshold, absThreshold) : null),
    [scan, state.threshold, absThreshold],
  );
  const bins = useMemo(() => (scan ? histogram(scan, dist.binSize, dist.lo, dist.hi) : []), [scan, dist]);
  const day = isDay(state.source) && catalog ? dayOf(state.source) : null;
  const [daySeries, setDaySeries] = useState<{ key: string; dbz: (number | null)[]; times: string[] } | null>(
    null,
  );
  const pinKey = day && !dualPol && state.pin ? `${day}|${state.pin.az}|${state.pin.range}` : '';
  useEffect(() => {
    if (!pinKey) return;
    const controller = new AbortController();
    fetch(`/api/archive/${day}/gate?az=${state.pin!.az}&range_km=${state.pin!.range}`, {
      signal: controller.signal,
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d && setDaySeries({ key: pinKey, dbz: d.dbz, times: d.times }))
      .catch(() => undefined);
    return () => controller.abort();
  }, [pinKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const series = useMemo(() => {
    if (!state.pin || !scan) return [];
    if (day && !dualPol) {
      if (!daySeries || daySeries.key !== pinKey) return [];
      return daySeries.dbz.map((v, i) => ({
        label: clockIn(tz, daySeries.times[i]).slice(0, 5),
        value: v === null ? null : transform(v),
      }));
    }
    const scans = demo ? TIMES.map((_, i) => demoScan(i, state.elevation)) : [scan];
    return scans.map((s, i) => {
      const v = valueAt(s, state.pin!);
      return {
        label: demo ? clockIn(tz, s.timestamp).slice(0, 5) : 'This scan',
        value: v === null ? null : transform(v),
      };
    });
  }, [state.pin, state.elevation, scan, demo, transform, day, dualPol, daySeries, pinKey, tz]);

  const peakRate = !dualPol && stats ? rainRate(stats.max, state.a, state.b) : null;
  const isMaxZ = scan?.field === 'max_z' && !!scan.maxz;
  const pinIdx = state.pin && scan && isMaxZ ? nearestGate(scan, state.pin) : null;
  const pinPeakH = pinIdx ? (scan?.peak_heights?.[pinIdx.ai]?.[pinIdx.ri] ?? null) : null;
  const pinPeakEl = pinIdx ? (scan?.peak_elevations?.[pinIdx.ai]?.[pinIdx.ri] ?? null) : null;
  const pinVal = state.pin && scan && isMaxZ ? valueAt(scan, state.pin) : null;

  return (
    <>
      <div className="scan-summary">
        <div>
          <span>Scan timestamp</span>
          <strong>{scan?.timestamp ? dateTimeIn(tz, scan.timestamp) : '—'}</strong>
        </div>
        <div>
          <span>
            {kind === 'zdr'
              ? 'Maximum ZDR'
              : kind === 'kdp'
                ? 'Maximum KDP'
                : kind === 'rhohv'
                  ? 'ρHV range (min / max)'
                  : kind === 'vel'
                    ? 'Velocity range (min / max)'
                    : isMaxZ
                      ? 'Column max Z'
                      : 'Maximum reflectivity'}
          </span>
          <strong>
            {kind === 'vel' || kind === 'rhohv' ? (
              <>
                {stats
                  ? kind === 'vel'
                    ? `${stats.min.toFixed(1)} / ${stats.max > 0 ? '+' : ''}${stats.max.toFixed(1)}`
                    : `${stats.min.toFixed(meta.decimals)} / ${stats.max.toFixed(meta.decimals)}`
                  : '—'}{' '}
                <small>{meta.units}</small>
              </>
            ) : (
              <>
                {stats?.max.toFixed(meta.decimals) ?? '—'}{' '}
                <small>
                  {meta.units}
                  {isMaxZ && scan.maxz?.storm_peak_height_km != null
                    ? ` · at ${scan.maxz.storm_peak_height_km} km`
                    : ''}
                </small>
              </>
            )}
          </strong>
        </div>
        {dualPol ? (
          <div>
            <span>
              {kind === 'zdr'
                ? 'Mean ZDR'
                : kind === 'kdp'
                  ? 'Mean KDP'
                  : kind === 'rhohv'
                    ? 'Mean ρHV'
                    : 'Mean radial velocity'}
            </span>
            <strong>
              {stats?.mean.toFixed(kind === 'rhohv' ? meta.decimals : 2) ?? '—'}{' '}
              <small>
                {meta.units} ·{' '}
                {kind === 'vel' && scan?.nyquist_velocity
                  ? `Nyquist ±${scan.nyquist_velocity} m/s`
                  : meta.note}
              </small>
            </strong>
          </div>
        ) : isMaxZ && state.field !== 'rainfall' ? (
          <div>
            <span>Echo top (≥ 18 dBZ)</span>
            <strong>
              {scan.maxz?.echo_top_18_km != null ? scan.maxz.echo_top_18_km.toFixed(1) : '—'}{' '}
              <small>
                km
                {scan.maxz?.echo_top_35_km != null ? ` · ≥35 dBZ: ${scan.maxz.echo_top_35_km} km` : ''}
              </small>
            </strong>
          </div>
        ) : (
          <div>
            <span>Peak rain rate</span>
            <strong>
              {peakRate?.toFixed(1) ?? '—'}{' '}
              <small>
                mm/hr · Z={state.a}R^{state.b}
              </small>
            </strong>
          </div>
        )}
        <div>
          <span>
            {state.threshold !== null
              ? `${kind === 'vel' ? 'Wind area |v|' : 'Echo area'} ≥ ${state.threshold} ${meta.units}`
              : 'Valid gates'}
          </span>
          <strong>
            {state.threshold !== null ? (
              <>
                {Math.round(stats?.areaKm2 ?? 0).toLocaleString()} <small>km²</small>
              </>
            ) : (
              (stats?.count.toLocaleString() ?? '—')
            )}
          </strong>
        </div>
      </div>
      <div className="insight-grid">
        <section className="insight-card" aria-labelledby="pin-title">
          <header>
            <h2 id="pin-title">
              <MapPin size={15} /> Pinned gate
            </h2>
            {state.pin && (
              <button
                className="icon-button"
                aria-label="Clear pinned gate"
                onClick={() => set({ pin: null })}
              >
                <X size={14} />
              </button>
            )}
          </header>
          {state.pin && scan ? (
            <>
              <p className="insight-meta">
                {state.pin.az.toFixed(1)}° / {state.pin.range.toFixed(1)} km ·{' '}
                {isMaxZ
                  ? pinPeakH != null
                    ? `Max Z ${pinVal != null ? `${transform(pinVal).toFixed(1)} ${units} · ` : ''}peak at ${pinPeakH.toFixed(2)} km${pinPeakEl != null ? ` (${pinPeakEl.toFixed(1)}°)` : ''}`
                    : 'No echo in column'
                  : `beam ${beamHeight(state.pin.range, scan.elevation).toFixed(2)} km above antenna`}
              </p>
              {day && !dualPol && (
                <p className="insight-meta">Whole day · lowest-sweep product (0.5°, 1° × 600 m)</p>
              )}
              {demo || (day && !dualPol) ? (
                <TimeSeries
                  points={series}
                  units={units}
                  current={state.time}
                  onSelect={(time) => set({ time })}
                />
              ) : (
                <p className="insight-empty">
                  {series[0]?.value == null
                    ? 'No data'
                    : kind === 'rhohv'
                      ? `Correlation Coefficient (ρHV): ${series[0].value.toFixed(meta.decimals)}`
                      : `${series[0].value.toFixed(meta.decimals)} ${units}${
                          kind === 'vel' && series[0].value !== 0
                            ? series[0].value < 0
                              ? ' (inbound)'
                              : ' (outbound)'
                            : ''
                        }`}{' '}
                  in this sweep.{' '}
                  {day && dualPol
                    ? 'Whole-day gate time series is stored for DBZ; switch to DBZ to plot the day history.'
                    : 'A time series needs a timestamped sequence of co-registered scans.'}
                </p>
              )}
            </>
          ) : (
            <p className="insight-empty">
              Click the plot (or focus it and press Enter) to pin a gate. You will see{' '}
              {kind === 'zdr'
                ? 'its differential reflectivity (dB)'
                : kind === 'kdp'
                  ? 'its specific differential phase (°/km)'
                  : kind === 'rhohv'
                    ? 'its correlation coefficient (ρHV)'
                    : kind === 'vel'
                      ? 'its radial Doppler velocity (m/s)'
                      : `how its ${units === 'dBZ' ? 'reflectivity' : 'rain rate'} changes through time`}
              , and the cross-section will follow its azimuth.
            </p>
          )}
        </section>
        <section className="insight-card" aria-labelledby="dist-title">
          <header>
            <h2 id="dist-title">{isMaxZ ? 'Column max Z distribution' : dist.title}</h2>
            <span className="insight-meta">{dist.binLabel}</span>
          </header>
          {scan ? (
            <Histogram
              bins={bins}
              threshold={state.threshold}
              absThreshold={absThreshold}
              units={meta.units}
              min={dist.lo}
              max={kind === 'dbz' ? 60 : dist.hi}
              palette={kind === 'vel' ? VELOCITY_PALETTE : undefined}
              label={dist.title}
            />
          ) : (
            <p className="insight-empty">No scan.</p>
          )}
          <p className="insight-meta">
            Mean {stats?.mean.toFixed(kind === 'rhohv' ? meta.decimals : dualPol ? 2 : 1) ?? '—'} {meta.units}{' '}
            · {stats?.coverage.toFixed(0) ?? '—'}% of gates carry echo
          </p>
        </section>
      </div>
    </>
  );
}
