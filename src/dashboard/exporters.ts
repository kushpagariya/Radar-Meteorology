import {
  beamHeight,
  dbzRedAt,
  download,
  nearestGate,
  PALETTE,
  paletteStops,
  PHIDP_PALETTE,
  PPI_DBZ_PALETTES,
  POLAR_META,
  DIVERGING,
  VELOCITY_PALETTE,
  VERSION,
  type PolarKind,
  type QvpData,
  type Scan,
} from '../data';
import type { ViewState } from './state';

type ExportContext = {
  state: ViewState;
  scan: Scan;
  /** The scan actually displayed (accumulation or difference may replace the source scan). */
  displayed: Scan;
  qvp?: QvpData | null;
  sweeps: Scan[];
  transform: (v: number) => number;
  kind: PolarKind;
  units: string;
  scale: { min: number; max: number };
  canvas: HTMLCanvasElement | null;
};

const VIEW_NAMES = {
  ppi: 'PPI',
  map: 'Regional map',
  section: 'Cross-section',
  maxz: 'Max Z',
  qvp: 'QVP',
  compare: 'Comparison',
  accum: 'Accumulation',
};

function provenance(ctx: ExportContext) {
  const { state, scan, displayed, kind, units, scale } = ctx;
  const meta = POLAR_META[kind];
  return {
    source: {
      name: scan.name,
      synthetic: scan.synthetic,
      timestamp: scan.timestamp,
      elevation_deg: scan.elevation,
      sweep: scan.sweep,
      latitude: scan.latitude,
      longitude: scan.longitude,
      nyquist_velocity_m_s: kind === 'vel' ? (scan.nyquist_velocity ?? null) : undefined,
      description: scan.source,
    },
    view: VIEW_NAMES[state.view],
    source_field: scan.field,
    displayed_field:
      displayed === ctx.scan ? (kind === 'dbz' ? state.field : meta.provenanceName) : displayed.field,
    units,
    display: {
      ...scale,
      range_km: state.range,
      threshold: state.threshold,
      threshold_units: meta.units,
      threshold_mode: state.threshold !== null && kind === 'vel' ? 'magnitude' : undefined,
    },
    rainfall_relation:
      (kind === 'dbz' && state.field === 'rainfall') || state.view === 'accum'
        ? { method: 'Z = a R^b', preset: state.zr, a: state.a, b: state.b }
        : null,
    pinned_gate: state.pin,
    comparison:
      state.view === 'compare' ? { reference_time_index: state.compareTime, mode: state.compareMode } : null,
    maxz: displayed.maxz ?? undefined,
    rhohv: displayed.rhohv
      ? {
          source_dbz_field: displayed.rhohv.source_dbz_field,
          full_resolution: displayed.rhohv.full_resolution,
          all: displayed.rhohv.all,
          dbz_echo: displayed.rhohv.dbz_echo,
          dbz_20: displayed.rhohv.dbz_20,
        }
      : undefined,
    link: window.location.href,
    software: VERSION,
    exported_at: new Date().toISOString(),
  };
}

export function exportJson(ctx: ExportContext) {
  if (ctx.state.view === 'qvp' && ctx.qvp) {
    download(
      `radar-${ctx.qvp.id}.json`,
      JSON.stringify(
        {
          provenance: {
            ...provenance(ctx),
            displayed_field: 'quasi_vertical_profile',
            qvp: {
              elevation_deg: ctx.qvp.elevation_deg,
              total_rays: ctx.qvp.total_rays,
              summary: ctx.qvp.summary,
              source: ctx.qvp.source,
            },
          },
          times: ctx.qvp.times,
          heights_km: ctx.qvp.heights_km,
          values: ctx.qvp.values,
          counts: ctx.qvp.counts,
          mean_profile: ctx.qvp.mean_profile,
        },
        null,
        2,
      ),
    );
    return;
  }
  download(
    `radar-${ctx.displayed.id}.json`,
    JSON.stringify(
      {
        provenance: provenance(ctx),
        azimuths: ctx.displayed.azimuths,
        ranges: ctx.displayed.ranges,
        values: ctx.displayed.values,
        ...(ctx.displayed.peak_heights ? { peak_heights: ctx.displayed.peak_heights } : {}),
        ...(ctx.displayed.peak_elevations ? { peak_elevations: ctx.displayed.peak_elevations } : {}),
      },
      null,
      2,
    ),
  );
}

