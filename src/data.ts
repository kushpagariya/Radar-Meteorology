export type Field = 'reflectivity' | 'rainfall';
export type PlotField = Field | 'difference';
export type Scan = {
  id: string;
  name: string;
  timestamp: string;
  synthetic: boolean;
  latitude: number;
  longitude: number;
  elevation: number;
  azimuths: number[];
  ranges: number[];
  values: (number | null)[][];
  field: string;
  units: string;
  source: string;
  sweep: number;
  nyquist_velocity?: number;
  peak_heights?: (number | null)[][];
  peak_elevations?: (number | null)[][];
  maxz?: {
    source_field: string;
    sweeps_used: number;
    min_elevation_deg: number;
    max_elevation_deg: number;
    max_height_km: number;
    storm_max_dbz: number | null;
    storm_peak_height_km: number | null;
    echo_top_18_km: number | null;
    echo_top_35_km: number | null;
    height_profile: { height_km: number; max_dbz: number | null }[];
  };
  rhohv?: {
    source_dbz_field: string | null;
    full_resolution?: boolean;
    dbz_valid?: (0 | 1)[][];
    all: {
      count: number;
      min: number | null;
      median: number | null;
      mean: number | null;
      max: number | null;
      zero_count: number;
      nonzero_count: number;
    };
    dbz_echo: {
      count: number;
      min: number | null;
      median: number | null;
      mean: number | null;
      max: number | null;
    } | null;
    dbz_20: {
      count: number;
      min: number | null;
      median: number | null;
      mean: number | null;
      max: number | null;
    } | null;
  };
};
export type Gate = { az: number; range: number };

export const VERSION = 'radar-metrology-prototype-0.2.0';
export const TIMES = ['06:00', '06:08', '06:16', '06:24', '06:32', '06:40'];
export const DEMO_ELEVATIONS = [0.5, 1.5, 2.5, 3.5];
export const DEMO_RANGE_KM = 82.5;
/** Assumed half-power beamwidth for drawing beam volumes. Not an instrument specification. */
export const BEAMWIDTH_DEG = 1;

/** 12-step scientific scale; reflectivity ≥ 45 dBZ always maps to red bins 9–11. */
export const PALETTE = [
  '#d7eced',
  '#80c9de',
  '#429fc1',
  '#2778ae',
  '#58ab8c',
  '#8dc96b',
  '#d4d965',
  '#f1cb54',
  '#efa348',
  '#e03c31',
  '#bd1e24',
  '#8c1018',
];
/** Diverging scale for scan differences: blue = weakening, red = strengthening. */
export const DIVERGING = [
  '#2b5d8c',
  '#4a86b4',
  '#7fb0d3',
  '#b8d6e8',
  '#e6eff2',
  '#f4ece4',
  '#f2cdb3',
  '#e49a76',
  '#cc6449',
  '#a23a33',
];
/** 12-step diverging scale for Doppler velocity: blue = inbound (< 0), warm red = outbound (> 0). */
export const VELOCITY_PALETTE = [
  '#1e456e',
  '#2b5d8c',
  '#4a86b4',
  '#7fb0d3',
  '#b8d6e8',
  '#e6eff2',
  '#f4ece4',
  '#f2cdb3',
  '#e49a76',
  '#cc6449',
  '#a23a33',
  '#752320',
];
/** 12-step progression tailored for Differential Phase (ΦDP, 0°–180°). */
export const PHIDP_PALETTE = [
  '#1b4965',
  '#2c7da0',
  '#468faf',
  '#61a5c2',
  '#52b788',
  '#95d5b2',
  '#e9c46a',
  '#f4a261',
  '#e76f51',
  '#c83e4d',
  '#8f2d56',
  '#4a3f78',
];

// Adapted from ColorBrewer YlOrRd (Cynthia Brewer, Mark Harrower and Penn State).
// Nine 5 dBZ intervals plus an inclusive upper overflow bin.
export const PPI_DBZ_PALETTE = [
  '#ffffcc',
  '#ffeda0',
  '#fed976',
  '#feb24c',
  '#fd8d3c',
  '#fc4e2a',
  '#e31a1c',
  '#b10026',
  '#800026',
  '#500018',
];
export const PPI_DBZ_SCALE = { min: 0, max: 45 };

export type PpiDbzPaletteId = 'ylorrd' | 'nexrad';

// Conventional NEXRAD-style reflectivity palette (10 bins: nine 5 dBZ intervals + inclusive >=max overflow).
// Very weak/weak: dark/medium green -> yellow; moderate: yellow/orange; strong: orange/red; very strong: magenta/purple.
export const PPI_NEXRAD_PALETTE = [
  '#007a00',
  '#00b800',
  '#00e600',
  '#c8e600',
  '#ffff00',
  '#ffaa00',
  '#ff5500',
  '#e60000',
  '#d800b8',
  '#7e22ce',
];

