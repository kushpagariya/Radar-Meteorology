"""Explicit, independently testable formula and polar NetCDF handling.

This adapter supports common polar layouts, not every radar convention.
No correction, geospatial validation or gauge calibration is implied.
"""
from datetime import datetime
import math
import warnings
import numpy as np
from netCDF4 import Dataset

from .radar_fields import FIELD_SPECS, SUPPORTED_FIELDS_MESSAGE, classify_field, mask_field_outliers
from .time_utils import netcdf_time_to_utc

VERSION = 'radar-metrology-prototype-0.2.0'


def _to_json_grid(arr: np.ndarray, decimals: int | None = None) -> list[list[float | None]]:
    """Convert a 2D numeric array to JSON-safe nested Python lists with NaN/Inf as None."""
    work = np.asarray(arr, dtype=np.float64)
    if decimals is not None:
        work = np.round(work, decimals)
    obj = work.astype(object)
    obj[~np.isfinite(work)] = None
    return obj.tolist()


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
    obj = rates.astype(object)
    obj[~np.isfinite(rates)] = None
    return obj.tolist()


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
    total = np.zeros_like(arrays[0])
    covered = np.zeros_like(arrays[0])
    gaps = []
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
    acc_obj = total.astype(object)
    acc_obj[covered <= 0] = None
    return {
        'accumulated_mm': acc_obj.tolist(),
        'covered_hours': covered.tolist(),
        'excluded_gaps': gaps,
        'period_hours': (times[-1] - times[0]).total_seconds() / 3600,
        'method': 'Trapezoidal integration; intervals above gap threshold excluded',
        'max_gap_minutes': max_gap_minutes,
        'requires_coregistered_gates': True,
        'version': VERSION,
    }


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
    return classify_field(name, var)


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
    decoded = raw.astype(np.uint16).astype(np.float64) * scale + offset
    masked = np.ma.masked_where(raw == 0, decoded)
    vmin = getattr(var, 'valid_min', None)
    vmax = getattr(var, 'valid_max', None)
    vrange = getattr(var, 'valid_range', None)
    if vrange is not None and len(vrange) == 2:
        vmin, vmax = vrange[0], vrange[1]
    if vmin is not None:
        masked = np.ma.masked_where(decoded < float(vmin), masked)
    if vmax is not None:
        masked = np.ma.masked_where(decoded > float(vmax), masked)
    return masked


def _resolve_field(ds, field):
    parts = field.split('/')
    group = ds
    for name in parts[:-1]:
        if name not in group.groups:
            raise ValueError('The selected field group does not exist.')
        group = group.groups[name]
    if parts[-1] not in group.variables:
        raise ValueError('Select a radar field reported by file inspection.')
    var = group.variables[parts[-1]]
    kind_info = _field_kind(parts[-1], var)
    if kind_info is None:
        raise ValueError(SUPPORTED_FIELDS_MESSAGE)
    wrapped_u16 = _is_wrapped_u16(var)
    var_scale = float(getattr(var, 'scale_factor', 1.0)) if wrapped_u16 else 1.0
    var_offset = float(getattr(var, 'add_offset', 0.0)) if wrapped_u16 else 0.0
    if wrapped_u16:
        var.set_auto_maskandscale(False)
    return group, var, kind_info[0], kind_info[1], wrapped_u16, var_scale, var_offset


def _read_ranges_km(range_var):
    ranges_raw = np.ma.asarray(range_var[:], dtype=float)
    if np.any(np.ma.getmaskarray(ranges_raw)):
        raise ValueError('Range coordinates contain missing values.')
    ranges = np.asarray(ranges_raw)
    units = str(getattr(range_var, 'units', '')).lower().strip()
    if units in ('m', 'meter', 'meters', 'metre', 'metres'):
        ranges = ranges / 1000.0
    elif units not in ('km', 'kilometer', 'kilometers', 'kilometre', 'kilometres'):
        raise ValueError('Range coordinates must declare metre or kilometre units.')
    if len(ranges) < 2 or not np.all(np.isfinite(ranges)) or np.any(np.diff(ranges) <= 0) or np.any(ranges < 0):
        raise ValueError('Range must increase and polar coordinates must be finite.')
    return ranges


def _sweep_is_rhi(mode_var, sweep):
    if mode_var is None:
        return False
    raw_mode = mode_var[sweep]
    mode = raw_mode.tobytes().decode('utf-8', errors='ignore').strip('\x00 ') if hasattr(raw_mode, 'tobytes') else str(raw_mode)
    return 'rhi' in mode.lower() or 'vertical' in mode.lower()


