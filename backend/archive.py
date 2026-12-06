"""Read-side access to pipeline products and on-demand full-resolution sweeps."""
from __future__ import annotations

import json
import math
import zipfile
from collections import OrderedDict
from datetime import datetime
from pathlib import Path
from threading import RLock

import numpy as np

from .pipeline import DEFAULT_OUT, VolumeRef, accumulate, decode
from .science import _to_json_grid, compute_max_z, qvp_sweep_profile, read_scan, summarize_qvp
from .time_utils import format_timestamp, localize_payload, parse_utc

_lock = RLock()


class _LRU(OrderedDict):
    def __init__(self, size):
        super().__init__(); self.size = size

    def get_or(self, key, make):
        with _lock:
            if key in self:
                self.move_to_end(key); return self[key]
        value = make()
        with _lock:
            self[key] = value; self.move_to_end(key)
            while len(self) > self.size:
                self.popitem(last=False)
        return value


_cubes = _LRU(3)      # decoded day cubes (~60 MB each as float32)
_raw = _LRU(12)       # raw volume bytes (5–17 MB each)
_sweeps = _LRU(200)   # decoded display sweeps (fits a full 143-volume day without eviction)
_maxz = _LRU(160)     # column-maximum reflectivity composites
_qvp = _LRU(24)       # day-long Quasi-Vertical Profiles


