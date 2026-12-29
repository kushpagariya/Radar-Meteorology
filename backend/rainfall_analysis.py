"""Scientific rainfall estimation, polarimetric quality control, PIA diagnostics,
temporal accumulation, and regional precipitation analysis for CfRadial NetCDF data.

Important scientific boundaries:
- Uses actual decoded NetCDF radar moments; never synthesizes radar echoes.
- Keeps missing/masked gates strictly distinct from valid 0 mm/h observations.
- Never overwrites raw DBZ/ZDR observations; experimental attenuation-corrected
  arrays are stored and returned separately.
- No Mahabaleshwar rain-gauge or disdrometer ground-truth dataset is bundled;
  all quantitative rain rates and accumulations carry ``gauge_validated = False``.
"""
from __future__ import annotations

from collections import OrderedDict
from datetime import datetime
import math
from threading import RLock
from typing import Any
import warnings

import numpy as np
from numpy.lib.stride_tricks import sliding_window_view

from .radar_fields import FIELD_SPECS, classify_field
from .science import (
    VERSION,
    _decode_sweep_data,
    _find,
    _is_wrapped_u16,
    _read_ranges_km,
    _scalar,
    _sweep_elevation_deg,
    _sweep_is_rhi,
    _sweeps,
    _to_json_grid,
    open_dataset,
)
from .time_utils import format_timestamp, netcdf_time_to_utc, normalize_tz, parse_utc

KE_KM = (4.0 / 3.0) * 6371.0
AZ_BINS = 360
GATE_FACTOR = 4
MAX_AZ_OFFSET_DEG = 0.75

# Bounded thread-safe caches for raw full-resolution sweep moments and 1°x600m binned cubes.
_cache_lock = RLock()
_io_lock = RLock()


class _LRU(OrderedDict):
    def __init__(self, max_size: int):
        super().__init__()
        self.max_size = max_size

    def get_cached(self, key):
        with _cache_lock:
            val = self.get(key)
            if val is not None:
                self.move_to_end(key)
            return val

    def put_cached(self, key, value):
        with _cache_lock:
            self[key] = value
            self.move_to_end(key)
            while len(self) > self.max_size:
                self.popitem(last=False)


_SWEEP_CACHE = _LRU(36)     # full-resolution native sweep dicts (~8–15 MB each)
_BINNED_CACHE = _LRU(180)   # co-registered 1°x600m multi-moment volume dicts (~1.5 MB each)


def invalidate_rainfall_caches() -> None:
    """Clear decoded rainfall caches when datasets are re-imported or deleted."""
    with _cache_lock:
        _SWEEP_CACHE.clear()
        _BINNED_CACHE.clear()


DEFAULT_INTENSITY_CLASSES: list[dict[str, Any]] = [
    {'id': 'no_rain', 'label': 'No rain', 'min_mm_hr': 0.0, 'max_mm_hr': 0.1, 'color': '#d7eced'},
    {'id': 'light', 'label': 'Light rain', 'min_mm_hr': 0.1, 'max_mm_hr': 2.5, 'color': '#6ec2da'},
    {'id': 'moderate', 'label': 'Moderate rain', 'min_mm_hr': 2.5, 'max_mm_hr': 10.0, 'color': '#3594b7'},
    {'id': 'heavy', 'label': 'Heavy rain', 'min_mm_hr': 10.0, 'max_mm_hr': 35.0, 'color': '#63b86d'},
    {'id': 'very_heavy', 'label': 'Very heavy rain', 'min_mm_hr': 35.0, 'max_mm_hr': 65.0, 'color': '#efa348'},
    {'id': 'extreme', 'label': 'Extremely heavy rain', 'min_mm_hr': 65.0, 'max_mm_hr': None, 'color': '#bd1e24'},
]

ZR_PRESETS: dict[str, dict[str, Any]] = {
    'mp': {
        'id': 'mp',
        'label': 'Marshall–Palmer (1948)',
        'a': 200.0,
        'b': 1.6,
        'regime': 'Mid-latitude stratiform baseline',
        'notes': 'Literature baseline; sensitive to X-band attenuation and DSD variability.',
    },
    'nexrad': {
        'id': 'nexrad',
        'label': 'WSR-88D Convective',
        'a': 300.0,
        'b': 1.4,
        'regime': 'Deep convection baseline',
        'notes': 'Empirical convective relation originally tuned for S-band; uncalibrated at X-band.',
    },
    'tropical': {
        'id': 'tropical',
        'label': 'Rosenfeld Tropical (1993)',
        'a': 250.0,
        'b': 1.2,
        'regime': 'Warm-rain / tropical monsoon baseline',
        'notes': 'Adapted for high-concentration maritime/tropical rain; requires gauge validation.',
    },
    'custom': {
        'id': 'custom',
        'label': 'Custom Z–R',
        'a': 200.0,
        'b': 1.6,
        'regime': 'User-defined empirical Z = a R^b',
        'notes': 'Custom user coefficients.',
    },
}

KDP_PRESETS: dict[str, dict[str, Any]] = {
    'xband_matrosov': {
        'id': 'xband_matrosov',
        'label': 'X-Band R(KDP) Baseline (Matrosov-type)',
        'a': 19.6,
        'b': 0.815,
        'wavelength_band': 'X-band (~9.4 GHz)',
        'notes': 'Attenuation-immune X-band power-law literature reference; noisy at low KDP and uncalibrated against Mahabaleshwar gauges.',
    },
    'xband_park': {
        'id': 'xband_park',
        'label': 'X-Band R(KDP) Convective (Park-type)',
        'a': 12.9,
        'b': 0.85,
        'wavelength_band': 'X-band (~9.4 GHz)',
        'notes': 'Alternative published X-band R(KDP) form; requires local DSD and rain-gauge validation.',
    },
    'custom': {
        'id': 'custom',
        'label': 'Custom R(KDP)',
        'a': 19.6,
        'b': 0.815,
        'wavelength_band': 'Configurable',
        'notes': 'Custom user coefficients.',
    },
}


def default_config() -> dict[str, Any]:
    """Return validated default configuration documenting every scientific setting."""
    return {
        'algorithm': 'zr',
        'zr': {'preset': 'mp', 'a': 200.0, 'b': 1.6, 'rain_dbz_min': 10.0},
        'kdp': {
            'preset': 'xband_matrosov',
            'a': 19.6,
            'b': 0.815,
            'kdp_rain_min': 0.20,
            'neg_kdp_policy': 'mask',       # 'mask' | 'zero' | 'abs_experimental'
            'below_kdp_min_policy': 'mask',  # 'mask' (default: KDP invalid below noise floor) | 'zero'
            'neg_noise_floor': -0.30,
            'use_kdp_consistency': True,
            'kdp_consistency_kdp_min': 0.50,
            'kdp_min_dbz_for_high_kdp': 20.0,  # empirical heuristic screening non-meteorological phase spikes
        },
        'hybrid': {
            # Composite experimental X-band framework: requires local ZDR/DSD calibration
            'kdp_switch': 0.30,
            'zdr_min_db': 0.20,
            'c1': 21.9,      # R_heavy = c1 * KDP^c2 * 10^(0.1 * c3 * ZDR_dB)
            'c2': 0.952,
            'c3': -1.21,
            'd1': 0.0067,    # R_light = d1 * Z^d2 * 10^(0.1 * d3 * ZDR_dB)
            'd2': 0.927,
            'd3': -3.43,
            'fallback_to_zr': True,
        },
        'qc': {
            'min_rhohv': 0.80,
            'min_sqi': 0.30,
            'min_dbz': 5.0,
            'kdp_valid_min': -1.0,
            'kdp_valid_max': 20.0,
            'range_min_km': 1.5,
            'range_max_km': 170.0,
            'use_rhohv': True,
            'use_sqi': True,
            'use_dbz': True,
            'use_kdp_bounds': True,
        },
        'attenuation': {
            'enabled': False,             # Experimental PIA correction disabled by default
            'phase_qc_enabled': True,
            'max_phase_jump_deg': 25.0,
            'smooth_gates': 5,
            'phidp_system_offset_deg': None,  # None = auto-estimate from valid light/mod echo
            'gamma_pia_db_per_deg': 0.28,     # A_h = gamma * delta_phidp (dB)
            'beta_pia_db_per_deg': 0.04,      # A_dp = beta * delta_phidp (dB)
        },
        'intensity_classes': [dict(c) for c in DEFAULT_INTENSITY_CLASSES],
    }


def _deep_merge(base: dict[str, Any], patch: dict[str, Any] | None) -> dict[str, Any]:
    out = {k: (list(v) if isinstance(v, list) else dict(v) if isinstance(v, dict) else v) for k, v in base.items()}
    if not patch:
        return out
    for k, v in patch.items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = _deep_merge(out[k], v)
        elif v is not None:
            out[k] = v
    return out


def validate_config(raw_cfg: dict[str, Any] | None) -> dict[str, Any]:
    """Merge and strictly validate algorithm, QC, attenuation, and classification settings."""
    cfg = _deep_merge(default_config(), raw_cfg)
    algo = str(cfg.get('algorithm', 'zr')).lower().strip()
    if algo not in ('zr', 'kdp', 'hybrid'):
        raise ValueError("Unsupported rainfall algorithm. Choose 'zr', 'kdp', or 'hybrid'.")
    cfg['algorithm'] = algo

    zr = cfg['zr']
    zr['a'] = float(zr['a'])
    zr['b'] = float(zr['b'])
    zr['rain_dbz_min'] = float(zr['rain_dbz_min'])
    if not (math.isfinite(zr['a']) and 1.0 <= zr['a'] <= 5000.0):
        raise ValueError('Z–R coefficient a must be finite and between 1 and 5000.')
    if not (math.isfinite(zr['b']) and 0.3 <= zr['b'] <= 3.5):
        raise ValueError('Z–R exponent b must be finite and between 0.3 and 3.5.')
    if not (math.isfinite(zr['rain_dbz_min']) and -30.0 <= zr['rain_dbz_min'] <= 35.0):
        raise ValueError('rain_dbz_min must be between -30 and 35 dBZ.')

    kdp = cfg['kdp']
    kdp['a'] = float(kdp['a'])
    kdp['b'] = float(kdp['b'])
    kdp['kdp_rain_min'] = float(kdp['kdp_rain_min'])
    kdp['neg_noise_floor'] = float(kdp['neg_noise_floor'])
    kdp['use_kdp_consistency'] = bool(kdp.get('use_kdp_consistency', True))
    kdp['kdp_consistency_kdp_min'] = float(kdp.get('kdp_consistency_kdp_min', 0.50))
    kdp['kdp_min_dbz_for_high_kdp'] = float(kdp.get('kdp_min_dbz_for_high_kdp', 20.0))
    if not (math.isfinite(kdp['kdp_consistency_kdp_min']) and 0.05 <= kdp['kdp_consistency_kdp_min'] <= 5.0):
        raise ValueError('kdp_consistency_kdp_min must be between 0.05 and 5.0 °/km.')
    if not (math.isfinite(kdp['kdp_min_dbz_for_high_kdp']) and -10.0 <= kdp['kdp_min_dbz_for_high_kdp'] <= 45.0):
        raise ValueError('kdp_min_dbz_for_high_kdp must be between -10 and 45 dBZ.')
    if not (math.isfinite(kdp['a']) and 0.5 <= kdp['a'] <= 300.0):
        raise ValueError('R(KDP) coefficient a must be between 0.5 and 300.')
    if not (math.isfinite(kdp['b']) and 0.3 <= kdp['b'] <= 2.5):
        raise ValueError('R(KDP) exponent b must be between 0.3 and 2.5.')
    if not (math.isfinite(kdp['kdp_rain_min']) and 0.0 <= kdp['kdp_rain_min'] <= 5.0):
        raise ValueError('Minimum KDP threshold must be between 0 and 5 °/km.')
    if kdp['neg_kdp_policy'] not in ('mask', 'zero', 'abs_experimental'):
        raise ValueError("neg_kdp_policy must be 'mask', 'zero', or 'abs_experimental'.")
    if kdp['below_kdp_min_policy'] not in ('zero', 'mask'):
        raise ValueError("below_kdp_min_policy must be 'zero' or 'mask'.")
    if not (math.isfinite(kdp['neg_noise_floor']) and -5.0 <= kdp['neg_noise_floor'] <= 0.0):
        raise ValueError('neg_noise_floor must be between -5 and 0 °/km.')

    hyb = cfg['hybrid']
    for key in ('kdp_switch', 'zdr_min_db', 'c1', 'c2', 'c3', 'd1', 'd2', 'd3'):
        hyb[key] = float(hyb[key])
        if not math.isfinite(hyb[key]):
            raise ValueError(f'Hybrid parameter {key} must be finite.')
    if not (0.05 <= hyb['kdp_switch'] <= 5.0):
        raise ValueError('Hybrid kdp_switch must be between 0.05 and 5.0 °/km.')
    if hyb['c1'] <= 0 or hyb['c2'] <= 0 or hyb['d1'] <= 0 or hyb['d2'] <= 0:
        raise ValueError('Hybrid multiplicative and power-law exponents must be positive.')

    qc = cfg['qc']
    qc['min_rhohv'] = float(qc['min_rhohv'])
    qc['min_sqi'] = float(qc['min_sqi'])
    qc['min_dbz'] = float(qc['min_dbz'])
    qc['kdp_valid_min'] = float(qc['kdp_valid_min'])
    qc['kdp_valid_max'] = float(qc['kdp_valid_max'])
    qc['range_min_km'] = float(qc['range_min_km'])
    qc['range_max_km'] = float(qc['range_max_km'])
    if not (0.0 <= qc['min_rhohv'] <= 1.0):
        raise ValueError('min_rhohv must be between 0.0 and 1.0.')
    if not (0.0 <= qc['min_sqi'] <= 1.0):
        raise ValueError('min_sqi must be between 0.0 and 1.0.')
    if not (-40.0 <= qc['min_dbz'] <= 50.0):
        raise ValueError('min_dbz must be between -40 and 50 dBZ.')
    if qc['kdp_valid_min'] >= qc['kdp_valid_max']:
        raise ValueError('kdp_valid_min must be less than kdp_valid_max.')
    if qc['range_min_km'] < 0 or qc['range_min_km'] >= qc['range_max_km']:
        raise ValueError('range_min_km must be >= 0 and less than range_max_km.')

    att = cfg['attenuation']
    att['enabled'] = bool(att['enabled'])
    att['phase_qc_enabled'] = bool(att['phase_qc_enabled'])
    att['max_phase_jump_deg'] = float(att['max_phase_jump_deg'])
    att['smooth_gates'] = int(att['smooth_gates'])
    att['gamma_pia_db_per_deg'] = float(att['gamma_pia_db_per_deg'])
    att['beta_pia_db_per_deg'] = float(att['beta_pia_db_per_deg'])
    if not (5.0 <= att['max_phase_jump_deg'] <= 180.0):
        raise ValueError('max_phase_jump_deg must be between 5 and 180 degrees.')
    if not (1 <= att['smooth_gates'] <= 31):
        raise ValueError('smooth_gates must be between 1 and 31.')
    if att['smooth_gates'] % 2 == 0:
        att['smooth_gates'] += 1
    if att['phidp_system_offset_deg'] is not None:
        att['phidp_system_offset_deg'] = float(att['phidp_system_offset_deg'])
        if not (-360.0 <= att['phidp_system_offset_deg'] <= 360.0):
            raise ValueError('phidp_system_offset_deg must be within [-360, 360].')
    if not (0.0 <= att['gamma_pia_db_per_deg'] <= 2.0):
        raise ValueError('gamma_pia_db_per_deg must be between 0 and 2.0 dB/deg.')
    if not (0.0 <= att['beta_pia_db_per_deg'] <= 1.0):
        raise ValueError('beta_pia_db_per_deg must be between 0 and 1.0 dB/deg.')

    classes = cfg.get('intensity_classes') or DEFAULT_INTENSITY_CLASSES
    if not isinstance(classes, list) or len(classes) < 2:
        raise ValueError('Provide at least two rainfall intensity categories.')
    norm_classes = []
    for item in classes:
        lo = float(item['min_mm_hr'])
        hi = None if item.get('max_mm_hr') is None else float(item['max_mm_hr'])
        if hi is not None and hi <= lo:
            raise ValueError('Each intensity category max_mm_hr must exceed min_mm_hr.')
        norm_classes.append({
            'id': str(item.get('id') or item['label']).strip().lower().replace(' ', '_'),
            'label': str(item['label']).strip(),
            'min_mm_hr': lo,
            'max_mm_hr': hi,
            'color': str(item.get('color', '#429fc1')),
        })
    cfg['intensity_classes'] = norm_classes
    return cfg


