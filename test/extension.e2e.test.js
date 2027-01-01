// Loads the real extension in Chromium and runs it against the mock, including the
// native-messaging handoff to Playwright over CDP.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';
import { startMock } from '../mock/server.js';
import { rawConfig, contract } from './helpers.js';

const extension = resolve('extension');
const work = mkdtempSync(join(tmpdir(), 'campsite-e2e-'));
process.env.CAMPSITE_STATE_DIR = join(work, 'state');

async function launch(profile, port) {
  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, `--remote-debugging-port=${port}`],
  });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  return { context, worker, id: new URL(worker.url()).host };
}

const until = async (fn, ms = 30000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await fn().catch(() => null);
    if (value) return value;
    assert.ok(Date.now() < end, 'timed out');
    await new Promise((r) => setTimeout(r, 200));
  }
};

test('standalone extension wins a cart hold', { timeout: 60000 }, async () => {
  const mock = await startMock({ scenario: 'waterfall' });
  const { context, id } = await launch(join(work, 'p1'), 9333);
  try {
    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${id}/popup.html`);
    const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
    assert.equal(await popup.textContent('#version'), `Version ${version}`);
    await popup.fill('#config', JSON.stringify(rawConfig(mock.url, { releaseInMs: 5000 })));
    await popup.fill('#contract', JSON.stringify(contract));
    await popup.click('#arm');
    await until(async () => (await popup.textContent('#status')).startsWith('CART_WON'));
    assert.deepEqual(mock.state.attempts, ['10001', '10002', '10003']);
  } finally {
    await context.close();
    await mock.close();
  }
});

async function hybrid({ name, port, scenario, mode }, check) {
  const mock = await startMock({ scenario });
  const profile = join(work, name);
  // First launch only to learn the extension ID for the native host manifest.
  const first = await launch(profile, port);
  await first.context.close();
  execFileSync(process.execPath, ['scripts/install-native-host.js', first.id, '--dir', join(profile, 'NativeMessagingHosts')]);

  const { startCoordinator } = await import('../coordinator/daemon.js');
  const raw = rawConfig(mock.url, { releaseInMs: 10000, mode });
  raw.fallback.single_session_cdp_port = port;
  const logDir = join(work, `logs-${name}`);
  const coordinator = await startCoordinator({ rawConfig: raw, contract, logDir, echo: false });
  const { context } = await launch(profile, port);
  const events = () => readdirSync(logDir).flatMap((f) => readFileSync(join(logDir, f), 'utf8').trim().split('\n').map(JSON.parse));
  try {
    const result = await Promise.race([
      coordinator.done,
      new Promise((_, reject) => setTimeout(() => reject(new Error(JSON.stringify(events(), null, 1))), 60000).unref()),
    ]);
    assert.equal(result.outcome, 'CART_WON', JSON.stringify(events(), null, 1));
    await check({ result, mock, events, context });
  } finally {
    await coordinator.close();
    await context.close();
    await mock.close();
    rmSync(join(profile, 'NativeMessagingHosts'), { recursive: true, force: true });
  }
}

test('hybrid: coordinator arms, extension escalates, Playwright finishes', { timeout: 90000 }, () =>
  hybrid({ name: 'p2', port: 9334, scenario: 'escalation' }, ({ result, mock, events }) => {
    assert.equal(result.site.rank, 2);
    assert.deepEqual(mock.state.attempts, ['10001', '10002', '10002']);
    assert.equal(mock.state.cart.length, 1);
    assert.ok(events().some((e) => e.event === 'HANDOFF' && e.reason === 'SCHEMA_MISMATCH'));
  }));

test('hybrid: fast-path win is prefilled over CDP without paying', { timeout: 90000 }, () =>
  hybrid({ name: 'p3', port: 9335, scenario: 'happy', mode: 'PREFILL_AND_HOLD' }, async ({ mock, events }) => {
    await until(async () => events().some((e) => e.event === 'PREFILLED' || e.event === 'CHECKOUT_ERROR'));
    const prefilled = events().find((e) => e.event === 'PREFILLED');
    assert.ok(prefilled?.filled.length >= 2, JSON.stringify(events(), null, 1));
    assert.equal(mock.state.payments, 0);
  }));
