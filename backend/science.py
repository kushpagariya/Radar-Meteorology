"""Explicit, independently testable formula and polar NetCDF handling.

This adapter supports common polar layouts, not every radar convention.
No correction, geospatial validation or gauge calibration is implied.
"""
from datetime import datetime
import math
import warnings
import numpy as np
from netCDF4 import Dataset

VERSION = 'radar-metrology-prototype-0.2.0'


def rainfall(dbz, a=200.0, b=1.6):
    values = np.array([np.nan if v is None else v for v in dbz], dtype=float)
    if not math.isfinite(a) or not math.isfinite(b) or a <= 0 or b <= 0:
        raise ValueError('Z–R coefficients must be finite and positive.')
    valid = np.isfinite(values)
    if np.any((values[valid] < -80) | (values[valid] > 100)):
        raise ValueError('Reflectivity must be between -80 and 100 dBZ for this prototype.')
    with np.errstate(over='ignore', invalid='ignore'):
        rates = (10.0 ** (values / 10.0) / a) ** (1.0 / b)
    if np.any(~np.isfinite(rates[valid])):
        raise ValueError('The selected coefficients produce an unrepresentable rainfall rate.')
    return [float(v) if math.isfinite(v) else None for v in rates]


def integrate(samples, max_gap_minutes=15):
    if len(samples) < 2:
        raise ValueError('Accumulation requires at least two timestamped rate samples.')
    times, arrays = [], []
    for sample in samples:
        try:
            t = datetime.fromisoformat(sample['timestamp'].replace('Z', '+00:00'))
        except (ValueError, TypeError):
            raise ValueError('Each timestamp must be a valid ISO 8601 datetime.')
        if t.tzinfo is None or t.utcoffset() is None:
            raise ValueError('Timestamps must include a timezone or Z suffix.')
        times.append(t)
        row = np.array([np.nan if v is None else v for v in sample['rates']], dtype=float)
        if not len(row) or np.any(np.isinf(row)) or np.any(row[np.isfinite(row)] < 0):
            raise ValueError('Rates must be non-negative finite values or null masks.')
        arrays.append(row)
    if len({row.shape for row in arrays}) != 1:
        raise ValueError('All samples must have the same number of co-registered gates.')
    if sum(len(row) for row in arrays) > 1_000_000:
        raise ValueError('This prototype accepts at most 1,000,000 rate values per integration.')
    total = np.zeros_like(arrays[0]); covered = np.zeros_like(arrays[0]); gaps = []
    for i in range(len(times) - 1):
        hours = (times[i + 1] - times[i]).total_seconds() / 3600.0
        if hours <= 0:
            raise ValueError('Timestamps must be strictly increasing; remove duplicates.')
        if hours * 60 > max_gap_minutes:
            gaps.append({'start': samples[i]['timestamp'], 'end': samples[i + 1]['timestamp'], 'minutes': hours * 60})
            continue
        valid = np.isfinite(arrays[i]) & np.isfinite(arrays[i + 1])
        total[valid] += (arrays[i][valid] + arrays[i + 1][valid]) / 2 * hours
        covered[valid] += hours
    return {'accumulated_mm': [float(v) if covered[i] > 0 else None for i, v in enumerate(total)],
            'covered_hours': covered.tolist(), 'excluded_gaps': gaps,
            'period_hours': (times[-1] - times[0]).total_seconds() / 3600,
            'method': 'Trapezoidal integration; intervals above gap threshold excluded',
            'max_gap_minutes': max_gap_minutes, 'requires_coregistered_gates': True, 'version': VERSION}


def _groups(group, prefix=''):
    yield prefix, group
    for name, child in group.groups.items():
        yield from _groups(child, f'{prefix}/{name}')


def _attribute(value):
    if isinstance(value, np.ndarray):
        return [_attribute(v) for v in value.ravel()[:32]]
    if isinstance(value, (float, np.floating)):
        return float(value) if math.isfinite(value) else None
    if isinstance(value, (int, np.integer)):
        return int(value)
    return str(value)[:1000]


def _find(group, candidates):
    current = group
    while current is not None:
        keys = {name.lower(): var for name, var in current.variables.items()}
        for name in candidates:
            if name.lower() in keys:
                return keys[name.lower()]
        current = current.parent
    return None


def _sweeps(group):
    start = _find(group, ['sweep_start_ray_index'])
    if start is not None:
        return int(start.size)
    az = _find(group, ['azimuth', 'azi', 'radialAzim'])
    if az is not None and az.ndim == 2:
        return int(az.shape[0])
    for name in ['sweep', 'sweeps', 'elevation']:
        if name in group.dimensions:
            return len(group.dimensions[name])
    return 1


def _field_kind(name, var):
    units = str(getattr(var, 'units', '')).strip().lower()
    if units in ('dbz', 'dbzh'):
        return 'reflectivity', 'dBZ'
    meta = ' '.join([
        name,
        str(getattr(var, 'standard_name', '')),
        str(getattr(var, 'long_name', '')),
    ]).lower()
    if units == 'db' and ('zdr' in meta or 'differential' in meta):
        return 'zdr', 'dB'
    if units in ('deg/km', 'degrees/km', 'deg km-1', 'degree/km', '°/km') and (
        'kdp' in meta or 'specific' in meta or 'phase' in meta
    ):
        return 'kdp', '°/km'
    if units in ('m/s', 'm s-1', 'meters/second', 'meter/second', 'metres/second', 'metre/second') and (
        ('vel' in meta or 'vrad' in meta or name.lower() in ('vr', 'vrh', 'vrv')) and 'width' not in meta
    ):
        return 'vel', 'm/s'
    return None