export const PPI_DBZ_PALETTES: Record<PpiDbzPaletteId, { label: string; colors: string[] }> = {
  nexrad: { label: 'NEXRAD-style', colors: PPI_NEXRAD_PALETTE },
  ylorrd: { label: 'Yellow–Orange–Red', colors: PPI_DBZ_PALETTE },
};

export function isPpiDbzPalette(palette: string[]) {
  return palette === PPI_DBZ_PALETTE || palette === PPI_NEXRAD_PALETTE;
}

export const DBZ_RED_AT = 45;
export const PALETTE_RED_START = 9;

export function dbzRedAt(units?: string): number | undefined {
  return units === 'dBZ' ? DBZ_RED_AT : undefined;
}

/** Colour stops (%) aligned linearly with [min, max]; anchors reflectivity red bins at redAt (45 dBZ). */
export function paletteStops(palette = PALETTE, min = 0, max = 60, redAt?: number) {
  const uniform = (colors: string[], from = 0, to = 100) => {
    const step = (to - from) / Math.max(1, colors.length);
    return colors.map((color, i) => ({
      color,
      fromPct: from + i * step,
      toPct: from + (i + 1) * step,
    }));
  };
  if (redAt === undefined || palette !== PALETTE || min >= max) return uniform(palette);
  if (min >= redAt) return uniform(palette.slice(PALETTE_RED_START));
  if (max <= redAt) return uniform(palette.slice(0, PALETTE_RED_START));
  const split = ((redAt - min) / (max - min)) * 100;
  return [
    ...uniform(palette.slice(0, PALETTE_RED_START), 0, split),
    ...uniform(palette.slice(PALETTE_RED_START), split, 100),
  ];
}

export function colorFor(value: number, min = 0, max = 60, palette = PALETTE, redAt?: number) {
  if (isPpiDbzPalette(palette)) {
    const last = palette.length - 1;
    if (value >= max) return palette[last];
    return palette[Math.max(0, Math.floor(((value - min) * last) / (max - min)))];
  }
  if (redAt !== undefined && palette === PALETTE) {
    if (value >= redAt) {
      if (max <= redAt) return palette[PALETTE_RED_START];
      const redCount = palette.length - PALETTE_RED_START;
      const index = PALETTE_RED_START + Math.floor(((value - redAt) / (max - redAt)) * redCount);
      return palette[Math.max(PALETTE_RED_START, Math.min(palette.length - 1, index))];
    }
    const lo = min < redAt ? min : 0;
    const span = Math.max(1e-6, redAt - lo);
    const index = Math.floor(((value - lo) / span) * PALETTE_RED_START);
    return palette[Math.max(0, Math.min(PALETTE_RED_START - 1, index))];
  }
  const index = Math.floor(((value - min) / Math.max(1e-6, max - min)) * palette.length);
  return palette[Math.max(0, Math.min(palette.length - 1, index))];
}

/** CSS gradient with hard stops so the legend matches the stepped colours drawn on the plot. */
export function steppedGradient(palette = PALETTE, min = 0, max = 60, redAt?: number) {
  return `linear-gradient(to right, ${paletteStops(palette, min, max, redAt)
    .map((s) => `${s.color} ${s.fromPct.toFixed(3)}% ${s.toPct.toFixed(3)}%`)
    .join(', ')})`;
}

export function rainRate(dbz: number, a: number, b: number) {
  return Math.pow(Math.pow(10, dbz / 10) / a, 1 / b);
}

export type ZRPreset = { id: string; label: string; a: number; b: number; note: string };
export const ZR_PRESETS: ZRPreset[] = [
  { id: 'mp', label: 'Marshall–Palmer', a: 200, b: 1.6, note: 'Stratiform baseline' },
  { id: 'nexrad', label: 'WSR-88D convective', a: 300, b: 1.4, note: 'Deep convection default' },
  { id: 'tropical', label: 'Rosenfeld tropical', a: 250, b: 1.2, note: 'Warm-rain, maritime/monsoon' },
  { id: 'custom', label: 'Custom', a: 200, b: 1.6, note: 'User-defined coefficients' },
];

export function formatDistance(km: number) {
  return km < 1 ? `${Math.round(km * 1000)} m` : `${Number(km.toFixed(1))} km`;
}

/**
 * Height of the beam centre above the radar (km) using the standard 4/3 effective-Earth-radius model.
 * Assumes standard refraction; anomalous propagation is not modelled.
 */
export function beamHeight(rangeKm: number, elevationDeg: number) {
  const ke = (4 / 3) * 6371;
  const theta = (elevationDeg * Math.PI) / 180;
  return Math.sqrt(rangeKm ** 2 + ke ** 2 + 2 * rangeKm * ke * Math.sin(theta)) - ke;
}

