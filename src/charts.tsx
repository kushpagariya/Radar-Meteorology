import { useEffect, useMemo, useRef, useState } from 'react';
import {
  BEAMWIDTH_DEG,
  beamHeight,
  colorFor,
  dbzRedAt,
  formatDistance,
  nearestGate,
  PALETTE,
  POLAR_META,
  type QvpData,
  type Scan,
} from './data';
import { boundaryTag, clockIn, useTimeZone } from './dashboard/timeZone';

/**
 * Range–height cross-section along one azimuth, assembled from the available PPI sweeps.
 * Each gate is drawn as its beam volume (centre ± half the assumed beamwidth) under the 4/3 Earth model.
 */
export function CrossSection({
  sweeps,
  azimuth,
  range,
  min,
  max,
  transform,
  units,
  palette = PALETTE,
  pinRange,
  beamwidth = BEAMWIDTH_DEG,
  canvasRef,
}: {
  sweeps: Scan[];
  azimuth: number;
  range: number;
  min: number;
  max: number;
  transform: (v: number) => number;
  units: string;
  palette?: string[];
  pinRange?: number | null;
  beamwidth?: number;
  canvasRef?: React.RefObject<HTMLCanvasElement | null>;
}) {
  const own = useRef<HTMLCanvasElement>(null),
    ref = canvasRef || own;
  const [probe, setProbe] = useState<{ r: number; h: number; v: number | null; el: number } | null>(null);
  const [dark, setDark] = useState(false);

  useEffect(() => {
    const host = ref.current?.closest('[data-theme]');
    if (!host) return;
    const sync = () => setDark(host.getAttribute('data-theme') === 'dark');
    sync();
    const mo = new MutationObserver(sync);
    mo.observe(host, { attributes: true, attributeFilter: ['data-theme'] });
    return () => mo.disconnect();
  }, [ref]);
  const topKm = Math.min(
    16,
    Math.max(4, Math.ceil(Math.max(...sweeps.map((s) => beamHeight(range, s.elevation + beamwidth / 2))))),
  );
  const pad = { l: 52, r: 18, t: 18, b: 58 };

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const draw = () => {
      const w = canvas.clientWidth,
        h = canvas.clientHeight,
        dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = w * dpr;
      canvas.height = h * dpr;
      const ctx = canvas.getContext('2d')!;
      ctx.scale(dpr, dpr);
      ctx.fillStyle = dark ? '#0b1519' : '#f8faf8';
      ctx.fillRect(0, 0, w, h);
      const pw = w - pad.l - pad.r,
        ph = h - pad.t - pad.b;
      const X = (r: number) => pad.l + (r / range) * pw,
        Y = (km: number) => pad.t + ph - (km / topKm) * ph;

      // Grid
      ctx.strokeStyle = dark ? '#1e3138' : '#cfd9cd';
      ctx.lineWidth = 1;
      ctx.font = '500 11px "DM Sans", sans-serif';
      ctx.fillStyle = dark ? '#9bb0aa' : '#354b47';
      for (let k = 0; k <= topKm; k += topKm > 8 ? 2 : 1) {
        ctx.beginPath();
        ctx.moveTo(pad.l, Y(k));
        ctx.lineTo(w - pad.r, Y(k));
        ctx.stroke();
        ctx.textAlign = 'right';
        ctx.fillText(`${k} km`, pad.l - 8, Y(k) + 4);
      }
      ctx.textAlign = 'center';
      for (let i = 0; i <= 4; i++) {
        const r = (range * i) / 4;
        ctx.fillText(formatDistance(r), X(r), h - pad.b + 18);
      }

      const placed: [number, number][] = [];
      for (const s of sweeps) {
        const idx = nearestGate(s, { az: azimuth, range: s.ranges[0] });
        if (!idx) continue;
        const row = s.values[idx.ai];
        const lo = s.elevation - beamwidth / 2,
          hi = s.elevation + beamwidth / 2;
        s.ranges.forEach((r, ri) => {
          const v = row[ri];
          if (v == null || r > range) return;
          const r0 = ri ? (s.ranges[ri - 1] + r) / 2 : Math.max(0, r - (s.ranges[1] - r) / 2);
          const r1 = Math.min(range, ri < s.ranges.length - 1 ? (r + s.ranges[ri + 1]) / 2 : r);
          ctx.beginPath();
          ctx.moveTo(X(r0), Y(beamHeight(r0, lo)));
          // Half-pixel overlap hides anti-aliasing seams between adjacent gates.
          ctx.lineTo(X(r1) + 0.5, Y(beamHeight(r1, lo)));
          ctx.lineTo(X(r1) + 0.5, Y(beamHeight(r1, hi)));
          ctx.lineTo(X(r0), Y(beamHeight(r0, hi)));
          ctx.closePath();
          ctx.fillStyle = colorFor(transform(v), min, max, palette, dbzRedAt(units));
          ctx.fill();
        });
        // Beam centre line and elevation label
        ctx.strokeStyle = dark ? 'rgba(155, 176, 170, 0.38)' : '#2f4f4c55';
        ctx.setLineDash([2, 4]);
        ctx.beginPath();
        for (let r = 0; r <= range; r += range / 60) {
          r === 0
            ? ctx.moveTo(X(r), Y(beamHeight(r, s.elevation)))
            : ctx.lineTo(X(r), Y(beamHeight(r, s.elevation)));
        }
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = dark ? '#c8d6d2' : '#35514d';
        ctx.textAlign = 'left';
        // Label where the beam centre leaves the plot (right edge or top), skipping overlaps.
        const hEnd = beamHeight(range, s.elevation);
        let lx = w - pad.r - 30,
          ly = Y(hEnd) - 4;
        if (hEnd > topKm) {
          let r = range;
          while (r > 0 && beamHeight(r, s.elevation) > topKm) r -= range / 200;
          lx = Math.min(w - pad.r - 30, X(r) + 4);
          ly = pad.t + 10;
        }
        if (!placed.some(([px, py]) => Math.abs(px - lx) < 30 && Math.abs(py - ly) < 12)) {
          ctx.fillText(`${s.elevation.toFixed(1)}°`, lx, ly);
          placed.push([lx, ly]);
        }
      }
      if (pinRange != null && pinRange <= range) {
        ctx.strokeStyle = dark ? '#e7f0ed' : '#1e3f3f';
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(X(pinRange), pad.t);
        ctx.lineTo(X(pinRange), pad.t + ph);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      ctx.strokeStyle = dark ? '#354d54' : '#9fb0a8';
      ctx.beginPath();
      ctx.moveTo(pad.l, pad.t + ph);
      ctx.lineTo(w - pad.r, pad.t + ph);
      ctx.stroke();
    };
    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    draw();
    return () => observer.disconnect();
  }, [sweeps, azimuth, range, min, max, transform, palette, units, topKm, pinRange, ref, beamwidth, dark]);

  function move(e: React.PointerEvent<HTMLCanvasElement>) {
    const box = e.currentTarget.getBoundingClientRect();
    const pw = box.width - pad.l - pad.r,
      ph = box.height - pad.t - pad.b;
    const r = ((e.clientX - box.left - pad.l) / pw) * range,
      km = ((pad.t + ph - (e.clientY - box.top)) / ph) * topKm;
    if (r < 0 || r > range || km < 0) return setProbe(null);
    for (const s of sweeps) {
      if (
        km >= beamHeight(r, s.elevation - beamwidth / 2) &&
        km <= beamHeight(r, s.elevation + beamwidth / 2)
      ) {
        const idx = nearestGate(s, { az: azimuth, range: r });
        const raw = idx ? s.values[idx.ai][idx.ri] : null;
        return setProbe({ r, h: km, v: raw == null ? null : transform(raw), el: s.elevation });
      }
    }
    setProbe({ r, h: km, v: null, el: NaN });
  }

  return (
    <div className="radar-plot cross-section">
      <canvas
        ref={ref}
        onPointerMove={move}
        onPointerLeave={() => setProbe(null)}
        aria-label={`Range–height cross-section at azimuth ${azimuth.toFixed(1)} degrees from ${sweeps.length} sweeps.`}
      />
      <div className="plot-readout" aria-live="polite">
        {probe ? (
          <>
            <span>
              {probe.v !== null
                ? units === 'dimensionless'
                  ? `Correlation Coefficient (ρHV): ${probe.v.toFixed(3)}`
                  : `${probe.v.toFixed(units === '°/km' ? 2 : 1)} ${units}`
                : Number.isFinite(probe.el)
                  ? 'No echo'
                  : 'Between beams · not sampled'}
            </span>
            <span>
              {probe.r.toFixed(1)} km · {probe.h.toFixed(2)} km height
              {Number.isFinite(probe.el) && ` · ${probe.el.toFixed(1)}° sweep`}
            </span>
          </>
        ) : (
          <>
            <span>
              Azimuth {azimuth.toFixed(1)}° · {sweeps.length} sweep{sweeps.length === 1 ? '' : 's'}
            </span>
            <span>
              4/3 Earth beam model · {Number(beamwidth.toFixed(2))}°{' '}
              {beamwidth === BEAMWIDTH_DEG ? 'assumed' : 'file'} beamwidth
            </span>
          </>
        )}
      </div>
    </div>
  );
}

