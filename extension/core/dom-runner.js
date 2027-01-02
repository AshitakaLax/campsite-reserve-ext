// Page-driven runner: books through the normal campsite page, so it needs no endpoint
// contract. Used by the extension for scheduled sites and by the Playwright fallback.
// `driver` is { navigate(url), run(func, arg) }.
import { classifyFailure } from './adapter.js';
import { pageRequest } from './request.js';
import { pageSelectDates, pageClickAdd, pageState } from './page-dom.js';
import { DEFAULT_UI, dateLabel } from './ui.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nightsBetween = (from, to) => {
  const nights = [];
  for (let t = Date.parse(from); t < Date.parse(to); t += 86_400_000) nights.push(new Date(t).toISOString().slice(0, 10));
  return nights;
};

/** Classify a stay from the public availability feed; null when the feed is unreadable. */
export function classifyAvailability(json, arrival, departure) {
  const nights = json?.availability?.availabilities;
  const first = nights?.[`${arrival}T00:00:00Z`];
  if (!first) return null;
  // "Open" nights can be stayed in but not yet arrived on; "NYR" is not yet released.
  if (/^(NYR|Open)$/i.test(first)) return 'RELEASE_NOT_OPEN';
  const all = nightsBetween(arrival, departure).map((d) => nights[`${d}T00:00:00Z`]);
  if (all.some((s) => /^NYR$/i.test(s))) return 'RELEASE_NOT_OPEN';
  return first === 'Available' && all.every((s) => /^(Available|Open)$/i.test(s)) ? 'READY' : 'SITE_UNAVAILABLE';
}

export function createDomRunner({ name = 'extension', driver, base, config, ui: overrides = {}, timeoutMs = 8000 }) {
  const ui = { ...DEFAULT_UI, ...overrides };
  const url = (path, site) => base + path.replace('{campsite_id}', site.campsite_id);
  const snapshot = (site) => driver.run(pageState, { ui, campsiteId: site.campsite_id, siteLabel: site.site_label });

  async function attempt(site) {
    const arrival = site.arrival_date ?? config.target.arrival_date;
    const departure = site.departure_date ?? config.target.departure_date;
    const safe = (result) => ({ ...result, cart_untouched: true });

    // One small read answers "released yet?" without loading the whole page. The query
    // string is unique because the CDN caches this feed.
    const res = await driver.run(pageRequest, {
      url: `${url(ui.availability_path, site)}?cb=${Date.now()}`, method: 'GET', headers: { accept: 'application/json' }, timeoutMs: 4000,
    });
    const failure = classifyFailure(null, res);
    if (failure) return safe({ http_status: res.status, ...failure });
    let feed = null;
    try { feed = classifyAvailability(JSON.parse(res.body), arrival, departure); } catch { /* fall through to the page */ }
    if (feed && feed !== 'READY') return safe({ status: feed });

    await driver.navigate(url(ui.campsite_path, site));
    if ((await snapshot(site)).captcha) return { status: 'CAPTCHA_REQUIRED' };
    const picked = await driver.run(pageSelectDates, { arrival: dateLabel(arrival), departure: dateLabel(departure), ui, timeoutMs });
    if (picked.status === 'DATE_NOT_SELECTABLE') {
      // The feed says it is open, so the page itself is stale (cached): load it again.
      const waiting = feed === 'READY' || new RegExp(ui.not_released, 'i').test(picked.detail);
      return safe({ ...picked, status: waiting ? 'RELEASE_NOT_OPEN' : 'SITE_UNAVAILABLE' });
    }
    if (picked.status !== 'READY') return safe(picked);

    // From here on an unknown result is ambiguous: the waterfall checks the cart.
    await driver.run(pageClickAdd, { ui }).catch(() => {}); // navigation may cut the call off
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const now = await snapshot(site).catch(() => null); // null while navigating
      if (now) {
        if (new RegExp(ui.success_url, 'i').test(now.path)) return { status: 'CART_WON', cart_id: null };
        if (now.captcha) return { status: 'CAPTCHA_REQUIRED' };
        if (now.login) return { status: 'AUTH_EXPIRED' };
        if (new RegExp(ui.unavailable_text, 'i').test(now.alerts)) return { status: 'SITE_UNAVAILABLE' };
      }
      await sleep(50);
    }
    return { status: 'TRANSIENT_ERROR', detail: 'no visible result after Add to Cart' };
  }

  return {
    name,
    async attemptAddToCart(site) {
      const started = Date.now();
      let result;
      try { result = await attempt(site); } catch (e) {
        result = { status: 'TRANSIENT_ERROR', detail: String(e.message).split('\n')[0] };
      }
      return { ...result, latency_ms: Date.now() - started };
    },
    /** state: empty | holding | other | unknown (see parseCartStatus) */
    async checkCart(site) {
      try {
        await driver.navigate(base + ui.cart_path);
        const started = Date.now();
        let last;
        while (Date.now() - started < timeoutMs) {
          last = await snapshot(site).catch(() => null);
          // The sign-in link can flash before the session loads, so it has to persist.
          if (last?.login || (last?.signedOut && Date.now() - started > 2500)) return { state: 'unknown', reason: 'AUTH_EXPIRED' };
          if (last?.captcha) return { state: 'unknown', reason: 'CAPTCHA_REQUIRED' };
          if (last?.cartEmpty && !last.signedOut) return { state: 'empty' };
          if (last?.hasSite) return { state: 'holding', cart_id: null };
          await sleep(100);
        }
        return last?.hasOther ? { state: 'other' } : { state: 'unknown' };
      } catch (e) {
        return { state: 'unknown', reason: String(e.message).split('\n')[0] };
      }
    },
  };
}