def _is_wrapped_u16(var):
    """Detect Sigmet/RadxConvert unsigned 16-bit offset-binary fields stored in signed NetCDF3 int16."""
    if getattr(var, 'dtype', None) != np.int16:
        return False
    scale = getattr(var, 'scale_factor', None)
    offset = getattr(var, 'add_offset', None)
    return scale is not None and offset is not None and float(scale) > 0 and abs(float(offset) + 32768.0 * float(scale)) < 1e-2


def _decode_slice(var, key, wrapped_u16, scale, offset):
    if not wrapped_u16:
        return var[key]
    raw = np.asarray(var[key], dtype=np.int16)
    decoded = raw.astype(np.uint16).astype(float) * scale + offset
    return np.ma.masked_where(raw == 0, decoded)


def inspect_netcdf(path):
    with Dataset(path, 'r') as ds:
        fields, groups = [], []
        for prefix, group in _groups(ds):
            variables = []
            for name, var in group.variables.items():
                units = str(getattr(var, 'units', '')).strip()
                full = f'{prefix}/{name}'.lstrip('/')
                variables.append({'name': name, 'shape': list(var.shape), 'dimensions': list(var.dimensions),
                                  'dtype': str(var.dtype), 'attributes': {attr: _attribute(var.getncattr(attr)) for attr in var.ncattrs()}})
                packed = var.ndim == 1 and _find(group, ['ray_start_index']) is not None and _find(group, ['ray_n_gates']) is not None and var.dimensions[0] == 'n_points'
                if _field_kind(name, var) is not None and (var.ndim >= 2 or packed):
                    fields.append({'name': full, 'units': units, 'sweeps': _sweeps(group)})
            groups.append({'path': prefix or '/', 'dimensions': {k: len(v) for k, v in group.dimensions.items()}, 'variables': variables})
        return {'fields': fields, 'sweeps': max((f['sweeps'] for f in fields), default=1),
                'metadata': {'global_attributes': {a: _attribute(ds.getncattr(a)) for a in ds.ncattrs()},
                             'groups': groups, 'processing_version': VERSION}}


def _scalar(group, names, fallback=None):
    var = _find(group, names)
    if var is not None:
        values = np.ma.asarray(var[:]).compressed()
        if len(values):
            return float(values[0])
    for name in names:
        if name in group.ncattrs():
            try:
                return float(group.getncattr(name))
            except (TypeError, ValueError):
                pass
    return fallback


def open_dataset(source):
    """Open a NetCDF file from a path, or from bytes already in memory (e.g. a zip member)."""
    if isinstance(source, (bytes, bytearray, memoryview)):
        return Dataset('in-memory.nc', mode='r', memory=bytes(source))
    return Dataset(source, 'r')


