import { useMemo, useState } from 'react';
import Plot from '../Plot';
import { beamHeight, nearestGate, PALETTE, steppedGradient, type Gate, type Scan } from '../data';
import type { RainfallEstimateResponse } from './rainfallTypes';

type Props = {
  data: RainfallEstimateResponse;
  displayMin: number;
  displayMax: number;
  rangeKm: number;
  rings: boolean;
  canvasRef: React.RefObject<HTMLCanvasElement | null>;
};

export default function RainfallMap({ data, displayMin, displayMax, rangeKm, rings, canvasRef }: Props) {
  const [colorMode, setColorMode] = useState<'rate' | 'category'>('rate');
  const [pin, setPin] = useState<Gate | null>(null);
  const [hoverGate, setHoverGate] = useState<Gate | null>(null);

  const classes = data.config.intensity_classes;

  // Map rain-rate values either continuously (mm/h) or to category midpoints on the 6-class palette
  const plotScan: Scan = useMemo(() => {
    if (colorMode === 'rate') {
      return {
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
        field: 'rainfall_rate',
        units: 'mm/h',
        source: data.algorithm.label,
        sweep: data.sweep,
      };
    }
    const mapped = data.values.map((row) =>
      row.map((v) => {
        if (v === null) return null;
        const ci = classes.findIndex((c) => v >= c.min_mm_hr && (c.max_mm_hr === null || v < c.max_mm_hr));
        return ci >= 0 ? ci + 0.5 : classes.length - 0.5;
      }),
    );
    return {
      id: `${data.id}-cat`,
      name: data.name,
      timestamp: data.timestamp,
      synthetic: false,
      latitude: data.latitude,
      longitude: data.longitude,
      elevation: data.elevation,
      azimuths: data.azimuths,
      ranges: data.ranges,
      values: mapped,
      field: 'rainfall_category',
      units: 'class',
      source: 'Intensity classification',
      sweep: data.sweep,
    };
  }, [data, colorMode, classes]);

  const categoryPalette = useMemo(() => classes.map((c) => c.color), [classes]);

  const activeGate = hoverGate ?? pin;
  const inspected = useMemo(() => {
    if (!activeGate) return null;
    const idx = nearestGate(
      {
        azimuths: data.azimuths,
        ranges: data.ranges,
      } as Scan,
      activeGate,
    );
    if (!idx) return null;
    const { ai, ri } = idx;
    const az = data.azimuths[ai];
    const r = data.ranges[ri];
    const rate = data.values[ai]?.[ri] ?? null;
    const qc = data.qc_status[ai]?.[ri] ?? 0;
    const qcLabel = qc === 1 ? 'Valid (QC pass)' : qc === 2 ? 'Rejected by QC / policy' : 'Missing in NetCDF';
    const cat =
      rate == null
        ? '—'
        : (classes.find((c) => rate >= c.min_mm_hr && (c.max_mm_hr === null || rate < c.max_mm_hr))?.label ??
          classes[classes.length - 1].label);
    return {
      az,
      r,
      h: beamHeight(r, data.elevation),
      rate,
      qcLabel,
      cat,
      dbz: data.gate_layers.dbz?.[ai]?.[ri] ?? null,
      dbzCorr: data.gate_layers.dbz_corr?.[ai]?.[ri] ?? null,
      zdr: data.gate_layers.zdr?.[ai]?.[ri] ?? null,
      kdp: data.gate_layers.kdp?.[ai]?.[ri] ?? null,
      phidp: data.gate_layers.phidp?.[ai]?.[ri] ?? null,
      rhohv: data.gate_layers.rhohv?.[ai]?.[ri] ?? null,
      sqi: data.gate_layers.sqi?.[ai]?.[ri] ?? null,
    };
  }, [activeGate, data, classes]);

  function onPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    const box = e.currentTarget.getBoundingClientRect();
    const radius = Math.min(box.width, box.height) * 0.445;
    const dx = e.clientX - (box.left + box.width / 2);
    const dy = e.clientY - (box.top + box.height / 2);
    const dist = Math.hypot(dx, dy);
    if (dist > radius || dist < 1) {
      setHoverGate(null);
      return;
    }
    const az = ((Math.atan2(dx, -dy) * 180) / Math.PI + 360) % 360;
    const range = (dist / radius) * rangeKm;
    setHoverGate({ az, range });
  }

  return (
    <div>
      <div className="view-controls">
        <div className="segmented" role="group" aria-label="PPI color mapping">
          <button type="button" aria-pressed={colorMode === 'rate'} onClick={() => setColorMode('rate')}>
            Rain rate (mm/h)
          </button>
          <button
            type="button"
            aria-pressed={colorMode === 'category'}
            onClick={() => setColorMode('category')}
          >
            Intensity classification
          </button>
        </div>
        <p>
          <strong>{data.algorithm.label}</strong> · <code>{data.algorithm.equation}</code>
        </p>
        <span className="rain-inline-qualifier">
          Estimated rainfall at radar beam height; not surface rainfall.
        </span>
      </div>

      {data.algorithm.calibration_warning && (
        <div className="rain-warning-banner" role="status">
          {data.algorithm.calibration_warning}
        </div>
      )}

      <div onPointerMove={onPointerMove} onPointerLeave={() => setHoverGate(null)}>
        <Plot
          scan={plotScan}
          units={colorMode === 'rate' ? 'mm/h' : 'class'}
          palette={colorMode === 'rate' ? PALETTE : categoryPalette}
          range={rangeKm}
          min={colorMode === 'rate' ? displayMin : 0}
          max={colorMode === 'rate' ? displayMax : classes.length}
          rings={rings}
          pin={pin}
          onPin={setPin}
          label={`${data.algorithm.algorithm.toUpperCase()} Rainfall (${data.elevation.toFixed(1)}°)`}
          canvasRef={canvasRef}
        />
      </div>

      <div className="colorbar-row">
        <span>{colorMode === 'rate' ? 'Rainfall rate (mm/h)' : 'Intensity categories'}</span>
        <div className="colorbar-group">
          <div
            className="colorbar"
            style={{
              background:
                colorMode === 'rate'
                  ? steppedGradient(PALETTE, displayMin, displayMax)
                  : steppedGradient(categoryPalette, 0, classes.length),
            }}
          />
          <div className="colorbar-ticks">
            {colorMode === 'rate'
              ? [0, 0.25, 0.5, 0.75, 1].map((t) => (
                  <span key={t}>{(displayMin + (displayMax - displayMin) * t).toFixed(0)}</span>
                ))
              : classes.map((c) => <span key={c.id}>{c.label.replace(' rain', '')}</span>)}
          </div>
        </div>
      </div>

      <div className="rain-gate-inspector" aria-live="polite">
        {inspected ? (
          <div className="rain-gate-grid">
            <div>
              <span>Gate geometry</span>
              <strong>
                {inspected.az.toFixed(1)}° · {inspected.r.toFixed(2)} km · Beam {inspected.h.toFixed(2)} km
              </strong>
            </div>
            <div>
              <span>Estimated rain rate</span>
              <strong>
                {inspected.rate == null
                  ? 'Masked / N/A'
                  : `${inspected.rate.toFixed(2)} mm/h (${inspected.cat})`}
              </strong>
            </div>
            <div>
              <span>QC status</span>
              <strong>{inspected.qcLabel}</strong>
            </div>
            <div>
              <span>DBZ / ZDR</span>
              <strong>
                {inspected.dbz == null ? '—' : `${inspected.dbz.toFixed(1)} dBZ`}
                {inspected.dbzCorr != null ? ` (corr ${inspected.dbzCorr.toFixed(1)})` : ''} /{' '}
                {inspected.zdr == null ? '—' : `${inspected.zdr.toFixed(2)} dB`}
              </strong>
            </div>
            <div>
              <span>KDP / ΦDP</span>
              <strong>
                {inspected.kdp == null ? '—' : `${inspected.kdp.toFixed(2)} °/km`} /{' '}
                {inspected.phidp == null ? '—' : `${inspected.phidp.toFixed(1)}°`}
              </strong>
            </div>
            <div>
              <span>ρHV / SQI</span>
              <strong>
                {inspected.rhohv == null ? '—' : inspected.rhohv.toFixed(3)} /{' '}
                {inspected.sqi == null ? '—' : inspected.sqi.toFixed(3)}
              </strong>
            </div>
          </div>
        ) : (
          <p className="rain-gate-placeholder">
            Hover or click a radar gate to inspect moments, rain rate, and QC status.
          </p>
        )}
      </div>
    </div>
  );
}
