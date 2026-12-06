"""Centralized UTC / IST timezone utilities for radar timestamps.

All radar volumes and archive products are stored and indexed in UTC internally.
Conversion to IST (UTC+05:30) is performed only at presentation/API boundaries.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Literal

TimeZoneName = Literal['UTC', 'IST']

UTC = timezone.utc
IST = timezone(timedelta(hours=5, minutes=30), name='IST')
_VALID_TZS = {'UTC': UTC, 'IST': IST}


def normalize_tz(tz: str | None) -> TimeZoneName:
    """Validate and normalize a requested timezone name ('UTC' or 'IST')."""
    if tz is None:
        return 'UTC'
    upper = str(tz).strip().upper()
    if upper not in _VALID_TZS:
        raise ValueError("Unsupported timezone. Choose 'UTC' or 'IST'.")
    return 'IST' if upper == 'IST' else 'UTC'


def parse_utc(value: str | float | int | datetime) -> datetime:
    """Parse an ISO-8601 string, Unix epoch seconds, or datetime into a UTC-aware datetime."""
    if isinstance(value, (int, float)):
        return datetime.fromtimestamp(float(value), tz=UTC)
    if isinstance(value, datetime):
        if value.tzinfo is None or value.utcoffset() is None:
            return value.replace(tzinfo=UTC)
        return value.astimezone(UTC)
    if isinstance(value, str):
        text = value.strip()
        if text.endswith('Z'):
            text = text[:-1] + '+00:00'
        dt = datetime.fromisoformat(text)
        if dt.tzinfo is None or dt.utcoffset() is None:
            return dt.replace(tzinfo=UTC)
        return dt.astimezone(UTC)
    raise TypeError(f'Unsupported timestamp type: {type(value).__name__}')


def convert_datetime(value: str | float | int | datetime, tz: str = 'UTC') -> datetime:
    """Convert a timestamp to the target timezone ('UTC' or 'IST')."""
    target = _VALID_TZS[normalize_tz(tz)]
    return parse_utc(value).astimezone(target)


def format_timestamp(value: str | float | int | datetime, tz: str = 'UTC') -> str:
    """Format a timestamp in ISO-8601 ('...Z' for UTC, '...+05:30' for IST)."""
    tz_name = normalize_tz(tz)
    dt = convert_datetime(value, tz_name)
    iso = dt.isoformat()
    return iso.replace('+00:00', 'Z') if tz_name == 'UTC' else iso


def format_timestamp_range(start: str | float | int | datetime, end: str | float | int | datetime, tz: str = 'UTC') -> str:
    """Format a start–end timestamp span in the requested timezone."""
    return f'{format_timestamp(start, tz)} – {format_timestamp(end, tz)}'


def localize_iso_maybe(value: str | None, tz: str = 'UTC') -> str | None:
    """Convert an ISO-8601 string or 'start – end' span if parseable; pass through sentinel strings unchanged."""
    if value is None or normalize_tz(tz) == 'UTC':
        return value
    if ' – ' in value:
        parts = value.split(' – ', 1)
        try:
            return format_timestamp_range(parts[0], parts[1], tz)
        except (ValueError, TypeError):
            return value
    try:
        return format_timestamp(value, tz)
    except (ValueError, TypeError):
        return value


def netcdf_time_to_utc(time_var, index: int = 0, fallback: str = 'Not provided') -> str:
    """Decode a NetCDF CF time coordinate safely into a UTC ISO-8601 'Z' string."""
    if time_var is not None and hasattr(time_var, 'units') and 'since' in str(time_var.units):
        from netCDF4 import num2date

        try:
            value = time_var[index] if time_var.ndim else time_var[()]
            dt = num2date(value, time_var.units, calendar=getattr(time_var, 'calendar', 'standard'))
            if getattr(dt, 'tzinfo', None) is not None:
                return dt.astimezone(UTC).isoformat().replace('+00:00', 'Z')
            return dt.isoformat() + 'Z'
        except (ValueError, IndexError, TypeError):
            pass
    try:
        return format_timestamp(fallback, 'UTC')
    except (ValueError, TypeError):
        return fallback


def localize_payload(payload: dict, tz: str = 'UTC') -> dict:
    """Return a shallow copy of an API response dict with timestamps converted to the requested timezone."""
    tz_name = normalize_tz(tz)
    if tz_name == 'UTC':
        return payload
    out = dict(payload)
    if 'timestamp' in out:
        out['timestamp'] = localize_iso_maybe(out['timestamp'], tz_name)
    if 'times' in out and isinstance(out['times'], list):
        out['times'] = [localize_iso_maybe(t, tz_name) for t in out['times']]
    if 'volumes' in out and isinstance(out['volumes'], list):
        out['volumes'] = [
            {
                **v,
                'start': localize_iso_maybe(v.get('start'), tz_name),
                'end': localize_iso_maybe(v.get('end'), tz_name),
            }
            for v in out['volumes']
        ]
    if 'gaps' in out and isinstance(out['gaps'], list):
        out['gaps'] = [
            {
                **g,
                'after': localize_iso_maybe(g.get('after'), tz_name),
                'before': localize_iso_maybe(g.get('before'), tz_name),
            }
            for g in out['gaps']
        ]
    if 'accumulation' in out and isinstance(out['accumulation'], dict):
        acc = dict(out['accumulation'])
        acc['start'] = localize_iso_maybe(acc.get('start'), tz_name)
        acc['end'] = localize_iso_maybe(acc.get('end'), tz_name)
        if isinstance(acc.get('excluded_gaps'), list):
            acc['excluded_gaps'] = [
                {
                    **g,
                    'start': localize_iso_maybe(g.get('start'), tz_name),
                    'end': localize_iso_maybe(g.get('end'), tz_name),
                }
                for g in acc['excluded_gaps']
            ]
        out['accumulation'] = acc
    out['timezone'] = tz_name
    return out