def read_scan(path, field, sweep=0, max_rays=360, max_gates=220):
    with open_dataset(path) as ds:
        parts = field.split('/'); group = ds
        for name in parts[:-1]:
            if name not in group.groups:
                raise ValueError('The selected field group does not exist.')
            group = group.groups[name]
        if parts[-1] not in group.variables:
            raise ValueError('Select a radar field reported by file inspection.')
        var = group.variables[parts[-1]]
        kind_info = _field_kind(parts[-1], var)
        if kind_info is None:
            raise ValueError('Only reflectivity (dBZ), ZDR (dB), KDP (deg/km) and Doppler velocity (VEL, m/s) fields are supported.')
        field_kind, field_units = kind_info
        wrapped_u16 = _is_wrapped_u16(var)
        var_scale = float(getattr(var, 'scale_factor', 1.0)) if wrapped_u16 else 1.0
        var_offset = float(getattr(var, 'add_offset', 0.0)) if wrapped_u16 else 0.0
        if wrapped_u16:
            var.set_auto_maskandscale(False)
        az_var = _find(group, ['azimuth', 'azi', 'radialAzim'])
        range_var = _find(group, ['range', 'distance', 'gate_range', 'radialDist'])
        if az_var is None or range_var is None:
            raise ValueError('This adapter needs explicit azimuth and range coordinates. This file requires another radar-format adapter.')
        az_units = str(getattr(az_var, 'units', '')).lower()
        if not ('deg' in az_units or az_units in ('degree', 'degrees')):
            raise ValueError('Azimuth coordinates must declare degree units.')
        if range_var.ndim != 1 or az_var.ndim not in (1, 2):
            raise ValueError('Unsupported coordinate layout: expected 1D range and 1D/2D azimuth.')
        start_var = _find(group, ['sweep_start_ray_index']); end_var = _find(group, ['sweep_end_ray_index'])
        if sweep < 0 or sweep >= _sweeps(group):
            raise ValueError('The selected sweep is outside this field’s available sweeps.')
        mode_var = _find(group, ['sweep_mode'])
        if mode_var is not None:
            raw_mode = mode_var[sweep]
            mode = raw_mode.tobytes().decode('utf-8', errors='ignore').strip('\x00 ') if hasattr(raw_mode, 'tobytes') else str(raw_mode)
            if 'rhi' in mode.lower() or 'vertical' in mode.lower():
                raise ValueError('This sweep is an RHI/vertical scan. The prototype PPI viewer supports azimuth sweeps only.')
        az_slice = slice(None)
        if start_var is not None:
            if end_var is None:
                raise ValueError('Sweep end-ray indices are required with start-ray indices.')
            az_slice = slice(int(start_var[sweep]), int(end_var[sweep]) + 1)
        range_dim = range_var.dimensions[0]; ray_dim = az_var.dimensions[-1]
        packed = var.ndim == 1 and var.dimensions[0] == 'n_points'
        if not packed and (range_dim not in var.dimensions or ray_dim not in var.dimensions or range_dim == ray_dim):
            raise ValueError('Reflectivity dimensions do not match the polar coordinates.')
        index = []
        remaining_dims = []
        for dim, length in ([] if packed else zip(var.dimensions, var.shape)):
            if dim == range_dim:
                index.append(slice(None)); remaining_dims.append(dim)
            elif dim == ray_dim:
                index.append(az_slice); remaining_dims.append(dim)
            elif az_var.ndim == 2 and dim == az_var.dimensions[0]:
                index.append(sweep)
            elif length == 1:
                index.append(0)
            else:
                raise ValueError(f'Unsupported additional dimension {dim}; an explicit adapter is required.')
        # Subset before decoding; render downsampled values only after selecting a sweep.
        if packed:
            starts = _find(group, ['ray_start_index']); counts = _find(group, ['ray_n_gates'])
            if starts is None or counts is None or az_var.ndim != 1:
                raise ValueError('Packed polar scans require ray start indices and gate counts.')
            selected_rays = np.arange(len(az_var))[az_slice]
            data = np.ma.masked_all((len(selected_rays), len(range_var)), dtype=float)
            origin = _find(group, ['ray_start_range']); spacing = _find(group, ['ray_gate_spacing'])
            range_native = np.asarray(range_var[:], dtype=float)
            for row, ray in enumerate(selected_rays):
                start, count = int(starts[ray]), int(counts[ray])
                if start < 0 or count < 0 or start + count > var.size or count > len(range_var):
                    raise ValueError('Packed ray indices or gate counts are invalid.')
                if origin is not None and spacing is not None and count:
                    expected = float(origin[ray]) + np.arange(count) * float(spacing[ray])
                    if not np.allclose(expected, range_native[:count], rtol=1e-5, atol=1e-3):
                        raise ValueError('Variable ray gate spacing requires a separate geometry adapter.')
                data[row, :count] = _decode_slice(var, slice(start, start + count), wrapped_u16, var_scale, var_offset)
        else:
            data = np.ma.asarray(_decode_slice(var, tuple(index), wrapped_u16, var_scale, var_offset), dtype=float)
        if data.ndim != 2:
            raise ValueError('The selected reflectivity field is not a two-dimensional polar sweep.')
        if not packed and remaining_dims.index(ray_dim) != 0:
            data = data.T
        az = np.ma.asarray(az_var[sweep, :] if az_var.ndim == 2 else az_var[az_slice], dtype=float)
        ranges = np.ma.asarray(range_var[:], dtype=float)
        if np.any(np.ma.getmaskarray(az)) or np.any(np.ma.getmaskarray(ranges)):
            raise ValueError('Coordinates contain missing values.')
        az, ranges = np.asarray(az), np.asarray(ranges)
        units = str(getattr(range_var, 'units', '')).lower().strip()
        if units in ('m', 'meter', 'meters', 'metre', 'metres'):
            ranges = ranges / 1000
        elif units not in ('km', 'kilometer', 'kilometers', 'kilometre', 'kilometres'):
            raise ValueError('Range coordinates must declare metre or kilometre units.')
        if len(ranges) < 2 or len(az) < 2 or data.shape != (len(az), len(ranges)):
            raise ValueError('Insufficient or mismatched polar scan dimensions.')
        if not np.all(np.isfinite(ranges)) or np.any(np.diff(ranges) <= 0) or np.any(ranges < 0) or not np.all(np.isfinite(az)):
            raise ValueError('Range must increase and polar coordinates must be finite.')
        ray_step = max(1, math.ceil(len(az) / max_rays)); gate_step = max(1, math.ceil(len(ranges) / max_gates))
        data = data[::ray_step, ::gate_step]; az = az[::ray_step] % 360; ranges = ranges[::gate_step]
        order = np.argsort(az); az = az[order]; data = data[order]
        values = np.ma.filled(data, np.nan)
        if field_kind == 'zdr':
            values[(values < -20) | (values > 20)] = np.nan
        elif field_kind == 'kdp':
            values[(values < -20) | (values > 40)] = np.nan
        elif field_kind == 'vel':
            values[(values < -100) | (values > 100)] = np.nan
        else:
            values[(values < -80) | (values > 100)] = np.nan
        lat = _scalar(group, ['latitude', 'lat', 'radar_latitude'], _scalar(ds, ['latitude', 'lat', 'radar_latitude']))
        lon = _scalar(group, ['longitude', 'lon', 'radar_longitude'], _scalar(ds, ['longitude', 'lon', 'radar_longitude']))
        elevation_var = _find(group, ['elevation', 'fixed_angle', 'radialElev'])
        elevation = 0.0
        if elevation_var is not None:
            ev = np.ma.asarray(elevation_var[:])
            if ev.ndim == 2:
                ev = ev[sweep]
            elif ev.size == _sweeps(group):
                ev = ev[sweep:sweep+1]
            elif ev.size == az_var.size:
                ev = ev[az_slice]
            elevation = float(np.ma.median(ev))
        timestamp = str(getattr(ds, 'time_coverage_start', 'Not provided'))
        time_var = _find(group, ['time'])
        if time_var is not None and hasattr(time_var, 'units') and 'since' in time_var.units:
            from netCDF4 import num2date
            try:
                value = time_var[int(az_slice.start or 0)] if time_var.ndim else time_var[()]
                timestamp = num2date(value, time_var.units, calendar=getattr(time_var, 'calendar', 'standard')).isoformat() + 'Z'
            except (ValueError, IndexError, TypeError):
                pass
        nyquist = None
        if field_kind == 'vel':
            nyq_var = _find(group, ['nyquist_velocity'])
            if nyq_var is not None:
                nv = np.ma.asarray(
                    nyq_var[az_slice]
                    if nyq_var.size == az_var.size
                    else nyq_var[sweep:sweep + 1]
                    if nyq_var.size == _sweeps(group)
                    else nyq_var[:]
                )
                comp = nv.compressed() if hasattr(nv, 'compressed') else np.asarray(nv).ravel()
                comp = comp[np.isfinite(comp) & (comp > 0)]
                if len(comp):
                    nyquist = round(float(np.median(comp)), 2)
        result = {'timestamp': timestamp, 'synthetic': False, 'latitude': lat, 'longitude': lon,
                  'elevation': elevation, 'azimuths': az.tolist(), 'ranges': ranges.tolist(),
                  'values': [[float(v) if math.isfinite(v) else None for v in row] for row in values],
                  'field': field, 'units': field_units, 'sweep': sweep,
                  'source': 'Uploaded NetCDF; netCDF4 automatic mask/scale decoding; no attenuation correction',
                  'processing': {'version': VERSION, 'ray_stride': ray_step, 'gate_stride': gate_step, 'display_subsampled': ray_step > 1 or gate_step > 1}}
        if nyquist is not None:
            result['nyquist_velocity'] = nyquist
        return result


