// Playwright fallback runner: same runner interface as the fast path, DOM driven.
import { chromium } from 'playwright';
import { DEFAULT_UI } from './ui.js';

const re = (s) => new RegExp(s, 'i');

export function dateLabel(iso) {
  return new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
    .format(new Date(`${iso}T00:00:00Z`));
}

/** Attach to the user's running Chrome (shared session; no second login). */
export async function attach(cdpPort, base) {
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
  const context = browser.contexts()[0];
  const origin = new URL(base).origin;
  const page = context.pages().find((p) => p.url().startsWith(origin)) ?? await context.newPage();
  return { browser, page };
}

export function createUiRunner({ page, base, config, ui: overrides = {}, timeoutMs = 8000 }) {
  const ui = { ...DEFAULT_UI, ...overrides };
  const { target } = config;

  const captchaShown = () => page.locator('iframe[src*="captcha"][width]:visible, iframe[title*="challenge"]:visible, #captcha:visible').count();
  const loginShown = () => page.locator('input[type="password"]:visible').count();

  // The live calendar shows "Unavailable" until availability has loaded, so a negative
  // status only counts once it has held for `settle_ms`.
  async function settled(found, good) {
    const end = Date.now() + ui.settle_ms;
    let { label } = found;
    while (!re(good).test(label) && !re(ui.not_released).test(label) && Date.now() < end) {
      await page.waitForTimeout(100);
      label = await found.cell.getAttribute('aria-label');
    }
    return label;
  }

  async function dayCell(iso) {
    const cells = page.getByRole('button', { name: new RegExp(dateLabel(iso)) });
    for (let i = 0; i < 18; i++) {
      // Overflow days render twice; the one carrying a status is the real one.
      for (const cell of await cells.all()) {
        const label = await cell.getAttribute('aria-label');
        if (label && / - | selected/.test(label)) return { cell, label };
      }
      await page.getByRole('button', { name: re(ui.next_month) }).first().click({ timeout: 2000 });
    }
    return null;
  }

  async function attempt(site) {
    await page.goto(base + ui.campsite_path.replace('{campsite_id}', site.campsite_id), { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.getByRole('button', { name: re(ui.next_month) }).first().waitFor({ timeout: timeoutMs });
    if (await captchaShown()) return { status: 'CAPTCHA_REQUIRED' };

    const arrival = await dayCell(target.arrival_date);
    if (!arrival) return { status: 'SCHEMA_MISMATCH', detail: 'arrival date not found in calendar' };
    arrival.label = await settled(arrival, ui.available);
    if (re(ui.not_released).test(arrival.label)) return { status: 'RELEASE_NOT_OPEN' };
    if (!re(ui.available).test(arrival.label)) return { status: 'SITE_UNAVAILABLE' };
    await arrival.cell.click();

    const departure = await dayCell(target.departure_date);
    if (!departure) return { status: 'SCHEMA_MISMATCH', detail: 'departure date not found in calendar' };
    departure.label = await settled(departure, ui.checkout_ok);
    if (re(ui.not_released).test(departure.label)) return { status: 'RELEASE_NOT_OPEN' };
    if (!re(ui.checkout_ok).test(departure.label)) return { status: 'SITE_UNAVAILABLE' };
    await departure.cell.click();

    const add = page.getByRole('button', { name: re(ui.add_to_cart) }).first();
    await add.waitFor({ timeout: timeoutMs });
    if (await add.isDisabled()) return { status: 'SITE_UNAVAILABLE' };

    // From the click onward an unknown result is ambiguous: the waterfall verifies the cart.
    await add.click();
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (re(ui.success_url).test(new URL(page.url()).pathname)) return { status: 'CART_WON', cart_id: null };
      if (await captchaShown()) return { status: 'CAPTCHA_REQUIRED' };
      if (await loginShown()) return { status: 'AUTH_EXPIRED' };
      const alerts = (await page.getByRole('alert').allInnerTexts().catch(() => [])).join(' ');
      if (re(ui.unavailable_text).test(alerts)) return { status: 'SITE_UNAVAILABLE' };
      await page.waitForTimeout(50);
    }
    return { status: 'TRANSIENT_ERROR', detail: 'no visible result after Add to Cart' };
  }

  return {
    name: 'playwright',
    async attemptAddToCart(site) {
      const started = Date.now();
      let result;
      try { result = await attempt(site); } catch (e) {
        result = { status: 'TRANSIENT_ERROR', detail: e.message.split('\n')[0] };
      }
      return { ...result, latency_ms: Date.now() - started };
    },
    async checkCart(site) {
      try {
        await page.goto(base + ui.cart_path, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (await loginShown()) return { state: 'unknown', reason: 'AUTH_EXPIRED' };
          const text = await page.locator('body').innerText();
          if (re(ui.cart_empty_text).test(text)) return { state: 'empty' };
          const linked = await page.locator(`[href*="/campsites/${site.campsite_id}"], [data-campsite-id="${site.campsite_id}"]`).count();
          if (linked || (site.site_label && new RegExp(`\\b${site.site_label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text))) {
            return { state: 'holding', cart_id: null };
          }
          await page.waitForTimeout(100);
        }
        return { state: 'unknown' };
      } catch (e) {
        return { state: 'unknown', reason: e.message.split('\n')[0] };
      }
    },
  };
}
