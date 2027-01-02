// Release timeline (design §5): T-5m checks, T-60s clock sync, T-15s warm-up, T-0 fire.
import { syncClock, waitUntil, monotonicNow } from './clock.js';
import { runWaterfall } from './waterfall.js';

export async function runRelease({ config, runner, base, log = () => {}, signal, canEscalate, hooks = {}, clockSync = syncClock, lateMs, clockPath = '/api/accounts/status', unknownCartOk = false }) {
  const { timing, target, campsite_shortlist: shortlist } = config;
  const release = Date.parse(target.release_time_iso);
  let offset = 0;
  const serverNow = () => monotonicNow() + offset;
  const until = (ms) => waitUntil(ms, serverNow, signal);
  const disarmed = { outcome: 'ABORTED', reason: 'DISARMED', index: 0 };

  if (!timing.dry_run && serverNow() > release + (lateMs ?? timing.max_release_wait_seconds * 1000)) {
    return { outcome: 'ABORTED', reason: 'RELEASE_TIME_PASSED', index: 0 };
  }

  // The cart must be empty, otherwise we could end up holding two sites.
  const precheck = async (final) => {
    if (!runner) return null;
    const cart = await runner.checkCart(shortlist[0]);
    log({ event: 'PRECHECK_CART', runner: runner.name, class: cart.state, reason: cart.reason });
    if (cart.state === 'empty') return null;
    const reason = cart.state === 'unknown' ? cart.reason ?? 'AMBIGUOUS_CART_STATE' : 'CART_NOT_EMPTY';
    // Where the cart page's wording is unconfirmed, not recognizing it only warns.
    const tolerated = unknownCartOk && cart.state === 'unknown' && !cart.reason;
    if (!(tolerated && final)) hooks.warn?.(reason);
    if (tolerated) return null;
    return { outcome: 'PAUSED', reason, site: shortlist[0], index: 0 };
  };

  if (!(await until(release - 5 * 60_000))) return disarmed;
  await precheck(); // early warning; the user still has time to fix it

  if (!(await until(release - timing.clock_sync_lead_seconds * 1000))) return disarmed;
  const sync = await clockSync(base + clockPath);
  offset = sync.offset_ms;
  log({ event: 'CLOCK_SYNC', ...sync });

  if (!(await until(release - timing.prewarm_lead_seconds * 1000))) return disarmed;
  const blocked = await precheck(true); // also warms the connection
  if (blocked) return blocked;

  if (!(await until(release + timing.fire_offset_ms))) return disarmed;
  const t0 = serverNow();
  log({ event: 'FIRE', offset_ms: Math.round(t0 - release) });

  if (!runner) return { outcome: 'ESCALATE', reason: 'NO_CART_CONTRACT', index: 0, ambiguous_attempt: false };
  return runWaterfall({ shortlist, runner, config, t0, now: serverNow, log, signal, canEscalate });
}
