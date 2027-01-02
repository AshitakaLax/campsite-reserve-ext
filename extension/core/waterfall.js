// Strict priority waterfall (design §6). Runner-agnostic: the extension and the
// Playwright fallback both drive this. A lower rank is only attempted after every
// higher rank returned a definitive failure.
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const AMBIGUITY_GRACE_MS = 500;
const MAX_SAFE_RETRIES = 5;

export async function runWaterfall({
  shortlist, startIndex = 0, runner, config, t0 = Date.now(),
  canEscalate = false, verifyFirst = false,
  now = Date.now, sleep = sleepMs, random = Math.random, log = () => {}, signal,
}) {
  const { timing, fallback } = config;
  let errors = 0;
  let backoff = 1000;
  let rateWaited = 0;
  let ambiguous = false;

  const won = (site, result, index) => ({ outcome: 'CART_WON', site, index, cart_id: result.cart_id, total_price: result.total_price, won_at: now() });
  const paused = (reason, site, index) => ({ outcome: 'PAUSED', reason, site, index });
  const escalate = (reason, index, detail) => ({ outcome: 'ESCALATE', reason, detail, index, ambiguous_attempt: ambiguous });

  // Resolve "did the last request actually create a hold?" before doing anything else.
  const verify = async (site, index) => {
    await sleep(AMBIGUITY_GRACE_MS);
    const cart = await runner.checkCart(site);
    log({ event: 'VERIFY_CART', runner: runner.name, rank: site.rank, site_id: site.campsite_id, class: cart.state });
    if (cart.state === 'holding') return { done: won(site, cart, index) };
    if (cart.state === 'other') return { done: paused('CART_NOT_EMPTY', site, index) };
    return { state: cart.state };
  };

  if (verifyFirst && shortlist[startIndex]) {
    const v = await verify(shortlist[startIndex], startIndex);
    if (v.done) return v.done;
    if (v.state !== 'empty') return paused('AMBIGUOUS_CART_STATE', shortlist[startIndex], startIndex);
  }

  for (let i = startIndex; i < shortlist.length; i++) {
    const site = shortlist[i];
    for (;;) {
      if (signal?.aborted) return { outcome: 'ABORTED', reason: 'DISARMED', index: i };
      const result = await runner.attemptAddToCart(site);
      log({
        event: 'ATTEMPT_ADD_TO_CART', runner: runner.name, rank: site.rank, site_id: site.campsite_id,
        http_status: result.http_status, latency_ms: result.latency_ms, class: result.status, detail: result.detail, offset_ms: Math.round(now() - t0),
      });

      if (result.status === 'CART_WON') return won(site, result, i);

      if (result.status === 'SITE_UNAVAILABLE') { errors = 0; break; }

      if (result.status === 'RELEASE_NOT_OPEN') {
        errors = 0;
        if (now() - t0 >= timing.max_release_wait_seconds * 1000) {
          return { outcome: 'ABORTED', reason: 'RELEASE_WINDOW_NEVER_OPENED', index: i };
        }
        await sleep(timing.release_not_open_retry_ms + random() * 50);
        continue;
      }

      if (result.status === 'RATE_LIMITED') {
        const wait = result.retry_after_ms ?? backoff + random() * 250;
        backoff *= 2;
        rateWaited += wait;
        if (wait > timing.rate_limit_pause_threshold_ms || rateWaited > timing.rate_limit_pause_threshold_ms) {
          return paused('RATE_LIMITED', site, i);
        }
        await sleep(wait);
        continue;
      }

      if (result.status === 'NEEDS_HUMAN') return paused(result.reason, site, i);

      if (result.status === 'CAPTCHA_REQUIRED' || result.status === 'AUTH_EXPIRED') {
        return paused(result.status, site, i);
      }

      // Nothing was sent to the cart (e.g. the page failed to load): retrying is safe.
      if (result.cart_untouched) {
        errors += 1;
        if (errors < MAX_SAFE_RETRIES) { await sleep(500 * errors); continue; }
        if (canEscalate) return escalate(result.status, i, result.detail);
        return paused(result.status, site, i);
      }

      // TRANSIENT_ERROR or SCHEMA_MISMATCH: the hold may or may not exist.
      errors += 1;
      ambiguous = true;
      const v = await verify(site, i);
      if (v.done) return v.done;

      const schema = result.status === 'SCHEMA_MISMATCH';
      const wantsEscalation = schema
        ? fallback.escalate_on_schema_mismatch
        : errors >= fallback.escalate_after_consecutive_network_errors;
      // The fallback runner re-checks the cart before it touches anything.
      if (wantsEscalation && canEscalate) return escalate(result.status, i, result.detail);
      if (v.state !== 'empty') return paused('AMBIGUOUS_CART_STATE', site, i);
      if (schema || errors >= fallback.escalate_after_consecutive_network_errors) return paused(result.status, site, i);
      ambiguous = false;
    }
  }
  return { outcome: 'ABORTED', reason: 'ALL_SHORTLIST_SITES_EXHAUSTED', index: shortlist.length };
}