class Archive:
    def __init__(self, root: Path | str = DEFAULT_OUT):
        self.root = Path(root)
        self._catalog_cache: dict[str, tuple[int, dict]] = {}

    def invalidate(self):
        with _lock:
            self._catalog_cache.clear()
            _cubes.clear()
            _raw.clear()
            _sweeps.clear()
            _maxz.clear()
            _qvp.clear()
        from .rainfall_analysis import invalidate_rainfall_caches
        invalidate_rainfall_caches()

    def _catalog_path(self, date):
        hits = sorted(self.root.glob(f'*/{date}/catalog.json'))
        if not hits:
            raise KeyError(date)
        return hits[0]

    def days(self):
        out = []
        for path in sorted(self.root.glob('*/*/catalog.json')):
            c = json.loads(path.read_text(encoding='utf-8'))
            out.append({k: c[k] for k in ('date', 'site', 'volume_count', 'expected_volumes', 'gaps', 'summary',
                                          'fixed_angles', 'profile_deviations', 'pipeline')})
        return out

    def _raw_catalog(self, date):
        path = self._catalog_path(date)
        mtime_ns = path.stat().st_mtime_ns
        with _lock:
            cached = self._catalog_cache.get(date)
            if cached and cached[0] == mtime_ns:
                return cached[1]
        data = json.loads(path.read_text(encoding='utf-8'))
        with _lock:
            self._catalog_cache[date] = (mtime_ns, data)
        return data

    def catalog(self, date, public=True, tz='UTC'):
        c = self._raw_catalog(date)
        if public:  # local source paths are not needed by the browser
            c = {**c, 'volumes': [{k: val for k, val in v.items() if k != 'source'} for v in c['volumes']]}
        return localize_payload(c, tz)

    def cube(self, date):
        def load():
            with np.load(self._catalog_path(date).parent / 'low.npz') as z:
                return {'dbz': decode(z['cube']), 'sampled': z['sampled'], 'times': z['times'],
                        'ranges': z['ranges_km'].astype(float), 'azimuths': z['azimuths'].astype(float)}
        return _cubes.get_or(date, load)

    def _volume(self, date, index):
        c = self.catalog(date, public=False)
        if not 0 <= index < len(c['volumes']):
            raise IndexError(index)
        return c, c['volumes'][index]

    def sweep(self, date, index, field, sweep, tz='UTC'):
        def load():
            c, v = self._volume(date, index)
            if field not in v['fields']:
                raise ValueError(f'Field {field} is not in this volume.')
            src = v['source']
            ref = VolumeRef(src['path'], src['member'], parse_utc(v['start']))
            try:
                raw = _raw.get_or((date, index), ref.read_bytes)
            except FileNotFoundError:
                raise FileNotFoundError('The original archive for this volume has moved. Re-run the pipeline ingest.')
            scan = read_scan(raw, field, sweep)
            scan.update({'id': f'{date}-{index}-{field}-{sweep}', 'name': v['name'], 'synthetic': False,
                         'fixed_angle': c['fixed_angles'][sweep],
                         'source': f"{c['site']['name']} CfRadial volume {v['volume_number']}; {field}; no attenuation correction"})
            return scan
        return localize_payload(_sweeps.get_or((date, index, field, sweep), load), tz)

    def max_z(self, date, index, field='DBZ', tz='UTC'):
        def load():
            c, v = self._volume(date, index)
            if field not in v['fields']:
                raise ValueError(f'Field {field} is not in this volume.')
            src = v['source']
            ref = VolumeRef(src['path'], src['member'], parse_utc(v['start']))
            try:
                raw = _raw.get_or((date, index), ref.read_bytes)
            except FileNotFoundError:
                raise FileNotFoundError('The original archive for this volume has moved. Re-run the pipeline ingest.')
            scan = compute_max_z(raw, field)
            scan.update({'id': f'{date}-{index}-{field}-maxz', 'name': v['name'], 'synthetic': False,
                         'source': f"{c['site']['name']} CfRadial volume {v['volume_number']}; Max Z ({field}); no attenuation correction"})
            return scan
        return localize_payload(_maxz.get_or((date, index, field), load), tz)

    def qvp(self, date, field='DBZ', sweep=None, tz='UTC'):
        c = self.catalog(date, public=False)
        angles = c['fixed_angles']
        if sweep is None:
            sweep = min(range(len(angles)), key=lambda i: abs(angles[i] - 12.0))
        if not 0 <= sweep < len(angles):
            raise ValueError('The selected sweep is outside this day’s fixed angles.')
        if field not in c['fields']:
            raise ValueError(f'Field {field} is not in this day’s catalog.')

        def load():
            safe_field = ''.join(ch for ch in field if ch.isalnum() or ch in ('_', '-'))
            cache_file = self._catalog_path(date).parent / f'qvp_{safe_field}_{sweep}.json'
            if cache_file.is_file():
                try:
                    return json.loads(cache_file.read_text(encoding='utf-8'))
                except Exception:
                    pass

            if not c['volumes']:
                raise ValueError(f'No volumes available for {date}.')
            times, matrix, counts = [], [], []
            total_rays = 360
            kind, units = 'reflectivity', 'dBZ'
            heights_km = []
            zips = {}
            try:
                for v in c['volumes']:
                    src = v['source']
                    if src['member'] is None:
                        raw = Path(src['path']).read_bytes()
                    else:
                        zf = zips.get(src['path'])
                        if zf is None:
                            if not Path(src['path']).is_file():
                                raise FileNotFoundError('The original archive for this volume has moved. Re-run the pipeline ingest.')
                            zf = zips[src['path']] = zipfile.ZipFile(src['path'])
                        raw = zf.read(src['member'])
                    prof = qvp_sweep_profile(raw, field, sweep)
                    times.append(v['start'])
                    matrix.append(prof['values'])
                    counts.append(prof['counts'])
                    total_rays = prof['total_rays']
                    kind, units = prof['kind'], prof['units']
                    heights_km = prof['heights_km']
            finally:
                for zf in zips.values():
                    zf.close()

            mean_profile, summary = summarize_qvp(heights_km, matrix, kind)
            avg_note = (
                'linear-Z average'
                if kind == 'reflectivity'
                else 'circular mean (mod 180°)'
                if kind == 'phidp'
                else 'azimuthal mean'
            )
            payload = {
                'id': f'{date}-{field}-qvp-{sweep}', 'date': date, 'field': field, 'kind': kind, 'units': units,
                'sweep': sweep, 'elevation_deg': round(float(angles[sweep]), 2), 'synthetic': False,
                'times': times, 'heights_km': heights_km, 'values': matrix, 'counts': counts,
                'total_rays': total_rays, 'mean_profile': mean_profile, 'summary': summary,
                'source': f"{c['site']['name']} {angles[sweep]:.1f}° azimuthal average ({len(times)} volumes; 0.2 km vertical bins; {avg_note})",
            }
            try:
                cache_file.write_text(json.dumps(payload), encoding='utf-8')
            except OSError:
                pass
            return payload

        return localize_payload(_qvp.get_or((date, field, sweep), load), tz)

    def _grid_scan(self, date, values, name, field, units, timestamp, cube):
        site = self.catalog(date)['site']
        return {
            'id': name, 'name': name, 'timestamp': timestamp, 'synthetic': False,
            'latitude': site['latitude'], 'longitude': site['longitude'], 'elevation': 0.5, 'sweep': 0,
            'azimuths': cube['azimuths'].tolist(), 'ranges': cube['ranges'].tolist(),
            'values': _to_json_grid(values, decimals=2),
            'field': field, 'units': units,
            'source': f"{site['name']} lowest sweep product (1° × 600 m, RHOHV-screened)",
        }

    def product(self, date, index, tz='UTC'):
        cube = self.cube(date)
        if not 0 <= index < len(cube['times']):
            raise IndexError(index)
        t = format_timestamp(float(cube['times'][index]), tz)
        return localize_payload(
            self._grid_scan(date, cube['dbz'][index], f'{date}-product-{index}', 'reflectivity', 'dBZ', t, cube),
            tz,
        )

    def accumulation(self, date, a, b, start=0, end=None, max_gap_minutes=15.0, tz='UTC'):
        cube = self.cube(date)
        end = len(cube['times']) - 1 if end is None else end
        if not 0 <= start < end < len(cube['times']):
            raise ValueError('Choose a start volume before the end volume.')
        sl = slice(start, end + 1)
        total, covered, gaps = accumulate(cube['dbz'][sl], cube['sampled'][sl], cube['times'][sl], a, b, max_gap_minutes)
        values = np.where((covered > 0) & (total >= 0.01), total, np.nan)
        iso = lambda i: format_timestamp(float(cube['times'][i]), tz)
        scan = self._grid_scan(date, values, f'{date}-accum-{start}-{end}-{a}-{b}', 'accumulation', 'mm',
                               f'{iso(start)} – {iso(end)}', cube)
        span_h = (cube['times'][end] - cube['times'][start]) / 3600
        scan['accumulation'] = {
            'method': 'Trapezoidal integration of Z = a R^b rates; <10 dBZ = 0 mm/hr; unsampled rays excluded',
            'a': a, 'b': b, 'start': iso(start), 'end': iso(end), 'period_hours': round(float(span_h), 3),
            'excluded_gaps': [{**g, 'start': iso(start + g['start_index']), 'end': iso(start + g['end_index'])} for g in gaps],
            'max_gap_minutes': max_gap_minutes,
            'max_mm': round(float(np.nanmax(values)), 2) if np.isfinite(values).any() else 0.0,
        }
        if tz != 'UTC':
            scan['timezone'] = tz
        return scan

    def gate_series(self, date, az, range_km, tz='UTC'):
        cube = self.cube(date)
        ai = int(np.floor(az % 360))
        ri = int(np.argmin(np.abs(cube['ranges'] - range_km)))
        half = (cube['ranges'][1] - cube['ranges'][0]) / 2
        inside = cube['ranges'][0] - half <= range_km <= cube['ranges'][-1] + half
        values = cube['dbz'][:, ai, ri] if inside else np.full(len(cube['times']), np.nan)
        sampled = cube['sampled'][:, ai]
        return {
            'azimuth_bin': [ai, ai + 1], 'range_km': round(float(cube['ranges'][ri]), 2),
            'times': [format_timestamp(float(t), tz) for t in cube['times']],
            'dbz': [None if not (s and math.isfinite(v)) else round(float(v), 1) for v, s in zip(values, sampled)],
            'sampled': sampled.astype(bool).tolist(),
            'timezone': tz,
        }