def _sweep_elevation_deg(elevation_var, sweep, n_sweeps, az_size, az_slice):
    if elevation_var is None:
        return 0.0
    if elevation_var.ndim == 2:
        ev = np.ma.asarray(elevation_var[sweep])
    elif elevation_var.size == n_sweeps:
        ev = np.ma.asarray(elevation_var[sweep:sweep + 1])
    elif elevation_var.size == az_size:
        ev = np.ma.asarray(elevation_var[az_slice])
    else:
        ev = np.ma.asarray(elevation_var[:])
    comp = ev.compressed() if hasattr(ev, 'compressed') else np.asarray(ev).ravel()
    comp = comp[np.isfinite(comp)]
    return float(np.median(comp)) if comp.size else 0.0


def _decode_sweep_data(
    group,
    var,
    az_var,
    range_var,
    sweep,
    az_slice,
    packed,
    wrapped_u16,
    var_scale,
    var_offset,
    starts=None,
    counts=None,
    range_native=None,
    origin=None,
    spacing=None,
    ray_step=1,
    gate_step=1,
):
    """Decode one sweep's 2D (rays, gates) float array cleanly, using a contiguous reshape fast path when possible."""
    range_dim = range_var.dimensions[0]
    ray_dim = az_var.dimensions[-1]
    n_gates_total = len(range_var)

    if packed:
        s_arr = np.asarray(starts[az_slice], dtype=np.int64)
        c_arr = np.asarray(counts[az_slice], dtype=np.int64)
        if ray_step > 1:
            s_arr = s_arr[::ray_step]
            c_arr = c_arr[::ray_step]
        if not len(s_arr):
            return np.ma.masked_all((0, 0), dtype=float)
        if np.any(s_arr < 0) or np.any(c_arr < 0) or np.any(s_arr + c_arr > var.size) or np.any(c_arr > n_gates_total):
            raise ValueError('Packed ray indices or gate counts are invalid.')
        max_c = int(c_arr.max())
        if max_c == 0:
            return np.ma.masked_all((len(s_arr), 0), dtype=float)

        if origin is not None and spacing is not None and range_native is not None:
            o_arr = np.asarray(origin[az_slice], dtype=float)
            sp_arr = np.asarray(spacing[az_slice], dtype=float)
            if ray_step > 1:
                o_arr = o_arr[::ray_step]
                sp_arr = sp_arr[::ray_step]
            nz = c_arr > 0
            if np.any(nz):
                first_o = o_arr[nz]
                first_sp = sp_arr[nz]
                if np.allclose(first_o, range_native[0], rtol=1e-5, atol=1e-3):
                    expected_sp = range_native[1] - range_native[0]
                    if not np.allclose(first_sp, expected_sp, rtol=1e-5, atol=1e-3):
                        raise ValueError('Variable ray gate spacing requires a separate geometry adapter.')
                else:
                    raise ValueError('Variable ray gate spacing requires a separate geometry adapter.')
                for o_val, sp_val, cnt in zip(first_o, first_sp, c_arr[nz]):
                    expected = o_val + np.arange(cnt) * sp_val
                    if not np.allclose(expected, range_native[:cnt], rtol=1e-5, atol=1e-3):
                        raise ValueError('Variable ray gate spacing requires a separate geometry adapter.')
                    break  # all constant-spacing checks above validated uniform rays

        lo = int(s_arr.min())
        hi = int((s_arr + c_arr).max())
        flat = np.ma.asarray(_decode_slice(var, slice(lo, hi), wrapped_u16, var_scale, var_offset), dtype=float)
        # Fast path: uniform gate counts laid out contiguously in n_points
        if np.all(c_arr == max_c) and np.array_equal(s_arr, lo + np.arange(len(s_arr), dtype=np.int64) * max_c):
            data = flat.reshape(len(s_arr), max_c)
        else:
            data = np.ma.masked_all((len(s_arr), max_c), dtype=float)
            for row, (si, ci) in enumerate(zip(s_arr, c_arr)):
                if ci > 0:
                    data[row, :ci] = flat[int(si) - lo:int(si) - lo + int(ci)]
        if gate_step > 1:
            data = data[:, ::gate_step]
        return data

    index = []
    remaining_dims = []
    for dim, length in zip(var.dimensions, var.shape):
        if dim == range_dim:
            index.append(slice(None, None, gate_step) if gate_step > 1 else slice(None))
            remaining_dims.append(dim)
        elif dim == ray_dim:
            if ray_step > 1:
                start_i = 0 if az_slice.start is None else int(az_slice.start)
                stop_i = (len(az_var) if az_var.ndim == 1 else az_var.shape[1]) if az_slice.stop is None else int(az_slice.stop)
                index.append(slice(start_i, stop_i, ray_step))
            else:
                index.append(az_slice)
            remaining_dims.append(dim)
        elif az_var.ndim == 2 and dim == az_var.dimensions[0]:
            index.append(sweep)
        elif length == 1:
            index.append(0)
        else:
            raise ValueError(f'Unsupported additional dimension {dim}; an explicit adapter is required.')
    data = np.ma.asarray(_decode_slice(var, tuple(index), wrapped_u16, var_scale, var_offset), dtype=float)
    if data.ndim != 2:
        raise ValueError('The selected reflectivity field is not a two-dimensional polar sweep.')
    if remaining_dims.index(ray_dim) != 0:
        data = data.T
    return data


