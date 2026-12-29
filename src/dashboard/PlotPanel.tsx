import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  CloudRain,
  GitCompare,
  Layers,
  LoaderCircle,
  Map,
  Maximize2,
  Minimize2,
  Play,
  Radar,
  Rows3,
  Square,
} from 'lucide-react';
import Plot from '../Plot';
import RegionalMap from '../RegionalMap';
import { CrossSection, QvpChart } from '../charts';
import {
  accumulate,
  dbzRedAt,
  DEMO_ELEVATIONS,
  demoMaxZ,
  demoQvp,
  demoScan,
  differenceScan,
  DIVERGING,
  isPpiDbzPalette,
  PALETTE,
  PHIDP_PALETTE,
  PPI_DBZ_PALETTES,
  POLAR_META,
  steppedGradient,
  TIMES,
  VELOCITY_PALETTE,
  type ArchiveCatalog,
  type PolarKind,
  type QvpData,
  type Scan,
} from '../data';
import { boundaryTag, clockIn, useTimeZone } from './timeZone';
import DayStrip from './DayStrip';
import { archiveMaxzUrl, archiveSweepUrl, fetchScanCached, getCachedScan } from './scanCache';
import { dayOf, isDay, type View, type ViewState } from './state';
import type { Uploaded } from './useBackend';

const TABS: { id: View; label: string; icon: typeof Radar }[] = [
  { id: 'ppi', label: 'PPI', icon: Radar },
  { id: 'map', label: 'Regional map', icon: Map },
  { id: 'section', label: 'Cross-section', icon: Rows3 },
  { id: 'maxz', label: 'Max Z', icon: Layers },
  { id: 'qvp', label: 'QVP', icon: Activity },
  { id: 'compare', label: 'Compare', icon: GitCompare },
  { id: 'accum', label: 'Accumulation', icon: CloudRain },
];
/** Shared empty list: a fresh [] per render would re-trigger effects that report sweeps upward. */
const NO_SCANS: Scan[] = [];
export const DIFF_SCALE = POLAR_META.dbz.diffScale;
export const ZDR_DIFF_SCALE = POLAR_META.zdr.diffScale;
export const KDP_DIFF_SCALE = POLAR_META.kdp.diffScale;
export const PHIDP_DIFF_SCALE = POLAR_META.phidp.diffScale;
export const VEL_DIFF_SCALE = POLAR_META.vel.diffScale;
export const RHOHV_DIFF_SCALE = POLAR_META.rhohv.diffScale;
export const ACCUM_WINDOWS = [1, 3, 6, 24];

/** Accumulation colour scale: 12 equal steps up to a round maximum that fits the data. */
export function accumScale(scan: Scan | null) {
  let top = 0;
  scan?.values.forEach((row) => row.forEach((v) => (v !== null && v > top ? (top = v) : 0)));
  const steps = [12, 24, 48, 96, 192, 384];
  return { min: 0, max: steps.find((s) => s >= top * 0.9) ?? 384 };
}

type Accum = {
  scan: Scan;
  engine: 'python' | 'browser';
  gaps: number;
  periodHours: number;
  label: string;
  /** Observed window, formatted at render time so it follows the UTC/IST toggle. */
  window?: { start: string; end: string; volumes: number };
};

function fetchJson<T>(url: string, signal: AbortSignal): Promise<T> {
  return fetch(url, { signal }).then(async (r) => {
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || `Request failed (${r.status})`);
    return r.json();
  });
}

/** Demonstration accumulation: Python service when connected, browser otherwise. */
function demoAccumulation(
  elevation: number,
  a: number,
  b: number,
  service: boolean,
  signal: AbortSignal,
): Promise<Accum> {
  const scans = TIMES.map((_, i) => demoScan(i, elevation));
  const base = scans[scans.length - 1];
  const wrap = (
    values: (number | null)[][],
    engine: Accum['engine'],
    gaps: number,
    periodHours: number,
  ): Accum => ({
    scan: {
      ...base,
      id: `accum-${elevation}-${a}-${b}`,
      timestamp: `${scans[0].timestamp} – ${base.timestamp}`,
      values,
      field: 'accumulation',
      units: 'mm',
    },
    engine,
    gaps,
    periodHours,
    label: `${TIMES.length} illustrative scans`,
  });
  const browser = () => {
    const r = accumulate(scans, a, b);
    return wrap(r.values, 'browser', r.gaps.length, r.periodHours);
  };
  if (!service) return Promise.resolve(browser());
  const rate = (v: number | null) => (v === null ? 0 : Math.pow(Math.pow(10, v / 10) / a, 1 / b));
  return fetch('/api/accumulation', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({
      samples: scans.map((s) => ({ timestamp: s.timestamp, rates: s.values.flat().map(rate) })),
      max_gap_minutes: 15,
    }),
  })
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error('accumulation failed'))))
    .then((data: { accumulated_mm: (number | null)[]; excluded_gaps: unknown[]; period_hours: number }) => {
      const cols = base.ranges.length;
      const values = base.azimuths.map((_, ai) =>
        base.ranges.map((_, ri) => {
          const v = data.accumulated_mm[ai * cols + ri];
          return v === null || v < 0.01 ? null : Math.round(v * 100) / 100;
        }),
      );
      return wrap(values, 'python', data.excluded_gaps.length, data.period_hours);
    })
    .catch((e) => (e.name === 'AbortError' ? Promise.reject(e) : browser()));
}

