import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { startMock } from '../mock/server.js';
import { createUiRunner } from '../fallback/runner.js';
import { prefill, autoPay } from '../fallback/checkout.js';
import { runWaterfall } from '../extension/core/waterfall.js';
import { config } from './helpers.js';

let browser;
before(async () => { browser = await chromium.launch(); });
after(() => browser.close());

async function setup(scenario, options = {}, mockOptions = {}) {
  const mock = await startMock({ scenario, ...mockOptions });
  const c = config(mock.url, options);
  const page = await browser.newPage();
  await page.goto(mock.url);
  const runner = createUiRunner({ page, base: mock.url, config: c, timeoutMs: 3000 });
  const win = () => runWaterfall({ shortlist: c.campsite_shortlist, runner, config: c });
  const close = async () => { await page.close(); await mock.close(); };
  return { mock, page, config: c, win, close };
}
const stateDir = () => mkdtempSync(join(tmpdir(), 'campsite-'));

test('UI waterfall skips taken sites', async () => {
  const s = await setup('waterfall');
  const result = await s.win();
  assert.equal(result.site.rank, 3);
  assert.equal(s.mock.state.cart.length, 1);
  await s.close();
});

test('UI path waits for release', async () => {
  const s = await setup('not_open');
  assert.equal((await s.win()).site.rank, 1);
  await s.close();
});

test('PREFILL_AND_HOLD fills fields and never pays', async () => {
  const s = await setup('happy', { mode: 'PREFILL_AND_HOLD' });
  await s.win();
  await prefill({ page: s.page, base: s.mock.url, config: s.config });
  assert.equal(await s.page.inputValue('#people'), '4');
  assert.equal(await s.page.inputValue('#equipment'), 'TENT');
  assert.equal(await s.page.isChecked('#ack'), false);
  assert.equal(s.mock.state.payments, 0);
  await s.close();
});

const pay = { enabled: true, max_total_price_usd: 100 };

test('AUTO_PAY pays once, and a second call never resubmits', async () => {
  const s = await setup('happy', { mode: 'AUTO_PAY', pay });
  const { site } = await s.win();
  const args = { page: s.page, base: s.mock.url, config: s.config, site, stateDir: stateDir() };
  assert.equal((await autoPay(args)).status, 'PAID');
  assert.equal((await autoPay(args)).status, 'HELD_FOR_HUMAN');
  assert.equal(s.mock.state.payments, 1);
  await s.close();
});

test('AUTO_PAY aborts over the price cap', async () => {
  const s = await setup('happy', { mode: 'AUTO_PAY', pay }, { total: 250 });
  const { site } = await s.win();
  const out = await autoPay({ page: s.page, base: s.mock.url, config: s.config, site, stateDir: stateDir() });
  assert.equal(out.status, 'HELD_FOR_HUMAN');
  assert.equal(s.mock.state.payments, 0);
  await s.close();
});

test('AUTO_PAY timeout is ambiguous and not retried', async () => {
  const s = await setup('happy', { mode: 'AUTO_PAY', pay }, { payment: 'hang' });
  const { site } = await s.win();
  const out = await autoPay({ page: s.page, base: s.mock.url, config: s.config, site, stateDir: stateDir(), timeoutMs: 1500 });
  assert.equal(out.status, 'AMBIGUOUS_PAYMENT_STATE');
  assert.equal(s.mock.state.payments, 1);
  await s.close();
});
