import test from 'node:test';
import assert from 'node:assert/strict';
import { startMock } from '../mock/server.js';
import { pageRequest } from '../extension/core/request.js';
import { createFastRunner } from '../extension/core/fast-runner.js';
import { runWaterfall } from '../extension/core/waterfall.js';
import { runRelease } from '../extension/core/release.js';
import { buildHandoff } from '../extension/core/handoff.js';
import { config, contract } from './helpers.js';

globalThis.localStorage = { getItem: () => JSON.stringify({ access_token: 'mock-token' }) };

async function run(scenario, opts = {}) {
  const mock = await startMock({ scenario });
  const c = config(mock.url);
  const runner = createFastRunner({ contract, base: mock.url, config: c, send: pageRequest });
  const result = await runWaterfall({ shortlist: c.campsite_shortlist, runner, config: c, canEscalate: true, ...opts });
  await mock.close();
  return { result, attempts: mock.state.attempts, cart: mock.state.cart, config: c };
}

test('happy path wins rank 1', async () => {
  const { result, attempts } = await run('happy');
  assert.equal(result.outcome, 'CART_WON');
  assert.deepEqual(attempts, ['10001']);
});

test('waterfall stops at rank 3 and never touches rank 4', async () => {
  const { result, attempts } = await run('waterfall');
  assert.equal(result.site.rank, 3);
  assert.deepEqual(attempts, ['10001', '10002', '10003']);
});

test('not-yet-open stays on rank 1', async () => {
  const { result, attempts } = await run('not_open');
  assert.equal(result.site.rank, 1);
  assert.deepEqual(attempts, Array(4).fill('10001'));
});

test('429 honors Retry-After', async () => {
  const started = Date.now();
  const { result } = await run('rate_limit');
  assert.equal(result.outcome, 'CART_WON');
  assert.ok(Date.now() - started >= 1000);
});

test('malformed response escalates with the remaining shortlist', async () => {
  const { result, config: c } = await run('escalation');
  assert.equal(result.outcome, 'ESCALATE');
  assert.deepEqual(buildHandoff(c, result).remaining_shortlist.map((s) => s.rank), [2, 3, 4]);
});

test('a hold hidden behind a 502 is detected, not double-booked', async () => {
  const { result, attempts, cart } = await run('ghost_hold');
  assert.equal(result.outcome, 'CART_WON');
  assert.equal(attempts.length, 1);
  assert.equal(cart.length, 1);
});

for (const [scenario, reason] of [['captcha', 'CAPTCHA_REQUIRED'], ['auth', 'AUTH_EXPIRED']]) {
  test(`${scenario} stops immediately`, async () => {
    const { result, attempts } = await run(scenario);
    assert.equal(result.reason, reason);
    assert.equal(attempts.length, 1);
  });
}

test('release timeline fires at T-0, not before', async () => {
  const mock = await startMock();
  const c = config(mock.url, { releaseInMs: 1500 });
  const runner = createFastRunner({ contract, base: mock.url, config: c, send: pageRequest });
  const events = [];
  const result = await runRelease({
    config: c, runner, base: mock.url, log: (e) => events.push(e),
    clockSync: async () => ({ offset_ms: 0, error_ms: 0 }),
  });
  await mock.close();
  assert.equal(result.outcome, 'CART_WON');
  const fired = events.find((e) => e.event === 'FIRE');
  assert.ok(fired.offset_ms >= 0 && fired.offset_ms < 100, `fired at ${fired.offset_ms}`);
});