export function makeDemoScan(time = 2, elevation = 0.5): Scan {
  const azimuths = Array.from({ length: 180 }, (_, i) => i * 2);
  const ranges = Array.from({ length: 110 }, (_, i) => (i + 1) * 0.75);
  const values = azimuths.map((az, ai) =>
    ranges.map((r, ri) => {
      const x = r * Math.sin((az * Math.PI) / 180),
        y = r * Math.cos((az * Math.PI) / 180);
      const h = beamHeight(r, elevation);
      const drift = (time - 2) * 2.3;
      // Stratiform band weakens above ~4 km; convective cells extend higher. Illustrative only.
      const band =
        39 *
        Math.exp(-Math.pow((x + 23 - drift + 12 * Math.sin(y / 26)) / 18, 2) - Math.pow(y / 76, 2)) *
        Math.exp(-Math.max(0, h - 4) / 1.5);
      const cells =
        (22 * Math.exp(-((x + 14 - drift) ** 2 + (y - 21) ** 2) / 185) +
          26 * Math.exp(-((x - 35 - drift) ** 2 + (y + 20) ** 2) / 360) +
          17 * Math.exp(-((x + 36 - drift) ** 2 + (y + 31) ** 2) / 290)) *
        Math.exp(-Math.max(0, h - 7) / 2);
      const noise = 3 * Math.sin(ai * 12.9898 + ri * 78.233) + 2 * Math.sin(x * 0.52 + y * 0.34);
      const v = Math.max(0, Math.min(62, band + cells + noise - (elevation - 0.5) * 2));
      return v < 7 || r < 2 ? null : Math.round(v * 10) / 10;
    }),
  );
  return {
    id: `demo-${time}-${elevation}`,
    name: `illustrative_volume_${TIMES[time].replace(':', '')}.nc`,
    timestamp: `2026-07-15T${TIMES[time]}:00Z`,
    synthetic: true,
    latitude: 17.92,
    longitude: 73.6,
    elevation,
    azimuths,
    ranges,
    values,
    field: 'reflectivity',
    units: 'dBZ',
    source: 'Deterministic synthetic radar volume; approximate HACPL reference location',
    sweep: DEMO_ELEVATIONS.indexOf(elevation),
  };
}

const demoCache = new Map<string, Scan>();
export function demoScan(time: number, elevation: number) {
  const key = `${time}-${elevation}`;
  let scan = demoCache.get(key);
  if (!scan) {
    scan = makeDemoScan(time, elevation);
    demoCache.set(key, scan);
  }
  return scan;
}

const demoMaxZCache = new Map<number, Scan>();
export function demoMaxZ(time: number): Scan {
  const cached = demoMaxZCache.get(time);
  if (cached) return cached;
  const sweeps = DEMO_ELEVATIONS.map((el) => demoScan(time, el));
  const base = sweeps[0];
  const values: (number | null)[][] = base.azimuths.map(() => base.ranges.map(() => null));
  const peak_heights: (number | null)[][] = base.azimuths.map(() => base.ranges.map(() => null));
  const peak_elevations: (number | null)[][] = base.azimuths.map(() => base.ranges.map(() => null));
  const dr = base.ranges[1] - base.ranges[0];
  let stormMax = -Infinity,
    stormPeakH: number | null = null,
    echoTop18 = -Infinity,
    echoTop35 = -Infinity;
  for (const s of sweeps) {
    const cosEl = Math.cos((s.elevation * Math.PI) / 180);
    s.azimuths.forEach((_, ai) =>
      s.ranges.forEach((r, ri) => {
        const v = s.values[ai]?.[ri];
        if (v === null || v === undefined) return;
        const h = beamHeight(r, s.elevation);
        const gi = Math.min(base.ranges.length - 1, Math.max(0, Math.round((r * cosEl) / dr - 1)));
        const cur = values[ai][gi];
        if (cur === null || v > cur) {
          values[ai][gi] = v;
          peak_heights[ai][gi] = Math.round(h * 100) / 100;
          peak_elevations[ai][gi] = s.elevation;
        }
        if (v > stormMax) {
          stormMax = v;
          stormPeakH = Math.round(h * 100) / 100;
        }
        if (v >= 18) echoTop18 = Math.max(echoTop18, h);
        if (v >= 35) echoTop35 = Math.max(echoTop35, h);
      }),
    );
  }
  const res: Scan = {
    ...base,
    id: `demo-maxz-${time}`,
    values,
    peak_heights,
    peak_elevations,
    field: 'max_z',
    maxz: {
      source_field: 'DBZ',
      sweeps_used: sweeps.length,
      min_elevation_deg: DEMO_ELEVATIONS[0],
      max_elevation_deg: DEMO_ELEVATIONS[DEMO_ELEVATIONS.length - 1],
      max_height_km: 20,
      storm_max_dbz: Number.isFinite(stormMax) ? stormMax : null,
      storm_peak_height_km: stormPeakH,
      echo_top_18_km: Number.isFinite(echoTop18) ? Math.round(echoTop18 * 100) / 100 : null,
      echo_top_35_km: Number.isFinite(echoTop35) ? Math.round(echoTop35 * 100) / 100 : null,
      height_profile: [],
    },
  };
  demoMaxZCache.set(time, res);
  return res;
}

