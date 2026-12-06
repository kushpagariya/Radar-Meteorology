import { download, PALETTE, paletteStops, VERSION } from '../data';
import type {
  AccumulationResponse,
  RainfallEstimateResponse,
  RegionalAnalysisResponse,
  TimeSeriesResponse,
} from './rainfallTypes';

type GateExportRow = {
  azimuth_deg: number;
  range_km: number;
  beam_height_km: number;
  dbz: number | null;
  dbz_corr: number | null;
  zdr_db: number | null;
  kdp_deg_km: number | null;
  phidp_deg: number | null;
  rhohv: number | null;
  sqi: number | null;
  rain_rate_mm_hr: number | null;
  qc_status: string;
  intensity_category: string;
};

type GateExportResponse = {
  metadata: Record<string, unknown>;
  rows: GateExportRow[];
};

function renderPngWithMetadata(
  canvas: HTMLCanvasElement | null,
  filename: string,
  title: string,
  subtitle: string,
  footer: string,
  scaleMin: number,
  scaleMax: number,
) {
  if (!canvas) return;
  const out = document.createElement('canvas');
  const padTop = 74;
  const padBottom = 68;
  out.width = Math.max(canvas.width, 760);
  out.height = canvas.height + padTop + padBottom;
  const ctx = out.getContext('2d')!;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, out.width, out.height);

  ctx.fillStyle = '#162b2a';
  ctx.font = '600 18px "DM Sans", sans-serif';
  ctx.fillText(title, 20, 28);
  ctx.fillStyle = '#425652';
  ctx.font = '13px "DM Sans", sans-serif';
  ctx.fillText(subtitle, 20, 50);

  const drawX = Math.max(0, Math.round((out.width - canvas.width) / 2));
  ctx.drawImage(canvas, drawX, padTop);

  // Colorbar footer
  const barY = canvas.height + padTop + 14;
  const barW = Math.min(340, out.width - 40);
  const barX = 20;
  for (const s of paletteStops(PALETTE, scaleMin, scaleMax)) {
    const x0 = barX + (s.fromPct / 100) * barW;
    const x1 = barX + (s.toPct / 100) * barW;
    ctx.fillStyle = s.color;
    ctx.fillRect(x0, barY, Math.max(1, x1 - x0), 10);
  }
  ctx.fillStyle = '#243c39';
  ctx.font = '11px "DM Sans", sans-serif';
  ctx.fillText(`${scaleMin}`, barX, barY + 24);
  ctx.fillText(`${((scaleMin + scaleMax) / 2).toFixed(1)}`, barX + barW / 2 - 10, barY + 24);
  ctx.fillText(`${scaleMax}`, barX + barW - 22, barY + 24);
  ctx.fillStyle = '#4b5e58';
  ctx.fillText(footer, barX, barY + 42);

  out.toBlob((blob) => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  });
}

export function exportRainRatePng(
  canvas: HTMLCanvasElement | null,
  est: RainfallEstimateResponse,
  scaleMin: number,
  scaleMax: number,
) {
  const title = `${est.site_name} · ${est.algorithm.label} · ${est.elevation.toFixed(1)}° (${est.timestamp})`;
  const subtitle = `Eq: ${est.algorithm.equation} · Atten: ${est.attenuation.attenuation_correction_applied ? 'Experimental PIA' : 'Uncorrected'} · Valid gates: ${est.qc.valid_gates.toLocaleString()}`;
  const footer = `Units: mm/h · Gauge validated: No · File: ${est.name} · Version: ${VERSION}`;
  renderPngWithMetadata(canvas, `${est.id}.png`, title, subtitle, footer, scaleMin, scaleMax);
}

export function exportAccumulationPng(
  canvas: HTMLCanvasElement | null,
  acc: AccumulationResponse,
  scaleMax: number,
) {
  const title = `${acc.site_name} · Rainfall Accumulation · ${acc.elevation.toFixed(1)}°`;
  const subtitle = `Window (${acc.timezone}): ${acc.start} to ${acc.end} (${acc.accumulation.volume_count} vols, ${acc.accumulation.period_hours} h)`;
  const footer = `Units: mm · Algorithm: ${acc.algorithm.algorithm.toUpperCase()} · Max: ${acc.accumulation.max_mm ?? 'N/A'} mm · Excluded gaps: ${acc.accumulation.excluded_gaps.length} · Gauge validated: No`;
  renderPngWithMetadata(canvas, `${acc.id}.png`, title, subtitle, footer, 0, scaleMax);
}