export function exportCsv(ctx: ExportContext) {
  const { state, displayed, transform, units, sweeps, qvp } = ctx;
  const rows: string[] = [];
  const tf = displayed === ctx.scan || state.view === 'section' ? transform : (v: number) => v;
  if (state.view === 'qvp' && qvp) {
    rows.push('timestamp,elevation_deg,height_km,value,units,valid_rays,total_rays');
    qvp.times.forEach((t, ti) =>
      qvp.heights_km.forEach((h, hi) => {
        const v = qvp.values[ti]?.[hi];
        rows.push(
          [
            `"${t}"`,
            qvp.elevation_deg,
            h,
            v == null ? '' : transform(v),
            units,
            qvp.counts[ti]?.[hi] ?? 0,
            qvp.total_rays,
          ].join(','),
        );
      }),
    );
    download(`radar-${qvp.id}.csv`, rows.join('\n'), 'text/csv');
    return;
  }
  if (state.view === 'section') {
    rows.push('azimuth_deg,elevation_deg,range_km,beam_height_km,value,units');
    const az = state.pin?.az ?? 270;
    for (const s of sweeps) {
      const idx = nearestGate(s, { az, range: s.ranges[0] });
      if (!idx) continue;
      s.ranges.forEach((r, ri) => {
        if (r > state.range) return;
        const v = s.values[idx.ai][ri];
        rows.push(
          [
            s.azimuths[idx.ai],
            s.elevation,
            r,
            beamHeight(r, s.elevation).toFixed(3),
            v == null ? '' : tf(v),
            units,
          ].join(','),
        );
      });
    }
  } else {
    const hasPeaks = !!displayed.peak_heights;
    rows.push(
      hasPeaks
        ? 'timestamp,sweep,elevation_deg,azimuth_deg,range_km,value,units,peak_height_km,peak_elevation_deg,synthetic,zr_a,zr_b'
        : 'timestamp,sweep,elevation_deg,azimuth_deg,range_km,value,units,synthetic,zr_a,zr_b',
    );
    const rain = (ctx.kind === 'dbz' && state.field === 'rainfall') || state.view === 'accum';
    displayed.azimuths.forEach((az, ai) =>
      displayed.ranges.forEach((r, ri) => {
        if (r > state.range) return;
        const v = displayed.values[ai]?.[ri];
        rows.push(
          [
            `"${displayed.timestamp}"`,
            displayed.sweep,
            displayed.elevation,
            az,
            r,
            v == null ? '' : tf(v),
            units,
            ...(hasPeaks
              ? [displayed.peak_heights?.[ai]?.[ri] ?? '', displayed.peak_elevations?.[ai]?.[ri] ?? '']
              : []),
            displayed.synthetic,
            rain ? state.a : '',
            rain ? state.b : '',
          ].join(','),
        );
      }),
    );
  }
  download(`radar-${displayed.id}-${state.view}.csv`, rows.join('\n'), 'text/csv');
}

export function exportPng(ctx: ExportContext) {
  const { canvas: source, state, scan, units, scale } = ctx;
  if (!source) return;
  // Text and margins scale with the canvas' device-pixel ratio so captions stay readable on high-DPI screens.
  // Off-screen canvases (the regional map's radar layer) have no CSS size: assume an 800 px layout.
  const k = source.width / (source.clientWidth || 800);
  const output = document.createElement('canvas');
  output.width = source.width;
  output.height = source.height + 150 * k;
  const ctx2 = output.getContext('2d')!;
  ctx2.fillStyle = '#f8faf5';
  ctx2.fillRect(0, 0, output.width, output.height);
  ctx2.fillStyle = '#294c3e';
  ctx2.font = `${16 * k}px "DM Sans", sans-serif`;
  ctx2.fillText(
    `Radar Meteorology · ${VIEW_NAMES[state.view]} · ${units} · ${scan.synthetic ? 'SYNTHETIC DATA' : 'Uploaded scan'}`,
    20 * k,
    28 * k,
  );
  ctx2.font = `${12 * k}px "DM Sans", sans-serif`;
  ctx2.fillText(
    `${ctx.displayed.timestamp} · elevation ${scan.elevation.toFixed(2)}° · range ${state.range.toFixed(1)} km`,
    20 * k,
    50 * k,
  );
  ctx2.drawImage(source, 0, 65 * k);
  const y = source.height + 85 * k;
  const palette =
    state.view === 'ppi' && units === 'dBZ'
      ? PPI_DBZ_PALETTES[state.ppiPalette].colors
      : units.startsWith('Δ')
        ? DIVERGING
        : ctx.kind === 'vel'
          ? VELOCITY_PALETTE
          : ctx.kind === 'phidp'
            ? PHIDP_PALETTE
            : PALETTE;
  const redAt = palette === PALETTE ? dbzRedAt(units) : undefined;
  const totalW = output.width - 40 * k;
  paletteStops(palette, scale.min, scale.max, redAt).forEach((s) => {
    const x0 = 20 * k + (s.fromPct / 100) * totalW;
    const x1 = 20 * k + (s.toPct / 100) * totalW;
    ctx2.fillStyle = s.color;
    ctx2.fillRect(x0, y, Math.max(1, x1 - x0), 9 * k);
  });
  ctx2.fillStyle = '#496b3b';
  ctx2.font = `${11 * k}px "DM Sans", sans-serif`;
  const zr =
    (ctx.kind === 'dbz' && state.field === 'rainfall') || state.view === 'accum'
      ? `Z = ${state.a} R^${state.b} · `
      : '';
  const anchorNote = redAt !== undefined ? `red ≥ ${redAt} dBZ · ` : '';
  ctx2.fillText(
    `${scale.min} — ${scale.max} ${units} · ${anchorNote}${zr}Source: ${scan.name}`,
    20 * k,
    y + 28 * k,
  );
  ctx2.fillText(`Display product · no gauge validation · ${VERSION}`, 20 * k, y + 47 * k);
  output.toBlob((blob) => {
    if (blob) download(`radar-${ctx.displayed.id}-${state.view}.png`, blob);
  }, 'image/png');
}
