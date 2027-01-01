import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../extension/core/config.js';
import { parseAddToCart, contractProblems } from '../extension/core/adapter.js';
import { estimateOffset } from '../extension/core/clock.js';
import { autoPayProblems } from '../extension/core/checkout.js';
import { encode, decoder } from '../coordinator/framing.js';
import { rawConfig, config, contract, readJson } from './helpers.js';

const base = 'http://127.0.0.1:1';

test('example config is valid', () => {
  assert.equal(loadConfig(readJson('config/config.example.json')).checkout.mode, 'CART_ONLY');
});

test('config rejects bad ranks, naive time, un-opted AUTO_PAY, retries and secrets', () => {
  const raw = rawConfig(base, { mode: 'AUTO_PAY' });
  raw.campsite_shortlist[1].rank = 5;
  raw.target.release_time_iso = '2027-01-04T10:00:00';
  raw.checkout.auto_pay.allow_payment_retry_on_timeout = true;
  raw.checkout.auto_pay.card_number = '4';
  assert.throws(() => loadConfig(raw), (e) => ['contiguous', 'timezone', 'enabled = true', 'resubmitted', 'secrets'].every((s) => e.message.includes(s)));
});

test('live example contract is refused until filled in', () => {
  assert.ok(contractProblems(readJson('contracts/live.example.json')).length > 0);
  assert.deepEqual(contractProblems(contract), []);
});

test('error classification matrix', () => {
  const cls = (status, body = '', headers = {}) => parseAddToCart(contract, { status, body, headers }).status;
  assert.equal(cls(200, '{"cart":{"id":"c"}}'), 'CART_WON');
  assert.equal(cls(200, '{"ok":true}'), 'SCHEMA_MISMATCH');
  assert.equal(cls(200, 'not json'), 'SCHEMA_MISMATCH');
  assert.equal(cls(404), 'SCHEMA_MISMATCH');
  assert.equal(cls(409), 'SITE_UNAVAILABLE');
  assert.equal(cls(400, 'Dates not yet released'), 'RELEASE_NOT_OPEN');
  assert.equal(cls(401), 'AUTH_EXPIRED');
  assert.equal(cls(403), 'CAPTCHA_REQUIRED');
  assert.equal(cls(200, '<div class="captcha">', { 'content-type': 'text/html' }), 'CAPTCHA_REQUIRED');
  assert.equal(cls(503), 'TRANSIENT_ERROR');
  assert.equal(parseAddToCart(contract, { status: 429, headers: { 'retry-after': '2' } }).retry_after_ms, 2000);
});

test('clock offset converges from 1-second Date headers', () => {
  const trueOffset = 4321;
  const samples = Array.from({ length: 20 }, (_, i) => {
    const sent = 1_000_000 + i * 173;
    return { sent, received: sent + 20, date: Math.floor((sent + 10 + trueOffset) / 1000) * 1000 };
  });
  const { offset_ms, error_ms } = estimateOffset(samples);
  assert.ok(Math.abs(offset_ms - trueOffset) <= error_ms + 1 && error_ms < 150, `${offset_ms}±${error_ms}`);
});

test('AUTO_PAY assertions fail closed', () => {
  const c = config(base, { mode: 'AUTO_PAY', pay: { enabled: true, max_total_price_usd: 100 } });
  const site = c.campsite_shortlist[0];
  const order = { campsite_id: site.campsite_id, arrival_date: '2027-07-04', departure_date: '2027-07-07', total_price: 90 };
  assert.deepEqual(autoPayProblems(c, site, order), []);
  for (const bad of [{ total_price: 101 }, { total_price: undefined }, { arrival_date: '2027-07-05' }, { campsite_id: undefined }]) {
    assert.equal(autoPayProblems(c, site, { ...order, ...bad }).length, 1);
  }
});

test('native messaging frames survive chunking', () => {
  const got = [];
  const feed = decoder((m) => got.push(m));
  const bytes = Buffer.concat([encode({ a: 1 }), encode({ b: 'é' })]);
  for (const byte of bytes) feed(Buffer.from([byte]));
  assert.deepEqual(got, [{ a: 1 }, { b: 'é' }]);
});
