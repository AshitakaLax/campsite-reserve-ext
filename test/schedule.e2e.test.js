// Right-click an NR square in the real extension, then let the scheduled run win the site.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { startMock } from '../mock/server.js';

const extension = resolve('extension');

async function launch() {
  const context = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), 'campsite-sched-')), {
    channel: 'chromium', viewport: { width: 1200, height: 800 },
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  return { context, worker, id: new URL(worker.url()).host };
}
const square = (page, site, day) => page.locator(`button[aria-label^="Jul ${day}, 2027 - Site ${site}"]`);
async function until(fn, ms = 40000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value;
    assert.ok(Date.now() < end, 'timed out');
    await new Promise((r) => setTimeout(r, 200));
  }
}
const stored = (worker) => worker.evaluate(async () => (await chrome.storage.local.get('schedules')).schedules ?? []);

test('right-click schedules a site, and the page lists, reorders and cancels', { timeout: 60000 }, async () => {
  const opensAt = Math.ceil((Date.now() + 3 * 86400000) / 60000) * 60000;
  const mock = await startMock({ opensAt });
  const { context, worker, id } = await launch();
  try {
    const page = await context.newPage();
    await page.goto(`${mock.url}/camping/campgrounds/233854/availability`);
    for (const site of ['040', '041']) {
      await square(page, site, 4).click({ button: 'right' });
      await page.getByText('Opening time read from Recreation.gov.').waitFor();
      await page.getByLabel('Nights').fill('2');
      await page.getByRole('button', { name: 'Schedule', exact: true }).click();
      await page.getByText('Scheduled. It will').waitFor();
      await page.getByRole('button', { name: 'Close', exact: true }).click();
      assert.equal(await page.getByText('check back on').count(), 0); // the site's dialog was closed
    }
    const list = await stored(worker);
    assert.deepEqual(list.map((s) => [s.campsite_id, s.site_label, s.facility_name, s.arrival_date, s.departure_date, s.status]), [
      ['10001', 'Site 040', 'Mock Campground', '2027-07-04', '2027-07-06', 'SCHEDULED'],
      ['10002', 'Site 041', 'Mock Campground', '2027-07-04', '2027-07-06', 'SCHEDULED'],
    ]);
    assert.equal(Date.parse(list[0].release_time_iso), opensAt);
    assert.ok(await worker.evaluate(async () => (await chrome.alarms.get('schedule'))?.scheduledTime) === opensAt - 600000);
    await page.locator('td[data-campsite-scheduled]').nth(1).waitFor();

    // An open date keeps the normal browser menu.
    await page.keyboard.press('Escape');
    await page.locator('td.available button').first().click({ button: 'right' });
    await page.waitForTimeout(300);
    assert.equal(await page.locator('#campsite-reserve-panel').count(), 0);

    const view = await context.newPage();
    await view.goto(`chrome-extension://${id}/schedules.html`);
    await view.locator('tbody tr').nth(1).waitFor();
    if (process.env.SHOT_DIR) await view.screenshot({ path: join(process.env.SHOT_DIR, 'schedules.png') });
    await view.getByRole('button', { name: 'Try Site 041 before Site 040' }).click();
    await until(async () => (await stored(worker))[0].site_label === 'Site 041');
    await view.getByRole('button', { name: /^Cancel Site 041/ }).click();
    await until(async () => (await stored(worker)).length === 1);
    await until(async () => (await view.locator('tbody tr').count()) === 1);
    assert.deepEqual(mock.state.attempts, []);
    if (process.env.SHOT_DIR) {
      await square(page, '041', 5).click({ button: 'right' });
      await page.getByText('Opening time read').waitFor();
      await page.screenshot({ path: join(process.env.SHOT_DIR, 'panel.png') });
    }
  } finally {
    await context.close();
    await mock.close();
  }
});

test('two tabs scheduling the same square store it once', { timeout: 60000 }, async () => {
  const mock = await startMock();
  const { context, worker } = await launch();
  try {
    const tabs = [await context.newPage(), await context.newPage()];
    for (const page of tabs) {
      await page.goto(`${mock.url}/camping/campgrounds/233854/availability`);
      await square(page, '040', 4).click({ button: 'right' });
      await page.getByText('Opening time read from Recreation.gov.').waitFor();
    }
    await Promise.all(tabs.map((p) => p.evaluate(() => document.querySelector('#campsite-reserve-panel').shadowRoot.querySelector('form').requestSubmit())));
    await Promise.all(tabs.map((p) => p.getByText(/Scheduled. It will|already scheduled/).waitFor()));
    assert.equal((await stored(worker)).length, 1);
  } finally {
    await context.close();
    await mock.close();
  }
});

test('a scheduled site is added to the cart once it opens', { timeout: 60000 }, async () => {
  const mock = await startMock({ scenario: 'not_open' }); // opens a moment late
  const { context, worker, id } = await launch();
  try {
    const page = await context.newPage();
    await page.goto(`${mock.url}/camping/campgrounds/233854/availability`);
    const release = new Date(Date.now() + 6000).toISOString();
    // Sub-minute times cannot be typed into the panel, so send what it would send.
    const view = await context.newPage();
    await view.goto(`chrome-extension://${id}/schedules.html`);
    await worker.evaluate(async ([base, release_time_iso]) => {
      const entry = (campsite_id, site_label) => ({
        id: campsite_id, base, facility_id: '233854', facility_name: 'Mock', campsite_id, site_label, arrival_date: '2027-07-04', departure_date: '2027-07-06',
        nights: 2, release_time_iso, status: 'SCHEDULED',
      });
      await chrome.storage.local.set({ schedules: [entry('10001', 'Site 040'), entry('10002', 'Site 041')] });
      await chrome.alarms.create('schedule', { when: Date.now() });
    }, [mock.url, release]);
    const list = await until(async () => { const l = await stored(worker); return l.every((s) => !['SCHEDULED', 'RUNNING'].includes(s.status)) && l; });
    assert.deepEqual(list.map((s) => s.status), ['IN_CART', 'SKIPPED'], JSON.stringify(list));
    assert.deepEqual(mock.state.cart.map((c) => [c.campsite_id, c.arrival, c.departure]), [['10001', '2027-07-04', '2027-07-06']]);
    assert.equal(mock.state.payments, 0);
    await view.getByText('In your cart').waitFor();
  } finally {
    await context.close();
    await mock.close();
  }
});
