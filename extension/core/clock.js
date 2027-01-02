// Clock calibration from HTTP Date headers. Date has 1 s resolution, so each sample only
// bounds the offset: server ∈ [date, date+1000) at some instant between send and receive.
// Intersecting samples taken at different sub-second phases narrows the bound to ~RTT.
export const monotonicNow = () => performance.timeOrigin + performance.now();

export function estimateOffset(samples) {
  if (!samples.length) return { offset_ms: 0, error_ms: Infinity };
  const lo = Math.max(...samples.map((s) => s.date - s.received));
  const hi = Math.min(...samples.map((s) => s.date + 1000 - s.sent));
  if (lo <= hi) return { offset_ms: Math.round((lo + hi) / 2), error_ms: Math.round((hi - lo) / 2) };
  // Inconsistent servers (CDN skew): fall back to the median midpoint estimate.
  const mids = samples.map((s) => s.date + 500 - (s.sent + s.received) / 2).sort((a, b) => a - b);
  return { offset_ms: Math.round(mids[mids.length >> 1]), error_ms: 500 };
}

// recreation.gov's CDN serves cached responses whose Date can be minutes old, so every
// request is unique and any response that still came from a cache is discarded.
export async function syncClock(url, { samples = 12, spacingMs = 170, fetchImpl = fetch, now = monotonicNow } = {}) {
  const taken = [];
  for (let i = 0; i < samples; i++) {
    const sent = now();
    try {
      const res = await fetchImpl(`${url}?cb=${Date.now()}${i}`, { method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(3000) });
      const received = now();
      const date = Date.parse(res.headers.get('date'));
      if (Number.isFinite(date) && !Number(res.headers.get('age'))) taken.push({ sent, received, date });
    } catch { /* a lost sample only widens the bound */ }
    await new Promise((r) => setTimeout(r, spacingMs));
  }
  return { ...estimateOffset(taken), samples: taken.length };
}

/** Coarse timers until the last 20 ms, then spin. `now` is calibrated server time. */
export async function waitUntil(target, now, signal) {
  for (;;) {
    if (signal?.aborted) return false;
    const left = target - now();
    if (left <= 20) break;
    await new Promise((r) => setTimeout(r, Math.min(left - 15, 1000)));
  }
  while (now() < target) { /* final spin */ }
  return true;
}
