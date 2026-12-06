"""Centralized radar moment classification, aliases, units, and valid ranges."""
from __future__ import annotations

from dataclasses import dataclass
import numpy as np


@dataclass(frozen=True)
class RadarFieldSpec:
    kind: str
    label: str
    canonical_units: str
    unit_aliases: frozenset[str]
    valid_min: float
    valid_max: float
    precision: int


FIELD_SPECS: dict[str, RadarFieldSpec] = {
    'reflectivity': RadarFieldSpec(
        kind='reflectivity',
        label='Reflectivity',
        canonical_units='dBZ',
        unit_aliases=frozenset({'dbz', 'dbzh', 'dbzv', 'dbze', 'dbz_tot'}),
        valid_min=-80.0,
        valid_max=100.0,
        precision=2,
    ),
    'zdr': RadarFieldSpec(
        kind='zdr',
        label='Differential reflectivity',
        canonical_units='dB',
        unit_aliases=frozenset({'db', 'decibel', 'decibels'}),
        valid_min=-20.0,
        valid_max=20.0,
        precision=3,
    ),
    'kdp': RadarFieldSpec(
        kind='kdp',
        label='Specific differential phase',
        canonical_units='°/km',
        unit_aliases=frozenset({
            'deg/km',
            'degrees/km',
            'degree/km',
            'deg km-1',
            'deg km^-1',
            'degrees km-1',
            'degrees/kilometer',
            'deg/kilometer',
            '°/km',
        }),
        valid_min=-20.0,
        valid_max=40.0,
        precision=3,
    ),
    'vel': RadarFieldSpec(
        kind='vel',
        label='Doppler velocity',
        canonical_units='m/s',
        unit_aliases=frozenset({
            'm/s',
            'm s-1',
            'm s^-1',
            'm.s-1',
            'm/sec',
            'meters/second',
            'meter/second',
            'metres/second',
            'metre/second',
        }),
        valid_min=-100.0,
        valid_max=100.0,
        precision=3,
    ),
}

SUPPORTED_FIELDS_MESSAGE = (
    'Only reflectivity (dBZ), ZDR (dB), KDP (deg/km) and Doppler velocity (VEL, m/s) fields are supported.'
)

_KDP_ALIASES = ('kdp', 'specific_differential_phase', 'specific differential phase', 'spec_diff_phase', 'diff_phase_rate')
_ZDR_ALIASES = ('zdr', 'differential_reflectivity', 'differential reflectivity', 'diff_refl')
_VEL_EXACT = frozenset({'v', 'vr', 'vrh', 'vrv', 'vel', 'velh', 'velv', 'vrad', 'dop', 'doppler'})


def _normalize_units(raw_units: object) -> str:
    return ' '.join(str(raw_units or '').strip().lower().split())


def classify_field(name: str, var) -> tuple[str, str] | None:
    """Identify a supported radar moment from variable name, units, and CF metadata."""
    units = _normalize_units(getattr(var, 'units', ''))
    meta = ' '.join([
        name,
        str(getattr(var, 'standard_name', '')),
        str(getattr(var, 'long_name', '')),
    ]).lower()
    short = name.strip().lower()

    refl = FIELD_SPECS['reflectivity']
    if units in refl.unit_aliases:
        return refl.kind, refl.canonical_units

    zdr = FIELD_SPECS['zdr']
    if units in zdr.unit_aliases and any(tok in meta for tok in _ZDR_ALIASES):
        return zdr.kind, zdr.canonical_units

    kdp = FIELD_SPECS['kdp']
    if units in kdp.unit_aliases and (
        any(tok in meta for tok in _KDP_ALIASES) or ('specific' in meta and 'phase' in meta)
    ):
        return kdp.kind, kdp.canonical_units

    vel = FIELD_SPECS['vel']
    if (
        units in vel.unit_aliases
        and 'width' not in meta
        and ('vel' in meta or 'vrad' in meta or 'doppler' in meta or short in _VEL_EXACT)
    ):
        return vel.kind, vel.canonical_units

    return None


def mask_field_outliers(values: np.ndarray, kind: str) -> np.ndarray:
    """Mask physically invalid/out-of-range measurements to NaN without altering valid values."""
    spec = FIELD_SPECS[kind]
    out_of_range = (values < spec.valid_min) | (values > spec.valid_max)
    if np.any(out_of_range):
        values[out_of_range] = np.nan
    return values