export type QvpData = {
  id: string;
  date?: string;
  field: string;
  kind: PolarKind;
  units: string;
  sweep: number;
  elevation_deg: number;
  synthetic: boolean;
  times: string[];
  heights_km: number[];
  values: (number | null)[][];
  counts: number[][];
  total_rays: number;
  mean_profile: (number | null)[];
  summary: {
    peak_value: number | null;
    peak_height_km: number | null;
    mean_peak_height_km: number | null;
    max_echo_top_km: number | null;
  };
  source: string;
};

export function demoQvp(elevation = 3.5): QvpData {
  const scans = TIMES.map((_, i) => demoScan(i, elevation));
  const step = 0.25;
  const heights_km = Array.from({ length: 24 }, (_, i) => Number(((i + 0.5) * step).toFixed(2)));
  const values = scans.map((s) =>
    heights_km.map((h) => {
      const cols: number[] = [];
      s.ranges.forEach((r, ri) => {
        if (Math.abs(beamHeight(r, s.elevation) - h) <= step / 2) {
          s.values.forEach((row) => {
            const v = row[ri];
            if (v !== null) cols.push(Math.pow(10, v / 10));
          });
        }
      });
      if (!cols.length) return null;
      const meanZ = cols.reduce((a, b) => a + b, 0) / cols.length;
      return Number((10 * Math.log10(meanZ)).toFixed(2));
    }),
  );
  const counts = values.map((row) => row.map((v) => (v === null ? 0 : scans[0].azimuths.length)));
  const mean_profile = heights_km.map((_, hi) => {
    const fin = values.map((r) => r[hi]).filter((v): v is number => v !== null);
    if (!fin.length) return null;
    const meanZ = fin.reduce((a, v) => a + Math.pow(10, v / 10), 0) / fin.length;
    return Number((10 * Math.log10(meanZ)).toFixed(2));
  });
  let peakVal = -Infinity,
    peakH: number | null = null;
  values.forEach((row) =>
    row.forEach((v, hi) => {
      if (v !== null && v > peakVal) {
        peakVal = v;
        peakH = heights_km[hi];
      }
    }),
  );
  return {
    id: `demo-qvp-${elevation}`,
    field: 'DBZ',
    kind: 'dbz',
    units: 'dBZ',
    sweep: DEMO_ELEVATIONS.indexOf(elevation),
    elevation_deg: elevation,
    synthetic: true,
    times: scans.map((s) => s.timestamp),
    heights_km,
    values,
    counts,
    total_rays: scans[0].azimuths.length,
    mean_profile,
    summary: {
      peak_value: Number.isFinite(peakVal) ? peakVal : null,
      peak_height_km: peakH,
      mean_peak_height_km: peakH,
      max_echo_top_km: null,
    },
    source: `Deterministic synthetic ${elevation.toFixed(1)}° azimuthal average`,
  };
}