def inspect_netcdf(path):
    with Dataset(path, 'r') as ds:
        fields, groups = [], []
        for prefix, group in _groups(ds):
            variables = []
            for name, var in group.variables.items():
                units = str(getattr(var, 'units', '')).strip()
                full = f'{prefix}/{name}'.lstrip('/')
                variables.append({
                    'name': name,
                    'shape': list(var.shape),
                    'dimensions': list(var.dimensions),
                    'dtype': str(var.dtype),
                    'attributes': {attr: _attribute(var.getncattr(attr)) for attr in var.ncattrs()},
                })
                packed = (
                    var.ndim == 1
                    and _find(group, ['ray_start_index']) is not None
                    and _find(group, ['ray_n_gates']) is not None
                    and var.dimensions[0] == 'n_points'
                )
                kind_info = _field_kind(name, var)
                if kind_info is not None and (var.ndim >= 2 or packed):
                    fields.append({'name': full, 'units': units or kind_info[1], 'sweeps': _sweeps(group)})
            groups.append({
                'path': prefix or '/',
                'dimensions': {k: len(v) for k, v in group.dimensions.items()},
                'variables': variables,
            })
        return {
            'fields': fields,
            'sweeps': max((f['sweeps'] for f in fields), default=1),
            'metadata': {
                'global_attributes': {a: _attribute(ds.getncattr(a)) for a in ds.ncattrs()},
                'groups': groups,
                'processing_version': VERSION,
            },
        }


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


def _find_colocated_dbz(group, packed, range_dim, ray_dim):
    """Locate the primary filtered reflectivity variable in the same group for co-located RHOHV diagnostics."""
    preferred = ('dbz', 'dbzh', 'dbz_h', 'dbz_f', 'cz', 'ref', 'refl')
    candidates = []
    for name, var in group.variables.items():
        if _field_kind(name, var) != ('reflectivity', 'dBZ'):
            continue
        if packed and not (var.ndim == 1 and var.dimensions[0] == 'n_points'):
            continue
        if not packed and (range_dim not in var.dimensions or ray_dim not in var.dimensions or range_dim == ray_dim):
            continue
        lower = name.lower()
        if lower in preferred:
            rank = preferred.index(lower)
        elif 'tot' not in lower and 'v' not in lower:
            rank = len(preferred)
        else:
            rank = len(preferred) + 1
        candidates.append((rank, name, var))
    if not candidates:
        return None, None
    candidates.sort(key=lambda item: item[0])
    _, name, var = candidates[0]
    return name, var


def _circular_phase_period(arr: np.ndarray) -> tuple[float, bool] | None:
    """Return (period_deg, signed) for wrapped differential phase, or None if unfolded."""
    fin = arr[np.isfinite(arr)]
    if not fin.size:
        return None
    lo, hi = float(np.min(fin)), float(np.max(fin))
    if lo >= -1e-6 and hi <= 180.0 + 1e-6:
        return 180.0, False
    if lo >= -180.0 - 1e-6 and hi <= 180.0 + 1e-6:
        return 360.0, True
    if lo >= -1e-6 and hi <= 360.0 + 1e-6:
        return 360.0, False
    return None


def _wrap_phase_angle(angle: float, period: float, signed: bool) -> float:
    wrapped = angle % period
    if signed:
        if wrapped >= 180.0 - 1e-9:
            wrapped -= 360.0
    elif wrapped >= period - 1e-9 or wrapped < 1e-9:
        wrapped = 0.0
    return wrapped