export function exportTimeSeriesCsv(
  ts: TimeSeriesResponse,
  config: RainfallEstimateResponse['config'] | Record<string, unknown>,
) {
  const lines = [
    `# Radar Station: Mahabaleshwar (MBL-RADAR)`,
    `# Archive Date: ${ts.date} | Elevation Sweep: ${ts.elevation_deg} deg | Timezone: ${ts.timezone}`,
    `# Interval: ${ts.start} to ${ts.end} | Volumes: ${ts.volume_count}`,
    `# Active Algorithm: ${ts.active_algorithm.label} | Equation: ${ts.active_algorithm.equation}`,
    `# Coefficients: ${JSON.stringify(ts.active_algorithm.coefficients)}`,
    `# Gauge Validated: false | Processing Version: ${VERSION}`,
    `# Configuration: ${JSON.stringify(config)}`,
    'timestamp,volume_index,volume_name,azimuth_coverage_pct,zr_mean_mm_hr,zr_median_mm_hr,zr_max_mm_hr,zr_valid_gates,kdp_mean_mm_hr,kdp_median_mm_hr,kdp_max_mm_hr,kdp_valid_gates,hybrid_mean_mm_hr,hybrid_median_mm_hr,hybrid_max_mm_hr,hybrid_valid_gates',
  ];
  for (const pt of ts.series) {
    const val = (n: number | null | undefined) => (n == null ? '' : String(n));
    lines.push(
      [
        `"${pt.timestamp}"`,
        pt.volume_index,
        `"${pt.volume_name}"`,
        pt.azimuth_coverage_pct,
        val(pt.zr.mean),
        val(pt.zr.median),
        val(pt.zr.max),
        pt.zr.valid_gates,
        val(pt.kdp?.mean),
        val(pt.kdp?.median),
        val(pt.kdp?.max),
        val(pt.kdp?.valid_gates),
        val(pt.hybrid?.mean),
        val(pt.hybrid?.median),
        val(pt.hybrid?.max),
        val(pt.hybrid?.valid_gates),
      ].join(','),
    );
  }
  download(`rainfall-timeseries-${ts.date}-s${ts.sweep}.csv`, lines.join('\n'), 'text/csv');
}

export function exportGateLevelCsv(data: GateExportResponse, filenameBase: string) {
  const m = data.metadata;
  const lines = [
    `# Derived Rainfall Estimates (not original NetCDF observations)`,
    `# Metadata: ${JSON.stringify(m)}`,
    'azimuth_deg,range_km,beam_height_km,dbz,dbz_corr,zdr_db,kdp_deg_km,phidp_deg,rhohv,sqi,rain_rate_mm_hr,qc_status,intensity_category',
  ];
  for (const r of data.rows) {
    const v = (x: number | null) => (x == null ? '' : String(x));
    lines.push(
      [
        r.azimuth_deg,
        r.range_km,
        r.beam_height_km,
        v(r.dbz),
        v(r.dbz_corr),
        v(r.zdr_db),
        v(r.kdp_deg_km),
        v(r.phidp_deg),
        v(r.rhohv),
        v(r.sqi),
        v(r.rain_rate_mm_hr),
        r.qc_status,
        `"${r.intensity_category}"`,
      ].join(','),
    );
  }
  download(`${filenameBase}-gates.csv`, lines.join('\n'), 'text/csv');
}

export function exportSummaryJson(payload: {
  estimate: RainfallEstimateResponse | null;
  timeseries: TimeSeriesResponse | null;
  accumulation: AccumulationResponse | null;
  regional: RegionalAnalysisResponse | null;
}) {
  const est = payload.estimate;
  const doc = {
    note: 'Derived scientific rainfall analysis summary. Gauge validation = false.',
    exported_at: new Date().toISOString(),
    processing_version: VERSION,
    provenance: est
      ? {
          radar_station: est.site_name,
          source_file: est.name,
          timestamp: est.timestamp,
          timezone: est.timezone,
          elevation_deg: est.elevation,
          sweep: est.sweep,
          algorithm: est.algorithm,
          attenuation: est.attenuation,
          qc: est.qc,
        }
      : null,
    single_volume_statistics: est?.statistics ?? null,
    intensity_distribution: est?.intensity_distribution ?? null,
    temporal_summary: payload.timeseries
      ? {
          date: payload.timeseries.date,
          start: payload.timeseries.start,
          end: payload.timeseries.end,
          timezone: payload.timeseries.timezone,
          volume_count: payload.timeseries.volume_count,
          span_hours: payload.timeseries.span_hours,
        }
      : null,
    accumulation_summary: payload.accumulation?.accumulation ?? null,
    regional_summary: payload.regional ?? null,
  };
  download(`rainfall-summary-${est?.name ?? 'analysis'}.json`, JSON.stringify(doc, null, 2));
}

export function exportMetadataJson(est: RainfallEstimateResponse) {
  const doc = {
    radar_station: est.site_name,
    latitude: est.latitude,
    longitude: est.longitude,
    altitude_m: est.altitude_m,
    frequency_ghz: est.frequency_ghz,
    source_volume: est.name,
    source_variables: est.source_vars,
    timestamp: est.timestamp,
    timestamp_utc: est.timestamp_utc,
    timezone: est.timezone,
    elevation_deg: est.elevation,
    sweep: est.sweep,
    selected_algorithm: est.algorithm,
    quality_control_settings: est.config.qc,
    quality_control_counts: est.qc,
    attenuation_correction_status: est.attenuation,
    full_configuration: est.config,
    processing_version: est.processing.version,
    exported_at: new Date().toISOString(),
  };
  download(`rainfall-metadata-${est.name}.json`, JSON.stringify(doc, null, 2));
}