export function download(name: string, data: string | Blob, type = 'application/json') {
  const url = URL.createObjectURL(data instanceof Blob ? data : new Blob([data], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function angularDistance(a: number, b: number) {
  const d = Math.abs(a - b) % 360;
  return Math.min(d, 360 - d);
}

/** Nearest sampled gate indices, or null when the location falls outside the sampled geometry. */
export function nearestGate(scan: Scan, gate: Gate) {
  let ai = 0;
  scan.azimuths.forEach((v, i) => {
    if (angularDistance(v, gate.az) < angularDistance(scan.azimuths[ai], gate.az)) ai = i;
  });
  let ri = 0;
  scan.ranges.forEach((v, i) => {
    if (Math.abs(v - gate.range) < Math.abs(scan.ranges[ri] - gate.range)) ri = i;
  });
  const next = scan.azimuths[ai + 1] ?? scan.azimuths[ai] + (scan.azimuths[ai] - scan.azimuths[ai - 1] || 1);
  const rayWidth = Math.min(3, Math.abs(next - scan.azimuths[ai]) || 1);
  const halfGate = Math.abs((scan.ranges[1] ?? scan.ranges[0]) - scan.ranges[0]) / 2;
  const inside =
    angularDistance(scan.azimuths[ai], gate.az) <= rayWidth / 2 + 1e-9 &&
    gate.range >= scan.ranges[0] - halfGate &&
    gate.range <= scan.ranges[scan.ranges.length - 1] + halfGate;
  return inside ? { ai, ri } : null;
}

export function valueAt(scan: Scan, gate: Gate) {
  const idx = nearestGate(scan, gate);
  return idx ? (scan.values[idx.ai]?.[idx.ri] ?? null) : null;
}

function circularPeriod(vals: number[]): { period: number; signed: boolean } | null {
  let lo = Infinity,
    hi = -Infinity;
  for (const v of vals) {
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  if (lo >= -1e-6 && hi <= 180 + 1e-6) return { period: 180, signed: false };
  if (lo >= -180 - 1e-6 && hi <= 180 + 1e-6) return { period: 360, signed: true };
  if (lo >= -1e-6 && hi <= 360 + 1e-6) return { period: 360, signed: false };
  return null;
}

/** Circular mean for wrapped differential phase (e.g. mod 180°), avoiding discontinuity bias. */
export function circularMeanPhase(vals: number[]): { mean: number; circular: boolean } {
  if (!vals.length) return { mean: 0, circular: false };
  const wrap = circularPeriod(vals);
  if (!wrap) return { mean: vals.reduce((a, b) => a + b, 0) / vals.length, circular: false };
  const { period, signed } = wrap;
  const k = (2 * Math.PI) / period;
  let cSum = 0,
    sSum = 0;
  for (const v of vals) {
    cSum += Math.cos(k * v);
    sSum += Math.sin(k * v);
  }
  const cBar = cSum / vals.length;
  const sBar = sSum / vals.length;
  if (Math.hypot(cBar, sBar) < 1e-12)
    return { mean: vals.reduce((a, b) => a + b, 0) / vals.length, circular: false };
  let deg = (((Math.atan2(sBar, cBar) / k) % period) + period) % period;
  if (signed) {
    if (deg >= 180 - 1e-9) deg -= 360;
  } else if (deg >= period - 1e-9 || deg < 1e-9) {
    deg = 0;
  }
  return { mean: deg, circular: period === 180 };
}

export function scanStats(
  scan: Scan,
  threshold: number | null = null,
  absThreshold = false,
  circularPhase = false,
) {
  let min = Infinity,
    max = -Infinity,
    sum = 0,
    area = 0;
  const vals: number[] = [];
  const dTheta = scan.azimuths.length > 1 ? Math.abs(scan.azimuths[1] - scan.azimuths[0]) || 1 : 1;
  const dr = scan.ranges.length > 1 ? scan.ranges[1] - scan.ranges[0] : 1;
  scan.values.forEach((row) =>
    row.forEach((v, ri) => {
      if (v === null || !Number.isFinite(v)) return;
      vals.push(v);
      min = Math.min(min, v);
      max = Math.max(max, v);
      sum += v;
      const cmp = absThreshold ? Math.abs(v) : v;
      if (threshold !== null && cmp >= threshold) area += scan.ranges[ri] * dr * ((dTheta * Math.PI) / 180);
    }),
  );
  const count = vals.length;
  let median = 0;
  if (count) {
    const sorted = [...vals].sort((a, b) => a - b);
    const mid = Math.floor(count / 2);
    median = count % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }
  const circ = circularPhase && count ? circularMeanPhase(vals) : null;
  return {
    min: count ? min : 0,
    max: count ? max : 0,
    mean: circ ? circ.mean : count ? sum / count : 0,
    median,
    circular: circ?.circular ?? false,
    count,
    coverage: (count / (scan.azimuths.length * scan.ranges.length)) * 100,
    areaKm2: area,
  };
}

export function histogram(
  scan: Scan,
  binSize = 5,
  lo = 0,
  hi = 65,
  include?: (ai: number, ri: number) => boolean,
) {
  const bins = Array.from({ length: Math.ceil((hi - lo) / binSize) }, (_, i) => ({
    from: lo + i * binSize,
    to: lo + (i + 1) * binSize,
    count: 0,
  }));
  scan.values.forEach((row, ai) =>
    row.forEach((v, ri) => {
      if (v === null || !Number.isFinite(v)) return;
      if (include && !include(ai, ri)) return;
      const i = Math.max(0, Math.min(bins.length - 1, Math.floor((v - lo) / binSize)));
      bins[i].count++;
    }),
  );
  return bins;
}

/** Gate-by-gate difference (b − a). Requires identical polar geometry. */
export function differenceScan(a: Scan, b: Scan): Scan | null {
  if (
    a.azimuths.length !== b.azimuths.length ||
    a.ranges.length !== b.ranges.length ||
    a.azimuths.some((v, i) => Math.abs(v - b.azimuths[i]) > 1e-6) ||
    a.ranges.some((v, i) => Math.abs(v - b.ranges[i]) > 1e-6)
  )
    return null;
  const kind = polarKind(b.field);
  const phidp180 =
    kind === 'phidp' &&
    [a, b].every((s) =>
      s.values.every((row) => row.every((v) => v === null || (v >= -1e-6 && v <= 180 + 1e-6))),
    );
  return {
    ...b,
    id: `${a.id}-vs-${b.id}`,
    values: b.values.map((row, ai) =>
      row.map((v, ri) => {
        const u = a.values[ai][ri];
        if (kind === 'dbz') {
          // Treat no-echo as 0 dBZ so growth and decay at echo edges remain visible.
          if (v === null && u === null) return null;
          return Math.round(((v ?? 0) - (u ?? 0)) * 10) / 10;
        }
        if (v === null || u === null) return null;
        let diff = v - u;
        if (phidp180) diff = ((((diff + 90) % 180) + 180) % 180) - 90;
        return Math.round(diff * 100) / 100;
      }),
    ),
    field: 'difference',
  };
}

/**
 * Browser implementation of the backend trapezoidal accumulation (backend/science.py `integrate`).
 * Intervals longer than maxGapMinutes are excluded rather than interpolated.
 */
export function accumulate(scans: Scan[], a: number, b: number, maxGapMinutes = 15) {
  const times = scans.map((s) => Date.parse(s.timestamp));
  const shape = scans[0].values;
  const total = shape.map((row) => row.map(() => 0));
  const covered = shape.map((row) => row.map(() => 0));
  const gaps: { start: string; end: string; minutes: number }[] = [];
  for (let i = 0; i < scans.length - 1; i++) {
    const hours = (times[i + 1] - times[i]) / 3600000;
    if (hours * 60 > maxGapMinutes) {
      gaps.push({ start: scans[i].timestamp, end: scans[i + 1].timestamp, minutes: hours * 60 });
      continue;
    }
    shape.forEach((row, ai) =>
      row.forEach((_, ri) => {
        const u = scans[i].values[ai][ri],
          v = scans[i + 1].values[ai][ri];
        const r0 = u === null ? 0 : rainRate(u, a, b),
          r1 = v === null ? 0 : rainRate(v, a, b);
        total[ai][ri] += ((r0 + r1) / 2) * hours;
        covered[ai][ri] += hours;
      }),
    );
  }
  return {
    values: total.map((row, ai) =>
      row.map((v, ri) => (covered[ai][ri] > 0 && v >= 0.01 ? Math.round(v * 100) / 100 : null)),
    ),
    gaps,
    periodHours: (times[times.length - 1] - times[0]) / 3600000,
  };
}

/* ---------- Processed MBL-RADAR archive (backend/pipeline.py) ---------- */

export type VolumeStats = {
  max_dbz: number | null;
  valid_bins: number;
  area_20_km2: number;
  area_35_km2: number;
  area_45_km2: number;
  mean_rate_mm_hr: number;
  azimuth_coverage: number;
};
export type ArchiveVolume = {
  index: number;
  name: string;
  start: string;
  end: string;
  volume_number: number;
  rays_per_sweep: number[];
  fixed_angles: number[];
  fields: string[];
  stats: VolumeStats;
  issues: string[];
};
export type ArchiveSite = {
  name: string;
  latitude: number;
  longitude: number;
  altitude_m: number;
  beamwidth_deg: number;
  frequency_ghz: number;
};
export type ArchiveGap = { after: string; before: string; minutes: number; missing_volumes: number };
export type ArchiveDaySummary = {
  date: string;
  site: ArchiveSite;
  volume_count: number;
  expected_volumes: number;
  gaps: ArchiveGap[];
  fixed_angles: number[];
  profile_deviations: string[];
  pipeline: string;
  summary: { peak_dbz: number | null; max_area_35_km2: number; raw_megabytes: number };
};
export type ArchiveCatalog = ArchiveDaySummary & {
  fields: string[];
  scan_name: string;
  failures: { name: string; error: string }[];
  product: { grid: string; qc: Record<string, unknown>; encoding: string };
  volumes: ArchiveVolume[];
};

export const SOURCE_FIELDS: Record<string, string> = {
  DBZ: 'DBZ · filtered reflectivity',
  DBZ_TOT: 'DBZ_TOT · unfiltered',
  DBZV: 'DBZV · vertical channel',
  DBZE: 'DBZE · enhanced',
  ZDR: 'ZDR · differential reflectivity',
  KDP: 'KDP – Specific Differential Phase',
  PHIDP: 'PHIDP – Differential Phase (ΦDP)',
  VEL: 'VEL · Doppler velocity',
  RHOHV: 'RHOHV · Correlation Coefficient (ρHV)',
};
export const DBZ_FIELDS = SOURCE_FIELDS;
export const ZDR_SCALE = { min: -3, max: 6, threshold: 1.5 };
export const KDP_SCALE = { min: -0.5, max: 2.5, threshold: 0.5 };
export const PHIDP_SCALE = { min: 0, max: 180, threshold: 60 };
export const VEL_SCALE = { min: -20, max: 20, threshold: 10 };
export const RHOHV_SCALE = { min: 0.0, max: 1.0, threshold: 0.9 };

export type PolarKind = 'dbz' | 'zdr' | 'kdp' | 'phidp' | 'vel' | 'rhohv';

export function isZdrName(name?: string, units?: string) {
  if (units?.trim().toLowerCase() === 'db') return true;
  return !!name && /zdr|differential_reflectivity/i.test(name);
}

export function isKdpName(name?: string, units?: string) {
  const u = units?.trim().toLowerCase();
  if (
    u === '°/km' ||
    u === 'deg/km' ||
    u === 'degrees/km' ||
    u === 'deg km-1' ||
    u === 'deg km^-1' ||
    u === 'degree/km'
  )
    return true;
  return !!name && /kdp|specific_differential_phase/i.test(name);
}

export function isVelName(name?: string, units?: string) {
  const u = units?.trim().toLowerCase();
  if (
    (u === 'm/s' || u === 'm s-1' || u === 'm s^-1' || u === 'meters/second' || u === 'meter/second') &&
    !/width/i.test(name ?? '')
  )
    return true;
  return !!name && /\b(vel|vrad|vr|dop|doppler)\b|velocity/i.test(name);
}

export function isRhohvName(name?: string, units?: string) {
  const u = units?.trim().toLowerCase();
  if (u !== undefined && u !== '' && !['1', 'unitless', 'dimensionless', 'none', 'ratio'].includes(u)) {
    return false;
  }
  if (!name || /sqi|hclass|clutter|width|snr|phidp/i.test(name)) return false;
  return (
    /^(rhohv|rho_hv|rhv|rho|cc_hv|ccor|cc)(_|$)/i.test(name.trim()) ||
    /correlation_coefficient|cross_correlation/i.test(name)
  );
}

export function isPhidpName(name?: string, units?: string) {
  if (!name || /kdp|specific|azimuth|elevation/i.test(name)) return false;
  if (/phidp|phi_dp|dp_phase|differential_phase|differential_propagation_phase/i.test(name)) return true;
  const u = units?.trim().toLowerCase();
  return (
    (u === 'deg' || u === 'degree' || u === 'degrees' || u === '°' || u === 'rad') && /phase/i.test(name)
  );
}

export function polarKind(name?: string, units?: string): PolarKind {
  if (isZdrName(name, units)) return 'zdr';
  if (isKdpName(name, units)) return 'kdp';
  if (isPhidpName(name, units)) return 'phidp';
  if (isVelName(name, units)) return 'vel';
  if (isRhohvName(name, units)) return 'rhohv';
  return 'dbz';
}

export const POLAR_SCALES: Record<PolarKind, { min: number; max: number; threshold: number }> = {
  dbz: { min: 0, max: 60, threshold: 40 },
  zdr: ZDR_SCALE,
  kdp: KDP_SCALE,
  phidp: PHIDP_SCALE,
  vel: VEL_SCALE,
  rhohv: RHOHV_SCALE,
};

export type PolarFieldMeta = {
  kind: PolarKind;
  shortName: string;
  label: string;
  provenanceName: string;
  units: string;
  diffUnits: string;
  diffScale: { min: number; max: number };
  decimals: number;
  decimalScale: boolean;
  scaleStep: number;
  minGap: number;
  minLimit: number;
  maxLimit: number;
  thresholdMin: number;
  thresholdMax: number;
  thresholdStep: number;
  note: string;
  dist: { title: string; binLabel: string; binSize: number; lo: number; hi: number };
};

export const POLAR_META: Record<PolarKind, PolarFieldMeta> = {
  dbz: {
    kind: 'dbz',
    shortName: 'DBZ',
    label: 'Reflectivity',
    provenanceName: 'reflectivity',
    units: 'dBZ',
    diffUnits: 'ΔdBZ',
    diffScale: { min: -20, max: 20 },
    decimals: 1,
    decimalScale: false,
    scaleStep: 1,
    minGap: 1,
    minLimit: -40,
    maxLimit: 100,
    thresholdMin: -20,
    thresholdMax: 80,
    thresholdStep: 5,
    note: 'Equivalent reflectivity factor',
    dist: { title: 'Reflectivity distribution', binLabel: '5 dBZ bins', binSize: 5, lo: 0, hi: 65 },
  },
  zdr: {
    kind: 'zdr',
    shortName: 'ZDR',
    label: 'Differential reflectivity',
    provenanceName: 'differential_reflectivity',
    units: 'dB',
    diffUnits: 'ΔdB',
    diffScale: { min: -4, max: 4 },
    decimals: 1,
    decimalScale: true,
    scaleStep: 0.5,
    minGap: 0.5,
    minLimit: -40,
    maxLimit: 20,
    thresholdMin: -10,
    thresholdMax: 15,
    thresholdStep: 0.5,
    note: 'Drop shape (H/V ratio) · > 0 dB = oblate rain',
    dist: {
      title: 'Differential reflectivity distribution',
      binLabel: '0.5 dB bins',
      binSize: 0.5,
      lo: -3,
      hi: 6,
    },
  },
  kdp: {
    kind: 'kdp',
    shortName: 'KDP',
    label: 'Specific Differential Phase',
    provenanceName: 'specific_differential_phase',
    units: '°/km',
    diffUnits: 'Δ°/km',
    diffScale: { min: -2, max: 2 },
    decimals: 2,
    decimalScale: true,
    scaleStep: 0.5,
    minGap: 0.5,
    minLimit: -40,
    maxLimit: 40,
    thresholdMin: -5,
    thresholdMax: 20,
    thresholdStep: 0.25,
    note: 'Phase shift rate · high °/km = heavy liquid rain',
    dist: {
      title: 'Specific diff. phase distribution',
      binLabel: '0.25 °/km bins',
      binSize: 0.25,
      lo: -0.5,
      hi: 2.5,
    },
  },
  phidp: {
    kind: 'phidp',
    shortName: 'PHIDP',
    label: 'Differential Phase (ΦDP)',
    provenanceName: 'differential_phase',
    units: '°',
    diffUnits: 'Δ°',
    diffScale: { min: -45, max: 45 },
    decimals: 1,
    decimalScale: false,
    scaleStep: 5,
    minGap: 5,
    minLimit: -180,
    maxLimit: 360,
    thresholdMin: 0,
    thresholdMax: 360,
    thresholdStep: 5,
    note: 'Raw differential phase (°) · [0°–180°) packed in MBL-RADAR',
    dist: {
      title: 'Differential phase distribution',
      binLabel: '15° bins',
      binSize: 15,
      lo: 0,
      hi: 180,
    },
  },
  vel: {
    kind: 'vel',
    shortName: 'VEL',
    label: 'Doppler velocity',
    provenanceName: 'radial_velocity',
    units: 'm/s',
    diffUnits: 'Δm/s',
    diffScale: { min: -20, max: 20 },
    decimals: 1,
    decimalScale: false,
    scaleStep: 1,
    minGap: 1,
    minLimit: -100,
    maxLimit: 100,
    thresholdMin: 0,
    thresholdMax: 80,
    thresholdStep: 2,
    note: '< 0 inbound · > 0 outbound',
    dist: { title: 'Doppler velocity distribution', binLabel: '2 m/s bins', binSize: 2, lo: -20, hi: 20 },
  },
  rhohv: {
    kind: 'rhohv',
    shortName: 'RHOHV',
    label: 'Correlation Coefficient (ρHV)',
    provenanceName: 'correlation_coefficient',
    units: 'dimensionless',
    diffUnits: 'ΔρHV',
    diffScale: { min: -0.5, max: 0.5 },
    decimals: 3,
    decimalScale: true,
    scaleStep: 0.1,
    minGap: 0.1,
    minLimit: 0,
    maxLimit: 1.05,
    thresholdMin: 0,
    thresholdMax: 1,
    thresholdStep: 0.05,
    note: 'Cross-pol coherence (0–1) · ≥ 0.95 uniform rain',
    dist: {
      title: 'Correlation coefficient distribution',
      binLabel: '0.1 bins',
      binSize: 0.1,
      lo: 0,
      hi: 1.0,
    },
  },
};

export type TimeZone = 'UTC' | 'IST';
const IST_OFFSET_MS = 5.5 * 3600000;

function shiftedIsoDate(iso: string, tz: TimeZone): Date | null {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms + (tz === 'IST' ? IST_OFFSET_MS : 0));
}

/** "12:00" in UTC from an ISO timestamp. */
export function utcClock(iso: string) {
  return shiftedIsoDate(iso, 'UTC')?.toISOString().slice(11, 16) ?? '--:--';
}
/** India Standard Time (UTC+05:30) clock for the same instant. */
export function istClock(iso: string) {
  return shiftedIsoDate(iso, 'IST')?.toISOString().slice(11, 16) ?? '--:--';
}
/** "YYYY-MM-DD" in the selected timezone (handles UTC/IST date boundaries). */
export function dateInTz(iso: string, tz: TimeZone) {
  return shiftedIsoDate(iso, tz)?.toISOString().slice(0, 10) ?? '';
}
/** Full "YYYY-MM-DD HH:MM:SS UTC|IST" timestamp in the selected timezone. */
export function formatDateTimeTz(iso: string, tz: TimeZone) {
  const d = shiftedIsoDate(iso, tz);
  if (!d) return iso || '—';
  return `${d.toISOString().slice(0, 19).replace('T', ' ')} ${tz}`;
}
export function formatDay(date: string) {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}