def _circular_mean_phidp(arr: np.ndarray) -> float | None:
    """Circular mean for wrapped PHIDP (e.g. mod 180°), avoiding discontinuity bias."""
    fin = arr[np.isfinite(arr)]
    if not fin.size:
        return None
    wrap = _circular_phase_period(fin)
    if wrap is None:
        return float(np.mean(fin))
    period, signed = wrap
    theta = (2.0 * math.pi / period) * fin
    c_bar = float(np.mean(np.cos(theta)))
    s_bar = float(np.mean(np.sin(theta)))
    if math.hypot(c_bar, s_bar) < 1e-12:
        return float(np.mean(fin))
    return _wrap_phase_angle((period / (2.0 * math.pi)) * math.atan2(s_bar, c_bar), period, signed)


def _rhohv_subset_stats(arr: np.ndarray, precision: int = 3, include_zero_counts: bool = False):
    fin = arr[np.isfinite(arr)]
    if not fin.size:
        if not include_zero_counts:
            return None
        return {
            'count': 0,
            'min': None,
            'median': None,
            'mean': None,
            'max': None,
            'zero_count': 0,
            'nonzero_count': 0,
        }
    out = {
        'count': int(fin.size),
        'min': round(float(np.min(fin)), precision),
        'median': round(float(np.median(fin)), precision),
        'mean': round(float(np.mean(fin)), precision),
        'max': round(float(np.max(fin)), precision),
    }
    if include_zero_counts:
        zeros = int(np.sum(fin == 0.0))
        out['zero_count'] = zeros
        out['nonzero_count'] = int(fin.size) - zeros
    return out


