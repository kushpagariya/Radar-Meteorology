import { useSyncExternalStore } from 'react';
import { istClock, utcClock } from '../data';

/** Which clock the dashboard shows scan times in. Remembered per browser. */
export type TimeZone = 'UTC' | 'IST';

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
