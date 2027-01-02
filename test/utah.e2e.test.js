// The real extension against a mock of Utah State Parks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { startUtahMock } from '../mock/utah.js';
import { openingTime } from '../extension/core/utah.js';

const extension = resolve('extension');
const addDays = (d, n) => new Date(Date.parse(d) + n * 86400000).toISOString().slice(0, 10);
const WINDOW = (() => { // today in Utah + 4 months, as the real site does
  const [y, m, d] = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Denver' }).format(new Date()).split('-').map(Number);
  return new Date(Date.UTC(y, m + 3, Math.min(d, new Date(Date.UTC(y, m + 4, 0)).getUTCDate()))).toISOString().slice(0, 10);
})();
const ARRIVAL = addDays(WINDOW, 1);

async function launch() {
  const context = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), 'campsite-utah-')), {
    channel: 'chromium', viewport: { width: 1200, height: 800 },
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  const id = new URL(worker.url()).host;
  const page = await context.newPage(); // any reply means the worker has finished starting
  await page.goto(`chrome-extension://${id}/schedules.html`);
  await page.evaluate(() => chrome.runtime.sendMessage({ type: 'schedule.clear', site: 'utah' }));
  await page.close();
  return { context, worker, id };
}
const stored = (worker) => worker.evaluate(async () => (await chrome.storage.local.get('schedules')).schedules ?? []);
async function until(fn, ms = 40000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value;
    assert.ok(Date.now() < end, 'timed out');
    await new Promise((r) => setTimeout(r, 200));
  }
}
const entry = (mock, campsite_id, over = {}) => ({
  id: campsite_id, site: 'utah', base: mock.url, facility_id: '342171', facility_name: 'Mock Park', campsite_id, site_label: `Site ${campsite_id}`,
  arrival_date: ARRIVAL, departure_date: addDays(ARRIVAL, 2), nights: 2, release_time_iso: new Date(Date.now() + 5000).toISOString(), status: 'SCHEDULED', ...over,
});
const seed = (worker, schedules) => worker.evaluate(async (list) => {
  await chrome.storage.local.set({ schedules: list });
  await chrome.alarms.create('schedule', { when: Date.now() });
}, schedules);
const settled = (worker) => until(async () => { const l = await stored(worker); return l.every((s) => !['SCHEDULED', 'RUNNING', 'WATCHING'].includes(s.status)) && l; });

async function withMock(options, body) {
  const mock = await startUtahMock({ window: WINDOW, ...options });
  const browser = await launch();
  try { await body({ mock, ...browser }); } finally { await browser.context.close(); await mock.close(); }
}

test('right-clicking X or the small a schedules it, in its own section', { timeout: 60000 }, () => withMock({}, async ({ mock, context, worker, id }) => {
  const page = await context.newPage();
  await page.goto(`${mock.url}/grid?start=${WINDOW}`); // A, then small a
  await page.locator('.td.status.b').first().click({ button: 'right' });
  await page.getByText('midnight Mountain Time').waitFor();
  await page.getByRole('button', { name: 'Schedule', exact: true }).click();
  await page.getByText('Scheduled. It will').waitFor();
  await page.goto(`${mock.url}/grid?start=${addDays(WINDOW, 14)}`); // all X
  await page.locator('.br').last().locator('.td.status.x').nth(2).click({ button: 'right' });
  await page.getByText('midnight Mountain Time').waitFor();
  if (process.env.SHOT_DIR) await page.screenshot({ path: join(process.env.SHOT_DIR, 'utah-panel.png') });
  await page.getByRole('button', { name: 'Schedule', exact: true }).click();
  await page.getByText('Scheduled. It will').waitFor();
  const list = await stored(worker);
  assert.deepEqual(list.map((s) => [s.site, s.facility_name, s.campsite_id, s.site_label, s.loop, s.arrival_date, Date.parse(s.release_time_iso)]), [
    ['utah', 'Mock Park', '6675', 'Site CC02', 'Chokecherry', ARRIVAL, openingTime(ARRIVAL, WINDOW)],
    ['utah', 'Mock Park', '6676', 'Site CC03', 'Chokecherry', addDays(WINDOW, 16), openingTime(addDays(WINDOW, 16), WINDOW)],
  ]);
  const view = await context.newPage();
  await view.goto(`chrome-extension://${id}/schedules.html`);
  await view.locator('#utah tbody tr').nth(1).waitFor();
  assert.equal(await view.locator('#recreation tbody tr').count(), 0);
  if (process.env.SHOT_DIR) await view.screenshot({ path: join(process.env.SHOT_DIR, 'utah-schedules.png'), fullPage: true });
  assert.equal(mock.state.posts, 0);
}));

test('opens late: books once, falls to the next site when taken, and never a third', { timeout: 60000 }, () => withMock({ afterBook: 'taken' }, async ({ mock, context, worker }) => {
  await seed(worker, [entry(mock, '6675'), entry(mock, '6676'), entry(mock, '6677')]);
  setTimeout(() => { mock.state.window = ARRIVAL; }, 8000); // 3 s after the scheduled time
  const list = await settled(worker);
  assert.deepEqual(list.map((s) => s.status), ['UNAVAILABLE', 'IN_CART', 'SKIPPED'], JSON.stringify(list));
  assert.deepEqual(mock.state.holds, [['6676', ARRIVAL, 2]]);
  assert.equal(mock.state.posts, 2);
  const tab = context.pages().find((p) => p.url().startsWith(mock.url));
  assert.match(tab.url(), /switchBookingAction/); // left on the order page
}));

test('a watched site is booked when it opens, and its alternatives are dropped', { timeout: 60000 }, () => withMock({}, async ({ mock, worker }) => {
  const past = { status: 'WATCHING', release_time_iso: new Date(Date.now() - 3600000).toISOString(), watch_until: Date.now() + 3600000 };
  mock.state.window = ARRIVAL;
  await seed(worker, [entry(mock, '6675', past), entry(mock, '6676', { ...past, next_check: Date.now() + 3600000 })]);
  const list = await settled(worker);
  assert.deepEqual(list.map((s) => s.status), ['IN_CART', 'SKIPPED'], JSON.stringify(list));
  assert.equal(mock.state.posts, 1);
}));

test('an unknown result stops everything and blocks a second hold', { timeout: 90000 }, () => withMock({ afterBook: 'strange' }, async ({ mock, worker }) => {
  mock.state.window = ARRIVAL;
  await seed(worker, [entry(mock, '6675'), entry(mock, '6676')]);
  let list = await settled(worker);
  assert.deepEqual(list.map((s) => [s.status, s.reason]), Array(2).fill(['NEEDS_YOU', 'CHECK_PAGE']));
  await seed(worker, [...list, entry(mock, '6677', { release_time_iso: new Date(Date.now() + 2000).toISOString() })]);
  list = await settled(worker);
  assert.deepEqual([list[2].status, list[2].reason], ['NEEDS_YOU', 'CART_NOT_EMPTY']);
  assert.equal(mock.state.posts, 1);
}));

test('signed out: stops before booking', { timeout: 60000 }, () => withMock({ signedIn: false }, async ({ mock, worker }) => {
  mock.state.window = ARRIVAL;
  await seed(worker, [entry(mock, '6675')]);
  const [s] = await settled(worker);
  assert.deepEqual([s.status, s.reason, mock.state.posts], ['NEEDS_YOU', 'AUTH_EXPIRED', 0]);
}));