def read_scan(path, field, sweep=0, max_rays=360, max_gates=220):
    with open_dataset(path) as ds:
        group, var, field_kind, field_units, wrapped_u16, var_scale, var_offset = _resolve_field(ds, field)
        raw_units_norm = str(getattr(var, 'units', '')).strip().lower()
        az_var = _find(group, ['azimuth', 'azi', 'radialAzim'])
        range_var = _find(group, ['range', 'distance', 'gate_range', 'radialDist'])
        if az_var is None or range_var is None:
            raise ValueError('This adapter needs explicit azimuth and range coordinates. This file requires another radar-format adapter.')
        az_units = str(getattr(az_var, 'units', '')).lower()
        if not ('deg' in az_units or az_units in ('degree', 'degrees')):
            raise ValueError('Azimuth coordinates must declare degree units.')
        if range_var.ndim != 1 or az_var.ndim not in (1, 2):
            raise ValueError('Unsupported coordinate layout: expected 1D range and 1D/2D azimuth.')
        n_sweeps = _sweeps(group)
        if sweep < 0 or sweep >= n_sweeps:
            raise ValueError('The selected sweep is outside this field’s available sweeps.')
        mode_var = _find(group, ['sweep_mode'])
        if _sweep_is_rhi(mode_var, sweep):
            raise ValueError('This sweep is an RHI/vertical scan. The prototype PPI viewer supports azimuth sweeps only.')

        start_var = _find(group, ['sweep_start_ray_index'])
        end_var = _find(group, ['sweep_end_ray_index'])
        az_slice = slice(None)
        if start_var is not None:
            if end_var is None:
                raise ValueError('Sweep end-ray indices are required with start-ray indices.')
            az_slice = slice(int(start_var[sweep]), int(end_var[sweep]) + 1)

        az_full = np.ma.asarray(az_var[sweep, :] if az_var.ndim == 2 else az_var[az_slice], dtype=float)
        ranges = _read_ranges_km(range_var)
        if np.any(np.ma.getmaskarray(az_full)):
            raise ValueError('Coordinates contain missing values.')
        az_arr = np.asarray(az_full)
        if len(ranges) < 2 or len(az_arr) < 2 or not np.all(np.isfinite(az_arr)):
            raise ValueError('Insufficient or mismatched polar scan dimensions.')

        packed = var.ndim == 1 and var.dimensions[0] == 'n_points'
        range_dim = range_var.dimensions[0]
        ray_dim = az_var.dimensions[-1]
        if not packed and (range_dim not in var.dimensions or ray_dim not in var.dimensions or range_dim == ray_dim):
            raise ValueError('Reflectivity dimensions do not match the polar coordinates.')

        starts = counts = origin = spacing = range_native = None
        if packed:
            starts = _find(group, ['ray_start_index'])
            counts = _find(group, ['ray_n_gates'])
            if starts is None or counts is None or az_var.ndim != 1:
                raise ValueError('Packed polar scans require ray start indices and gate counts.')
            origin = _find(group, ['ray_start_range'])
            spacing = _find(group, ['ray_gate_spacing'])
            range_native = np.asarray(range_var[:], dtype=float)

        ray_step = max(1, math.ceil(len(az_arr) / max_rays))
        gate_step = max(1, math.ceil(len(ranges) / max_gates))

        rhohv_meta = None
        if field_kind == 'rhohv':
            full_data = _decode_sweep_data(
                group, var, az_var, range_var, sweep, az_slice, packed, wrapped_u16, var_scale, var_offset,
                starts=starts, counts=counts, range_native=range_native, origin=origin, spacing=spacing,
                ray_step=1, gate_step=1,
            )
            full_vals = mask_field_outliers(np.ma.filled(full_data, np.nan), 'rhohv')
            all_stats = _rhohv_subset_stats(full_vals, FIELD_SPECS['rhohv'].precision, include_zero_counts=True)

            dbz_name, dbz_var = _find_colocated_dbz(group, packed, range_dim, ray_dim)
            echo_stats = None
            dbz20_stats = None
            dbz_valid_grid = None
            if dbz_var is not None:
                dbz_wrapped = _is_wrapped_u16(dbz_var)
                dbz_scale = float(getattr(dbz_var, 'scale_factor', 1.0)) if dbz_wrapped else 1.0
                dbz_offset = float(getattr(dbz_var, 'add_offset', 0.0)) if dbz_wrapped else 0.0
                if dbz_wrapped:
                    dbz_var.set_auto_maskandscale(False)
                full_dbz_data = _decode_sweep_data(
                    group, dbz_var, az_var, range_var, sweep, az_slice, packed, dbz_wrapped, dbz_scale, dbz_offset,
                    starts=starts, counts=counts, range_native=range_native, origin=origin, spacing=spacing,
                    ray_step=1, gate_step=1,
                )
                if full_dbz_data.shape == full_vals.shape:
                    full_dbz_vals = mask_field_outliers(np.ma.filled(full_dbz_data, np.nan), 'reflectivity')
                    rho_fin = np.isfinite(full_vals)
                    dbz_fin = np.isfinite(full_dbz_vals)
                    echo_stats = _rhohv_subset_stats(full_vals[rho_fin & dbz_fin], FIELD_SPECS['rhohv'].precision)
                    dbz20_stats = _rhohv_subset_stats(
                        full_vals[rho_fin & dbz_fin & (full_dbz_vals >= 20.0)],
                        FIELD_SPECS['rhohv'].precision,
                    )
                    dbz_valid_sub = dbz_fin[::ray_step, ::gate_step]
                    dbz_valid_grid = dbz_valid_sub
                else:
                    dbz_name = None
            rhohv_meta = {
                'source_dbz_field': dbz_name,
                'full_resolution': True,
                'all': all_stats,
                'dbz_echo': echo_stats,
                'dbz_20': dbz20_stats,
                '_dbz_valid_sub': dbz_valid_grid,
            }
            data = full_data[::ray_step, ::gate_step]
        else:
            data = _decode_sweep_data(
                group, var, az_var, range_var, sweep, az_slice, packed, wrapped_u16, var_scale, var_offset,
                starts=starts, counts=counts, range_native=range_native, origin=origin, spacing=spacing,
                ray_step=ray_step, gate_step=gate_step,
            )
        az = az_arr[::ray_step] % 360
        ranges_sub = ranges[::gate_step]
        if packed:
            ranges_sub = ranges_sub[:data.shape[1]] if data.shape[1] < len(ranges_sub) else ranges_sub
        if data.shape != (len(az), len(ranges_sub)):
            raise ValueError('Insufficient or mismatched polar scan dimensions.')

        order = np.argsort(az)
        az = az[order]
        data = data[order]
        values = np.ma.filled(data, np.nan)
        converted_rad = False
        if field_kind == 'phidp' and raw_units_norm in ('rad', 'radian', 'radians'):
            values = np.degrees(values)
            converted_rad = True
        values = mask_field_outliers(values, field_kind)
        if rhohv_meta is not None:
            sub_mask = rhohv_meta.pop('_dbz_valid_sub')
            if sub_mask is not None:
                rhohv_meta['dbz_valid'] = sub_mask[order].astype(np.uint8).tolist()

        lat = _scalar(group, ['latitude', 'lat', 'radar_latitude'], _scalar(ds, ['latitude', 'lat', 'radar_latitude']))
        lon = _scalar(group, ['longitude', 'lon', 'radar_longitude'], _scalar(ds, ['longitude', 'lon', 'radar_longitude']))
        elevation_var = _find(group, ['elevation', 'fixed_angle', 'radialElev'])
        elevation = _sweep_elevation_deg(elevation_var, sweep, n_sweeps, az_var.size, az_slice)

        time_var = _find(group, ['time'])
        timestamp = netcdf_time_to_utc(
            time_var,
            index=int(az_slice.start or 0),
            fallback=str(getattr(ds, 'time_coverage_start', 'Not provided')),
        )

        nyquist = None
        if field_kind == 'vel':
            nyq_var = _find(group, ['nyquist_velocity'])
            if nyq_var is not None:
                nv = np.ma.asarray(
                    nyq_var[az_slice]
                    if nyq_var.size == az_var.size
                    else nyq_var[sweep:sweep + 1]
                    if nyq_var.size == n_sweeps
                    else nyq_var[:]
                )
                comp = nv.compressed() if hasattr(nv, 'compressed') else np.asarray(nv).ravel()
                comp = comp[np.isfinite(comp) & (comp > 0)]
                if len(comp):
                    nyquist = round(float(np.median(comp)), 2)

        spec = FIELD_SPECS[field_kind]
        finite_vals = values[np.isfinite(values)]
        mean_val = (
            (_circular_mean_phidp(finite_vals) if field_kind == 'phidp' else float(np.mean(finite_vals)))
            if finite_vals.size
            else None
        )
        result = {
            'timestamp': timestamp,
            'synthetic': False,
            'latitude': lat,
            'longitude': lon,
            'elevation': elevation,
            'azimuths': az.tolist(),
            'ranges': ranges_sub.tolist(),
            'values': _to_json_grid(values),
            'field': field,
            'field_label': spec.label,
            'units': field_units,
            'display_range': list(spec.display_range),
            'sweep': sweep,
            'stats': {
                'min': round(float(np.min(finite_vals)), spec.precision) if finite_vals.size else None,
                'max': round(float(np.max(finite_vals)), spec.precision) if finite_vals.size else None,
                'mean': round(mean_val, spec.precision) if mean_val is not None else None,
                'valid_gates': int(finite_vals.size),
                'total_gates': int(values.size),
            },
            'source': (
                'Uploaded NetCDF; netCDF4 automatic mask/scale decoding; converted radians to degrees; no attenuation correction'
                if converted_rad
                else 'Uploaded NetCDF; netCDF4 automatic mask/scale decoding; no attenuation correction'
            ),
            'processing': {
                'version': VERSION,
                'ray_stride': ray_step,
                'gate_stride': gate_step,
                'display_subsampled': ray_step > 1 or gate_step > 1,
            },
        }
        if nyquist is not None:
            result['nyquist_velocity'] = nyquist
        if rhohv_meta is not None:
            result['rhohv'] = rhohv_meta
        return result