type ArchiveAccum = Scan & {
  accumulation: {
    period_hours: number;
    excluded_gaps: unknown[];
    start: string;
    end: string;
    max_mm: number;
  };
};

/** Runs an async loader for the current inputs; keeps the last good result while the next one loads. */
function useLoader<T>(
  enabled: boolean,
  key: string,
  load: (signal: AbortSignal) => Promise<T>,
  peek?: () => T | undefined,
) {
  const [state, setState] = useState<{ key: string; value: T | null; error: string; loading: boolean }>({
    key: '',
    value: null,
    error: '',
    loading: false,
  });
  useEffect(() => {
    if (!enabled) return;
    const hit = peek?.();
    if (hit !== undefined) {
      setState({ key, value: hit, error: '', loading: false });
      return;
    }
    const controller = new AbortController();
    setState((s) => ({ ...s, loading: true, error: '' }));
    load(controller.signal)
      .then((value) => setState({ key, value, error: '', loading: false }))
      .catch((e) => {
        if (e.name !== 'AbortError')
          setState((s) => ({ ...s, error: e.message || String(e), loading: false }));
      });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, key]);
  return {
    value: enabled ? state.value : null,
    fresh: state.key === key,
    error: state.error,
    loading: state.loading,
  };
}

export function Colorbar({
  label,
  units,
  min,
  max,
  palette,
}: {
  label: string;
  units: string;
  min: number;
  max: number;
  palette: string[];
}) {
  const redAt = palette === PALETTE ? dbzRedAt(units) : undefined;
  const anchored = redAt !== undefined && min < redAt && max > redAt;
  const span = max - min;
  const ppi = isPpiDbzPalette(palette);
  const edges = ppi
    ? palette.length - 1
    : anchored
      ? ([6, 5, 4].find((e) => Number.isInteger(span / e)) ?? 4)
      : min === -max && palette.length === 12
        ? 4
        : span > 0 && span <= 2 && Number.isInteger(span * 5)
          ? 5
          : palette.length / 2;

  let ticks: { value: number; pct: number; anchor?: boolean }[] = Array.from(
    { length: edges + 1 },
    (_, i) => ({
      value: Number((min + (span * i) / edges).toFixed(1)),
      pct: (i / edges) * 100,
    }),
  );

  if (anchored && span > 0) {
    const redPct = ((redAt - min) / span) * 100;
    let hasAnchor = false;
    ticks = ticks
      .map((t) => {
        if (Math.abs(t.value - redAt) < 1e-6) {
          hasAnchor = true;
          return { ...t, anchor: true };
        }
        return t;
      })
      .filter((t, i, arr) => i === 0 || i === arr.length - 1 || t.anchor || Math.abs(t.pct - redPct) >= 7.5);
    if (!hasAnchor && redPct >= 8 && redPct <= 92) {
      ticks.push({ value: redAt, pct: redPct, anchor: true });
      ticks.sort((a, b) => a.pct - b.pct);
    }
  }

  return (
    <div className="colorbar-row">
      <span>{label}</span>
      <div className="colorbar-group">
        <div className="colorbar" style={{ background: steppedGradient(palette, min, max, redAt) }} />
        <div className={anchored ? 'colorbar-ticks colorbar-ticks-anchored' : 'colorbar-ticks'}>
          {ticks.map((t) => (
            <span
              key={`${t.value}-${t.pct}`}
              className={[
                anchored && t.pct === 0 ? 'colorbar-tick-start' : '',
                anchored && t.pct === 100 ? 'colorbar-tick-end' : '',
                t.anchor ? 'colorbar-tick-anchor' : '',
              ]
                .filter(Boolean)
                .join(' ')}
              style={
                ppi
                  ? { flex: 1, textAlign: 'center' }
                  : anchored && t.pct < 100
                    ? { left: `${t.pct}%` }
                    : undefined
              }
            >
              {ppi && t.pct === 100 ? '≥' : ''}
              {t.value}
            </span>
          ))}
        </div>
      </div>
      <span>{units}</span>
    </div>
  );
}