/** Small accessible line chart for a gate's value through time. */
export function TimeSeries({
  points,
  units,
  current,
  onSelect,
}: {
  points: { label: string; value: number | null }[];
  units: string;
  current: number;
  onSelect?: (i: number) => void;
}) {
  const W = 320,
    H = 176,
    pad = { l: 34, r: 22, t: 12, b: 24 };
  const vals = points.map((p) => p.value).filter((v): v is number => v !== null);
  const hi = Math.max(10, Math.ceil((Math.max(...vals, 0) + 2) / 10) * 10);
  const X = (i: number) => pad.l + (i / Math.max(1, points.length - 1)) * (W - pad.l - pad.r);
  const Y = (v: number) => pad.t + (1 - v / hi) * (H - pad.t - pad.b);
  const segments: string[] = [];
  let seg = '';
  points.forEach((p, i) => {
    if (p.value === null) {
      if (seg) segments.push(seg);
      seg = '';
    } else seg += `${seg ? 'L' : 'M'}${X(i)},${Y(p.value)}`;
  });
  if (seg) segments.push(seg);
  return (
    <svg
      className="mini-chart"
      viewBox={`0 0 ${W} ${H}`}
      role="img"
      aria-label={
        points.length > 24
          ? `Values at the pinned gate for ${points.length} times; peak ${Math.max(...vals, 0).toFixed(1)} ${units}`
          : `Values at the pinned gate: ${points.map((p) => `${p.label} ${p.value === null ? 'no data' : p.value.toFixed(1) + ' ' + units}`).join(', ')}`
      }
    >
      {[0, 0.5, 1].map((f) => (
        <g key={f}>
          <line x1={pad.l} x2={W - pad.r} y1={Y(hi * f)} y2={Y(hi * f)} className="grid" />
          <text x={pad.l - 6} y={Y(hi * f) + 3} textAnchor="end">
            {(hi * f).toFixed(0)}
          </text>
        </g>
      ))}
      {segments.map((d, i) => (
        <path key={i} d={d} className="line" />
      ))}
      {points.map((p, i) => {
        const dense = points.length > 24;
        const step = Math.ceil(points.length / 6);
        const slot = (W - pad.l - pad.r) / Math.max(1, points.length - 1);
        return (
          <g key={i} onClick={() => onSelect?.(i)} className={onSelect ? 'clickable' : undefined}>
            <rect x={X(i) - slot / 2} y={pad.t} width={slot} height={H - pad.t - pad.b} fill="transparent" />
            {p.value !== null && (!dense || i === current) && (
              <circle
                cx={X(i)}
                cy={Y(p.value)}
                r={i === current ? 4.5 : 3}
                className={i === current ? 'dot current' : 'dot'}
              />
            )}
            {(!dense || i % step === 0) && (
              <text
                x={X(i)}
                y={H - 6}
                textAnchor="middle"
                className={i === current && !dense ? 'current' : ''}
              >
                {p.label}
              </text>
            )}
          </g>
        );
      })}
      {points.length > 24 && points[current] && (
        <line x1={X(current)} x2={X(current)} y1={pad.t} y2={H - pad.b} className="cursor" />
      )}
    </svg>
  );
}