def _find_var_case_insensitive(group, candidates: tuple[str, ...]):
    keys = {name.lower(): (name, var) for name, var in group.variables.items()}
    for c in candidates:
        hit = keys.get(c.lower())
        if hit is not None:
            return hit
    return None, None


def _decode_moment_from_group(
    group,
    var,
    az_var,
    range_var,
    sweep: int,
    az_slice: slice,
    packed: bool,
    starts,
    counts,
    range_native,
    origin,
    spacing,
    outlier_kind: str | None = None,
) -> np.ndarray:
    """Decode one variable once for a sweep into float32 (n_rays, n_gates) with NaNs for missing."""
    wrapped_u16 = _is_wrapped_u16(var)
    var_scale = float(getattr(var, 'scale_factor', 1.0)) if wrapped_u16 else 1.0
    var_offset = float(getattr(var, 'add_offset', 0.0)) if wrapped_u16 else 0.0
    if wrapped_u16:
        var.set_auto_maskandscale(False)
    data = _decode_sweep_data(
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
        starts=starts,
        counts=counts,
        range_native=range_native,
        origin=origin,
        spacing=spacing,
    )
    arr = np.ma.filled(data, np.nan).astype(np.float32)
    if outlier_kind and outlier_kind in FIELD_SPECS:
        spec = FIELD_SPECS[outlier_kind]
        bad = (arr < spec.valid_min) | (arr > spec.valid_max)
        if np.any(bad):
            arr[bad] = np.nan
    return arr


def _read_sweep_moments_uncached(
    source,
    sweep: int,
    volume_name: str = 'NetCDF volume',
    volume_number: int | None = None,
    site_name: str = 'MBL-RADAR',
) -> dict[str, Any]:
    """Read coordinate geometry and all available rainfall-relevant moments for one sweep."""
    moment_specs = (
        ('dbz', ('DBZ', 'DBZH', 'CZ', 'REF', 'REFL'), 'reflectivity'),
        ('dbz_tot', ('DBZ_TOT', 'DBZT'), 'reflectivity'),
        ('zdr', ('ZDR', 'ZDR_H'), 'zdr'),
        ('kdp', ('KDP', 'KDP_SIGMET'), 'kdp'),
        ('phidp', ('PHIDP', 'PHI_DP', 'DP_PHASE'), None),
        ('rhohv', ('RHOHV', 'RHO_HV', 'RHO'), 'rhohv'),
        ('sqi', ('SQI', 'NCP'), None),
    )

    def resolve_moments(group):
        found = {key: _find_var_case_insensitive(group, names) for key, names, _ in moment_specs}
        if found['dbz'][1] is None:
            # Prefer the horizontal channel. Never silently substitute total or vertical Z.
            for name in ('reflectivity_horizontal', 'reflectivity', 'equivalent_reflectivity_factor'):
                actual, var = _find_var_case_insensitive(group, (name,))
                if var is not None and classify_field(actual, var) == ('reflectivity', 'dBZ'):
                    found['dbz'] = actual, var
                    break
        return found

    with _io_lock:
        with open_dataset(source) as ds:
            for group in (ds, *ds.groups.values()):
                resolved = resolve_moments(group)
                probe_var = next((v for _, v in resolved.values() if v is not None), None)
                if probe_var is not None:
                    break
            else:
                raise ValueError('No radar moment variables found in NetCDF file.')

            az_var = _find(group, ['azimuth', 'azi', 'radialAzim'])
            range_var = _find(group, ['range', 'distance', 'gate_range', 'radialDist'])
            if az_var is None or range_var is None:
                raise ValueError('Polar azimuth and range coordinates are required in this NetCDF file.')
            if range_var.ndim != 1 or az_var.ndim not in (1, 2):
                raise ValueError('Unsupported polar coordinate dimensions.')

            n_sweeps = _sweeps(group)
            if sweep < 0 or sweep >= n_sweeps:
                raise ValueError(f'Sweep index {sweep} is outside available sweeps (0..{n_sweeps - 1}).')
            mode_var = _find(group, ['sweep_mode'])
            if _sweep_is_rhi(mode_var, sweep):
                raise ValueError('Selected sweep is an RHI scan; rainfall sweep analysis supports PPI azimuth sweeps.')

            start_var = _find(group, ['sweep_start_ray_index'])
            end_var = _find(group, ['sweep_end_ray_index'])
            az_slice = slice(None)
            if start_var is not None:
                if end_var is None:
                    raise ValueError('sweep_end_ray_index missing.')
                az_slice = slice(int(start_var[sweep]), int(end_var[sweep]) + 1)

            az_full = np.ma.asarray(az_var[sweep, :] if az_var.ndim == 2 else az_var[az_slice], dtype=float)
            ranges_km = _read_ranges_km(range_var)
            if np.any(np.ma.getmaskarray(az_full)):
                raise ValueError('Azimuth coordinate contains missing values.')
            az = np.asarray(az_full) % 360.0
            order = np.argsort(az)
            az_sorted = az[order].astype(np.float32)

            # Determine packed vs 2D layout from primary variable
            packed = probe_var.ndim == 1 and probe_var.dimensions[0] == 'n_points'
            range_dim = range_var.dimensions[0]
            ray_dim = az_var.dimensions[-1]
            starts = counts = origin = spacing = range_native = None
            if packed:
                starts = _find(group, ['ray_start_index'])
                counts = _find(group, ['ray_n_gates'])
                if starts is None or counts is None or az_var.ndim != 1:
                    raise ValueError('Packed scan missing ray_start_index / ray_n_gates.')
                origin = _find(group, ['ray_start_range'])
                spacing = _find(group, ['ray_gate_spacing'])
                range_native = np.asarray(range_var[:], dtype=float)

            moments: dict[str, np.ndarray] = {}
            source_var_names: dict[str, str] = {}
            units_map: dict[str, str] = {}
            n_gates = None

            for key, _, outlier_kind in moment_specs:
                vname, var = resolved[key]
                if var is None:
                    continue
                if packed and not (var.ndim == 1 and var.dimensions[0] == 'n_points'):
                    continue
                if not packed and (range_dim not in var.dimensions or ray_dim not in var.dimensions):
                    continue
                arr = _decode_moment_from_group(
                    group, var, az_var, range_var, sweep, az_slice, packed,
                    starts, counts, range_native, origin, spacing, outlier_kind,
                )
                arr_sorted = arr[order]
                if key == 'phidp':
                    # Keep finite physical phase angles only; mask extreme numerical junk
                    arr_sorted[(arr_sorted < -360.0) | (arr_sorted > 720.0)] = np.nan
                elif key == 'sqi':
                    arr_sorted[(arr_sorted < 0.0) | (arr_sorted > 1.05)] = np.nan
                moments[key] = arr_sorted
                source_var_names[key] = vname
                units_map[key] = str(getattr(var, 'units', '')).strip()
                n_gates = arr_sorted.shape[1]

            if n_gates is None:
                raise ValueError('Could not decode any radar moment array for the selected sweep.')

            ranges_sweep = ranges_km[:n_gates].astype(np.float32)
            elevation_var = _find(group, ['elevation', 'fixed_angle', 'radialElev'])
            elevation_deg = _sweep_elevation_deg(elevation_var, sweep, n_sweeps, az_var.size, az_slice)
            time_var = _find(group, ['time'])
            timestamp_utc = netcdf_time_to_utc(
                time_var,
                index=int(az_slice.start or 0),
                fallback=str(getattr(ds, 'time_coverage_start', 'Not provided')),
            )
            lat = _scalar(group, ['latitude', 'lat', 'radar_latitude'], _scalar(ds, ['latitude', 'lat', 'radar_latitude'], 17.92))
            lon = _scalar(group, ['longitude', 'lon', 'radar_longitude'], _scalar(ds, ['longitude', 'lon', 'radar_longitude'], 73.60))
            alt_m = _scalar(group, ['altitude', 'radar_altitude'], _scalar(ds, ['altitude', 'radar_altitude'], 1400.0))
            freq_hz = _scalar(group, ['frequency'], _scalar(ds, ['frequency'], None))
            gate_spacing_km = float(np.median(np.diff(ranges_sweep))) if len(ranges_sweep) > 1 else 0.15
            site_inst = str(getattr(ds, 'instrument_name', '') or site_name).strip() or site_name

    return {
        'azimuths': az_sorted,
        'ranges_km': ranges_sweep,
        'elevation_deg': float(round(elevation_deg, 2)),
        'sweep': int(sweep),
        'timestamp': timestamp_utc,
        'latitude': float(lat),
        'longitude': float(lon),
        'altitude_m': float(alt_m),
        'frequency_ghz': round(float(freq_hz) / 1e9, 4) if freq_hz and freq_hz > 1e6 else 9.457,
        'gate_spacing_km': float(round(gate_spacing_km, 5)),
        'site_name': site_inst,
        'volume_name': volume_name,
        'volume_number': volume_number,
        'moments': moments,
        'source_vars': source_var_names,
        'units_map': units_map,
    }


def _resolve_volume_source(archive, records: dict, date: str | None, volume_index: int | None, file_id: str | None):
    if file_id:
        rec = records.get(file_id)
        if not rec:
            raise FileNotFoundError('Uploaded file not found in this local session.')
        return (
            ('upload', file_id, rec.get('checksum_sha256', '')),
            rec['_path'],
            rec.get('name', 'uploaded.nc'),
            None,
            'Uploaded NetCDF',
            None,
        )
    if not date:
        raise ValueError('Provide an archive date or an uploaded file_id.')
    catalog = archive.catalog(date, public=False)
    volumes = catalog['volumes']
    if volume_index is None:
        volume_index = max((i for i, v in enumerate(volumes) if v.get('stats', {}).get('max_dbz') is not None), default=0)
    if not 0 <= volume_index < len(volumes):
        raise IndexError(volume_index)
    v = volumes[volume_index]
    from .pipeline import VolumeRef
    ref = VolumeRef(v['source']['path'], v['source']['member'], parse_utc(v['start']))
    return (
        ('archive', date, volume_index, v['name']),
        ref,
        v['name'],
        v.get('volume_number'),
        catalog['site']['name'],
        catalog,
    )


