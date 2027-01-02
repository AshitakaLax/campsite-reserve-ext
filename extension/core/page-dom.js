// Functions that run inside the recreation.gov page. Each MUST be self-contained: its
// source is injected by the extension (chrome.scripting) or by Playwright (evaluate).

/** Pick the dates on a campsite page. Never touches the cart. */
export async function pageSelectDates({ arrival, departure, ui, timeoutMs }) {
  const re = (s) => new RegExp(s, 'i');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const end = Date.now() + timeoutMs;
  const labelOf = (e) => e.getAttribute('aria-label') ?? '';
  // Overflow days render twice; the one carrying a status is the real one.
  const day = (text) => [...document.querySelectorAll('[role="button"][aria-label]')]
    .find((e) => labelOf(e).includes(text) && / - | selected/.test(labelOf(e)));
  const button = (pattern) => [...document.querySelectorAll('button')]
    .find((e) => re(pattern).test(labelOf(e) || e.textContent.trim()) && e.getClientRects().length);
  const until = async (fn) => {
    for (;;) {
      const value = fn();
      if (value || Date.now() > end) return value;
      await wait(50);
    }
  };

  // The calendar shows "Unavailable" until availability has loaded, so a negative status
  // only counts once it has held for settle_ms.
  const pick = async (text, good) => {
    if (!(await until(() => button(ui.next_month)))) return { status: 'TRANSIENT_ERROR', detail: 'calendar did not load' };
    for (let i = 0; i < 18 && !day(text); i++) {
      button(ui.next_month)?.click();
      for (let t = 0; t < 10 && !day(text); t++) await wait(50);
    }
    if (!day(text)) return { status: 'SCHEMA_MISMATCH', detail: `${text} not found in calendar` };
    const settle = Date.now() + ui.settle_ms;
    while (day(text) && !re(good).test(labelOf(day(text))) && Date.now() < settle) await wait(50);
    const cell = day(text);
    if (!cell || !re(good).test(labelOf(cell))) return { status: 'DATE_NOT_SELECTABLE', detail: cell ? labelOf(cell) : text };
    cell.click();
    return null;
  };

  const problem = await pick(arrival, ui.available) ?? await pick(departure, ui.checkout_ok);
  if (problem) return problem;
  const add = await until(() => button(ui.add_to_cart));
  if (!add) return { status: 'SCHEMA_MISMATCH', detail: 'Add to Cart button not found' };
  await wait(50);
  // Both ends must really be selected, or we could book the wrong dates.
  if (![arrival, departure].every((d) => day(d) && / selected/.test(labelOf(day(d))))) {
    return { status: 'SCHEMA_MISMATCH', detail: 'dates did not stay selected' };
  }
  if (add.disabled) return { status: 'SITE_UNAVAILABLE', detail: 'Add to Cart is disabled' };
  return { status: 'READY' };
}

/** Click Add to Cart exactly once. */
export function pageClickAdd({ ui }) {
  const add = [...document.querySelectorAll('button')]
    .find((e) => new RegExp(ui.add_to_cart, 'i').test(e.getAttribute('aria-label') || e.textContent.trim()) && e.getClientRects().length);
  if (!add) return false;
  add.click();
  return true;
}

/** Snapshot of what the page is showing right now. */
export function pageState({ ui, campsiteId, siteLabel }) {
  const re = (s) => new RegExp(s, 'i');
  const visible = (selector) => [...document.querySelectorAll(selector)].some((e) => e.getClientRects().length > 0);
  const text = document.body?.innerText ?? '';
  const ids = [...document.querySelectorAll('[href*="/campsites/"], [data-campsite-id]')]
    .map((e) => e.getAttribute('data-campsite-id') ?? e.getAttribute('href').match(/campsites\/(\d+)/)?.[1]);
  const escaped = siteLabel?.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return {
    path: location.pathname,
    login: visible('input[type="password"]'),
    signedOut: visible(ui.login_link),
    // Every page carries a hidden, invisible-mode reCAPTCHA frame; only a shown one matters.
    captcha: [...document.querySelectorAll('iframe[src*="captcha"], iframe[title*="challenge"], #captcha')].some((e) => {
      const box = e.getBoundingClientRect();
      return !/size=invisible/.test(e.src ?? '') && getComputedStyle(e).visibility === 'visible' && box.width > 100 && box.height > 50 && box.bottom > 0;
    }),
    alerts: [...document.querySelectorAll('[role="alert"]')].map((e) => e.innerText).join(' '),
    cartEmpty: re(ui.cart_empty_text).test(text),
    hasSite: ids.includes(String(campsiteId)) || Boolean(escaped && re(`\\b${escaped}\\b`).test(text)),
    hasOther: ids.some((id) => id && id !== String(campsiteId)),
  };
}