/** Distribution of gate values with the data palette. */
export function Histogram({
  bins,
  threshold,
  absThreshold = false,
  units = 'dBZ',
  min = 0,
  max = 60,
  palette = PALETTE,
  label = 'Reflectivity distribution',
}: {
  bins: { from: number; to: number; count: number }[];
  threshold: number | null;
  absThreshold?: boolean;
  units?: string;
  min?: number;
  max?: number;
  palette?: string[];
  label?: string;
}) {
  const W = 320,
    H = 176,
    pad = { l: 8, r: 8, t: 10, b: 24 };
  const top = Math.max(1, ...bins.map((b) => b.count));
  const bw = (W - pad.l - pad.r) / bins.length;
  const tickStep = bins.length > 14 ? 3 : 2;
  return (
    <svg
      className="mini-chart"
      viewBox={`0 0 ${W} ${H}`}
      role="img"
      aria-label={`${label}: ${bins.map((b) => `${b.from} to ${b.to} ${units} ${b.count} gates`).join(', ')}`}
    >
      {bins.map((b, i) => {
        const hgt = (b.count / top) * (H - pad.t - pad.b);
        const faded =
          threshold !== null &&
          (absThreshold ? Math.abs((b.from + b.to) / 2) < threshold : b.to <= threshold);
        return (
          <g key={b.from}>
            <rect
              x={pad.l + i * bw + 1}
              y={H - pad.b - hgt}
              width={bw - 2}
              height={hgt}
              rx={1.5}
              fill={colorFor(b.from + 0.01, min, max, palette, dbzRedAt(units))}
              opacity={faded ? 0.25 : 1}
            >
              <title>
                {b.from}–{b.to} {units}: {b.count.toLocaleString()} gates
              </title>
            </rect>
            {i % tickStep === 0 && (
              <text x={pad.l + i * bw} y={H - 8}>
                {b.from}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}

/** Quasi-Vertical Profile: 2D Time × Height azimuthal-average heatmap (or 1D height profile for a single file). */
export function QvpChart({
  qvp,
  min,
  max,
  transform,
  units,
  palette = PALETTE,
  threshold = null,
  absThreshold = false,
  currentTime = 0,
  altitudeM = 0,
  onSelectTime,
  canvasRef,
}: {
  qvp: QvpData;
  min: number;
  max: number;
  transform: (v: number) => number;
  units: string;
  palette?: string[];
  threshold?: number | null;
  absThreshold?: boolean;
  currentTime?: number;
  altitudeM?: number;
  onSelectTime?: (i: number) => void;
  canvasRef?: React.RefObject<HTMLCanvasElement | null>;
}) {
  const own = useRef<HTMLCanvasElement>(null),
    ref = canvasRef || own;
  const tz = useTimeZone();
  const [dark, setDark] = useState(false);
  const [probe, setProbe] = useState<{
    ti: number;
    hi: number;
    h: number;
    v: number | null;
    count: number;
  } | null>(null);

  useEffect(() => {
    const host = ref.current?.closest('[data-theme]');
    if (!host) return;
    const sync = () => setDark(host.getAttribute('data-theme') === 'dark');
    sync();
    const mo = new MutationObserver(sync);
    mo.observe(host, { attributes: true, attributeFilter: ['data-theme'] });
    return () => mo.disconnect();
  }, [ref]);

  const single = qvp.times.length <= 1;
  const topKm = useMemo(() => {
    let highest = 6;
    qvp.values.forEach((row) =>
      row.forEach((v, hi) => {
        if (v !== null) highest = Math.max(highest, qvp.heights_km[hi] + 1);
      }),
    );
    return Math.min(16, Math.ceil(highest / 2) * 2);
  }, [qvp]);

  const pad = { l: 54, r: 20, t: 18, b: 58 };
  const ms = useMemo(() => qvp.times.map((t) => Date.parse(t)), [qvp.times]);
  const dayStart = useMemo(() => {
    if (qvp.date) return Date.parse(`${qvp.date}T00:00:00Z`);
    return ms[0] ?? 0;
  }, [qvp.date, ms]);
  const spanMs = qvp.date ? 86400000 : Math.max(60000, (ms[ms.length - 1] ?? 0) - dayStart);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const draw = () => {
      const w = canvas.clientWidth,
        h = canvas.clientHeight,
        dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = w * dpr;
      canvas.height = h * dpr;
      const ctx = canvas.getContext('2d')!;
      ctx.scale(dpr, dpr);
      ctx.fillStyle = dark ? '#0b1519' : '#f8faf8';
      ctx.fillRect(0, 0, w, h);
      const pw = w - pad.l - pad.r,
        ph = h - pad.t - pad.b;
      const Y = (km: number) => pad.t + ph - (km / topKm) * ph;

      // Height grid
      ctx.strokeStyle = dark ? '#1e3138' : '#cfd9cd';
      ctx.lineWidth = 1;
      ctx.font = '500 11px "DM Sans", sans-serif';
      ctx.fillStyle = dark ? '#9bb0aa' : '#354b47';
      for (let k = 0; k <= topKm; k += 2) {
        ctx.beginPath();
        ctx.moveTo(pad.l, Y(k));
        ctx.lineTo(w - pad.r, Y(k));
        ctx.stroke();
        ctx.textAlign = 'right';
        ctx.fillText(`${k} km`, pad.l - 8, Y(k) + 4);
      }

      const dh = (qvp.heights_km[1] ?? 0.3) - (qvp.heights_km[0] ?? 0.1) || 0.2;

      if (single) {
        // Single-volume 1D vertical profile (Value on X, Height on Y)
        const Xv = (val: number) => pad.l + Math.max(0, Math.min(1, (val - min) / (max - min))) * pw;
        ctx.textAlign = 'center';
        for (let i = 0; i <= 4; i++) {
          const val = min + ((max - min) * i) / 4;
          const x = Xv(val);
          ctx.strokeStyle = dark ? '#1e3138' : '#cfd9cd';
          ctx.beginPath();
          ctx.moveTo(x, pad.t);
          ctx.lineTo(x, pad.t + ph);
          ctx.stroke();
          ctx.fillStyle = dark ? '#9bb0aa' : '#5c6a64';
          ctx.fillText(Number(val.toFixed(1)).toString(), x, h - pad.b + 18);
        }
        const row = qvp.values[0] ?? [];
        ctx.strokeStyle = dark ? '#5fd0c6' : '#1f6a70';
        ctx.lineWidth = 2;
        ctx.beginPath();
        let started = false;
        qvp.heights_km.forEach((km, hi) => {
          const raw = row[hi];
          if (raw === null || km > topKm) {
            started = false;
            return;
          }
          const x = Xv(transform(raw)),
            y = Y(km);
          started ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
          started = true;
        });
        ctx.stroke();
        qvp.heights_km.forEach((km, hi) => {
          const raw = row[hi];
          if (raw === null || km > topKm) return;
          const faded = threshold !== null && (absThreshold ? Math.abs(raw) : raw) < threshold;
          ctx.globalAlpha = faded ? 0.2 : 1;
          ctx.fillStyle = colorFor(transform(raw), min, max, palette, dbzRedAt(units));
          ctx.beginPath();
          ctx.arc(Xv(transform(raw)), Y(km), 3.5, 0, Math.PI * 2);
          ctx.fill();
        });
        ctx.globalAlpha = 1;
      } else {
        // 2D Time × Height heatmap
        const Xt = (tMs: number) => pad.l + ((tMs - dayStart) / spanMs) * pw;
        const colW = qvp.date ? Math.max(2, (pw / 144) * 0.92) : Math.max(6, pw / Math.max(1, ms.length));
        qvp.values.forEach((row, ti) => {
          const x = qvp.date ? Xt(ms[ti]) : pad.l + (ti / Math.max(1, ms.length)) * pw;
          const cw = qvp.date ? colW : pw / Math.max(1, ms.length);
          row.forEach((raw, hi) => {
            const km = qvp.heights_km[hi];
            if (raw === null || km > topKm) return;
            const y0 = Y(Math.min(topKm, km + dh / 2));
            const y1 = Y(Math.max(0, km - dh / 2));
            const faded = threshold !== null && (absThreshold ? Math.abs(raw) : raw) < threshold;
            ctx.globalAlpha = faded ? 0.16 : 0.96;
            ctx.fillStyle = colorFor(transform(raw), min, max, palette, dbzRedAt(units));
            ctx.fillRect(x, y0, cw + 0.5, Math.max(1, y1 - y0 + 0.5));
          });
        });
        ctx.globalAlpha = 1;

        // Time axis ticks
        ctx.fillStyle = dark ? '#9bb0aa' : '#354b47';
        ctx.textAlign = 'center';
        if (qvp.date) {
          for (let hr = 0; hr <= 24; hr += 3) {
            const tMs = dayStart + hr * 3600000;
            const x = Xt(tMs);
            const lbl =
              hr === 24 && tz === 'UTC' ? '24:00' : clockIn(tz, new Date(tMs).toISOString()).slice(0, 5);
            ctx.fillText(lbl, x, h - pad.b + 18);
          }
        } else {
          ms.forEach((tMs, ti) => {
            const x = pad.l + ((ti + 0.5) / ms.length) * pw;
            ctx.fillText(clockIn(tz, qvp.times[ti]).slice(0, 5), x, h - pad.b + 18);
          });
        }

        // Mean peak height reference line (bright band indicator when available)
        if (qvp.summary.mean_peak_height_km != null && qvp.summary.mean_peak_height_km <= topKm) {
          const py = Y(qvp.summary.mean_peak_height_km);
          ctx.strokeStyle = dark ? 'rgba(231, 240, 237, 0.45)' : 'rgba(30, 63, 63, 0.35)';
          ctx.setLineDash([4, 4]);
          ctx.beginPath();
          ctx.moveTo(pad.l, py);
          ctx.lineTo(w - pad.r, py);
          ctx.stroke();
          ctx.setLineDash([]);
        }

        // Current scan time cursor
        if (currentTime >= 0 && currentTime < ms.length) {
          const cx = qvp.date
            ? Xt(ms[currentTime]) + colW / 2
            : pad.l + ((currentTime + 0.5) / ms.length) * pw;
          ctx.strokeStyle = dark ? '#e7f0ed' : '#1e3f3f';
          ctx.lineWidth = 1.5;
          ctx.setLineDash([3, 3]);
          ctx.beginPath();
          ctx.moveTo(cx, pad.t);
          ctx.lineTo(cx, pad.t + ph);
          ctx.stroke();
          ctx.setLineDash([]);
        }
      }

      ctx.strokeStyle = dark ? '#354d54' : '#9fb0a8';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(pad.l, pad.t + ph);
      ctx.lineTo(w - pad.r, pad.t + ph);
      ctx.stroke();
    };
    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    draw();
    return () => observer.disconnect();
  }, [
    qvp,
    min,
    max,
    transform,
    palette,
    units,
    threshold,
    absThreshold,
    currentTime,
    topKm,
    dayStart,
    spanMs,
    ms,
    single,
    dark,
    tz,
    ref,
  ]);

  function locate(e: React.MouseEvent<HTMLCanvasElement>) {
    const box = e.currentTarget.getBoundingClientRect();
    const pw = box.width - pad.l - pad.r,
      ph = box.height - pad.t - pad.b;
    const x = e.clientX - box.left - pad.l,
      y = e.clientY - box.top - pad.t;
    if (x < 0 || x > pw || y < 0 || y > ph) return null;
    const km = ((ph - y) / ph) * topKm;
    const hi = qvp.heights_km.reduce(
      (best, h, i) => (Math.abs(h - km) < Math.abs(qvp.heights_km[best] - km) ? i : best),
      0,
    );
    let ti = 0;
    if (!single) {
      if (qvp.date) {
        const tMs = dayStart + (x / pw) * spanMs;
        ms.forEach((m, i) => {
          if (Math.abs(m - tMs) < Math.abs(ms[ti] - tMs)) ti = i;
        });
      } else {
        ti = Math.max(0, Math.min(ms.length - 1, Math.floor((x / pw) * ms.length)));
      }
    }
    const raw = qvp.values[ti]?.[hi] ?? null;
    const count = qvp.counts[ti]?.[hi] ?? 0;
    return { ti, hi, h: qvp.heights_km[hi], v: raw === null ? null : transform(raw), count };
  }

  return (
    <div className="radar-plot cross-section">
      <canvas
        ref={ref}
        onPointerMove={(e) => setProbe(locate(e))}
        onPointerLeave={() => setProbe(null)}
        onClick={(e) => {
          const hit = locate(e);
          if (hit && !single) onSelectTime?.(hit.ti);
        }}
        style={{ cursor: single ? 'crosshair' : 'pointer' }}
        aria-label={`Quasi-Vertical Profile at ${qvp.elevation_deg.toFixed(1)} degrees across ${qvp.times.length} scan${qvp.times.length === 1 ? '' : 's'}.`}
      />
      <div className="plot-readout" aria-live="polite">
        {probe ? (
          <>
            <span>
              {probe.v !== null
                ? `${probe.v.toFixed(POLAR_META[qvp.kind]?.decimals ?? 1)} ${units}`
                : 'No echo'}
            </span>
            <span>
              {!single &&
                `${clockIn(tz, qvp.times[probe.ti])}${boundaryTag(tz, qvp.times[probe.ti], qvp.date)} · `}
              {probe.h.toFixed(1)} km above antenna
              {altitudeM > 0 && ` (${(probe.h + altitudeM / 1000).toFixed(1)} km ASL)`}
              {` · ${probe.count}/${qvp.total_rays} rays`}
            </span>
          </>
        ) : (
          <>
            <span>
              QVP · {qvp.elevation_deg.toFixed(1)}° elevation · {qvp.times.length} scan
              {qvp.times.length === 1 ? '' : 's'}
            </span>
            <span>
              {single
                ? 'Hover to inspect vertical profile'
                : 'Hover to inspect · click any time to select scan'}
            </span>
          </>
        )}
      </div>
    </div>
  );
}