def compute_max_z(path, field, max_rays=360, max_gates=220, max_height_km=20.0):
    """Project all PPI sweeps onto a common (azimuth, ground-range) grid and return column-maximum reflectivity."""
    ke = (4.0 / 3.0) * 6371.0
    with open_dataset(path) as ds:
        parts = field.split('/'); group = ds
        for name in parts[:-1]:
            if name not in group.groups:
                raise ValueError('The selected field group does not exist.')
            group = group.groups[name]
        if parts[-1] not in group.variables:
            raise ValueError('Select a radar field reported by file inspection.')
        var = group.variables[parts[-1]]
        kind_info = _field_kind(parts[-1], var)
        if kind_info is None or kind_info[0] != 'reflectivity':
            raise ValueError('Max Z requires a reflectivity field in dBZ.')
        az_var = _find(group, ['azimuth', 'azi', 'radialAzim'])
        range_var = _find(group, ['range', 'distance', 'gate_range', 'radialDist'])
        if az_var is None or range_var is None:
            raise ValueError('This adapter needs explicit azimuth and range coordinates.')
        az_units = str(getattr(az_var, 'units', '')).lower()
        if not ('deg' in az_units or az_units in ('degree', 'degrees')):
            raise ValueError('Azimuth coordinates must declare degree units.')
        if range_var.ndim != 1 or az_var.ndim not in (1, 2):
            raise ValueError('Unsupported coordinate layout: expected 1D range and 1D/2D azimuth.')

        ranges_raw = np.ma.asarray(range_var[:], dtype=float)
        if np.any(np.ma.getmaskarray(ranges_raw)):
            raise ValueError('Range coordinates contain missing values.')
        ranges_km = np.asarray(ranges_raw)
        r_units = str(getattr(range_var, 'units', '')).lower().strip()
        if r_units in ('m', 'meter', 'meters', 'metre', 'metres'):
            ranges_km = ranges_km / 1000.0
        elif r_units not in ('km', 'kilometer', 'kilometers', 'kilometre', 'kilometres'):
            raise ValueError('Range coordinates must declare metre or kilometre units.')
        if len(ranges_km) < 2 or not np.all(np.isfinite(ranges_km)) or np.any(np.diff(ranges_km) <= 0) or np.any(ranges_km < 0):
            raise ValueError('Range must increase and polar coordinates must be finite.')

        n_sweeps = _sweeps(group)
        start_var = _find(group, ['sweep_start_ray_index']); end_var = _find(group, ['sweep_end_ray_index'])
        mode_var = _find(group, ['sweep_mode'])
        elevation_var = _find(group, ['elevation', 'fixed_angle', 'radialElev'])
        packed = var.ndim == 1 and var.dimensions[0] == 'n_points'
        starts = _find(group, ['ray_start_index']) if packed else None
        counts = _find(group, ['ray_n_gates']) if packed else None
        if packed and (starts is None or counts is None or az_var.ndim != 1):
            raise ValueError('Packed polar scans require ray start indices and gate counts.')

        range_dim = range_var.dimensions[0]; ray_dim = az_var.dimensions[-1]
        if not packed and (range_dim not in var.dimensions or ray_dim not in var.dimensions or range_dim == ray_dim):
            raise ValueError('Reflectivity dimensions do not match the polar coordinates.')

        n_az = max(36, min(max_rays, int(az_var.shape[1] if az_var.ndim == 2 else max(len(az_var) // max(1, n_sweeps), 36))))
        az_step = 360.0 / n_az
        centres = (np.arange(n_az) + 0.5) * az_step
        max_az_offset = max(0.75, 0.75 * az_step)

        max_r = float(ranges_km[-1])
        n_bins = min(max_gates, len(ranges_km))
        dr = max(max_r, 1e-3) / n_bins
        ranges_out = (np.arange(n_bins) + 0.5) * dr

        out = np.full((n_az, n_bins), np.nan, dtype=np.float32)
        peak_h = np.full((n_az, n_bins), np.nan, dtype=np.float32)
        peak_el = np.full((n_az, n_bins), np.nan, dtype=np.float32)
        height_slabs = np.full(int(math.ceil(max_height_km)), np.nan, dtype=np.float32)
        echo_top_18 = np.nan
        echo_top_35 = np.nan
        sweeps_used = 0
        elevations_used = []

        for sw in range(n_sweeps):
            if mode_var is not None:
                raw_mode = mode_var[sw]
                mode = raw_mode.tobytes().decode('utf-8', errors='ignore').strip('\x00 ') if hasattr(raw_mode, 'tobytes') else str(raw_mode)
                if 'rhi' in mode.lower() or 'vertical' in mode.lower():
                    continue
            az_slice = slice(None)
            if start_var is not None:
                if end_var is None:
                    raise ValueError('Sweep end-ray indices are required with start-ray indices.')
                az_slice = slice(int(start_var[sw]), int(end_var[sw]) + 1)

            az_sw = np.ma.asarray(az_var[sw, :] if az_var.ndim == 2 else az_var[az_slice], dtype=float)
            if np.any(np.ma.getmaskarray(az_sw)) or len(az_sw) < 2:
                continue
            az_sw = np.asarray(az_sw) % 360.0

            el_deg = 0.0
            if elevation_var is not None:
                ev = np.ma.asarray(elevation_var[:])
                if ev.ndim == 2:
                    ev = ev[sw]
                elif ev.size == n_sweeps:
                    ev = ev[sw:sw + 1]
                elif ev.size == az_var.size:
                    ev = ev[az_slice]
                el_deg = float(np.ma.median(ev))

            if packed:
                selected_rays = np.arange(len(az_var))[az_slice]
                if not len(selected_rays):
                    continue
                s_arr = np.asarray(starts[az_slice], dtype=int)
                c_arr = np.asarray(counts[az_slice], dtype=int)
                max_c = int(c_arr.max()) if len(c_arr) else 0
                if max_c == 0:
                    continue
                lo = int(s_arr.min()); hi = int((s_arr + c_arr).max())
                if lo < 0 or hi > var.size or max_c > len(ranges_km):
                    raise ValueError('Packed ray indices or gate counts are invalid.')
                flat = np.ma.asarray(var[lo:hi], dtype=float)
                data = np.ma.masked_all((len(selected_rays), max_c), dtype=float)
                for row, (s_idx, c_val) in enumerate(zip(s_arr, c_arr)):
                    if c_val > 0:
                        data[row, :c_val] = flat[s_idx - lo:s_idx - lo + c_val]
            else:
                index, remaining = [], []
                for dim, length in zip(var.dimensions, var.shape):
                    if dim == range_dim:
                        index.append(slice(None)); remaining.append(dim)
                    elif dim == ray_dim:
                        index.append(az_slice); remaining.append(dim)
                    elif az_var.ndim == 2 and dim == az_var.dimensions[0]:
                        index.append(sw)
                    elif length == 1:
                        index.append(0)
                    else:
                        raise ValueError(f'Unsupported additional dimension {dim}; an explicit adapter is required.')
                data = np.ma.asarray(var[tuple(index)], dtype=float)
                if data.ndim != 2:
                    continue
                if remaining.index(ray_dim) != 0:
                    data = data.T

            vals = np.ma.filled(data, np.nan).astype(np.float32)
            vals[(vals < -80) | (vals > 100)] = np.nan
            rn = ranges_km[:vals.shape[1]]
            el_rad = math.radians(el_deg)
            ground_s = rn * math.cos(el_rad)
            heights_h = np.sqrt(rn ** 2 + ke ** 2 + 2.0 * rn * ke * math.sin(el_rad)) - ke
            bi = np.floor(ground_s / dr).astype(int)
            ok_r = (bi >= 0) & (bi < n_bins) & (heights_h >= 0.0) & (heights_h <= max_height_km)
            if not np.any(ok_r):
                continue

            sweeps_used += 1
            elevations_used.append(el_deg)

            # Column height diagnostics (1 km slabs + echo tops)
            slab_idx = np.clip(np.floor(heights_h).astype(int), 0, len(height_slabs) - 1)
            with warnings.catch_warnings():
                warnings.simplefilter('ignore', RuntimeWarning)
                gate_max = np.nanmax(vals, axis=0)
            for s_k in np.unique(slab_idx[ok_r]):
                slab_vals = gate_max[ok_r & (slab_idx == s_k)]
                finite_s = slab_vals[np.isfinite(slab_vals)]
                if finite_s.size:
                    m = float(np.max(finite_s))
                    if not math.isfinite(float(height_slabs[s_k])) or m > float(height_slabs[s_k]):
                        height_slabs[s_k] = m
            valid_18 = ok_r & np.isfinite(gate_max) & (gate_max >= 18.0)
            if np.any(valid_18):
                top18 = float(np.max(heights_h[valid_18]))
                echo_top_18 = top18 if not math.isfinite(echo_top_18) else max(echo_top_18, top18)
            valid_35 = ok_r & np.isfinite(gate_max) & (gate_max >= 35.0)
            if np.any(valid_35):
                top35 = float(np.max(heights_h[valid_35]))
                echo_top_35 = top35 if not math.isfinite(echo_top_35) else max(echo_top_35, top35)

            # Nearest ray within max_az_offset per azimuth bin
            diff = np.abs((az_sw[None, :] - centres[:, None] + 180.0) % 360.0 - 180.0)
            nearest = np.argmin(diff, axis=1)
            ok_az = diff[np.arange(n_az), nearest] <= max_az_offset
            if not np.any(ok_az):
                continue
            matched_vals = vals[nearest[ok_az]]
            for k in np.unique(bi[ok_r]):
                cols = np.flatnonzero(ok_r & (bi == k))
                sub = matched_vals[:, cols]
                # Replace NaN with -inf to find argmax cleanly without All-NaN warnings
                has_any = np.any(np.isfinite(sub), axis=1)
                if not np.any(has_any):
                    continue
                filled = np.where(np.isfinite(sub), sub, -np.inf)
                best_col = np.argmax(filled, axis=1)
                cand = filled[np.arange(len(best_col)), best_col]
                az_indices = np.flatnonzero(ok_az)[has_any]
                cand_valid = cand[has_any]
                cand_h = heights_h[cols[best_col[has_any]]].astype(np.float32)
                cur = out[az_indices, k]
                better = ~np.isfinite(cur) | (cand_valid > cur)
                win_az = az_indices[better]
                out[win_az, k] = cand_valid[better]
                peak_h[win_az, k] = cand_h[better]
                peak_el[win_az, k] = round(el_deg, 2)

        if sweeps_used == 0:
            raise ValueError('Max Z requires at least one PPI/azimuth sweep.')

        timestamp = str(getattr(ds, 'time_coverage_start', 'Not provided'))
        time_var = _find(group, ['time'])
        if time_var is not None and hasattr(time_var, 'units') and 'since' in time_var.units:
            from netCDF4 import num2date
            try:
                value = time_var[0] if time_var.ndim else time_var[()]
                timestamp = num2date(value, time_var.units, calendar=getattr(time_var, 'calendar', 'standard')).isoformat() + 'Z'
            except (ValueError, IndexError, TypeError):
                pass
        lat = _scalar(group, ['latitude', 'lat', 'radar_latitude'], _scalar(ds, ['latitude', 'lat', 'radar_latitude']))
        lon = _scalar(group, ['longitude', 'lon', 'radar_longitude'], _scalar(ds, ['longitude', 'lon', 'radar_longitude']))

        storm_max = None
        storm_peak_h = None
        if np.isfinite(out).any():
            flat_idx = int(np.nanargmax(out))
            ai_m, ri_m = divmod(flat_idx, n_bins)
            storm_max = round(float(out[ai_m, ri_m]), 1)
            storm_peak_h = round(float(peak_h[ai_m, ri_m]), 2) if math.isfinite(float(peak_h[ai_m, ri_m])) else None

        return {
            'timestamp': timestamp, 'synthetic': False, 'latitude': lat, 'longitude': lon,
            'elevation': round(float(min(elevations_used)), 2), 'azimuths': centres.tolist(), 'ranges': ranges_out.tolist(),
            'values': [[float(round(v, 2)) if math.isfinite(v) else None for v in row] for row in out],
            'peak_heights': [[float(round(v, 2)) if math.isfinite(v) else None for v in row] for row in peak_h],
            'peak_elevations': [[float(round(v, 2)) if math.isfinite(v) else None for v in row] for row in peak_el],
            'field': 'max_z', 'units': 'dBZ', 'sweep': 0,
            'source': f'Column-maximum {field} across {sweeps_used} PPI sweeps ({min(elevations_used):.1f}°–{max(elevations_used):.1f}°); ground-range projection',
            'maxz': {
                'source_field': field,
                'sweeps_used': sweeps_used,
                'min_elevation_deg': round(float(min(elevations_used)), 2),
                'max_elevation_deg': round(float(max(elevations_used)), 2),
                'max_height_km': max_height_km,
                'storm_max_dbz': storm_max,
                'storm_peak_height_km': storm_peak_h,
                'echo_top_18_km': round(echo_top_18, 2) if math.isfinite(echo_top_18) else None,
                'echo_top_35_km': round(echo_top_35, 2) if math.isfinite(echo_top_35) else None,
                'height_profile': [
                    {'height_km': float(i) + 0.5, 'max_dbz': round(float(v), 1) if math.isfinite(v) else None}
                    for i, v in enumerate(height_slabs)
                ],
            },
            'processing': {'version': VERSION, 'projection': '4/3 Earth ground range', 'max_height_km': max_height_km},
        }


def qvp_sweep_profile(path, field, sweep=0, height_step_km=0.2, max_height_km=16.0, min_ray_fraction=0.1):
    """Compute one Quasi-Vertical Profile (azimuthally averaged vs. height) from a single PPI sweep."""
    ke = (4.0 / 3.0) * 6371.0
    n_h = int(round(max_height_km / height_step_km))
    heights_km = [round((i + 0.5) * height_step_km, 2) for i in range(n_h)]
    with open_dataset(path) as ds:
        parts = field.split('/'); group = ds
        for name in parts[:-1]:
            if name not in group.groups:
                raise ValueError('The selected field group does not exist.')
            group = group.groups[name]
        if parts[-1] not in group.variables:
            raise ValueError('Select a radar field reported by file inspection.')
        var = group.variables[parts[-1]]
        kind_info = _field_kind(parts[-1], var)
        if kind_info is None:
            raise ValueError('Only reflectivity (dBZ), ZDR (dB), KDP (deg/km) and Doppler velocity (VEL, m/s) fields are supported.')
        field_kind, field_units = kind_info
        wrapped_u16 = _is_wrapped_u16(var)
        var_scale = float(getattr(var, 'scale_factor', 1.0)) if wrapped_u16 else 1.0
        var_offset = float(getattr(var, 'add_offset', 0.0)) if wrapped_u16 else 0.0
        if wrapped_u16:
            var.set_auto_maskandscale(False)

        az_var = _find(group, ['azimuth', 'azi', 'radialAzim'])
        range_var = _find(group, ['range', 'distance', 'gate_range', 'radialDist'])
        if az_var is None or range_var is None:
            raise ValueError('This adapter needs explicit azimuth and range coordinates.')
        if range_var.ndim != 1 or az_var.ndim not in (1, 2):
            raise ValueError('Unsupported coordinate layout: expected 1D range and 1D/2D azimuth.')
        n_sweeps = _sweeps(group)
        if sweep < 0 or sweep >= n_sweeps:
            raise ValueError('The selected sweep is outside this field’s available sweeps.')
        mode_var = _find(group, ['sweep_mode'])
        if mode_var is not None:
            raw_mode = mode_var[sweep]
            mode = raw_mode.tobytes().decode('utf-8', errors='ignore').strip('\x00 ') if hasattr(raw_mode, 'tobytes') else str(raw_mode)
            if 'rhi' in mode.lower() or 'vertical' in mode.lower():
                raise ValueError('QVP requires a PPI/azimuth sweep, not an RHI scan.')

        start_var = _find(group, ['sweep_start_ray_index']); end_var = _find(group, ['sweep_end_ray_index'])
        az_slice = slice(None)
        if start_var is not None:
            if end_var is None:
                raise ValueError('Sweep end-ray indices are required with start-ray indices.')
            az_slice = slice(int(start_var[sweep]), int(end_var[sweep]) + 1)

        ranges_raw = np.ma.asarray(range_var[:], dtype=float)
        if np.any(np.ma.getmaskarray(ranges_raw)):
            raise ValueError('Range coordinates contain missing values.')
        ranges_km = np.asarray(ranges_raw)
        r_units = str(getattr(range_var, 'units', '')).lower().strip()
        if r_units in ('m', 'meter', 'meters', 'metre', 'metres'):
            ranges_km = ranges_km / 1000.0
        elif r_units not in ('km', 'kilometer', 'kilometers', 'kilometre', 'kilometres'):
            raise ValueError('Range coordinates must declare metre or kilometre units.')

        packed = var.ndim == 1 and var.dimensions[0] == 'n_points'
        range_dim = range_var.dimensions[0]; ray_dim = az_var.dimensions[-1]
        if packed:
            starts = _find(group, ['ray_start_index']); counts = _find(group, ['ray_n_gates'])
            if starts is None or counts is None or az_var.ndim != 1:
                raise ValueError('Packed polar scans require ray start indices and gate counts.')
            selected_rays = np.arange(len(az_var))[az_slice]
            s_arr = np.asarray(starts[az_slice], dtype=int)
            c_arr = np.asarray(counts[az_slice], dtype=int)
            max_c = int(c_arr.max()) if len(c_arr) else 0
            data = np.ma.masked_all((len(selected_rays), max_c), dtype=float)
            if max_c > 0:
                lo = int(s_arr.min()); hi = int((s_arr + c_arr).max())
                flat = _decode_slice(var, slice(lo, hi), wrapped_u16, var_scale, var_offset)
                for row, (si, ci) in enumerate(zip(s_arr, c_arr)):
                    if ci > 0:
                        data[row, :ci] = flat[si - lo:si - lo + ci]
        else:
            index, remaining = [], []
            for dim, length in zip(var.dimensions, var.shape):
                if dim == range_dim:
                    index.append(slice(None)); remaining.append(dim)
                elif dim == ray_dim:
                    index.append(az_slice); remaining.append(dim)
                elif az_var.ndim == 2 and dim == az_var.dimensions[0]:
                    index.append(sweep)
                elif length == 1:
                    index.append(0)
                else:
                    raise ValueError(f'Unsupported additional dimension {dim}; an explicit adapter is required.')
            data = np.ma.asarray(_decode_slice(var, tuple(index), wrapped_u16, var_scale, var_offset), dtype=float)
            if data.ndim != 2:
                raise ValueError('The selected field is not a two-dimensional polar sweep.')
            if remaining.index(ray_dim) != 0:
                data = data.T

        el_var = _find(group, ['elevation', 'fixed_angle', 'radialElev'])
        el_deg = 0.0
        if el_var is not None:
            ev = np.ma.asarray(el_var[sweep] if el_var.ndim == 2 else el_var[sweep:sweep + 1] if el_var.size == n_sweeps else el_var[az_slice])
            el_deg = float(np.ma.median(ev))

        timestamp = str(getattr(ds, 'time_coverage_start', 'Not provided'))
        time_var = _find(group, ['time'])
        if time_var is not None and hasattr(time_var, 'units') and 'since' in time_var.units:
            from netCDF4 import num2date
            try:
                value = time_var[int(az_slice.start or 0)] if time_var.ndim else time_var[()]
                timestamp = num2date(value, time_var.units, calendar=getattr(time_var, 'calendar', 'standard')).isoformat() + 'Z'
            except (ValueError, IndexError, TypeError):
                pass

    vals = np.ma.filled(data, np.nan).astype(float)
    if field_kind == 'zdr':
        vals[(vals < -20) | (vals > 20)] = np.nan
    elif field_kind == 'kdp':
        vals[(vals < -20) | (vals > 40)] = np.nan
    elif field_kind == 'vel':
        vals[(vals < -100) | (vals > 100)] = np.nan
    else:
        vals[(vals < -80) | (vals > 100)] = np.nan

    total_rays = vals.shape[0]
    min_rays = max(2 if total_rays < 20 else 18, min(total_rays, math.ceil(min_ray_fraction * total_rays)))
    rn = ranges_km[:vals.shape[1]]
    el_rad = math.radians(el_deg)
    heights = np.sqrt(rn ** 2 + ke ** 2 + 2.0 * rn * ke * math.sin(el_rad)) - ke
    bi = np.floor(heights / height_step_km).astype(int)
    avg_vals = vals if field_kind != 'reflectivity' else (10.0 ** (vals / 10.0))

    prof = [None] * n_h
    ray_counts = [0] * n_h
    for k in range(n_h):
        cols = bi == k
        if not np.any(cols):
            continue
        sub = avg_vals[:, cols]
        ray_ok = np.sum(np.isfinite(sub), axis=1) > 0
        n_ok = int(np.sum(ray_ok))
        ray_counts[k] = n_ok
        if n_ok < min_rays:
            continue
        with warnings.catch_warnings():
            warnings.simplefilter('ignore', RuntimeWarning)
            m = float(np.nanmean(sub))
        if field_kind == 'reflectivity':
            if not math.isfinite(m) or m <= 0:
                continue
            m = 10.0 * math.log10(m)
        if math.isfinite(m):
            prof[k] = round(m, 2)

    return {
        'heights_km': heights_km, 'values': prof, 'counts': ray_counts,
        'elevation_deg': round(el_deg, 2), 'timestamp': timestamp, 'total_rays': total_rays,
        'kind': field_kind, 'units': field_units,
    }


def summarize_qvp(heights_km, matrix, kind):
    """Compute column-averaged profile, peak value/altitude, and echo top across QVP times."""
    n_h = len(heights_km)
    arr = np.array([[np.nan if v is None else float(v) for v in row] for row in matrix], dtype=float)
    mean_profile = []
    for k in range(n_h):
        col = arr[:, k]
        fin = col[np.isfinite(col)]
        if not fin.size:
            mean_profile.append(None)
        elif kind == 'reflectivity':
            mean_profile.append(round(float(10.0 * np.log10(np.mean(10.0 ** (fin / 10.0)))), 2))
        else:
            mean_profile.append(round(float(np.mean(fin)), 2))

    peak_val, peak_h = None, None
    if np.isfinite(arr).any():
        ti, hi = np.unravel_index(int(np.nanargmax(arr)), arr.shape)
        peak_val = round(float(arr[ti, hi]), 2)
        peak_h = heights_km[hi]

    mean_peak_h = None
    fin_mean = [(i, v) for i, v in enumerate(mean_profile) if v is not None and heights_km[i] >= 0.8]
    if fin_mean:
        best_i = max(fin_mean, key=lambda p: p[1])[0]
        mean_peak_h = heights_km[best_i]

    echo_top = None
    if kind == 'reflectivity':
        for k in range(n_h - 1, -1, -1):
            col = arr[:, k]
            if np.any(np.isfinite(col) & (col >= 10.0)):
                echo_top = heights_km[k]
                break

    return mean_profile, {
        'peak_value': peak_val,
        'peak_height_km': peak_h,
        'mean_peak_height_km': mean_peak_h,
        'max_echo_top_km': echo_top,
    }


def compute_qvp_single(path, field, sweep=0, height_step_km=0.2, max_height_km=16.0):
    """Single-volume QVP response for an uploaded NetCDF file."""
    r = qvp_sweep_profile(path, field, sweep, height_step_km, max_height_km)
    mean_profile, summary = summarize_qvp(r['heights_km'], [r['values']], r['kind'])
    return {
        'id': f'qvp-{field}-{sweep}', 'field': field, 'kind': r['kind'], 'units': r['units'],
        'sweep': sweep, 'elevation_deg': r['elevation_deg'], 'synthetic': False,
        'times': [r['timestamp']], 'heights_km': r['heights_km'],
        'values': [r['values']], 'counts': [r['counts']], 'total_rays': r['total_rays'],
        'mean_profile': mean_profile, 'summary': summary,
        'source': f"Uploaded NetCDF; {r['elevation_deg']}° azimuthal average ({height_step_km} km height bins)",
    }