def compute_max_z(path, field, max_rays=360, max_gates=220, max_height_km=20.0):
    """Project all PPI sweeps onto a common (azimuth, ground-range) grid and return column-maximum reflectivity."""
    ke = (4.0 / 3.0) * 6371.0
    with open_dataset(path) as ds:
        group, var, field_kind, _, wrapped_u16, var_scale, var_offset = _resolve_field(ds, field)
        if field_kind != 'reflectivity':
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

        ranges_km = _read_ranges_km(range_var)
        n_sweeps = _sweeps(group)
        start_var = _find(group, ['sweep_start_ray_index'])
        end_var = _find(group, ['sweep_end_ray_index'])
        mode_var = _find(group, ['sweep_mode'])
        elevation_var = _find(group, ['elevation', 'fixed_angle', 'radialElev'])
        packed = var.ndim == 1 and var.dimensions[0] == 'n_points'
        starts = _find(group, ['ray_start_index']) if packed else None
        counts = _find(group, ['ray_n_gates']) if packed else None
        if packed and (starts is None or counts is None or az_var.ndim != 1):
            raise ValueError('Packed polar scans require ray start indices and gate counts.')

        range_dim = range_var.dimensions[0]
        ray_dim = az_var.dimensions[-1]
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
            if _sweep_is_rhi(mode_var, sw):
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

            el_deg = _sweep_elevation_deg(elevation_var, sw, n_sweeps, az_var.size, az_slice)
            data = _decode_sweep_data(
                group, var, az_var, range_var, sw, az_slice, packed, wrapped_u16, var_scale, var_offset,
                starts=starts, counts=counts,
            )
            if data.shape[1] == 0:
                continue

            vals = mask_field_outliers(np.ma.filled(data, np.nan).astype(np.float32), 'reflectivity')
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

            diff = np.abs((az_sw[None, :] - centres[:, None] + 180.0) % 360.0 - 180.0)
            nearest = np.argmin(diff, axis=1)
            ok_az = diff[np.arange(n_az), nearest] <= max_az_offset
            if not np.any(ok_az):
                continue
            matched_vals = vals[nearest[ok_az]]
            ok_az_idx = np.flatnonzero(ok_az)
            for k in np.unique(bi[ok_r]):
                cols = np.flatnonzero(ok_r & (bi == k))
                sub = matched_vals[:, cols]
                has_any = np.any(np.isfinite(sub), axis=1)
                if not np.any(has_any):
                    continue
                filled = np.where(np.isfinite(sub), sub, -np.inf)
                best_col = np.argmax(filled, axis=1)
                cand = filled[np.arange(len(best_col)), best_col]
                az_indices = ok_az_idx[has_any]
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

        time_var = _find(group, ['time'])
        timestamp = netcdf_time_to_utc(time_var, index=0, fallback=str(getattr(ds, 'time_coverage_start', 'Not provided')))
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
            'timestamp': timestamp,
            'synthetic': False,
            'latitude': lat,
            'longitude': lon,
            'elevation': round(float(min(elevations_used)), 2),
            'azimuths': centres.tolist(),
            'ranges': ranges_out.tolist(),
            'values': _to_json_grid(out, decimals=2),
            'peak_heights': _to_json_grid(peak_h, decimals=2),
            'peak_elevations': _to_json_grid(peak_el, decimals=2),
            'field': 'max_z',
            'units': 'dBZ',
            'sweep': 0,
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
        group, var, field_kind, field_units, wrapped_u16, var_scale, var_offset = _resolve_field(ds, field)
        raw_units_norm = str(getattr(var, 'units', '')).strip().lower()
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
        if _sweep_is_rhi(mode_var, sweep):
            raise ValueError('QVP requires a PPI/azimuth sweep, not an RHI scan.')

        start_var = _find(group, ['sweep_start_ray_index'])
        end_var = _find(group, ['sweep_end_ray_index'])
        az_slice = slice(None)
        if start_var is not None:
            if end_var is None:
                raise ValueError('Sweep end-ray indices are required with start-ray indices.')
            az_slice = slice(int(start_var[sweep]), int(end_var[sweep]) + 1)

        ranges_km = _read_ranges_km(range_var)
        packed = var.ndim == 1 and var.dimensions[0] == 'n_points'
        range_dim = range_var.dimensions[0]
        ray_dim = az_var.dimensions[-1]
        if not packed and (range_dim not in var.dimensions or ray_dim not in var.dimensions or range_dim == ray_dim):
            raise ValueError('Reflectivity dimensions do not match the polar coordinates.')
        starts = _find(group, ['ray_start_index']) if packed else None
        counts = _find(group, ['ray_n_gates']) if packed else None
        if packed and (starts is None or counts is None or az_var.ndim != 1):
            raise ValueError('Packed polar scans require ray start indices and gate counts.')

        data = _decode_sweep_data(
            group, var, az_var, range_var, sweep, az_slice, packed, wrapped_u16, var_scale, var_offset,
            starts=starts, counts=counts,
        )
        el_var = _find(group, ['elevation', 'fixed_angle', 'radialElev'])
        el_deg = _sweep_elevation_deg(el_var, sweep, n_sweeps, az_var.size, az_slice)
        time_var = _find(group, ['time'])
        timestamp = netcdf_time_to_utc(
            time_var,
            index=int(az_slice.start or 0),
            fallback=str(getattr(ds, 'time_coverage_start', 'Not provided')),
        )

    raw_vals = np.ma.filled(data, np.nan).astype(np.float64)
    if field_kind == 'phidp' and raw_units_norm in ('rad', 'radian', 'radians'):
        raw_vals = np.degrees(raw_vals)
    vals = mask_field_outliers(raw_vals, field_kind)
    total_rays = vals.shape[0]
    min_rays = max(2 if total_rays < 20 else 18, min(total_rays, math.ceil(min_ray_fraction * total_rays)))
    rn = ranges_km[:vals.shape[1]]
    el_rad = math.radians(el_deg)
    heights = np.sqrt(rn ** 2 + ke ** 2 + 2.0 * rn * ke * math.sin(el_rad)) - ke
    bi = np.floor(heights / height_step_km).astype(int)
    in_bounds = (bi >= 0) & (bi < n_h)

    phidp_wrap = _circular_phase_period(vals) if field_kind == 'phidp' else None
    avg_vals = vals if field_kind != 'reflectivity' else (10.0 ** (vals / 10.0))
    finite_mask = np.isfinite(avg_vals) & in_bounds[None, :]

    prof = [None] * n_h
    ray_counts = [0] * n_h
    if np.any(finite_mask):
        # Single-pass vectorized aggregation across all height bins
        b_valid = bi[in_bounds]
        f_sub = finite_mask[:, in_bounds]
        v_sub = np.where(f_sub, avg_vals[:, in_bounds], 0.0)

        gate_counts = np.bincount(b_valid, weights=f_sub.sum(axis=0), minlength=n_h)
        if phidp_wrap is not None:
            period, signed = phidp_wrap
            theta_sub = (2.0 * math.pi / period) * v_sub
            cos_sub = np.where(f_sub, np.cos(theta_sub), 0.0)
            sin_sub = np.where(f_sub, np.sin(theta_sub), 0.0)
            cos_sums = np.bincount(b_valid, weights=cos_sub.sum(axis=0), minlength=n_h)
            sin_sums = np.bincount(b_valid, weights=sin_sub.sum(axis=0), minlength=n_h)
        else:
            gate_sums = np.bincount(b_valid, weights=v_sub.sum(axis=0), minlength=n_h)

        # Ray coverage per height bin: a ray contributes if at least one gate in bin k is finite
        ray_bin_has = np.zeros((total_rays, n_h), dtype=bool)
        for k in np.unique(b_valid):
            cols = b_valid == k
            ray_bin_has[:, k] = np.any(f_sub[:, cols], axis=1)
        ray_counts = ray_bin_has.sum(axis=0).astype(int).tolist()

        qvp_decimals = 3 if field_kind == 'rhohv' else 2
        for k in range(n_h):
            if ray_counts[k] < min_rays or gate_counts[k] == 0:
                continue
            if phidp_wrap is not None:
                period, signed = phidp_wrap
                c_k = float(cos_sums[k] / gate_counts[k])
                s_k = float(sin_sums[k] / gate_counts[k])
                if math.hypot(c_k, s_k) < 1e-12:
                    continue
                m = _wrap_phase_angle((period / (2.0 * math.pi)) * math.atan2(s_k, c_k), period, signed)
            else:
                m = float(gate_sums[k] / gate_counts[k])
                if field_kind == 'reflectivity':
                    if not math.isfinite(m) or m <= 0:
                        continue
                    m = 10.0 * math.log10(m)
            if math.isfinite(m):
                prof[k] = round(m, qvp_decimals)

    return {
        'heights_km': heights_km,
        'values': prof,
        'counts': ray_counts,
        'elevation_deg': round(el_deg, 2),
        'timestamp': timestamp,
        'total_rays': total_rays,
        'kind': field_kind,
        'units': field_units,
    }


