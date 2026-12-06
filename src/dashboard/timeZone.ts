import { useSyncExternalStore } from 'react';
import { dateInTz, formatDateTimeTz, istClock, utcClock, type TimeZone } from '../data';

export type { TimeZone };

const KEY = 'rm-time-zone';
const listeners = new Set<() => void>();

function read(): TimeZone {
  try {
    return localStorage.getItem(KEY) === 'IST' ? 'IST' : 'UTC';
  } catch {
    return 'UTC';
  }
}

let current: TimeZone = read();

export function setTimeZone(tz: TimeZone) {
  if (current === tz) return;
  current = tz;
  try {
    localStorage.setItem(KEY, tz);
  } catch {
    /* storage blocked: keep the choice for this session only */
  }
  listeners.forEach((l) => l());
}

export function useTimeZone(): TimeZone {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
  );
}

/** "14:30 IST" or "09:00 UTC" for an ISO timestamp in the chosen clock. */
export function clockIn(tz: TimeZone, iso: string) {
  return `${tz === 'IST' ? istClock(iso) : utcClock(iso)} ${tz}`;
}

/** Full "YYYY-MM-DD HH:MM:SS UTC|IST" formatted in the active timezone. */
export function dateTimeIn(tz: TimeZone, iso: string) {
  return formatDateTimeTz(iso, tz);
}

/** Short date suffix e.g. "16 Sep" when an IST instant crosses midnight relative to a base UTC date. */
export function boundaryTag(tz: TimeZone, iso: string, baseUtcDate?: string) {
  if (tz !== 'IST' || !baseUtcDate) return '';
  const d = dateInTz(iso, 'IST');
  if (!d || d === baseUtcDate) return '';
  const short = new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });
  return ` (${short})`;
}