type Props = {
  state: ViewState;
  set: (patch: Partial<ViewState>) => void;
  scan: Scan | null;
  upload: Uploaded | undefined;
  catalog: ArchiveCatalog | null;
  sourceField: string;
  kind: PolarKind;
  sweepIndex: number;
  busy: boolean;
  service: boolean;
  transform: (v: number) => number;
  units: string;
  playing: boolean;
  setPlaying: (v: boolean) => void;
  onUseDemo: () => void;
  onSelectDbz: () => void;
  onMethods: () => void;
  canvasRef: React.RefObject<HTMLCanvasElement | null>;
  /** Reports the scan actually on screen when it differs from the source scan (difference, accumulation). */
  onDisplayed: (s: Scan | null) => void;
  onQvp?: (q: QvpData | null) => void;
  onSweeps: (s: Scan[]) => void;
  /** True while the active view is still loading; playback waits for it. */
  onBusy: (busy: boolean) => void;
  toolbarAction?: React.ReactNode;
};

export default function PlotPanel(props: Props) {
  const {
    state,
    set,
    scan,
    upload,
    catalog,
    kind,
    sweepIndex,
    busy,
    service,
    transform,
    units,
    playing,
    setPlaying,
    canvasRef,
  } = props;
  const demo = state.source === 'demo';
  const day = isDay(state.source) && catalog ? dayOf(state.source) : null;
  const tz = useTimeZone();
  const sequence = demo || !!day;
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const available = (v: View) => sequence || (v !== 'compare' && v !== 'accum');
  const field = props.sourceField || 'DBZ';

  // --- Cross-section sweeps -------------------------------------------------------------------------
  const demoSweeps = useMemo(
    () => (demo && state.view === 'section' ? DEMO_ELEVATIONS.map((e) => demoScan(state.time, e)) : NO_SCANS),
    [demo, state.view, state.time],
  );
  const sectionUrls =
    !demo && state.view === 'section' && (!!day || (!!upload && !!props.sourceField))
      ? day
        ? catalog!.fixed_angles.map((_, i) => archiveSweepUrl(day, state.time, field, i))
        : Array.from(
            { length: Math.min(12, upload!.sweeps) },
            (_, i) =>
              `/api/files/${upload!.id}/scan?field=${encodeURIComponent(props.sourceField)}&sweep=${i}`,
          )
      : [];
  const remoteSweeps = useLoader<Scan[]>(
    sectionUrls.length > 0,
    day ? `day|${day}|${state.time}|${field}` : `up|${upload?.id}|${props.sourceField}`,
    (signal) =>
      Promise.all(
        sectionUrls.map((u) =>
          fetchScanCached(u, signal).catch((e) => (e.name === 'AbortError' ? Promise.reject(e) : null)),
        ),
      ).then((all) => (all.filter(Boolean) as Scan[]).sort((x, y) => x.elevation - y.elevation)),
    () => {
      const hits = sectionUrls.map(getCachedScan);
      return hits.every((h): h is Scan => Boolean(h))
        ? [...hits].sort((x, y) => x.elevation - y.elevation)
        : undefined;
    },
  );
  const sweeps = demo ? demoSweeps : (remoteSweeps.value ?? NO_SCANS);
  const { onSweeps, onDisplayed, onBusy } = props;
  useEffect(() => onSweeps(state.view === 'section' ? sweeps : NO_SCANS), [sweeps, state.view, onSweeps]);

  // --- Comparison ------------------------------------------------------------------------------------
  const compareTime = day ? Math.min(state.compareTime, catalog!.volumes.length - 1) : state.compareTime;
  const dualPol = kind !== 'dbz';
  const compareLeftUrl = day
    ? dualPol
      ? archiveSweepUrl(day, compareTime, field, sweepIndex)
      : `/api/archive/${day}/volumes/${compareTime}/product`
    : '';
  const compareRightUrl = day
    ? dualPol
      ? archiveSweepUrl(day, state.time, field, sweepIndex)
      : `/api/archive/${day}/volumes/${state.time}/product`
    : '';
  const products = useLoader<[Scan, Scan]>(
    state.view === 'compare' && !!day,
    `${day}|${compareTime}|${state.time}|${dualPol ? field : 'DBZ_PRODUCT'}|${dualPol ? sweepIndex : 0}`,
    (signal) =>
      Promise.all([fetchScanCached(compareLeftUrl, signal), fetchScanCached(compareRightUrl, signal)]),
    () => {
      const left = getCachedScan(compareLeftUrl);
      const right = getCachedScan(compareRightUrl);
      return left && right ? [left, right] : undefined;
    },
  );
  const pair: [Scan, Scan] | null =
    demo && state.view === 'compare'
      ? [demoScan(compareTime, state.elevation), scan!]
      : (products.value ?? null);
  const diff = useMemo(
    () => (pair && state.compareMode === 'diff' ? differenceScan(pair[0], pair[1]) : null),
    [pair?.[0], pair?.[1], state.compareMode],
  ); // eslint-disable-line react-hooks/exhaustive-deps

  // --- Accumulation ----------------------------------------------------------------------------------
  const accWindow = useMemo(() => {
    if (!day) return null;
    const vols = catalog!.volumes;
    const end = Math.max(1, state.time);
    const from = Date.parse(vols[end].start) - state.win * 3600000;
    let start = state.win >= 24 ? 0 : vols.findIndex((v) => Date.parse(v.start) >= from - 60000);
    if (start < 0 || start >= end) start = end - 1;
    return { start, end };
  }, [day, catalog, state.time, state.win]);
  const accum = useLoader<Accum>(
    state.view === 'accum' && sequence,
    day
      ? `day|${day}|${accWindow?.start}|${accWindow?.end}|${state.a}|${state.b}`
      : `demo|${state.elevation}|${state.a}|${state.b}|${service}`,
    (signal) =>
      day
        ? fetchJson<ArchiveAccum>(
            `/api/archive/${day}/accumulation?a=${state.a}&b=${state.b}&start=${accWindow!.start}&end=${accWindow!.end}`,
            signal,
          ).then((s) => ({
            scan: s,
            engine: 'python' as const,
            gaps: s.accumulation.excluded_gaps.length,
            periodHours: s.accumulation.period_hours,
            label: '',
            window: {
              start: s.accumulation.start,
              end: s.accumulation.end,
              volumes: accWindow!.end - accWindow!.start + 1,
            },
          }))
        : demoAccumulation(state.elevation, state.a, state.b, service, signal),
  );

  // --- Max Z composite -------------------------------------------------------------------------------
  const maxzUrl =
    !demo && state.view === 'maxz' && kind === 'dbz'
      ? day
        ? archiveMaxzUrl(day, state.time, field)
        : upload && props.sourceField
          ? `/api/files/${upload.id}/maxz?field=${encodeURIComponent(props.sourceField)}`
          : ''
      : '';
  const maxZLoader = useLoader<Scan>(
    Boolean(maxzUrl),
    day ? `maxz|${day}|${state.time}|${field}` : `maxz|up|${upload?.id}|${props.sourceField}`,
    (signal) => fetchScanCached(maxzUrl, signal),
    () => (maxzUrl ? getCachedScan(maxzUrl) : undefined),
  );
  const maxzScan = demo ? (state.view === 'maxz' ? demoMaxZ(state.time) : null) : maxZLoader.value;

  const defaultQvpSweep = useMemo(() => {
    if (day && catalog?.fixed_angles.length) {
      return catalog.fixed_angles.reduce(
        (best, el, i) => (Math.abs(el - 12) < Math.abs(catalog.fixed_angles[best] - 12) ? i : best),
        0,
      );
    }
    return Math.max(0, (upload?.sweeps ?? 1) - 1);
  }, [day, catalog, upload?.sweeps]);
  const [qvpSweep, setQvpSweep] = useState<number | null>(null);
  useEffect(() => setQvpSweep(null), [day, upload?.id]);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    if (!expanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setExpanded(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [expanded]);
  const activeQvpSweep = qvpSweep ?? defaultQvpSweep;

  // --- QVP (Quasi-Vertical Profile) ------------------------------------------------------------------
  const qvpLoader = useLoader<QvpData>(
    !demo && state.view === 'qvp' && (!!day || (!!upload && !!props.sourceField)),
    day
      ? `qvp|${day}|${field}|${activeQvpSweep}`
      : `qvp|up|${upload?.id}|${props.sourceField}|${activeQvpSweep}`,
    (signal) =>
      fetchJson<QvpData>(
        day
          ? `/api/archive/${day}/qvp?field=${field}&sweep=${activeQvpSweep}`
          : `/api/files/${upload!.id}/qvp?field=${encodeURIComponent(props.sourceField)}&sweep=${activeQvpSweep}`,
        signal,
      ),
  );
  const qvpData = demo
    ? state.view === 'qvp'
      ? demoQvp(DEMO_ELEVATIONS[DEMO_ELEVATIONS.length - 1])
      : null
    : qvpLoader.value;
  const { onQvp } = props;
  useEffect(() => onQvp?.(state.view === 'qvp' ? qvpData : null), [qvpData, state.view, onQvp]);

  const displayed =
    state.view === 'accum'
      ? (accum.value?.scan ?? null)
      : state.view === 'maxz'
        ? kind === 'dbz'
          ? maxzScan
          : null
        : state.view === 'compare' && state.compareMode === 'diff'
          ? diff
          : null;
  useEffect(() => onDisplayed(displayed), [displayed, onDisplayed]);

  const sectionAz = state.pin?.az ?? 270;
  const palette =
    state.view === 'ppi' && units === 'dBZ'
      ? PPI_DBZ_PALETTES[state.ppiPalette].colors
      : kind === 'vel'
        ? VELOCITY_PALETTE
        : kind === 'phidp'
          ? PHIDP_PALETTE
          : PALETTE;
  const absThreshold = kind === 'vel';
  const meta = POLAR_META[kind];
  const fieldLabel =
    kind === 'phidp'
      ? 'Differential Phase (ΦDP) – Degrees (°)'
      : kind !== 'dbz'
        ? meta.label
        : state.field === 'reflectivity'
          ? 'Reflectivity'
          : 'Rainfall rate';
  const timeLabel = (i: number) =>
    day
      ? `${clockIn(tz, catalog!.volumes[i].start)}${boundaryTag(tz, catalog!.volumes[i].start, catalog!.date)}`
      : clockIn(tz, `2026-07-15T${TIMES[i]}:00Z`);

  function onTabKey(e: React.KeyboardEvent, i: number) {
    const dir = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!dir) return;
    e.preventDefault();
    let j = i;
    do j = (j + dir + TABS.length) % TABS.length;
    while (!available(TABS[j].id));
    set({ view: TABS[j].id });
    tabRefs.current[j]?.focus();
  }

  const loading =
    busy ||
    (state.view === 'section' && remoteSweeps.loading && !remoteSweeps.value) ||
    (state.view === 'maxz' && kind === 'dbz' && maxZLoader.loading && !maxZLoader.value) ||
    (state.view === 'qvp' && qvpLoader.loading && !qvpLoader.value) ||
    (state.view === 'accum' && accum.loading && !accum.value) ||
    (state.view === 'compare' && products.loading && !products.value);
  const viewBusy =
    (state.view === 'section' && remoteSweeps.loading) ||
    (state.view === 'maxz' && kind === 'dbz' && maxZLoader.loading) ||
    (state.view === 'qvp' && qvpLoader.loading) ||
    (state.view === 'accum' && accum.loading) ||
    (state.view === 'compare' && products.loading);
  useEffect(() => onBusy(viewBusy), [viewBusy, onBusy]);
  const error =
    state.view === 'section'
      ? remoteSweeps.error
      : state.view === 'maxz' && kind === 'dbz'
        ? maxZLoader.error
        : state.view === 'qvp'
          ? qvpLoader.error
          : state.view === 'accum'
            ? accum.error
            : state.view === 'compare'
              ? products.error
              : '';

  let body: React.ReactNode;
  let legend = { label: fieldLabel, units, min: state.min, max: state.max, palette };
  let footnote: React.ReactNode = null;

  if (loading) {
    body = (
      <div className="plot-empty">
        <LoaderCircle className="spin" size={26} />
        <h3>
          {state.view === 'accum'
            ? 'Integrating rainfall'
            : state.view === 'section'
              ? 'Reading every sweep in this volume'
              : state.view === 'maxz'
                ? 'Computing column-maximum reflectivity'
                : state.view === 'qvp'
                  ? 'Computing Quasi-Vertical Profile'
                  : 'Reading the selected sweep'}
        </h3>
        <p>
          {state.view === 'accum'
            ? 'Summing rates across the scan sequence.'
            : state.view === 'maxz'
              ? 'Projecting all PPI sweeps onto a common ground-range grid.'
              : state.view === 'qvp'
                ? 'Averaging 360° rays by height across scans (first load caches for instant replay).'
                : 'Decoding radar sweep from the source volume.'}
        </p>
      </div>
    );
  } else if (error) {
    body = (
      <div className="plot-empty">
        <Radar size={30} />
        <h3>This view could not be produced</h3>
        <p>{error}</p>
      </div>
    );
  } else if (!scan) {
    body = (
      <div className="plot-empty">
        <Radar size={35} />
        <h3>No supported scan loaded</h3>
        <p>Choose another field, or open other data from the Data library.</p>
        <button className="btn btn-outline" onClick={props.onUseDemo}>
          Open Data library
        </button>
      </div>
    );
  } else if (!available(state.view)) {
    body = (
      <div className="plot-empty">
        <GitCompare size={30} />
        <h3>Needs a co-registered scan sequence</h3>
        <p>
          Comparison and accumulation require several timestamped scans on the same polar grid. A single
          uploaded sweep cannot provide that.
        </p>
        <button className="btn btn-outline" onClick={() => set({ view: 'ppi' })}>
          Back to PPI
        </button>
      </div>
    );
  } else if (state.view === 'section') {
    body = sweeps.length ? (
      <CrossSection
        sweeps={sweeps}
        azimuth={sectionAz}
        range={state.range}
        min={state.min}
        max={state.max}
        transform={transform}
        units={units}
        palette={palette}
        pinRange={state.pin?.range}
        beamwidth={catalog?.site.beamwidth_deg}
        canvasRef={canvasRef}
      />
    ) : (
      <div className="plot-empty">
        <Rows3 size={30} />
        <h3>No sweeps could be read</h3>
        <p>The cross-section needs at least one supported PPI sweep.</p>
      </div>
    );
    footnote = (
      <div className="view-controls">
        <label>
          Azimuth <span className="control-unit">{sectionAz.toFixed(1)}°</span>
          <input
            type="range"
            min={0}
            max={359}
            step={1}
            value={Math.round(sectionAz)}
            onChange={(e) =>
              set({ pin: { az: Number(e.target.value), range: state.pin?.range ?? state.range / 2 } })
            }
          />
        </label>
        <p>
          Pin a gate on the PPI to choose the azimuth. Heights are above the antenna
          {catalog ? ` (${Math.round(catalog.site.altitude_m)} m above sea level)` : ''}.
        </p>
      </div>
    );
  } else if (state.view === 'maxz') {
    if (kind !== 'dbz') {
      body = (
        <div className="plot-empty">
          <Layers size={30} />
          <h3>Max Z requires a reflectivity field</h3>
          <p>
            Max Z computes column-maximum reflectivity (dBZ) across all elevation sweeps. Switch Radar field
            to DBZ to view the composite.
          </p>
          <button className="btn btn-outline" onClick={props.onSelectDbz}>
            Switch to DBZ
          </button>
        </div>
      );
    } else if (maxzScan) {
      legend = {
        label: state.field === 'rainfall' ? 'Column max rate' : 'Max Z',
        units,
        min: state.min,
        max: state.max,
        palette,
      };
      body = (
        <Plot
          scan={maxzScan}
          transform={transform}
          units={units}
          palette={palette}
          range={state.range}
          min={state.min}
          max={state.max}
          map={false}
          rings={state.rings}
          threshold={state.threshold}
          pin={state.pin}
          onPin={(pin) => set({ pin })}
          label={day ? `${catalog!.site.name} · Max Z · ${timeLabel(state.time)}` : 'Max Z composite'}
          canvasRef={canvasRef}
        />
      );
      if (maxzScan.maxz) {
        const mz = maxzScan.maxz;
        footnote = (
          <div className="rainfall-method">
            <strong>
              Column maximum across {mz.sweeps_used} sweeps ({mz.min_elevation_deg}°–{mz.max_elevation_deg}°).
            </strong>{' '}
            4/3 Earth ground-range projection ≤ {mz.max_height_km} km.
            {mz.storm_max_dbz !== null &&
              ` Peak ${mz.storm_max_dbz} dBZ${mz.storm_peak_height_km !== null ? ` at ${mz.storm_peak_height_km} km` : ''}.`}
            {mz.echo_top_18_km !== null && ` Echo top (≥ 18 dBZ): ${mz.echo_top_18_km} km.`}
            {mz.echo_top_35_km !== null && ` Core top (≥ 35 dBZ): ${mz.echo_top_35_km} km.`}
          </div>
        );
      }
    }
  } else if (state.view === 'qvp' && qvpData) {
    body = (
      <QvpChart
        qvp={qvpData}
        min={state.min}
        max={state.max}
        transform={transform}
        units={units}
        palette={palette}
        threshold={state.threshold}
        absThreshold={absThreshold}
        currentTime={state.time}
        altitudeM={catalog?.site.altitude_m}
        onSelectTime={(time) => set({ time })}
        canvasRef={canvasRef}
      />
    );
    const qs = qvpData.summary;
    footnote = (
      <>
        <div className="view-controls">
          <label>
            QVP elevation
            <select
              value={activeQvpSweep}
              disabled={demo}
              onChange={(e) => setQvpSweep(Number(e.target.value))}
            >
              {day && catalog ? (
                catalog.fixed_angles.map((el, i) => (
                  <option key={i} value={i}>
                    {el.toFixed(1)}°
                  </option>
                ))
              ) : demo ? (
                <option value={0}>{qvpData.elevation_deg.toFixed(1)}°</option>
              ) : (
                Array.from({ length: upload?.sweeps || 1 }, (_, i) => (
                  <option key={i} value={i}>
                    Sweep {i + 1}
                  </option>
                ))
              )}
            </select>
          </label>
          <p>
            {kind === 'phidp'
              ? 'Circular azimuthal mean across all rays (0.2 km height bins). High tilts (10°–20°) resolve melting layers best.'
              : 'Azimuthal mean across all rays (0.2 km height bins). High tilts (10°–20°) resolve melting layers best.'}
          </p>
        </div>
        <div className="rainfall-method">
          <strong>
            {qvpData.elevation_deg.toFixed(1)}° QVP · {qvpData.times.length} scan
            {qvpData.times.length === 1 ? '' : 's'}.
          </strong>{' '}
          {qs.peak_value !== null &&
            `Peak ${transform(qs.peak_value).toFixed(meta.decimals)} ${units} at ${qs.peak_height_km} km. `}
          {qs.mean_peak_height_km !== null &&
            `Mean profile peak at ${qs.mean_peak_height_km} km${catalog ? ` (${(qs.mean_peak_height_km + catalog.site.altitude_m / 1000).toFixed(1)} km ASL)` : ''}. `}
          {qs.max_echo_top_km !== null && `Max 10 dBZ height: ${qs.max_echo_top_km} km.`}
        </div>
      </>
    );
  } else if (state.view === 'compare' && pair) {
    const shortName = meta.shortName;
    const productNote = day
      ? dualPol
        ? ` · ${scan?.elevation.toFixed(1) ?? '0.5'}° ${shortName} sweep`
        : ' · lowest-sweep product'
      : '';
    if (state.compareMode === 'diff') {
      if (diff) {
        const diffScale = meta.diffScale;
        const diffUnits = meta.diffUnits;
        legend = { label: 'Change', units: diffUnits, ...diffScale, palette: DIVERGING };
        body = (
          <Plot
            scan={diff}
            units={diffUnits}
            palette={DIVERGING}
            {...diffScale}
            range={state.range}
            rings={state.rings}
            pin={state.pin}
            onPin={(pin) => set({ pin })}
            label={`Change ${timeLabel(compareTime)} → ${timeLabel(state.time)}${productNote}`}
            canvasRef={canvasRef}
          />
        );
      } else {
        body = (
          <div className="plot-empty">
            <GitCompare size={30} />
            <h3>Gate-by-gate difference needs matching rays</h3>
            <p>
              Raw {shortName} sweeps have slightly different ray azimuths between scans. Use Side by side to
              compare {shortName} across times, or switch to DBZ for co-registered difference.
            </p>
            <button className="btn btn-outline" onClick={() => set({ compareMode: 'side' })}>
              Side by side
            </button>
          </div>
        );
      }
    } else {
      body = (
        <div className="compare-grid">
          {[0, 1].map((k) => (
            <div key={k}>
              <span className="compare-label">
                {timeLabel(k ? state.time : compareTime)} · {k ? 'selected' : 'reference'}
              </span>
              <Plot
                scan={pair[k]}
                transform={transform}
                units={units}
                palette={palette}
                range={state.range}
                min={state.min}
                max={state.max}
                rings={state.rings}
                threshold={state.threshold}
                absThreshold={absThreshold}
                pin={state.pin}
                onPin={(pin) => set({ pin })}
                canvasRef={k ? canvasRef : undefined}
              />
            </div>
          ))}
        </div>
      );
    }
    footnote = (
      <div className="view-controls">
        <label>
          Compare with
          <select value={compareTime} onChange={(e) => set({ compareTime: Number(e.target.value) })}>
            {(day ? catalog!.volumes.map((_, i) => i) : TIMES.map((_, i) => i)).map((i) => (
              <option key={i} value={i}>
                {timeLabel(i)}
              </option>
            ))}
          </select>
        </label>
        <div className="segmented" role="group" aria-label="Comparison mode">
          <button aria-pressed={state.compareMode === 'side'} onClick={() => set({ compareMode: 'side' })}>
            Side by side
          </button>
          <button aria-pressed={state.compareMode === 'diff'} onClick={() => set({ compareMode: 'diff' })}>
            Difference
          </button>
        </div>
        {day && (
          <p>
            {dualPol
              ? `Both scans show ${scan?.elevation.toFixed(1) ?? '0.5'}° ${shortName} sweeps.`
              : 'Both scans use the co-registered lowest-sweep product (1° × 600 m, RHOHV-screened).'}
          </p>
        )}
      </div>
    );
  } else if (state.view === 'accum' && accum.value) {
    const acc = accum.value;
    const scale = accumScale(acc.scan);
    legend = { label: 'Accumulation', units: 'mm', ...scale, palette: PALETTE };
    body = (
      <Plot
        scan={acc.scan}
        units="mm"
        {...scale}
        range={state.range}
        rings={state.rings}
        pin={state.pin}
        onPin={(pin) => set({ pin })}
        label={day ? 'Radar-estimated accumulation' : 'Illustrative accumulation'}
        canvasRef={canvasRef}
      />
    );
    footnote = (
      <>
        {day && (
          <div className="view-controls">
            <div
              className="segmented"
              role="group"
              aria-label="Accumulation window ending at the selected time"
            >
              {ACCUM_WINDOWS.map((h) => (
                <button key={h} aria-pressed={state.win === h} onClick={() => set({ win: h })}>
                  {h === 24 ? 'Since 00:00' : `${h} h`}
                </button>
              ))}
            </div>
            <p>
              Window ends at the selected scan time. Choose a later time on the timeline for a longer total.
            </p>
          </div>
        )}
        <div className="rainfall-method">
          <strong>
            {(acc.periodHours * 60).toFixed(0)}-minute total ·{' '}
            {acc.window
              ? `${clockIn(tz, acc.window.start).slice(0, 5)}${boundaryTag(tz, acc.window.start, catalog!.date)}–${clockIn(tz, acc.window.end)}${boundaryTag(tz, acc.window.end, catalog!.date)}, ${acc.window.volumes} volumes`
              : acc.label}
            .
          </strong>{' '}
          Trapezoidal integration of Z = {state.a} R<sup>{state.b}</sup> rates from the lowest sweep, computed{' '}
          {acc.engine === 'python'
            ? 'by the local Python service'
            : 'in the browser (Python service offline)'}
          . {acc.gaps ? `${acc.gaps} interval(s) longer than 15 min excluded.` : 'No gaps excluded.'} Not
          gauge-adjusted; X-band attenuation is not corrected.{' '}
          <button className="text-button" onClick={props.onMethods}>
            Read assumptions
          </button>
        </div>
      </>
    );
  } else if (state.view === 'map') {
    body = (
      <RegionalMap
        scan={scan}
        transform={transform}
        units={units}
        palette={palette}
        range={state.range}
        min={state.min}
        max={state.max}
        rings={state.rings}
        threshold={state.threshold}
        absThreshold={absThreshold}
        pin={state.pin}
        onPin={(pin) => set({ pin })}
        label={day ? `${catalog!.site.name} · ${timeLabel(state.time)}` : undefined}
        canvasRef={canvasRef}
      />
    );
  } else {
    body = (
      <Plot
        scan={scan}
        transform={transform}
        units={units}
        palette={palette}
        range={state.range}
        min={state.min}
        max={state.max}
        map={false}
        rings={state.rings}
        threshold={state.threshold}
        absThreshold={absThreshold}
        pin={state.pin}
        onPin={(pin) => set({ pin })}
        label={day ? `${catalog!.site.name} · ${timeLabel(state.time)}` : undefined}
        canvasRef={canvasRef}
      />
    );
  }

  return (
    <section className={expanded ? 'plot-panel expanded' : 'plot-panel'} aria-label="Radar visualization">
      <div className="plot-toolbar">
        <div className="view-tabs" role="tablist" aria-label="Visualization">
          {TABS.map(({ id, label, icon: Icon }, i) => (
            <button
              key={id}
              ref={(el) => {
                tabRefs.current[i] = el;
              }}
              id={`tab-${id}`}
              role="tab"
              aria-selected={state.view === id}
              aria-controls="plot-tabpanel"
              tabIndex={state.view === id ? 0 : -1}
              disabled={!available(id)}
              title={available(id) ? undefined : 'Needs a co-registered scan sequence'}
              className={state.view === id ? 'selected' : ''}
              onClick={() => set({ view: id })}
              onKeyDown={(e) => onTabKey(e, i)}
            >
              <Icon size={15} />
              {label}
            </button>
          ))}
        </div>
        <div className="plot-toolbar-right">
          {props.toolbarAction}
          <button
            type="button"
            className="btn btn-outline plot-expand-btn"
            aria-label={expanded ? 'Collapse plot view' : 'Expand plot view'}
            aria-pressed={expanded}
            title={expanded ? 'Collapse plot (Esc)' : 'Expand plot'}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
            <span className="plot-expand-label">{expanded ? 'Collapse' : 'Expand'}</span>
          </button>
        </div>
      </div>
      <div id="plot-tabpanel" role="tabpanel" aria-labelledby={`tab-${state.view}`}>
        {body}
      </div>
      <Colorbar {...legend} />
      {footnote}
      {!dualPol && state.field === 'rainfall' && state.view !== 'accum' && (
        <div className="rainfall-method">
          <strong>Estimated from this scan.</strong> Z = {state.a} R<sup>{state.b}</sup>. Units: mm/hr. No
          attenuation correction or surface validation.{' '}
          <button className="text-button" onClick={props.onMethods}>
            Read assumptions
          </button>
        </div>
      )}
      {day && catalog ? (
        <DayStrip
          catalog={catalog}
          current={state.time}
          onSelect={(time) => set({ time })}
          playing={playing}
          setPlaying={setPlaying}
        />
      ) : (
        demo &&
        state.view !== 'accum' && (
          <div className="timeline">
            <button
              className="play-button"
              aria-label={playing ? 'Pause scan playback' : 'Play illustrative scans'}
              onClick={() => setPlaying(!playing)}
            >
              {playing ? <Square size={13} /> : <Play size={14} />}
            </button>
            <div className="timeline-track">
              {TIMES.map((t, i) => (
                <button
                  key={t}
                  className={state.time === i ? 'current' : ''}
                  aria-current={state.time === i ? 'true' : undefined}
                  onClick={() => set({ time: i })}
                >
                  <span />
                  {t}
                </button>
              ))}
            </div>
            <span className="utc-label">{tz}</span>
          </div>
        )
      )}
    </section>
  );
}