def summarize_qvp(heights_km, matrix, kind):
    """Compute column-averaged profile, peak value/altitude, and echo top across QVP times."""
    n_h = len(heights_km)
    decimals = 3 if kind == 'rhohv' else 2
    arr = np.array([[np.nan if v is None else float(v) for v in row] for row in matrix], dtype=float)
    mean_profile = []
    for k in range(n_h):
        col = arr[:, k]
        fin = col[np.isfinite(col)]
        if not fin.size:
            mean_profile.append(None)
        elif kind == 'reflectivity':
            mean_profile.append(round(float(10.0 * np.log10(np.mean(10.0 ** (fin / 10.0)))), 2))
        elif kind == 'phidp':
            cm = _circular_mean_phidp(fin)
            mean_profile.append(round(cm, decimals) if cm is not None else None)
        else:
            mean_profile.append(round(float(np.mean(fin)), decimals))

    peak_val, peak_h = None, None
    if np.isfinite(arr).any():
        ti, hi = np.unravel_index(int(np.nanargmax(arr)), arr.shape)
        peak_val = round(float(arr[ti, hi]), decimals)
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
        'id': f'qvp-{field}-{sweep}',
        'field': field,
        'kind': r['kind'],
        'units': r['units'],
        'sweep': sweep,
        'elevation_deg': r['elevation_deg'],
        'synthetic': False,
        'times': [r['timestamp']],
        'heights_km': r['heights_km'],
        'values': [r['values']],
        'counts': [r['counts']],
        'total_rays': r['total_rays'],
        'mean_profile': mean_profile,
        'summary': summary,
        'source': f"Uploaded NetCDF; {r['elevation_deg']}° azimuthal average ({height_step_km} km height bins)",
    }