def get_sweep_moments(
    archive,
    records: dict,
    date: str | None = None,
    volume_index: int | None = None,
    sweep: int = 0,
    file_id: str | None = None,
) -> dict[str, Any]:
    """Load and cache all decoded NetCDF moments for a single volume & sweep without re-decoding."""
    cache_tag, src_or_ref, vol_name, vol_num, site_name, _ = _resolve_volume_source(
        archive, records, date, volume_index, file_id
    )
    key = (cache_tag, int(sweep))
    cached = _SWEEP_CACHE.get_cached(key)
    if cached is not None:
        return cached
    raw_or_path = src_or_ref.read_bytes() if hasattr(src_or_ref, 'read_bytes') else src_or_ref
    data = _read_sweep_moments_uncached(raw_or_path, sweep, vol_name, vol_num, site_name)
    _SWEEP_CACHE.put_cached(key, data)
    return data


def _phase_qc_and_attenuation(moments: dict[str, np.ndarray], cfg: dict[str, Any]) -> dict[str, Any]:
    """Run vectorized PHIDP phase continuity QC, smoothing, delta-PHIDP, and experimental PIA.

    Returns original-preservation arrays without mutating ``moments['dbz']`` or ``moments['zdr']``.
    """
    att = cfg['attenuation']
    qc = cfg['qc']
    dbz = moments.get('dbz')
    zdr = moments.get('zdr')
    phidp = moments.get('phidp')
    rhohv = moments.get('rhohv')
    sqi = moments.get('sqi')

    shape = next(iter(moments.values())).shape
    phase_jump_mask = np.zeros(shape, dtype=bool)
    dbz_corr = None if dbz is None else dbz.copy()
    zdr_corr = None if zdr is None else zdr.copy()

    diagnostics: dict[str, Any] = {
        'phidp_available': phidp is not None,
        'phase_qc_applied': bool(att['phase_qc_enabled'] and phidp is not None),
        'attenuation_correction_applied': bool(att['enabled']),
        'system_phidp_baseline_deg': None,
        'baseline_source': 'unavailable',
        'phase_jump_gates': 0,
        'max_delta_phidp_deg': None,
        'mean_delta_phidp_deg': None,
        'max_pia_ah_db': None,
        'gamma_pia_db_per_deg': att['gamma_pia_db_per_deg'],
        'beta_pia_db_per_deg': att['beta_pia_db_per_deg'],
        'methodology': (
            'Gate-to-gate differential phase continuity check (|ΔΦ_gate| <= max_phase_jump_deg), '
            'along-range median smoothing, monotonic path-integrated phase ΔΦ_dp = max(0, Φ_smooth - Φ_0), '
            'and experimental linear PIA correction A_h = γ · ΔΦ_dp.'
        ),
        'limitations': (
            'X-band PIA coefficient γ depends on drop-size distribution, temperature, and water-film effects. '
            'No site-specific disdrometer or gauge calibration exists for MBL-RADAR; attenuation-corrected '
            'reflectivity is experimental and kept strictly separate from original DBZ.'
        ),
    }

    if phidp is None:
        return {
            'phase_jump_mask': phase_jump_mask,
            'phidp_smooth': None,
            'delta_phidp': None,
            'dbz_corr': dbz_corr,
            'zdr_corr': zdr_corr,
            'diagnostics': diagnostics,
        }

    # Gate-to-gate phase jump detection along range axis
    if att['phase_qc_enabled'] and shape[1] > 1:
        diff = np.abs(np.diff(phidp, axis=1))
        jump = np.isfinite(diff) & (diff > att['max_phase_jump_deg'])
        phase_jump_mask[:, 1:] = jump
        diagnostics['phase_jump_gates'] = int(np.sum(phase_jump_mask))

    # Valid meteorological gates for phase smoothing
    good_phase = np.isfinite(phidp) & ~phase_jump_mask
    if qc['use_rhohv'] and rhohv is not None:
        good_phase &= np.isfinite(rhohv) & (rhohv >= max(qc['min_rhohv'], 0.85))
    if qc['use_sqi'] and sqi is not None:
        good_phase &= np.isfinite(sqi) & (sqi >= max(qc['min_sqi'], 0.35))
    if qc['use_dbz'] and dbz is not None:
        good_phase &= np.isfinite(dbz) & (dbz >= qc['min_dbz'])

    # Vectorized along-range running median smoothing on valid phase gates
    w = min(att['smooth_gates'], shape[1])
    if w >= 3 and w % 2 == 1:
        half = w // 2
        masked_phi = np.where(good_phase, phidp, np.nan)
        padded = np.pad(masked_phi, ((0, 0), (half, half)), mode='constant', constant_values=np.nan)
        windows = sliding_window_view(padded, w, axis=1)
        valid_win = np.sum(np.isfinite(windows), axis=2) >= max(2, (w + 1) // 2)
        with warnings.catch_warnings():
            warnings.simplefilter('ignore', RuntimeWarning)
            med = np.nanmedian(windows, axis=2)
        phidp_smooth = np.where(good_phase & valid_win, med, np.nan).astype(np.float32)
    else:
        phidp_smooth = np.where(good_phase, phidp, np.nan).astype(np.float32)

    # Guard against clutter/wrapping step jumps across rejected gaps along rainy rays
    if att['phase_qc_enabled'] and shape[1] > 2:
        jump_thr = att['max_phase_jump_deg']
        for ri in np.flatnonzero(np.any(np.isfinite(phidp_smooth), axis=1)):
            cols = np.flatnonzero(np.isfinite(phidp_smooth[ri]))
            if cols.size < 2:
                continue
            prev_val = float(phidp_smooth[ri, cols[0]])
            for g in cols[1:]:
                cur_val = float(phidp_smooth[ri, g])
                if abs(cur_val - prev_val) > jump_thr:
                    phase_jump_mask[ri, g] = True
                    phidp_smooth[ri, g] = np.nan
                else:
                    prev_val = cur_val
        diagnostics['phase_jump_gates'] = int(np.sum(phase_jump_mask))

    # Estimate system baseline Phi_dp(0) from moderate/light rain gates if not manually supplied
    sys_offset = att['phidp_system_offset_deg']
    if sys_offset is not None:
        baseline = float(sys_offset)
        diagnostics['baseline_source'] = 'user_configured'
    elif dbz is not None and np.any(good_phase & np.isfinite(dbz) & (dbz >= 10.0) & (dbz <= 28.0)):
        base_vals = phidp[good_phase & np.isfinite(dbz) & (dbz >= 10.0) & (dbz <= 28.0)]
        baseline = float(np.nanmedian(base_vals))
        diagnostics['baseline_source'] = 'auto_estimated_light_rain_median'
    elif np.any(np.isfinite(phidp_smooth)):
        baseline = float(np.nanpercentile(phidp_smooth[np.isfinite(phidp_smooth)], 15))
        diagnostics['baseline_source'] = 'auto_estimated_p15'
    else:
        baseline = None
        diagnostics['baseline_source'] = 'insufficient_valid_phase_gates'

    if baseline is not None:
        diagnostics['system_phidp_baseline_deg'] = round(baseline, 2)
        # Only precipitation-grade gates (DBZ >= 20 dBZ when DBZ available) may advance monotonic PIA path phase,
        # preventing weak clutter islands from injecting false +20..30 dB downstream attenuation.
        precip_phase = np.isfinite(phidp_smooth) & ~phase_jump_mask
        if dbz is not None:
            precip_phase &= np.isfinite(dbz) & (dbz >= 20.0)
        raw_delta = np.where(precip_phase, np.maximum(0.0, phidp_smooth - baseline), np.nan)
        # Running monotonic envelope along range over contiguous valid precipitation phase
        filled_for_cum = np.where(np.isfinite(raw_delta), raw_delta, 0.0)
        delta_mono = np.maximum.accumulate(filled_for_cum, axis=1)
        has_echo = np.isfinite(dbz) if dbz is not None else np.isfinite(phidp)
        delta_phidp = np.where(has_echo, np.clip(delta_mono, 0.0, 360.0), np.nan).astype(np.float32)

        fin_delta = delta_phidp[np.isfinite(delta_phidp) & precip_phase]
        if fin_delta.size:
            max_dphi = float(np.max(fin_delta))
            diagnostics['max_delta_phidp_deg'] = round(max_dphi, 2)
            diagnostics['mean_delta_phidp_deg'] = round(float(np.mean(fin_delta)), 2)
            diagnostics['max_pia_ah_db'] = round(max_dphi * att['gamma_pia_db_per_deg'], 2)

        if att['enabled']:
            if dbz is not None:
                ah = np.where(np.isfinite(delta_phidp), att['gamma_pia_db_per_deg'] * delta_phidp, 0.0)
                dbz_corr = np.where(np.isfinite(dbz), np.minimum(80.0, dbz + ah), np.nan).astype(np.float32)
            if zdr is not None:
                adp = np.where(np.isfinite(delta_phidp), att['beta_pia_db_per_deg'] * delta_phidp, 0.0)
                zdr_corr = np.where(np.isfinite(zdr), np.clip(zdr + adp, -10.0, 12.0), np.nan).astype(np.float32)
    else:
        delta_phidp = None

    return {
        'phase_jump_mask': phase_jump_mask,
        'phidp_smooth': phidp_smooth,
        'delta_phidp': delta_phidp,
        'dbz_corr': dbz_corr,
        'zdr_corr': zdr_corr,
        'diagnostics': diagnostics,
    }


def _evaluate_gates(
    moments: dict[str, np.ndarray],
    ranges_km: np.ndarray,
    cfg: dict[str, Any],
    phase_bundle: dict[str, Any],
    apply_qc: bool = True,
) -> dict[str, Any]:
    """Compute rainfall rates (mm/h) and mutually exclusive gate masks for one sweep/cube slice."""
    algo = cfg['algorithm']
    qc = cfg['qc']
    att = cfg['attenuation']
    zr_cfg = cfg['zr']
    kdp_cfg = cfg['kdp']
    hyb_cfg = cfg['hybrid']

    dbz_raw = moments.get('dbz')
    dbz = phase_bundle['dbz_corr'] if att['enabled'] and phase_bundle['dbz_corr'] is not None else dbz_raw
    zdr_raw = moments.get('zdr')
    zdr = phase_bundle['zdr_corr'] if att['enabled'] and phase_bundle['zdr_corr'] is not None else zdr_raw
    kdp = moments.get('kdp')
    rhohv = moments.get('rhohv')
    sqi = moments.get('sqi')
    phase_jump_mask = phase_bundle['phase_jump_mask']

    shape = next(iter(moments.values())).shape
    n_rays, n_gates = shape

    # Identify required moment presence (never map missing observations to 0)
    if algo == 'zr':
        if dbz is None:
            raise ValueError('DBZ reflectivity field is required for Z–R rainfall estimation.')
        has_req = np.isfinite(dbz)
    elif algo == 'kdp':
        if kdp is None:
            raise ValueError('KDP specific differential phase field is required for R(KDP) estimation.')
        has_req = np.isfinite(kdp)
    else:  # hybrid
        if dbz is None and kdp is None:
            raise ValueError('Hybrid estimation requires DBZ, ZDR, and KDP fields.')
        has_req = np.isfinite(dbz) if dbz is not None else np.isfinite(kdp)

    missing_mask = ~has_req

    # Quality-control filters (applied only where required input moment exists)
    in_range = (ranges_km >= qc['range_min_km']) & (ranges_km <= qc['range_max_km'])
    range_2d = np.broadcast_to(in_range[None, :], shape)
    fail_range = has_req & ~range_2d if apply_qc else np.zeros(shape, dtype=bool)
    fail_rhohv = (
        has_req & ((~np.isfinite(rhohv)) | (rhohv < qc['min_rhohv']))
        if (apply_qc and qc['use_rhohv'] and rhohv is not None)
        else np.zeros(shape, dtype=bool)
    )
    fail_sqi = (
        has_req & ((~np.isfinite(sqi)) | (sqi < qc['min_sqi']))
        if (apply_qc and qc['use_sqi'] and sqi is not None)
        else np.zeros(shape, dtype=bool)
    )
    fail_dbz = (
        has_req & ((~np.isfinite(dbz)) | (dbz < qc['min_dbz']))
        if (apply_qc and qc['use_dbz'] and dbz is not None)
        else np.zeros(shape, dtype=bool)
    )
    fail_kdp_bounds = (
        has_req & ((~np.isfinite(kdp)) | (kdp < qc['kdp_valid_min']) | (kdp > qc['kdp_valid_max']))
        if (apply_qc and qc['use_kdp_bounds'] and algo in ('kdp', 'hybrid') and kdp is not None)
        else np.zeros(shape, dtype=bool)
    )
    fail_phase = (
        has_req & phase_jump_mask
        if (apply_qc and att['phase_qc_enabled'])
        else np.zeros(shape, dtype=bool)
    )

    fail_qc = fail_range | fail_rhohv | fail_sqi | fail_dbz | fail_kdp_bounds | fail_phase
    algo_rejected = np.zeros(shape, dtype=bool)

    rates = np.full(shape, np.nan, dtype=np.float32)
    pass_mask = has_req & ~fail_qc
    branch_counts: dict[str, int] = {}

    def _inconsistent_kdp_mask():
        if not (apply_qc and kdp_cfg.get('use_kdp_consistency', True) and kdp is not None and dbz_raw is not None):
            return np.zeros(shape, dtype=bool)
        dbz_eff = phase_bundle['dbz_corr'] if phase_bundle['dbz_corr'] is not None else dbz_raw
        if phase_bundle['delta_phidp'] is not None and not att['enabled']:
            ah_est = np.where(np.isfinite(phase_bundle['delta_phidp']), att['gamma_pia_db_per_deg'] * phase_bundle['delta_phidp'], 0.0)
            dbz_eff = np.where(np.isfinite(dbz_raw), dbz_raw + ah_est, np.nan)
        min_kdp_chk = float(kdp_cfg.get('kdp_consistency_kdp_min', 0.50))
        min_dbz_kdp = float(kdp_cfg.get('kdp_min_dbz_for_high_kdp', 20.0))
        return pass_mask & np.isfinite(kdp) & (kdp >= min_kdp_chk) & ((~np.isfinite(dbz_eff)) | (dbz_eff < min_dbz_kdp))

    if algo == 'zr':
        with np.errstate(over='ignore', invalid='ignore'):
            lin_z = 10.0 ** (np.clip(dbz, -80.0, 80.0) / 10.0)
            r_raw = (lin_z / zr_cfg['a']) ** (1.0 / zr_cfg['b'])
        zero_rain = pass_mask & (dbz < zr_cfg['rain_dbz_min'])
        raining = pass_mask & ~zero_rain & np.isfinite(r_raw)
        rates[zero_rain] = 0.0
        rates[raining] = r_raw[raining].astype(np.float32)
        branch_counts['zr_gates'] = int(np.sum(raining))
        branch_counts['zero_below_dbz_min'] = int(np.sum(zero_rain))

    elif algo == 'kdp':
        k_vals = kdp
        pol = kdp_cfg['neg_kdp_policy']
        k_min = kdp_cfg['kdp_rain_min']

        neg = pass_mask & (k_vals < 0.0)
        if pol == 'mask':
            algo_rejected |= neg
        elif pol == 'zero':
            minor_neg = neg & (k_vals >= kdp_cfg['neg_noise_floor'])
            bad_neg = neg & (k_vals < kdp_cfg['neg_noise_floor'])
            rates[minor_neg] = 0.0
            algo_rejected |= bad_neg
        else:  # 'abs_experimental'
            with np.errstate(over='ignore', invalid='ignore'):
                r_neg = kdp_cfg['a'] * (np.abs(k_vals) ** kdp_cfg['b'])
            rates[neg] = np.where(np.isfinite(r_neg[neg]), r_neg[neg], np.nan)

        below_thr = pass_mask & (k_vals >= 0.0) & (k_vals < k_min)
        if kdp_cfg['below_kdp_min_policy'] == 'mask':
            algo_rejected |= below_thr
        else:
            rates[below_thr] = 0.0

        # Physical self-consistency check: reject strong KDP (>= 0.5 deg/km) when path-corrected DBZ < 20 dBZ
        # (prevents non-meteorological phase-gradient spikes at clutter edges from producing >100 mm/h).
        inconsistent_kdp = _inconsistent_kdp_mask()
        algo_rejected |= inconsistent_kdp
        branch_counts['kdp_dbz_inconsistent_rejected'] = int(np.sum(inconsistent_kdp))

        active = pass_mask & ~algo_rejected & (k_vals >= k_min)
        with np.errstate(over='ignore', invalid='ignore'):
            r_pos = kdp_cfg['a'] * (k_vals ** kdp_cfg['b'])
        ok_pos = active & np.isfinite(r_pos)
        rates[ok_pos] = r_pos[ok_pos].astype(np.float32)
        branch_counts['kdp_positive_gates'] = int(np.sum(ok_pos))
        branch_counts['negative_kdp_gates'] = int(np.sum(neg))
        branch_counts['below_kdp_floor_gates'] = int(np.sum(below_thr))

    else:  # hybrid (composite Z-ZDR-KDP, marked requires_calibration)
        has_kdp = kdp is not None
        has_zdr = zdr is not None
        kdp_ok = ~_inconsistent_kdp_mask()
        heavy = (
            pass_mask
            & kdp_ok
            & has_kdp
            & np.isfinite(kdp)
            & (kdp >= hyb_cfg['kdp_switch'])
            & (np.isfinite(zdr) & (zdr >= hyb_cfg['zdr_min_db']) if has_zdr else False)
        )
        heavy_kdp_only = (
            pass_mask & kdp_ok & has_kdp & np.isfinite(kdp) & (kdp >= hyb_cfg['kdp_switch']) & ~heavy
        )
        light_z_zdr = (
            pass_mask
            & ~heavy
            & ~heavy_kdp_only
            & (dbz is not None)
            & np.isfinite(dbz)
            & has_zdr
            & np.isfinite(zdr)
            & (zdr >= hyb_cfg['zdr_min_db'])
        )
        fallback_zr = pass_mask & ~heavy & ~heavy_kdp_only & ~light_z_zdr

        if np.any(heavy):
            with np.errstate(over='ignore', invalid='ignore'):
                zdr_clipped = np.clip(zdr, -2.0, 6.0)
                r_h = hyb_cfg['c1'] * (np.maximum(kdp, 1e-4) ** hyb_cfg['c2']) * (10.0 ** (0.1 * hyb_cfg['c3'] * zdr_clipped))
            ok = heavy & np.isfinite(r_h)
            rates[ok] = r_h[ok].astype(np.float32)

        if np.any(heavy_kdp_only):
            with np.errstate(over='ignore', invalid='ignore'):
                r_hk = kdp_cfg['a'] * (np.maximum(kdp, 1e-4) ** kdp_cfg['b'])
            ok = heavy_kdp_only & np.isfinite(r_hk)
            rates[ok] = r_hk[ok].astype(np.float32)

        if np.any(light_z_zdr):
            with np.errstate(over='ignore', invalid='ignore'):
                lin_z = 10.0 ** (np.clip(dbz, -80.0, 80.0) / 10.0)
                zdr_clipped = np.clip(zdr, -2.0, 6.0)
                r_l = hyb_cfg['d1'] * (lin_z ** hyb_cfg['d2']) * (10.0 ** (0.1 * hyb_cfg['d3'] * zdr_clipped))
                r_l = np.where(dbz < zr_cfg['rain_dbz_min'], 0.0, r_l)
            ok = light_z_zdr & np.isfinite(r_l)
            rates[ok] = r_l[ok].astype(np.float32)

        if np.any(fallback_zr):
            if hyb_cfg['fallback_to_zr'] and dbz is not None:
                with np.errstate(over='ignore', invalid='ignore'):
                    lin_z = 10.0 ** (np.clip(dbz, -80.0, 80.0) / 10.0)
                    r_fb = (lin_z / zr_cfg['a']) ** (1.0 / zr_cfg['b'])
                    r_fb = np.where(dbz < zr_cfg['rain_dbz_min'], 0.0, r_fb)
                ok = fallback_zr & np.isfinite(r_fb)
                rates[ok] = r_fb[ok].astype(np.float32)
            else:
                algo_rejected |= fallback_zr

        branch_counts = {
            'heavy_kdp_zdr_gates': int(np.sum(heavy)),
            'heavy_kdp_only_gates': int(np.sum(heavy_kdp_only)),
            'light_z_zdr_gates': int(np.sum(light_z_zdr)),
            'zr_fallback_gates': int(np.sum(fallback_zr)) if hyb_cfg['fallback_to_zr'] else 0,
        }

    total_rejected_mask = (fail_qc | algo_rejected) & ~missing_mask
    valid_mask = np.isfinite(rates) & ~missing_mask & ~total_rejected_mask
    # Ensure exact partition: total = valid + rejected + missing
    rates[~valid_mask] = np.nan

    # qc_status codes per gate: 0 = missing, 1 = valid, 2 = rejected
    qc_code = np.zeros(shape, dtype=np.uint8)
    qc_code[total_rejected_mask] = 2
    qc_code[valid_mask] = 1

    valid_vals = rates[valid_mask]
    zero_count = int(np.sum(valid_vals == 0.0)) if valid_vals.size else 0
    raining_count = int(valid_vals.size) - zero_count
    total_gates = int(n_rays * n_gates)
    missing_count = int(np.sum(missing_mask))
    rejected_count = int(np.sum(total_rejected_mask))
    valid_count = int(np.sum(valid_mask))
    nonmissing = valid_count + rejected_count

    return {
        'rates': rates,
        'qc_code': qc_code,
        'valid_mask': valid_mask,
        'missing_mask': missing_mask,
        'rejected_mask': total_rejected_mask,
        'branch_counts': branch_counts,
        'qc_stats': {
            'total_gates': total_gates,
            'valid_gates': valid_count,
            'raining_gates': raining_count,
            'zero_rain_gates': zero_count,
            'rejected_gates': rejected_count,
            'missing_gates': missing_count,
            'valid_pct_of_observed': round(100.0 * valid_count / nonmissing, 2) if nonmissing else None,
            'valid_pct_of_total': round(100.0 * valid_count / total_gates, 2) if total_gates else None,
            'rejection_breakdown': {
                'outside_range': int(np.sum(fail_range)),
                'low_rhohv': int(np.sum(fail_rhohv)),
                'low_sqi': int(np.sum(fail_sqi)),
                'below_min_dbz': int(np.sum(fail_dbz)),
                'kdp_out_of_bounds': int(np.sum(fail_kdp_bounds)),
                'phase_jump': int(np.sum(fail_phase)),
                'algorithm_policy_rejected': int(np.sum(algo_rejected & ~fail_qc)),
            },
        },
    }


def _algorithm_doc(cfg: dict[str, Any], freq_ghz: float) -> dict[str, Any]:
    algo = cfg['algorithm']
    att = cfg['attenuation']
    if algo == 'zr':
        zr = cfg['zr']
        return {
            'algorithm': 'zr',
            'label': f"Reflectivity Z–R ({ZR_PRESETS.get(zr.get('preset', 'custom'), {}).get('label', 'Custom')})",
            'equation': 'Z = 10^(dBZ / 10);  R = (Z / a)^(1 / b)',
            'units': 'mm/h',
            'coefficients': {'a': zr['a'], 'b': zr['b'], 'rain_dbz_min': zr['rain_dbz_min']},
            'validity_conditions': (
                f"Valid QC gates with DBZ >= {zr['rain_dbz_min']} dBZ; gates passing QC below threshold "
                'are assigned 0.0 mm/h (valid zero rain). Missing/masked gates stay null.'
            ),
            'limitations': (
                'No universal Z–R relationship exists; X-band reflectivity suffers heavy path attenuation '
                f'at {freq_ghz:.2f} GHz, hail contamination (>50 dBZ), and drop-size distribution bias. '
                'No Mahabaleshwar gauge validation is present.'
            ),
            'calibration_status': 'uncalibrated_literature_baseline',
            'gauge_validated': False,
            'attenuation_corrected_inputs': bool(att['enabled']),
        }
    if algo == 'kdp':
        kdp = cfg['kdp']
        return {
            'algorithm': 'kdp',
            'label': f"Specific Differential Phase R(KDP) ({KDP_PRESETS.get(kdp.get('preset', 'custom'), {}).get('label', 'Custom')})",
            'equation': 'R = a × |KDP|^b  (with configurable negative & minimum-threshold policy)',
            'units': 'mm/h',
            'coefficients': {
                'a': kdp['a'],
                'b': kdp['b'],
                'kdp_rain_min': kdp['kdp_rain_min'],
                'neg_kdp_policy': kdp['neg_kdp_policy'],
                'below_kdp_min_policy': kdp['below_kdp_min_policy'],
                'use_kdp_consistency': kdp['use_kdp_consistency'],
                'kdp_consistency_kdp_min': kdp['kdp_consistency_kdp_min'],
                'kdp_min_dbz_for_high_kdp': kdp['kdp_min_dbz_for_high_kdp'],
            },
            'validity_conditions': (
                f"Requires KDP >= {kdp['kdp_rain_min']} °/km (policy={kdp['below_kdp_min_policy']}) and QC pass; "
                f"negative KDP policy = '{kdp['neg_kdp_policy']}'. Optional empirical clutter-spike screening "
                f"(KDP >= {kdp['kdp_consistency_kdp_min']} °/km & DBZ_eff < {kdp['kdp_min_dbz_for_high_kdp']} dBZ: "
                f"{'ON' if kdp['use_kdp_consistency'] else 'OFF'}) is heuristic, not a universal physical law."
            ),
            'limitations': (
                'KDP is noisy in light rain (<0.2–0.3 °/km) and vulnerable to non-meteorological backscatter phase Δδ '
                'or clutter. Literature X-band constants require local DSD/gauge validation.'
            ),
            'calibration_status': 'requires_dsd_gauge_calibration',
            'gauge_validated': False,
            'attenuation_corrected_inputs': False,  # KDP is propagation-phase based, unaffected by magnitude attenuation
        }
    hyb = cfg['hybrid']
    return {
        'algorithm': 'hybrid',
        'label': 'Hybrid Polarimetric Composite R(KDP, ZDR) / R(Z, ZDR) [Requires Calibration]',
        'equation': (
            'If KDP >= kdp_switch & ZDR >= zdr_min: R = c1·KDP^c2·10^(0.1·c3·ZDR); '
            'elif ZDR >= zdr_min: R = d1·Z^d2·10^(0.1·d3·ZDR); else Z–R fallback'
        ),
        'units': 'mm/h',
        'coefficients': {
            'kdp_switch': hyb['kdp_switch'],
            'zdr_min_db': hyb['zdr_min_db'],
            'c1': hyb['c1'], 'c2': hyb['c2'], 'c3': hyb['c3'],
            'd1': hyb['d1'], 'd2': hyb['d2'], 'd3': hyb['d3'],
            'fallback_to_zr': hyb['fallback_to_zr'],
        },
        'validity_conditions': (
            'Configurable multi-parameter X-band composite framework requiring valid DBZ, ZDR, KDP, RHOHV, and SQI.'
        ),
        'limitations': (
            'REQUIRES SITE CALIBRATION: ZDR calibration offset, X-band attenuation bias, and local Western Ghats '
            'DSD coefficients have not been validated against disdrometer or gauge data.'
        ),
        'calibration_status': 'requires_calibration',
        'calibration_warning': (
            'Hybrid polarimetric estimator uses configurable literature starter parameters and requires '
            'ZDR bias calibration and Mahabaleshwar rain-gauge/disdrometer fitting.'
        ),
        'gauge_validated': False,
        'attenuation_corrected_inputs': bool(att['enabled']),
    }


def _compute_stats_and_classes(
    rates: np.ndarray,
    valid_mask: np.ndarray,
    classes: list[dict[str, Any]],
    azimuths: np.ndarray,
    ranges_km: np.ndarray,
    elevation_deg: float = 0.0,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    valid_vals = rates[valid_mask].astype(np.float64)
    n_valid = int(valid_vals.size)
    dr = float(np.median(np.diff(ranges_km))) if len(ranges_km) > 1 else 0.15
    daz = float(np.median(np.diff(np.sort(azimuths)))) if len(azimuths) > 1 else 1.0
    dtheta = math.radians(max(0.1, daz))
    cos_el_sq = math.cos(math.radians(elevation_deg)) ** 2
    cell_area = ranges_km.astype(np.float64) * dr * dtheta * cos_el_sq

    if n_valid == 0:
        stats = {
            'mean_mm_hr': None,
            'median_mm_hr': None,
            'max_mm_hr': None,
            'min_mm_hr': None,
            'p50_mm_hr': None,
            'p75_mm_hr': None,
            'p90_mm_hr': None,
            'p95_mm_hr': None,
            'p99_mm_hr': None,
            'zero_rain_pct': None,
            'raining_mean_mm_hr': None,
        }
    else:
        pcts = np.percentile(valid_vals, [50, 75, 90, 95, 99])
        pos = valid_vals[valid_vals > 0.0]
        stats = {
            'mean_mm_hr': round(float(np.mean(valid_vals)), 3),
            'median_mm_hr': round(float(np.median(valid_vals)), 3),
            'max_mm_hr': round(float(np.max(valid_vals)), 3),
            'min_mm_hr': round(float(np.min(valid_vals)), 3),
            'p50_mm_hr': round(float(pcts[0]), 3),
            'p75_mm_hr': round(float(pcts[1]), 3),
            'p90_mm_hr': round(float(pcts[2]), 3),
            'p95_mm_hr': round(float(pcts[3]), 3),
            'p99_mm_hr': round(float(pcts[4]), 3),
            'zero_rain_pct': round(100.0 * float(np.sum(valid_vals == 0.0)) / n_valid, 2),
            'raining_mean_mm_hr': round(float(np.mean(pos)), 3) if pos.size else None,
        }

    cat_rows = []
    for cls in classes:
        lo = cls['min_mm_hr']
        hi = cls['max_mm_hr']
        if hi is None:
            in_cls = valid_mask & (rates >= lo)
        else:
            in_cls = valid_mask & (rates >= lo) & (rates < hi)
        cnt = int(np.sum(in_cls))
        area = float(np.sum(np.where(in_cls, cell_area[None, :], 0.0))) if cnt else 0.0
        cat_rows.append({
            'id': cls['id'],
            'label': cls['label'],
            'min_mm_hr': lo,
            'max_mm_hr': hi,
            'color': cls['color'],
            'gate_count': cnt,
            'pct_valid': round(100.0 * cnt / n_valid, 2) if n_valid else None,
            'area_km2': round(area, 2) if n_valid else None,
        })
    return stats, cat_rows


def _subsampled_ppi_payload(
    sweep_data: dict[str, Any],
    eval_res: dict[str, Any],
    phase_bundle: dict[str, Any],
    cfg: dict[str, Any],
    tz: str,
    max_rays: int = 360,
    max_gates: int = 220,
) -> dict[str, Any]:
    az = sweep_data['azimuths']
    ranges = sweep_data['ranges_km']
    r_step = max(1, math.ceil(len(az) / max_rays))
    g_step = max(1, math.ceil(len(ranges) / max_gates))

    rates_sub = eval_res['rates'][::r_step, ::g_step]
    qc_sub = eval_res['qc_code'][::r_step, ::g_step]
    moments = sweep_data['moments']

    def sub_grid(arr: np.ndarray | None, dec: int = 2):
        if arr is None:
            return None
        return _to_json_grid(arr[::r_step, ::g_step], decimals=dec)

    att_enabled = cfg['attenuation']['enabled']
    return {
        'id': f"rain-{cfg['algorithm']}-{sweep_data['volume_name']}-s{sweep_data['sweep']}",
        'name': sweep_data['volume_name'],
        'timestamp': format_timestamp(sweep_data['timestamp'], tz),
        'timestamp_utc': sweep_data['timestamp'],
        'timezone': normalize_tz(tz),
        'site_name': sweep_data['site_name'],
        'latitude': sweep_data['latitude'],
        'longitude': sweep_data['longitude'],
        'altitude_m': sweep_data['altitude_m'],
        'frequency_ghz': sweep_data['frequency_ghz'],
        'elevation': sweep_data['elevation_deg'],
        'sweep': sweep_data['sweep'],
        'synthetic': False,
        'field': 'rainfall_rate',
        'units': 'mm/h',
        'azimuths': [round(float(x), 2) for x in az[::r_step]],
        'ranges': [round(float(x), 3) for x in ranges[::g_step]],
        'values': _to_json_grid(rates_sub, decimals=3),
        'qc_status': qc_sub.tolist(),
        'gate_layers': {
            'dbz': sub_grid(moments.get('dbz'), 1),
            'dbz_corr': sub_grid(phase_bundle['dbz_corr'], 1) if att_enabled else None,
            'zdr': sub_grid(moments.get('zdr'), 2),
            'kdp': sub_grid(moments.get('kdp'), 2),
            'phidp': sub_grid(moments.get('phidp'), 1),
            'rhohv': sub_grid(moments.get('rhohv'), 3),
            'sqi': sub_grid(moments.get('sqi'), 3),
        },
        'processing': {
            'version': VERSION,
            'native_shape': list(eval_res['rates'].shape),
            'display_shape': list(rates_sub.shape),
            'ray_stride': r_step,
            'gate_stride': g_step,
            'stats_computed_on': 'full_native_sweep',
        },
    }


def estimate_single(
    archive,
    records: dict,
    date: str | None = None,
    volume_index: int | None = None,
    sweep: int = 0,
    file_id: str | None = None,
    config: dict[str, Any] | None = None,
    tz: str = 'UTC',
) -> dict[str, Any]:
    """Run full-resolution single-volume rainfall estimation with QC, PIA, classification, and stats."""
    tz_name = normalize_tz(tz)
    cfg = validate_config(config)
    sweep_data = get_sweep_moments(archive, records, date=date, volume_index=volume_index, sweep=sweep, file_id=file_id)
    phase_bundle = _phase_qc_and_attenuation(sweep_data['moments'], cfg)
    eval_res = _evaluate_gates(sweep_data['moments'], sweep_data['ranges_km'], cfg, phase_bundle, apply_qc=True)
    stats, categories = _compute_stats_and_classes(
        eval_res['rates'], eval_res['valid_mask'], cfg['intensity_classes'], sweep_data['azimuths'], sweep_data['ranges_km'], sweep_data['elevation_deg']
    )
    ppi = _subsampled_ppi_payload(sweep_data, eval_res, phase_bundle, cfg, tz_name)
    doc = _algorithm_doc(cfg, sweep_data['frequency_ghz'])

    return {
        **ppi,
        'algorithm': doc,
        'config': cfg,
        'statistics': stats,
        'qc': eval_res['qc_stats'],
        'branch_counts': eval_res['branch_counts'],
        'intensity_distribution': categories,
        'attenuation': phase_bundle['diagnostics'],
        'source_vars': sweep_data['source_vars'],
    }


def export_gate_csv_rows(
    archive,
    records: dict,
    date: str | None = None,
    volume_index: int | None = None,
    sweep: int = 0,
    file_id: str | None = None,
    config: dict[str, Any] | None = None,
    tz: str = 'UTC',
    include_missing: bool = False,
    max_rows: int = 120000,
) -> dict[str, Any]:
    """Produce gate-level observations + estimated rain rate for reproducible CSV export."""
    tz_name = normalize_tz(tz)
    cfg = validate_config(config)
    sweep_data = get_sweep_moments(archive, records, date=date, volume_index=volume_index, sweep=sweep, file_id=file_id)
    phase_bundle = _phase_qc_and_attenuation(sweep_data['moments'], cfg)
    eval_res = _evaluate_gates(sweep_data['moments'], sweep_data['ranges_km'], cfg, phase_bundle, apply_qc=True)

    az = sweep_data['azimuths']
    ranges = sweep_data['ranges_km']
    el_rad = math.radians(sweep_data['elevation_deg'])
    heights = np.sqrt(ranges ** 2 + KE_KM ** 2 + 2.0 * ranges * KE_KM * math.sin(el_rad)) - KE_KM
    qc_code = eval_res['qc_code']

    mask = np.ones_like(qc_code, dtype=bool) if include_missing else (qc_code != 0)
    ai_idx, ri_idx = np.nonzero(mask)
    total_matching = int(ai_idx.size)
    stride = max(1, math.ceil(total_matching / max_rows))
    ai_idx = ai_idx[::stride]
    ri_idx = ri_idx[::stride]

    m = sweep_data['moments']
    rates = eval_res['rates']
    dbz_c = phase_bundle['dbz_corr'] if cfg['attenuation']['enabled'] else None
    classes = cfg['intensity_classes']

    def cat_label(val: float | None) -> str:
        if val is None or not math.isfinite(val):
            return 'N/A'
        for cls in classes:
            hi = cls['max_mm_hr']
            if val >= cls['min_mm_hr'] and (hi is None or val < hi):
                return cls['label']
        return classes[-1]['label']

    qc_names = {0: 'missing', 1: 'valid', 2: 'rejected'}
    rows = []
    for ai, ri in zip(ai_idx.tolist(), ri_idx.tolist()):
        r_val = float(rates[ai, ri]) if math.isfinite(float(rates[ai, ri])) else None
        q = int(qc_code[ai, ri])
        rows.append({
            'azimuth_deg': round(float(az[ai]), 2),
            'range_km': round(float(ranges[ri]), 3),
            'beam_height_km': round(float(heights[ri]), 3),
            'dbz': round(float(m['dbz'][ai, ri]), 2) if 'dbz' in m and math.isfinite(float(m['dbz'][ai, ri])) else None,
            'dbz_corr': round(float(dbz_c[ai, ri]), 2) if dbz_c is not None and math.isfinite(float(dbz_c[ai, ri])) else None,
            'zdr_db': round(float(m['zdr'][ai, ri]), 3) if 'zdr' in m and math.isfinite(float(m['zdr'][ai, ri])) else None,
            'kdp_deg_km': round(float(m['kdp'][ai, ri]), 3) if 'kdp' in m and math.isfinite(float(m['kdp'][ai, ri])) else None,
            'phidp_deg': round(float(m['phidp'][ai, ri]), 2) if 'phidp' in m and math.isfinite(float(m['phidp'][ai, ri])) else None,
            'rhohv': round(float(m['rhohv'][ai, ri]), 3) if 'rhohv' in m and math.isfinite(float(m['rhohv'][ai, ri])) else None,
            'sqi': round(float(m['sqi'][ai, ri]), 3) if 'sqi' in m and math.isfinite(float(m['sqi'][ai, ri])) else None,
            'rain_rate_mm_hr': round(r_val, 3) if r_val is not None else None,
            'qc_status': qc_names[q],
            'intensity_category': cat_label(r_val) if q == 1 else qc_names[q],
        })

    return {
        'metadata': {
            'site_name': sweep_data['site_name'],
            'volume_name': sweep_data['volume_name'],
            'timestamp': format_timestamp(sweep_data['timestamp'], tz_name),
            'timezone': tz_name,
            'elevation_deg': sweep_data['elevation_deg'],
            'sweep': sweep_data['sweep'],
            'algorithm': _algorithm_doc(cfg, sweep_data['frequency_ghz']),
            'attenuation': phase_bundle['diagnostics'],
            'qc': eval_res['qc_stats'],
            'row_stride': stride,
            'exported_rows': len(rows),
            'total_matching_gates': total_matching,
            'processing_version': VERSION,
        },
        'rows': rows,
    }


def compare_algorithms(
    archive,
    records: dict,
    date: str | None = None,
    volume_index: int | None = None,
    sweep: int = 0,
    file_id: str | None = None,
    config_a: dict[str, Any] | None = None,
    config_b: dict[str, Any] | None = None,
    tz: str = 'UTC',
) -> dict[str, Any]:
    """Compare two rainfall configurations side-by-side + Difference = A - B on identical gates."""
    tz_name = normalize_tz(tz)
    cfg_a = validate_config(config_a)
    cfg_b = validate_config(config_b or {'algorithm': 'kdp'})
    sweep_data = get_sweep_moments(archive, records, date=date, volume_index=volume_index, sweep=sweep, file_id=file_id)

    ph_a = _phase_qc_and_attenuation(sweep_data['moments'], cfg_a)
    ph_b = _phase_qc_and_attenuation(sweep_data['moments'], cfg_b)
    ev_a = _evaluate_gates(sweep_data['moments'], sweep_data['ranges_km'], cfg_a, ph_a, apply_qc=True)
    ev_b = _evaluate_gates(sweep_data['moments'], sweep_data['ranges_km'], cfg_b, ph_b, apply_qc=True)

    # Consistent co-registered valid mask for difference = A - B
    both_valid = ev_a['valid_mask'] & ev_b['valid_mask']
    diff = np.where(both_valid, ev_a['rates'] - ev_b['rates'], np.nan).astype(np.float32)

    az = sweep_data['azimuths']
    ranges = sweep_data['ranges_km']
    r_step = max(1, math.ceil(len(az) / 360))
    g_step = max(1, math.ceil(len(ranges) / 220))

    stats_a, _ = _compute_stats_and_classes(ev_a['rates'], ev_a['valid_mask'], cfg_a['intensity_classes'], az, ranges, sweep_data['elevation_deg'])
    stats_b, _ = _compute_stats_and_classes(ev_b['rates'], ev_b['valid_mask'], cfg_b['intensity_classes'], az, ranges, sweep_data['elevation_deg'])

    diff_fin = diff[both_valid].astype(np.float64)
    if diff_fin.size:
        abs_diff = np.abs(diff_fin)
        diff_stats = {
            'common_valid_gates': int(diff_fin.size),
            'mean_diff_mm_hr': round(float(np.mean(diff_fin)), 3),
            'median_diff_mm_hr': round(float(np.median(diff_fin)), 3),
            'rmse_mm_hr': round(float(np.sqrt(np.mean(diff_fin ** 2))), 3),
            'mae_mm_hr': round(float(np.mean(abs_diff)), 3),
            'min_diff_mm_hr': round(float(np.min(diff_fin)), 3),
            'max_diff_mm_hr': round(float(np.max(diff_fin)), 3),
        }
    else:
        diff_stats = {
            'common_valid_gates': 0,
            'mean_diff_mm_hr': None,
            'median_diff_mm_hr': None,
            'rmse_mm_hr': None,
            'mae_mm_hr': None,
            'min_diff_mm_hr': None,
            'max_diff_mm_hr': None,
        }

    doc_a = _algorithm_doc(cfg_a, sweep_data['frequency_ghz'])
    doc_b = _algorithm_doc(cfg_b, sweep_data['frequency_ghz'])
    base_meta = {
        'name': sweep_data['volume_name'],
        'timestamp': format_timestamp(sweep_data['timestamp'], tz_name),
        'timezone': tz_name,
        'latitude': sweep_data['latitude'],
        'longitude': sweep_data['longitude'],
        'elevation': sweep_data['elevation_deg'],
        'sweep': sweep_data['sweep'],
        'synthetic': False,
        'azimuths': [round(float(x), 2) for x in az[::r_step]],
        'ranges': [round(float(x), 3) for x in ranges[::g_step]],
    }

    return {
        **base_meta,
        'identical_geometry': True,
        'difference_definition': 'Rainfall Estimate A - Rainfall Estimate B (evaluated only where both A and B are valid)',
        'units': 'mm/h',
        'estimate_a': {
            'algorithm': doc_a,
            'statistics': stats_a,
            'qc': ev_a['qc_stats'],
            'attenuation': ph_a['diagnostics'],
            'values': _to_json_grid(ev_a['rates'][::r_step, ::g_step], decimals=3),
        },
        'estimate_b': {
            'algorithm': doc_b,
            'statistics': stats_b,
            'qc': ev_b['qc_stats'],
            'attenuation': ph_b['diagnostics'],
            'values': _to_json_grid(ev_b['rates'][::r_step, ::g_step], decimals=3),
        },
        'difference': {
            'values': _to_json_grid(diff[::r_step, ::g_step], decimals=3),
            'statistics': diff_stats,
        },
    }


def phase_ray_profile(
    archive,
    records: dict,
    date: str | None = None,
    volume_index: int | None = None,
    sweep: int = 0,
    file_id: str | None = None,
    azimuth_deg: float | None = None,
    config: dict[str, Any] | None = None,
    tz: str = 'UTC',
) -> dict[str, Any]:
    """Inspect PHIDP, smoothed PHIDP_qc, KDP, DBZ vs DBZ_corr, RHOHV, SQI along a single radial."""
    tz_name = normalize_tz(tz)
    cfg = validate_config(config)
    sweep_data = get_sweep_moments(archive, records, date=date, volume_index=volume_index, sweep=sweep, file_id=file_id)
    phase_bundle = _phase_qc_and_attenuation(sweep_data['moments'], cfg)

    az = sweep_data['azimuths']
    ranges = sweep_data['ranges_km']
    m = sweep_data['moments']

    if azimuth_deg is not None:
        diff_az = np.abs((az - float(azimuth_deg) + 180.0) % 360.0 - 180.0)
        ri = int(np.argmin(diff_az))
        selection_reason = 'user_selected_azimuth'
    elif 'kdp' in m and np.isfinite(m['kdp']).any():
        kdp_pos = np.where(np.isfinite(m['kdp']), m['kdp'], -np.inf)
        ri = int(np.unravel_index(int(np.argmax(kdp_pos)), kdp_pos.shape)[0])
        selection_reason = 'peak_kdp_ray'
    elif 'dbz' in m and np.isfinite(m['dbz']).any():
        dbz_pos = np.where(np.isfinite(m['dbz']), m['dbz'], -np.inf)
        ri = int(np.unravel_index(int(np.argmax(dbz_pos)), dbz_pos.shape)[0])
        selection_reason = 'peak_dbz_ray'
    else:
        ri = 0
        selection_reason = 'first_ray'

    # Keep gates that have any echo or subsample safely every 1–2 gates if needed
    step = 1 if len(ranges) <= 600 else 2
    idx = np.arange(0, len(ranges), step)
    dbz_raw = m.get('dbz')
    dbz_c = phase_bundle['dbz_corr']
    zdr_raw = m.get('zdr')
    kdp_raw = m.get('kdp')
    phi_raw = m.get('phidp')
    phi_s = phase_bundle['phidp_smooth']
    dphi = phase_bundle['delta_phidp']
    rho_raw = m.get('rhohv')
    sqi_raw = m.get('sqi')
    jumps = phase_bundle['phase_jump_mask']

    def pick(arr, dec=2):
        if arr is None:
            return None
        row = arr[ri, idx]
        return [round(float(v), dec) if math.isfinite(float(v)) else None for v in row]

    return {
        'timestamp': format_timestamp(sweep_data['timestamp'], tz_name),
        'timezone': tz_name,
        'elevation_deg': sweep_data['elevation_deg'],
        'sweep': sweep_data['sweep'],
        'azimuth_deg': round(float(az[ri]), 2),
        'selection_reason': selection_reason,
        'diagnostics': phase_bundle['diagnostics'],
        'ranges_km': [round(float(ranges[i]), 3) for i in idx],
        'dbz': pick(dbz_raw, 1),
        'dbz_corr': pick(dbz_c, 1),
        'zdr': pick(zdr_raw, 2),
        'kdp': pick(kdp_raw, 2),
        'phidp_raw': pick(phi_raw, 1),
        'phidp_smooth': pick(phi_s, 1),
        'delta_phidp': pick(dphi, 1),
        'rhohv': pick(rho_raw, 3),
        'sqi': pick(sqi_raw, 3),
        'phase_jump_flags': [bool(jumps[ri, i]) for i in idx],
    }


def _apply_region_mask(
    azimuths: np.ndarray,
    ranges_km: np.ndarray,
    elevation_deg: float,
    lat0: float,
    lon0: float,
    region: dict[str, Any],
) -> tuple[np.ndarray, dict[str, Any]]:
    """Build a 2D boolean mask for circular range sector or geographic bounding box, with beam heights."""
    kind = str(region.get('kind', 'sector')).lower()
    el_rad = math.radians(elevation_deg)
    heights = np.sqrt(ranges_km ** 2 + KE_KM ** 2 + 2.0 * ranges_km * KE_KM * math.sin(el_rad)) - KE_KM
    heights_2d = np.broadcast_to(heights[None, :], (len(azimuths), len(ranges_km)))

    if kind == 'sector':
        az_min = float(region.get('az_min', 0.0)) % 360.0
        az_max = float(region.get('az_max', 360.0)) % 360.0
        r_min = float(region.get('range_min_km', 0.0))
        r_max = float(region.get('range_max_km', float(ranges_km[-1])))
        if r_min < 0 or r_min >= r_max:
            raise ValueError('Region range_min_km must be >= 0 and less than range_max_km.')
        span = float(region.get('az_max', 360.0)) - float(region.get('az_min', 0.0))
        if abs(span) >= 360.0:
            az_ok = np.ones(len(azimuths), dtype=bool)
        elif az_min <= az_max:
            az_ok = (azimuths >= az_min) & (azimuths <= az_max)
        else:  # wrap across 0° North
            az_ok = (azimuths >= az_min) | (azimuths <= az_max)
        r_ok = (ranges_km >= r_min) & (ranges_km <= r_max)
        mask = az_ok[:, None] & r_ok[None, :]
        summary = {'kind': 'sector', 'az_min': az_min, 'az_max': float(region.get('az_max', 360.0)), 'range_min_km': r_min, 'range_max_km': r_max}
    elif kind == 'bbox':
        lat_min = float(region['lat_min'])
        lat_max = float(region['lat_max'])
        lon_min = float(region['lon_min'])
        lon_max = float(region['lon_max'])
        if lat_min >= lat_max or lon_min >= lon_max:
            raise ValueError('Bounding box lat_min < lat_max and lon_min < lon_max required.')
        az_rad = np.radians(azimuths)[:, None]
        ground_r = (ranges_km * math.cos(el_rad))[None, :]
        east_km = ground_r * np.sin(az_rad)
        north_km = ground_r * np.cos(az_rad)
        gate_lat = lat0 + north_km / 110.574
        cos_lat = max(0.1, math.cos(math.radians(lat0)))
        gate_lon = lon0 + east_km / (111.320 * cos_lat)
        mask = (gate_lat >= lat_min) & (gate_lat <= lat_max) & (gate_lon >= lon_min) & (gate_lon <= lon_max)
        summary = {'kind': 'bbox', 'lat_min': lat_min, 'lat_max': lat_max, 'lon_min': lon_min, 'lon_max': lon_max}
    else:
        raise ValueError("Region kind must be 'sector' or 'bbox'.")

    h_sel = heights_2d[mask]
    summary.update({
        'gate_count': int(np.sum(mask)),
        'beam_height_min_km': round(float(np.min(h_sel)), 2) if h_sel.size else None,
        'beam_height_median_km': round(float(np.median(h_sel)), 2) if h_sel.size else None,
        'beam_height_max_km': round(float(np.max(h_sel)), 2) if h_sel.size else None,
        'sampling_note': 'Radar samples aloft along tilted beam (4/3 Earth model); not a direct ground rain-gauge observation.',
    })
    return mask, summary


def distribution_analysis(
    archive,
    records: dict,
    date: str | None = None,
    volume_index: int | None = None,
    sweep: int = 0,
    file_id: str | None = None,
    config: dict[str, Any] | None = None,
    subset_mode: str = 'qc',     # 'qc' | 'all_valid' | 'range' | 'region'
    range_min_km: float | None = None,
    range_max_km: float | None = None,
    region: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Compute rainfall histogram, percentiles, zero vs missing counts, and category breakdown."""
    cfg = validate_config(config)
    sweep_data = get_sweep_moments(archive, records, date=date, volume_index=volume_index, sweep=sweep, file_id=file_id)
    phase_bundle = _phase_qc_and_attenuation(sweep_data['moments'], cfg)
    apply_qc = subset_mode != 'all_valid'
    eval_res = _evaluate_gates(sweep_data['moments'], sweep_data['ranges_km'], cfg, phase_bundle, apply_qc=apply_qc)

    sel_mask = np.ones_like(eval_res['valid_mask'], dtype=bool)
    subset_info: dict[str, Any] = {'mode': subset_mode}
    if subset_mode == 'range':
        r_lo = float(range_min_km if range_min_km is not None else cfg['qc']['range_min_km'])
        r_hi = float(range_max_km if range_max_km is not None else cfg['qc']['range_max_km'])
        sel_mask = np.broadcast_to(((sweep_data['ranges_km'] >= r_lo) & (sweep_data['ranges_km'] <= r_hi))[None, :], sel_mask.shape)
        subset_info.update({'range_min_km': r_lo, 'range_max_km': r_hi})
    elif subset_mode == 'region' and region:
        sel_mask, reg_summary = _apply_region_mask(
            sweep_data['azimuths'], sweep_data['ranges_km'], sweep_data['elevation_deg'],
            sweep_data['latitude'], sweep_data['longitude'], region
        )
        subset_info['region'] = reg_summary

    eff_valid = eval_res['valid_mask'] & sel_mask
    eff_missing = eval_res['missing_mask'] & sel_mask
    eff_rejected = eval_res['rejected_mask'] & sel_mask

    stats, categories = _compute_stats_and_classes(
        eval_res['rates'], eff_valid, cfg['intensity_classes'], sweep_data['azimuths'], sweep_data['ranges_km'], sweep_data['elevation_deg']
    )

    valid_vals = eval_res['rates'][eff_valid].astype(np.float64)
    edges = [0.0, 0.1, 1.0, 2.5, 5.0, 10.0, 20.0, 35.0, 50.0, 75.0, 120.0]
    bins = []
    n_tot_valid = int(valid_vals.size)
    zero_count = int(np.sum(valid_vals == 0.0)) if n_tot_valid else 0
    for i in range(len(edges)):
        lo = edges[i]
        hi = edges[i + 1] if i + 1 < len(edges) else None
        cnt = int(np.sum(valid_vals >= lo)) if hi is None else int(np.sum((valid_vals >= lo) & (valid_vals < hi)))
        label = f'>={lo:g}' if hi is None else f'{lo:g}–{hi:g}'
        bins.append({
            'label': label,
            'min_mm_hr': lo,
            'max_mm_hr': hi,
            'count': cnt,
            'pct_valid': round(100.0 * cnt / n_tot_valid, 2) if n_tot_valid else 0.0,
        })

    return {
        'subset': subset_info,
        'algorithm': _algorithm_doc(cfg, sweep_data['frequency_ghz']),
        'statistics': stats,
        'counts': {
            'subset_total_gates': int(np.sum(sel_mask)),
            'valid_gates': n_tot_valid,
            'zero_rain_valid_gates': zero_count,
            'raining_valid_gates': n_tot_valid - zero_count,
            'rejected_gates': int(np.sum(eff_rejected)),
            'missing_gates': int(np.sum(eff_missing)),
        },
        'histogram': bins,
        'intensity_distribution': categories,
    }


# ---------------------------------------------------------------------------
# Multi-volume co-registered temporal & spatial accumulation engine (1° x 600 m)
# ---------------------------------------------------------------------------

def _regrid_sweep_all_moments(
    raw_or_path,
    sweep: int,
    vol_name: str,
    vol_num: int | None,
    site_name: str,
) -> dict[str, Any]:
    """Decode one sweep and regrid all available moments onto the common 360° x 600 m grid.

    Linear reflectivity averaging is used for DBZ; arithmetic means of finite gates
    for polarimetric moments. Unsampled azimuths stay ``sampled=False`` and ``NaN``.
    """
    sw = _read_sweep_moments_uncached(raw_or_path, sweep, vol_name, vol_num, site_name)
    az = sw['azimuths'].astype(float) % 360.0
    centres = np.arange(AZ_BINS) + 0.5
    diff = np.abs((az[None, :] - centres[:, None] + 180.0) % 360.0 - 180.0)
    nearest = np.argmin(diff, axis=1)
    sampled = diff[np.arange(AZ_BINS), nearest] <= MAX_AZ_OFFSET_DEG

    n_native = len(sw['ranges_km'])
    n_bins = n_native // GATE_FACTOR
    ranges_binned = (np.arange(n_bins) * GATE_FACTOR + (GATE_FACTOR - 1) / 2.0) * sw['gate_spacing_km']

    binned_moments: dict[str, np.ndarray] = {}
    for key, arr in sw['moments'].items():
        sub = arr[:, : n_bins * GATE_FACTOR].reshape(arr.shape[0], n_bins, GATE_FACTOR).astype(np.float64)
        fin = np.isfinite(sub)
        if key in ('dbz', 'dbz_tot'):
            with np.errstate(invalid='ignore', over='ignore'):
                lin = np.where(fin, 10.0 ** (np.clip(sub, -80.0, 80.0) / 10.0), np.nan)
                cnt = np.sum(fin, axis=2)
                mean_lin = np.nansum(lin, axis=2) / np.maximum(cnt, 1)
                binned_ray = np.where(cnt >= 2, 10.0 * np.log10(np.maximum(mean_lin, 1e-10)), np.nan)
        else:
            cnt = np.sum(fin, axis=2)
            mean_v = np.nansum(sub, axis=2) / np.maximum(cnt, 1)
            binned_ray = np.where(cnt >= 2, mean_v, np.nan)
        grid = np.full((AZ_BINS, n_bins), np.nan, dtype=np.float32)
        grid[sampled] = binned_ray[nearest[sampled]].astype(np.float32)
        binned_moments[key] = grid

    return {
        'azimuths': centres.astype(np.float32),
        'ranges_km': ranges_binned.astype(np.float32),
        'sampled': sampled,
        'moments': binned_moments,
        'timestamp': sw['timestamp'],
        'ts_epoch': parse_utc(sw['timestamp']).timestamp(),
        'elevation_deg': sw['elevation_deg'],
        'latitude': sw['latitude'],
        'longitude': sw['longitude'],
        'frequency_ghz': sw['frequency_ghz'],
        'site_name': sw['site_name'],
        'volume_name': sw['volume_name'],
    }


def _load_volume_range_binned(
    archive,
    date: str,
    sweep: int,
    start_index: int | None = None,
    end_index: int | None = None,
    start_time: str | None = None,
    end_time: str | None = None,
) -> tuple[dict[str, Any], list[dict[str, Any]], list[int]]:
    """Lazily load only the volumes within the selected time window/indices."""
    catalog = archive.catalog(date, public=False)
    volumes = catalog['volumes']
    if not volumes:
        raise ValueError(f'No volumes found in archive for {date}.')
    n_vol = len(volumes)

    if start_time is not None or end_time is not None:
        t_lo = parse_utc(start_time) if start_time else parse_utc(volumes[0]['start'])
        t_hi = parse_utc(end_time) if end_time else parse_utc(volumes[-1]['start'])
        if t_lo > t_hi:
            raise ValueError('Start time must be earlier than end time.')
        indices = [i for i, v in enumerate(volumes) if t_lo <= parse_utc(v['start']) <= t_hi]
        if not indices:
            raise ValueError('No radar volumes fall inside the selected start and end time window.')
    else:
        s_idx = 0 if start_index is None else int(start_index)
        e_idx = n_vol - 1 if end_index is None else int(end_index)
        if not (0 <= s_idx <= e_idx < n_vol):
            raise ValueError(f'Volume range [{s_idx}, {e_idx}] is outside available volumes (0..{n_vol - 1}).')
        indices = list(range(s_idx, e_idx + 1))

    from .pipeline import VolumeRef
    import zipfile

    out: list[dict[str, Any]] = []
    zips: dict[str, zipfile.ZipFile] = {}
    try:
        for idx in indices:
            v = volumes[idx]
            key = ('binned', date, idx, int(sweep), v['name'])
            hit = _BINNED_CACHE.get_cached(key)
            if hit is not None:
                out.append(hit)
                continue
            src = v['source']
            if src['member'] is None:
                raw = VolumeRef(src['path'], None, parse_utc(v['start'])).read_bytes()
            else:
                zf = zips.get(src['path'])
                if zf is None:
                    zf = zips[src['path']] = zipfile.ZipFile(src['path'])
                raw = zf.read(src['member'])
            item = _regrid_sweep_all_moments(raw, sweep, v['name'], v.get('volume_number'), catalog['site']['name'])
            _BINNED_CACHE.put_cached(key, item)
            out.append(item)
    finally:
        for zf in zips.values():
            zf.close()

    # Align n_bins cleanly across selected volumes
    min_bins = min(item['moments']['dbz' if 'dbz' in item['moments'] else next(iter(item['moments']))].shape[1] for item in out)
    if any(item['ranges_km'].shape[0] != min_bins for item in out):
        trimmed = []
        for item in out:
            trimmed.append({
                **item,
                'ranges_km': item['ranges_km'][:min_bins],
                'moments': {k: arr[:, :min_bins] for k, arr in item['moments'].items()},
            })
        out = trimmed

    return catalog, out, indices


def timeseries_analysis(
    archive,
    date: str,
    sweep: int = 0,
    start_index: int | None = None,
    end_index: int | None = None,
    start_time: str | None = None,
    end_time: str | None = None,
    config: dict[str, Any] | None = None,
    region: dict[str, Any] | None = None,
    tz: str = 'UTC',
) -> dict[str, Any]:
    """Compute Rainfall Rate vs Time across Z-R, KDP, and Hybrid on identical time-aligned volumes."""
    tz_name = normalize_tz(tz)
    cfg = validate_config(config)
    catalog, items, indices = _load_volume_range_binned(archive, date, sweep, start_index, end_index, start_time, end_time)

    base = items[0]
    az = base['azimuths']
    ranges = base['ranges_km']
    reg_mask = None
    reg_summary = None
    if region:
        reg_mask, reg_summary = _apply_region_mask(az, ranges, base['elevation_deg'], base['latitude'], base['longitude'], region)

    cfg_zr = validate_config({**cfg, 'algorithm': 'zr'})
    cfg_kdp = validate_config({**cfg, 'algorithm': 'kdp'})
    cfg_hyb = validate_config({**cfg, 'algorithm': 'hybrid'})

    def summarize_eval(ev_res, sampled_mask):
        mask = ev_res['valid_mask'] & sampled_mask[:, None]
        if reg_mask is not None:
            mask &= reg_mask
        vals = ev_res['rates'][mask].astype(np.float64)
        nonmissing = int(np.sum((ev_res['valid_mask'] | ev_res['rejected_mask']) & sampled_mask[:, None] & (reg_mask if reg_mask is not None else True)))
        total_sel = int(np.sum(np.broadcast_to(sampled_mask[:, None], mask.shape) & (reg_mask if reg_mask is not None else True)))
        if not vals.size:
            return {'mean': None, 'median': None, 'max': None, 'valid_gates': 0, 'valid_pct': None}
        return {
            'mean': round(float(np.mean(vals)), 3),
            'median': round(float(np.median(vals)), 3),
            'max': round(float(np.max(vals)), 3),
            'valid_gates': int(vals.size),
            'valid_pct': round(100.0 * vals.size / max(1, nonmissing), 2) if nonmissing else round(100.0 * vals.size / max(1, total_sel), 2),
        }

    series = []
    classes = cfg['intensity_classes']
    for idx, item in zip(indices, items):
        ph = _phase_qc_and_attenuation(item['moments'], cfg)
        ev_zr = _evaluate_gates(item['moments'], ranges, cfg_zr, ph, apply_qc=True)
        ev_kdp = _evaluate_gates(item['moments'], ranges, cfg_kdp, ph, apply_qc=True) if 'kdp' in item['moments'] else None
        ev_hyb = _evaluate_gates(item['moments'], ranges, cfg_hyb, ph, apply_qc=True) if ('dbz' in item['moments'] and 'kdp' in item['moments']) else None

        active_ev = ev_zr if cfg['algorithm'] == 'zr' else (ev_kdp if cfg['algorithm'] == 'kdp' and ev_kdp is not None else (ev_hyb or ev_zr))
        active_mask = active_ev['valid_mask'] & item['sampled'][:, None]
        if reg_mask is not None:
            active_mask &= reg_mask
        _, cat_rows = _compute_stats_and_classes(active_ev['rates'], active_mask, classes, az, ranges, item['elevation_deg'])

        series.append({
            'volume_index': idx,
            'volume_name': item['volume_name'],
            'timestamp': format_timestamp(item['timestamp'], tz_name),
            'timestamp_utc': item['timestamp'],
            'azimuth_coverage_pct': round(100.0 * float(np.mean(item['sampled'])), 1),
            'zr': summarize_eval(ev_zr, item['sampled']),
            'kdp': summarize_eval(ev_kdp, item['sampled']) if ev_kdp is not None else None,
            'hybrid': summarize_eval(ev_hyb, item['sampled']) if ev_hyb is not None else None,
            'categories': {c['id']: c['pct_valid'] for c in cat_rows},
        })

    span_hours = (items[-1]['ts_epoch'] - items[0]['ts_epoch']) / 3600.0 if len(items) > 1 else 0.0
    return {
        'date': date,
        'timezone': tz_name,
        'sweep': int(sweep),
        'elevation_deg': base['elevation_deg'],
        'start': format_timestamp(items[0]['timestamp'], tz_name),
        'end': format_timestamp(items[-1]['timestamp'], tz_name),
        'volume_count': len(items),
        'span_hours': round(span_hours, 3),
        'region': reg_summary,
        'active_algorithm': _algorithm_doc(cfg, base['frequency_ghz']),
        'gauge_validated': False,
        'series': series,
    }


def accumulation_analysis(
    archive,
    date: str,
    sweep: int = 0,
    start_index: int | None = None,
    end_index: int | None = None,
    start_time: str | None = None,
    end_time: str | None = None,
    max_gap_minutes: float = 15.0,
    min_coverage_fraction: float = 0.5,
    config: dict[str, Any] | None = None,
    tz: str = 'UTC',
) -> dict[str, Any]:
    """Compute spatial rainfall accumulation (mm) via trapezoidal integration of valid R(t) rates."""
    if not (0 < max_gap_minutes <= 1440.0):
        raise ValueError('max_gap_minutes must be > 0 and <= 1440.')
    tz_name = normalize_tz(tz)
    cfg = validate_config(config)
    catalog, items, indices = _load_volume_range_binned(archive, date, sweep, start_index, end_index, start_time, end_time)

    if len(items) < 2:
        raise ValueError('Accumulation requires at least two radar volumes inside the selected interval.')

    base = items[0]
    az = base['azimuths']
    ranges = base['ranges_km']
    shape = (AZ_BINS, len(ranges))

    # Pre-evaluate valid rainfall grids per volume:
    # - Unsampled rays (~sampled) and QC-rejected gates stay NaN (never zero).
    # - Sampled clear-sky no-echo gates within active range contribute 0.0 mm/h
    #   at storm arrival/departure boundaries (consistent with backend/pipeline.py).
    in_range = (ranges >= cfg['qc']['range_min_km']) & (ranges <= cfg['qc']['range_max_km'])
    evals = []
    for item in items:
        ph = _phase_qc_and_attenuation(item['moments'], cfg)
        ev = _evaluate_gates(item['moments'], ranges, cfg, ph, apply_qc=True)
        clear_zero = item['sampled'][:, None] & in_range[None, :] & ev['missing_mask'] & ~ev['rejected_mask']
        r_grid = np.where(item['sampled'][:, None] & ev['valid_mask'], ev['rates'], np.where(clear_zero, 0.0, np.nan)).astype(np.float64)
        evals.append(r_grid)

    total_mm = np.zeros(shape, dtype=np.float64)
    covered_hours = np.zeros(shape, dtype=np.float64)
    excluded_gaps = []
    valid_intervals = 0
    covered_interval_hours = 0.0

    for i in range(len(items) - 1):
        dt_sec = items[i + 1]['ts_epoch'] - items[i]['ts_epoch']
        if dt_sec <= 0:
            raise ValueError('Archive timestamps must be strictly increasing.')
        dt_min = dt_sec / 60.0
        dt_hr = dt_sec / 3600.0
        if dt_min > max_gap_minutes:
            excluded_gaps.append({
                'start_index': indices[i],
                'end_index': indices[i + 1],
                'start': format_timestamp(items[i]['timestamp'], tz_name),
                'end': format_timestamp(items[i + 1]['timestamp'], tz_name),
                'minutes': round(dt_min, 1),
            })
            continue
        r0, r1 = evals[i], evals[i + 1]
        both_ok = np.isfinite(r0) & np.isfinite(r1)
        total_mm[both_ok] += 0.5 * (r0[both_ok] + r1[both_ok]) * dt_hr
        covered_hours[both_ok] += dt_hr
        valid_intervals += 1
        covered_interval_hours += dt_hr

    # Gates never validly covered at adjacent pairs remain None (missing), NOT 0!
    has_cov = covered_hours > 0.0
    accum_grid = np.where(has_cov, total_mm, np.nan)
    period_hours = (items[-1]['ts_epoch'] - items[0]['ts_epoch']) / 3600.0
    temporal_coverage = (covered_interval_hours / period_hours) if period_hours > 0 else 0.0
    sufficient_coverage = valid_intervals >= 1 and temporal_coverage >= min_coverage_fraction

    cov_vals = accum_grid[has_cov]
    pos_vals = cov_vals[cov_vals >= 0.1]
    dr = float(ranges[1] - ranges[0]) if len(ranges) > 1 else 0.6
    cos_el_sq = math.cos(math.radians(base['elevation_deg'])) ** 2
    cell_area = ranges.astype(np.float64) * dr * math.radians(1.0) * cos_el_sq
    covered_area_km2 = float(np.sum(np.where(has_cov, cell_area[None, :], 0.0)))
    raining_area_km2 = float(np.sum(np.where(has_cov & (accum_grid >= 0.1), cell_area[None, :], 0.0)))

    # Mean depth over covered area and over raining >= 0.1 mm area
    mean_mm = float(np.mean(pos_vals)) if pos_vals.size else (0.0 if cov_vals.size else None)
    median_mm = float(np.median(pos_vals)) if pos_vals.size else (0.0 if cov_vals.size else None)
    max_mm = float(np.max(cov_vals)) if cov_vals.size else None
    p90_mm = float(np.percentile(pos_vals, 90)) if pos_vals.size else (0.0 if cov_vals.size else None)
    p95_mm = float(np.percentile(pos_vals, 95)) if pos_vals.size else (0.0 if cov_vals.size else None)
    area_weighted_mean_mm = (
        float(np.sum(np.where(has_cov, accum_grid * cell_area[None, :], 0.0)) / max(1e-9, covered_area_km2))
        if cov_vals.size
        else None
    )

    # Display mask: keep raining >= 0.01 mm visible while preserving clear covered gates cleanly
    display_accum = np.where(has_cov & (accum_grid >= 0.01), accum_grid, np.nan)

    doc = _algorithm_doc(cfg, base['frequency_ghz'])
    return {
        'id': f"accum-{cfg['algorithm']}-{date}-s{sweep}-{indices[0]}-{indices[-1]}",
        'name': f'{date} accumulation ({len(items)} volumes)',
        'timestamp': f"{format_timestamp(items[0]['timestamp'], tz_name)} – {format_timestamp(items[-1]['timestamp'], tz_name)}",
        'start': format_timestamp(items[0]['timestamp'], tz_name),
        'end': format_timestamp(items[-1]['timestamp'], tz_name),
        'timezone': tz_name,
        'site_name': base['site_name'],
        'latitude': base['latitude'],
        'longitude': base['longitude'],
        'elevation': base['elevation_deg'],
        'sweep': int(sweep),
        'synthetic': False,
        'field': 'accumulation',
        'units': 'mm',
        'azimuths': [round(float(x), 2) for x in az],
        'ranges': [round(float(x), 3) for x in ranges],
        'values': _to_json_grid(display_accum, decimals=2),
        'algorithm': doc,
        'accumulation': {
            'method': 'Trapezoidal numerical integration of valid co-registered polar rain rates R(t)',
            'units': 'mm',
            'volume_count': len(items),
            'start_index': indices[0],
            'end_index': indices[-1],
            'valid_intervals': valid_intervals,
            'total_intervals': len(items) - 1,
            'period_hours': round(period_hours, 3),
            'covered_interval_hours': round(covered_interval_hours, 3),
            'temporal_coverage_fraction': round(temporal_coverage, 3),
            'sufficient_coverage': bool(sufficient_coverage),
            'coverage_warning': (
                None
                if sufficient_coverage
                else f'Temporal coverage is {temporal_coverage*100:.1f}% (< {min_coverage_fraction*100:.0f}% threshold) due to gaps/short window.'
            ),
            'max_gap_minutes': max_gap_minutes,
            'excluded_gaps': excluded_gaps,
            'covered_gates': int(cov_vals.size),
            'nonzero_gates': int(pos_vals.size),
            'covered_area_km2': round(covered_area_km2, 1),
            'accum_ge_0_1mm_area_km2': round(raining_area_km2, 1),
            'mean_mm': round(mean_mm, 2) if mean_mm is not None else None,
            'area_weighted_mean_mm': round(area_weighted_mean_mm, 2) if area_weighted_mean_mm is not None else None,
            'median_mm': round(median_mm, 2) if median_mm is not None else None,
            'max_mm': round(max_mm, 2) if max_mm is not None else None,
            'p90_mm': round(p90_mm, 2) if p90_mm is not None else None,
            'p95_mm': round(p95_mm, 2) if p95_mm is not None else None,
        },
        'gauge_validated': False,
    }


def regional_analysis(
    archive,
    date: str,
    sweep: int = 0,
    volume_index: int | None = None,
    start_index: int | None = None,
    end_index: int | None = None,
    start_time: str | None = None,
    end_time: str | None = None,
    max_gap_minutes: float = 15.0,
    region_a: dict[str, Any] | None = None,
    region_b: dict[str, Any] | None = None,
    config: dict[str, Any] | None = None,
    tz: str = 'UTC',
) -> dict[str, Any]:
    """Compute instantaneous, temporal, accumulated, and classification stats for 1 or 2 regions."""
    if not region_a:
        raise ValueError('Provide region_a specification (circular sector or geographic bounding box).')
    tz_name = normalize_tz(tz)
    cfg = validate_config(config)
    catalog, items, indices = _load_volume_range_binned(archive, date, sweep, start_index, end_index, start_time, end_time)
    base = items[0]
    az = base['azimuths']
    ranges = base['ranges_km']

    # Anchor volume index for snapshot stats
    if volume_index is not None and volume_index in indices:
        snap_pos = indices.index(volume_index)
    else:
        snap_pos = len(items) - 1

    def analyze_one(region_spec: dict[str, Any]) -> dict[str, Any]:
        reg_mask, reg_summary = _apply_region_mask(
            az, ranges, base['elevation_deg'], base['latitude'], base['longitude'], region_spec
        )
        # Snapshot evaluation on selected/end volume
        snap_item = items[snap_pos]
        snap_ph = _phase_qc_and_attenuation(snap_item['moments'], cfg)
        snap_ev = _evaluate_gates(snap_item['moments'], ranges, cfg, snap_ph, apply_qc=True)
        snap_valid = snap_ev['valid_mask'] & snap_item['sampled'][:, None] & reg_mask
        snap_stats, snap_cats = _compute_stats_and_classes(snap_ev['rates'], snap_valid, cfg['intensity_classes'], az, ranges, snap_item['elevation_deg'])

        reg_total = int(np.sum(reg_mask))
        reg_valid_pct = round(100.0 * int(np.sum(snap_valid)) / reg_total, 2) if reg_total else None

        # Time series + trapezoidal regional mean accumulation across volumes
        ts_points = []
        reg_rates_seq = []
        for idx, item in zip(indices, items):
            ph = _phase_qc_and_attenuation(item['moments'], cfg)
            ev = _evaluate_gates(item['moments'], ranges, cfg, ph, apply_qc=True)
            vm = ev['valid_mask'] & item['sampled'][:, None] & reg_mask
            r_grid = np.where(vm, ev['rates'], np.nan).astype(np.float64)
            reg_rates_seq.append(r_grid)
            vals = ev['rates'][vm].astype(np.float64)
            ts_points.append({
                'volume_index': idx,
                'timestamp': format_timestamp(item['timestamp'], tz_name),
                'mean_mm_hr': round(float(np.mean(vals)), 3) if vals.size else None,
                'median_mm_hr': round(float(np.median(vals)), 3) if vals.size else None,
                'max_mm_hr': round(float(np.max(vals)), 3) if vals.size else None,
                'valid_pct': round(100.0 * vals.size / reg_total, 2) if reg_total else None,
            })

        # Gate-level regional accumulation over period
        acc_total = np.zeros_like(reg_rates_seq[0])
        acc_cov = np.zeros_like(reg_rates_seq[0])
        excluded_gaps = 0
        for i in range(len(items) - 1):
            dt_sec = items[i + 1]['ts_epoch'] - items[i]['ts_epoch']
            if dt_sec / 60.0 > max_gap_minutes:
                excluded_gaps += 1
                continue
            dt_hr = dt_sec / 3600.0
            ok = np.isfinite(reg_rates_seq[i]) & np.isfinite(reg_rates_seq[i + 1])
            acc_total[ok] += 0.5 * (reg_rates_seq[i][ok] + reg_rates_seq[i + 1][ok]) * dt_hr
            acc_cov[ok] += dt_hr
        has_acc = reg_mask & (acc_cov > 0)
        acc_vals = acc_total[has_acc]

        return {
            'region': reg_summary,
            'snapshot': {
                'volume_index': indices[snap_pos],
                'timestamp': format_timestamp(snap_item['timestamp'], tz_name),
                'statistics': snap_stats,
                'valid_gate_count': int(np.sum(snap_valid)),
                'valid_gate_pct': reg_valid_pct,
                'intensity_distribution': snap_cats,
            },
            'accumulation': {
                'mean_mm': round(float(np.mean(acc_vals)), 2) if acc_vals.size else None,
                'median_mm': round(float(np.median(acc_vals)), 2) if acc_vals.size else None,
                'max_mm': round(float(np.max(acc_vals)), 2) if acc_vals.size else None,
                'covered_gates': int(acc_vals.size),
                'excluded_gaps': excluded_gaps,
                'units': 'mm',
            },
            'timeseries': ts_points,
        }

    res_a = analyze_one(region_a)
    res_b = analyze_one(region_b) if region_b else None
    return {
        'date': date,
        'timezone': tz_name,
        'sweep': int(sweep),
        'elevation_deg': base['elevation_deg'],
        'start': format_timestamp(items[0]['timestamp'], tz_name),
        'end': format_timestamp(items[-1]['timestamp'], tz_name),
        'volume_count': len(items),
        'algorithm': _algorithm_doc(cfg, base['frequency_ghz']),
        'gauge_validated': False,
        'region_a': res_a,
        'region_b': res_b,
    }


def metadata_payload(archive, records: dict, tz: str = 'UTC') -> dict[str, Any]:
    """Return available presets, parameter schemas, QC defaults, and site notes."""
    tz_name = normalize_tz(tz)
    return {
        'timezone': tz_name,
        'version': VERSION,
        'gauge_validated': False,
        'zr_presets': list(ZR_PRESETS.values()),
        'kdp_presets': list(KDP_PRESETS.values()),
        'default_config': default_config(),
        'archive_days': len(archive.days()),
        'uploaded_files': len(records),
    }
