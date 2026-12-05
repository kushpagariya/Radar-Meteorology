import type { Scan } from '../data';

const MAX_CACHED_SCANS = 180;

type InflightEntry = {
  promise: Promise<Scan>;
  controller: AbortController;
  refs: number;
};

const cache = new Map<string, Scan>();
const inflight = new Map<string, InflightEntry>();

export function archiveSweepUrl(date: string, index: number, field: string, sweepIndex: number) {
  return `/api/archive/${date}/volumes/${index}/sweep?field=${field}&sweep=${sweepIndex}`;
}

export function archiveMaxzUrl(date: string, index: number, field: string) {
  return `/api/archive/${date}/volumes/${index}/maxz?field=${field}`;
}

/** Returns a cached scan synchronously and promotes it as most recently used. */
export function getCachedScan(url: string): Scan | undefined {
  const hit = cache.get(url);
  if (!hit) return undefined;
  cache.delete(url);
  cache.set(url, hit);
  return hit;
}

function setCachedScan(url: string, scan: Scan) {
  if (cache.has(url)) cache.delete(url);
  cache.set(url, scan);
  while (cache.size > MAX_CACHED_SCANS) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export function clearScanCache(match?: string) {
  if (!match) {
    cache.clear();
    return;
  }
  for (const key of cache.keys()) {
    if (key.includes(match)) cache.delete(key);
  }
}

function abortError() {
  return new DOMException('Aborted', 'AbortError');
}

/**
 * Fetches a polar Scan through the bounded LRU cache and deduplicates concurrent in-flight requests.
 * Cancels the underlying HTTP request only when every attached caller aborts.
 */
export function fetchScanCached(url: string, signal?: AbortSignal): Promise<Scan> {
  const hit = getCachedScan(url);
  if (hit) return Promise.resolve(hit);
  if (signal?.aborted) return Promise.reject(abortError());

  let entry = inflight.get(url);
  if (!entry) {
    const controller = new AbortController();
    const promise = fetch(url, { signal: controller.signal })
      .then(async (r) => {
        if (!r.ok) {
          throw new Error(
            (await r.json().catch(() => ({}))).detail || `Unable to read this scan (${r.status}).`,
          );
        }
        return r.json() as Promise<Scan>;
      })
      .then((data) => {
        setCachedScan(url, data);
        return data;
      })
      .finally(() => {
        inflight.delete(url);
      });
    entry = { promise, controller, refs: 0 };
    inflight.set(url, entry);
  }

  entry.refs += 1;
  if (!signal) {
    return entry.promise.finally(() => {
      entry!.refs -= 1;
    });
  }

  return new Promise<Scan>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      entry!.refs -= 1;
      if (entry!.refs <= 0) entry!.controller.abort();
      reject(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    entry!.promise.then(
      (data) => {
        signal.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        entry!.refs -= 1;
        resolve(data);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        entry!.refs -= 1;
        reject(err);
      },
    );
  });
}
