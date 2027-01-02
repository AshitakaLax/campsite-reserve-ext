// Utah State Parks (ReserveAmerica). Everything known about that site's pages is here.
// The campsite page is plain HTML: every calendar day carries its date and a status, and
// it states the last arrival date that can be booked today ("Max Reservation Window").
export const UTAH_BASE_URL = 'https://utahstateparks.reserveamerica.com';
const ZONE = 'America/Denver';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DAY = 86_400_000;
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);

export function campsiteUrl(base, site) {
  const [y, m, d] = site.arrival_date.split('-').map(Number);
  const nights = Math.round((Date.parse(site.departure_date) - Date.parse(site.arrival_date)) / DAY);
  return `${base}/campsiteDetails.do?contractCode=UT&siteId=${site.campsite_id}&parkId=${site.facility_id}&arvdate=${m}/${d}/${y}&lengthOfStay=${nights}`;
}

/** { days: { '2027-05-01': 'a' }, window: '2027-05-01' | null } from the campsite page's HTML. */
export function parseCampsite(html) {
  const days = {};
  for (const [tag, date] of html.matchAll(/<div[^>]*\bmday(\d{8})\b[^>]*>/g)) {
    const status = tag.match(/class=["']td status (\w)\b/)?.[1];
    if (status) days[`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}`] = status.toLowerCase();
  }
  const text = html.match(/Max Reservation Window:\s*(?:<[^>]+>\s*)*\w{3} (\w{3} \d{1,2} \d{4})/)?.[1];
  const window = text ? Date.parse(`${text} UTC`) : NaN;
  return { days, window: Number.isNaN(window) ? null : iso(window) };
}

/** READY | RELEASE_NOT_OPEN | SITE_UNAVAILABLE, or null when the page is not understood. */
export function classifyStay({ days, window }, arrival, departure) {
  const first = days[arrival];
  if (!first) return null;
  // a = can arrive, b = the grid's small "a" (only with an earlier arrival),
  // x = not available, r = reserved, w = walk-up only.
  if (first === 'a') {
    for (let t = Date.parse(arrival); t < Date.parse(departure); t += DAY) {
      if (!/^[ab]$/.test(days[iso(t)] ?? '')) return 'SITE_UNAVAILABLE';
    }
    return 'READY';
  }
  if (first === 'b') return 'RELEASE_NOT_OPEN';
  return first === 'x' && window && arrival > window ? 'RELEASE_NOT_OPEN' : 'SITE_UNAVAILABLE';
}

// ---- When does an arrival date open? ----

function addMonths(date, months) {
  const [y, m, d] = date.split('-').map(Number);
  const last = new Date(Date.UTC(y, m - 1 + months + 1, 0)).getUTCDate();
  return iso(Date.UTC(y, m - 1 + months, Math.min(d, last)));
}

const mountainDate = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);

/** Midnight Mountain Time on `date`, as epoch ms (correct across daylight saving). */
export function mountainMidnight(date) {
  for (const hours of [6, 7]) { // UTC-6 in summer, UTC-7 in winter
    const t = Date.parse(`${date}T0${hours}:00:00Z`);
    if (mountainDate(t) === date && mountainDate(t - 1) !== date) return t;
  }
  throw new Error(`No Mountain midnight for ${date}`);
}

/**
 * The window moves one day at each Mountain midnight and is a whole number of months, which
 * differs by site (4 for campsites, 11 for group areas). Infer it from today's window.
 * Returns epoch ms, or null when `arrival` is already inside the window.
 */
export function openingTime(arrival, window, now = Date.now()) {
  if (arrival <= window) return null;
  const today = mountainDate(now);
  let months = 0;
  for (let n = 1; n <= 24 && !months; n++) if (addMonths(today, n) === window) months = n;
  // Not a whole number of months: assume it moves a day at a time.
  if (!months) return mountainMidnight(iso(Date.parse(today) + Date.parse(arrival) - Date.parse(window)));
  let day = iso(Date.parse(today) + DAY);
  while (addMonths(day, months) < arrival) day = iso(Date.parse(day) + DAY);
  return mountainMidnight(day);
}

// ---- Functions that run inside the page (self-contained; see page-dom.js) ----

export function utahPageState() {
  const visible = (selector) => [...document.querySelectorAll(selector)].filter((e) => e.getClientRects().length);
  const text = document.body?.innerText ?? '';
  return {
    path: location.pathname,
    fresh: !document.documentElement.hasAttribute('data-booking-clicked'),
    bookable: Boolean(document.querySelector('#btnbookdates')),
    siteId: document.querySelector('#booksiteform #siteId')?.value ?? null,
    arrival: document.querySelector('#arrivaldate')?.value ?? null,
    nights: Number(document.querySelector('#lengthOfStay')?.value),
    selection: document.querySelector('#selStatus')?.value ?? null,
    error: visible('#errormsgx, .msg.error').map((e) => e.innerText.trim()).filter(Boolean).join(' ').slice(0, 300),
    login: visible('input[type="password"]').length > 0,
    captcha: visible('iframe[src*="recaptcha"]').some((e) => {
      const box = e.getBoundingClientRect();
      return !/size=invisible/.test(e.src) && getComputedStyle(e).visibility === 'visible' && box.width > 100 && box.height > 50 && box.bottom > 0;
    }),
    held: /order details|occupant|number of (people|vehicles)/i.test(text),
    cartEmpty: /cart is (currently )?empty|no (items|reservations) in (your|the) (shopping )?cart/i.test(text),
    cartItem: visible('a[href*="siteId="]').length > 0,
  };
}

/** Submit the booking form exactly once. */
export function utahClickBook() {
  const button = document.querySelector('#btnbookdates');
  if (!button) return false;
  document.documentElement.setAttribute('data-booking-clicked', '');
  button.click();
  return true;
}

// ---- Runner ----

/** `fetchPage(url)` resolves to { status, body } and is made without the user's session. */
export function createUtahRunner({ driver, base, fetchPage, timeoutMs = 20_000 }) {
  const snapshot = () => driver.run(utahPageState);

  async function peek(site) {
    const res = await fetchPage(campsiteUrl(base, site));
    if (res.status === 429) return { status: 'RATE_LIMITED', retry_after_ms: res.retryAfterMs, http_status: 429 };
    if (res.status === 403) return { status: 'CAPTCHA_REQUIRED', http_status: 403 };
    if (res.status !== 200) return { status: 'TRANSIENT_ERROR', http_status: res.status, detail: `page answered ${res.status}` };
    const status = classifyStay(parseCampsite(res.body), site.arrival_date, site.departure_date);
    return status ? { status, http_status: 200 } : { status: 'SCHEMA_MISMATCH', http_status: 200, detail: 'calendar not found on the campsite page' };
  }

  async function attempt(site) {
    const safe = (result) => ({ ...result, cart_untouched: true });
    const seen = await peek(site);
    if (seen.status !== 'READY') return safe(seen);

    await driver.navigate(campsiteUrl(base, site));
    // The page's script fills in the selection after load ("aa" = two bookable nights).
    const nights = Math.round((Date.parse(site.departure_date) - Date.parse(site.arrival_date)) / DAY);
    const settle = Date.now() + 5000;
    let page = await snapshot();
    const ready = () => page.bookable && page.siteId === site.campsite_id && page.nights === nights
      && iso(Date.parse(`${page.arrival} UTC`) || 0) === site.arrival_date && page.selection?.length === nights && /^a+$/i.test(page.selection);
    while (!ready() && Date.now() < settle) { await sleep(50); page = await snapshot(); }
    if (page.captcha) return { status: 'CAPTCHA_REQUIRED' };
    if (!ready()) return safe({ status: 'SCHEMA_MISMATCH', detail: 'the page did not select the requested dates' });

    await driver.run(utahClickBook).catch(() => {}); // navigation may cut the call off
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const now = await snapshot().catch(() => null); // null while navigating
      if (now?.captcha) return { status: 'CAPTCHA_REQUIRED' };
      if (now?.login) return { status: 'AUTH_EXPIRED' };
      if (now?.fresh && now.error) {
        if (/has to be within|on or before/i.test(now.error)) return safe({ status: 'RELEASE_NOT_OPEN', detail: now.error });
        if (/not available|no longer|already|reserved/i.test(now.error)) return { status: 'SITE_UNAVAILABLE', detail: now.error };
        return { status: 'NEEDS_HUMAN', reason: `The site says: ${now.error}` };
      }
      if (now?.fresh && !now.bookable && now.held) return { status: 'CART_WON', cart_id: null };
      await sleep(100);
    }
    // Unknown result. Leave the page exactly as it is: navigating away could lose a hold.
    return { status: 'NEEDS_HUMAN', reason: 'CHECK_PAGE' };
  }

  return {
    name: 'utah',
    peek,
    async attemptAddToCart(site) {
      const started = Date.now();
      let result;
      // Every call after the click is caught inside attempt(), so a throw is always before it.
      try { result = await attempt(site); } catch (e) {
        result = { status: 'TRANSIENT_ERROR', cart_untouched: true, detail: String(e.message).split('\n')[0] };
      }
      return { ...result, latency_ms: Date.now() - started };
    },
    async checkCart() {
      try {
        await driver.navigate(`${base}/viewShoppingCart.do`);
        const page = await snapshot();
        if (page.login) return { state: 'unknown', reason: 'AUTH_EXPIRED' };
        if (page.cartEmpty) return { state: 'empty' };
        return page.cartItem ? { state: 'other' } : { state: 'unknown' };
      } catch (e) {
        return { state: 'unknown', reason: String(e.message).split('\n')[0] };
      }
    },
  };
}
