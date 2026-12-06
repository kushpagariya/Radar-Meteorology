import { useEffect, useMemo, useState } from 'react';
import { MapPin, X } from 'lucide-react';
import { Histogram, TimeSeries } from '../charts';
import {
  beamHeight,
  demoScan,
  histogram,
  nearestGate,
  PHIDP_PALETTE,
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
  const [distScope, setDistScope] = useState<'all' | 'echo'>('all');
  const rhoMeta = kind === 'rhohv' ? scan?.rhohv : undefined;
  const hasEchoDist = kind === 'rhohv' && Boolean(rhoMeta?.dbz_valid);
  const activeEchoScope = hasEchoDist && distScope === 'echo';
  const stats = useMemo(
    () => (scan ? scanStats(scan, state.threshold, absThreshold, kind === 'phidp') : null),
    [scan, state.threshold, absThreshold, kind],
  );
  const bins = useMemo(
    () =>
      scan
        ? histogram(
            scan,
            dist.binSize,
            dist.lo,
            dist.hi,
            activeEchoScope ? (ai, ri) => scan.rhohv!.dbz_valid![ai]?.[ri] === 1 : undefined,
          )
        : [],
    [scan, dist, activeEchoScope],
  );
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
  const pinIdx = state.pin && scan ? nearestGate(scan, state.pin) : null;
  const pinPeakH = isMaxZ && pinIdx ? (scan?.peak_heights?.[pinIdx.ai]?.[pinIdx.ri] ?? null) : null;
  const pinPeakEl = isMaxZ && pinIdx ? (scan?.peak_elevations?.[pinIdx.ai]?.[pinIdx.ri] ?? null) : null;
  const pinVal = state.pin && scan && isMaxZ ? valueAt(scan, state.pin) : null;
  const pinIsBgZero =
    kind === 'rhohv' &&
    pinIdx != null &&
    scan?.values[pinIdx.ai]?.[pinIdx.ri] === 0 &&
    scan.rhohv?.dbz_valid?.[pinIdx.ai]?.[pinIdx.ri] === 0;
  const rhoAll = rhoMeta?.all;
  const rhoEcho = rhoMeta?.dbz_echo;
  const rho20 = rhoMeta?.dbz_20;
  const rhoZeroPct =
    rhoAll && rhoAll.count > 0 ? ((rhoAll.zero_count / rhoAll.count) * 100).toFixed(1) : null;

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
                : kind === 'phidp'
                  ? 'Maximum differential phase'
                  : kind === 'rhohv'
                    ? 'Overall ρHV (all decoded gates)'
                    : kind === 'vel'
                      ? 'Velocity range (min / max)'
                      : isMaxZ
                        ? 'Column max Z'
                        : 'Maximum reflectivity'}
          </span>
          <strong>
            {kind === 'vel' || kind === 'rhohv' ? (
              <>
                {kind === 'rhohv' && rhoAll
                  ? `${rhoAll.min?.toFixed(meta.decimals) ?? '—'} – ${rhoAll.max?.toFixed(meta.decimals) ?? '—'}`
                  : stats
                    ? kind === 'vel'
                      ? `${stats.min.toFixed(1)} / ${stats.max > 0 ? '+' : ''}${stats.max.toFixed(1)}`
                      : `${stats.min.toFixed(meta.decimals)} / ${stats.max.toFixed(meta.decimals)}`
                    : '—'}{' '}
                <small>
                  {meta.units}
                  {kind === 'rhohv' && (rhoAll?.mean != null || stats)
                    ? ` · mean ${(rhoAll?.mean ?? stats!.mean).toFixed(meta.decimals)}`
                    : ''}
                </small>
              </>
            ) : (
              <>
                {stats?.max.toFixed(meta.decimals) ?? '—'}{' '}
                <small>
                  {meta.units}
                  {kind === 'phidp' && stats ? ` · min ${stats.min.toFixed(meta.decimals)}°` : ''}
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
                  : kind === 'phidp'
                    ? 'Mean differential phase'
                    : kind === 'rhohv'
                      ? rhoEcho
                        ? 'Mean ρHV (valid DBZ echoes)'
                        : 'Overall mean ρHV (all gates)'
                      : 'Mean radial velocity'}
            </span>
            <strong>
              {kind === 'rhohv' && rhoEcho
                ? `${rhoEcho.mean?.toFixed(meta.decimals) ?? '—'}`
                : `${stats?.mean.toFixed(kind === 'rhohv' || kind === 'phidp' ? meta.decimals : 2) ?? '—'}`}{' '}
              <small>
                {meta.units} ·{' '}
                {kind === 'rhohv' && rhoEcho
                  ? `med ${rhoEcho.median?.toFixed(meta.decimals) ?? '—'}${
                      rho20?.mean != null
                        ? ` · DBZ ≥ 20: ${rho20.mean.toFixed(meta.decimals)} (med ${rho20.median?.toFixed(meta.decimals) ?? '—'})`
                        : ''
                    }`
                  : kind === 'phidp' && stats
                    ? `med ${stats.median.toFixed(meta.decimals)}° · ${stats.circular ? 'circular mean (mod 180°)' : meta.note}`
                    : kind === 'vel' && scan?.nyquist_velocity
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
              ? `${kind === 'vel' ? 'Wind area |v|' : kind === 'phidp' ? 'Phase area ΦDP' : 'Echo area'} ≥ ${state.threshold} ${meta.units}`
              : kind === 'rhohv'
                ? 'Valid RHOHV gates'
                : kind === 'phidp'
                  ? 'Valid PHIDP gates'
                  : 'Valid gates'}
          </span>
          <strong>
            {state.threshold !== null ? (
              <>
                {Math.round(stats?.areaKm2 ?? 0).toLocaleString()} <small>km²</small>
              </>
            ) : kind === 'rhohv' && rhoAll ? (
              <>
                {rhoAll.count.toLocaleString()}{' '}
                <small>
                  · {rhoAll.zero_count.toLocaleString()} zeros ({rhoZeroPct}%) ·{' '}
                  {rhoAll.nonzero_count.toLocaleString()} &gt; 0
                </small>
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
                      ? `Correlation Coefficient (ρHV): ${series[0].value.toFixed(meta.decimals)}${pinIsBgZero ? ' (background · no DBZ echo)' : ''}`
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
                  : kind === 'phidp'
                    ? 'its differential phase (°)'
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
            {hasEchoDist ? (
              <div className="segmented" role="group" aria-label="RHOHV histogram population">
                <button aria-pressed={!activeEchoScope} onClick={() => setDistScope('all')}>
                  All gates
                </button>
                <button aria-pressed={activeEchoScope} onClick={() => setDistScope('echo')}>
                  DBZ echoes
                </button>
              </div>
            ) : (
              <span className="insight-meta">{dist.binLabel}</span>
            )}
          </header>
          {scan ? (
            <Histogram
              bins={bins}
              threshold={state.threshold}
              absThreshold={absThreshold}
              units={meta.units}
              min={dist.lo}
              max={kind === 'dbz' ? 60 : dist.hi}
              palette={kind === 'vel' ? VELOCITY_PALETTE : kind === 'phidp' ? PHIDP_PALETTE : undefined}
              label={
                kind === 'rhohv'
                  ? activeEchoScope
                    ? `${dist.title} (valid DBZ echo gates)`
                    : `${dist.title} (all decoded gates)`
                  : dist.title
              }
            />
          ) : (
            <p className="insight-empty">No scan.</p>
          )}
          <p className="insight-meta">
            {kind === 'rhohv' && rhoAll ? (
              activeEchoScope && rhoEcho ? (
                <>
                  Valid {rhoMeta?.source_dbz_field ?? 'DBZ'} echo gates ({rhoEcho.count.toLocaleString()}{' '}
                  full-sweep) · mean {rhoEcho.mean?.toFixed(meta.decimals) ?? '—'} · median{' '}
                  {rhoEcho.median?.toFixed(meta.decimals) ?? '—'} ({dist.binLabel})
                </>
              ) : (
                <>
                  All decoded gates ({rhoAll.count.toLocaleString()} full-sweep) · overall mean{' '}
                  {rhoAll.mean?.toFixed(meta.decimals) ?? '—'} · {rhoZeroPct}% zero/no-echo ({dist.binLabel})
                </>
              )
            ) : (
              <>
                Mean{' '}
                {stats?.mean.toFixed(
                  kind === 'rhohv' || kind === 'phidp' ? meta.decimals : dualPol ? 2 : 1,
                ) ?? '—'}{' '}
                {meta.units} · {stats?.coverage.toFixed(0) ?? '—'}% of gates{' '}
                {kind === 'phidp' ? 'have valid phase' : 'carry echo'}
              </>
            )}
          </p>
        </section>
      </div>
    </>
  );
}
