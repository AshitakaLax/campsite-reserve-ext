import test from 'node:test';
import assert from 'node:assert/strict';
import { createSchedule, nextGroup, groupResults, groupConfig } from '../extension/core/schedule.js';
import { classifyAvailability } from '../extension/core/dom-runner.js';
import { syncClock } from '../extension/core/clock.js';

const input = (over = {}) => ({
  base: 'https://www.recreation.gov', facility_id: '233854', facility_name: 'Willow Flat', campsite_id: '42316', site_label: 'Site 035',
  arrival_date: '2027-07-31', nights: 2, release_time_iso: new Date(Date.now() + 1e6).toISOString(), ...over,
});

test('schedule computes departure and rejects bad input and duplicates', () => {
  const entry = createSchedule(input(), []);
  assert.equal(entry.departure_date, '2027-08-02');
  assert.throws(() => createSchedule(input(), [entry]), /already scheduled/);
  for (const bad of [{ nights: 0 }, { nights: 15 }, { base: 'https://evil.example' }, { campsite_id: 'x' }, { arrival_date: 'x' },
    { release_time_iso: '' }, { release_time_iso: '2020-01-01T00:00:00Z' }]) {
    assert.throws(() => createSchedule(input(bad), []), undefined, JSON.stringify(bad));
  }
});

test('sites opening together form one ranked group; at most one is held', () => {
  const release_time_iso = new Date(Date.now() + 1e6).toISOString();
  const make = (campsite_id, over = {}) => createSchedule(input({ campsite_id, release_time_iso, ...over }), []);
  const list = [make('9', { release_time_iso: new Date(Date.now() + 9e6).toISOString() }), make('1'), make('2'), make('3')];
  const { entries } = nextGroup(list);
  assert.deepEqual(entries.map((e) => e.campsite_id), ['1', '2', '3']);
  assert.deepEqual(groupConfig(entries).campsite_shortlist.map((s) => s.rank), [1, 2, 3]);
  assert.equal(groupConfig(entries).checkout.mode, 'CART_ONLY');
  const status = (r) => groupResults(entries, r, 1).map((x) => x.status);
  assert.deepEqual(status({ outcome: 'CART_WON', index: 1 }), ['UNAVAILABLE', 'IN_CART', 'SKIPPED']);
  assert.deepEqual(status({ outcome: 'PAUSED', index: 1, reason: 'AUTH_EXPIRED' }), ['UNAVAILABLE', 'NEEDS_YOU', 'NEEDS_YOU']);
  assert.deepEqual(status({ outcome: 'ABORTED', index: 3, reason: 'ALL_SHORTLIST_SITES_EXHAUSTED' }), Array(3).fill('UNAVAILABLE'));
});

test('availability feed: Open and NYR arrivals are not open yet', () => {
  const classify = (a, b) => classifyAvailability({ availability: { availabilities: { '2027-07-01T00:00:00Z': a, '2027-07-02T00:00:00Z': b } } }, '2027-07-01', '2027-07-03');
  assert.equal(classify('Available', 'Open'), 'READY');
  assert.equal(classify('Open', 'Open'), 'RELEASE_NOT_OPEN');
  assert.equal(classify('NYR', 'NYR'), 'RELEASE_NOT_OPEN');
  assert.equal(classify('Available', 'Reserved'), 'SITE_UNAVAILABLE');
  assert.equal(classify('Reserved', 'Open'), 'SITE_UNAVAILABLE');
  assert.equal(classifyAvailability({}, '2027-07-01', '2027-07-03'), null);
});

test('clock sync ignores cached Date headers', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    const cached = urls.length % 2 === 0;
    return { headers: new Headers({ date: new Date(Date.now() - (cached ? 180_000 : 0)).toUTCString(), ...(cached ? { age: '180' } : {}) }) };
  };
  const sync = await syncClock('http://x/', { samples: 8, spacingMs: 130, fetchImpl });
  assert.equal(sync.samples, 4);
  assert.equal(new Set(urls).size, 8);
  assert.ok(Math.abs(sync.offset_ms) <= 600, String(sync.offset_ms));
});

test('one site with two arrival dates opening together is a valid group', () => {
  const release_time_iso = new Date(Date.now() + 1e6).toISOString();
  const first = createSchedule(input({ release_time_iso }), []);
  const second = createSchedule(input({ release_time_iso, arrival_date: '2027-08-01' }), [first]);
  const list = groupConfig(nextGroup([first, second]).entries).campsite_shortlist;
  assert.deepEqual(list.map((s) => s.arrival_date), ['2027-07-31', '2027-08-01']);
});
