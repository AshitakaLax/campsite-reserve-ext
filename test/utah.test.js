import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyStay, mountainMidnight, openingTime, parseCampsite } from '../extension/core/utah.js';
import { createSchedule, groupConfig, liveHold, nextGroup } from '../extension/core/schedule.js';

const at = (iso) => Date.parse(iso);

test('campsite page: days and booking window are read from the real markup', () => {
  const page = parseCampsite(`<strong>Status:</strong> Open<br><strong>Max Reservation Window:</strong> Sat May 01 2027</div>
    <div id='avail1' class='td status a sat slct' title='Available' data-auto-id='mday20270501'>
    <div id="avail2" class="td status b sun notranslate slct" title="x" data-auto-id="mday20270502">`);
  assert.deepEqual(page, { days: { '2027-05-01': 'a', '2027-05-02': 'b' }, window: '2027-05-01' });
  assert.deepEqual(parseCampsite('<html>maintenance</html>'), { days: {}, window: null });
});

test('stay status: X past the window is not open; X inside it is unavailable', () => {
  const c = (days, window = '2027-05-01') => classifyStay({ days, window }, '2027-05-01', '2027-05-03');
  assert.equal(c({ '2027-05-01': 'a', '2027-05-02': 'b' }), 'READY');
  assert.equal(c({ '2027-05-01': 'a', '2027-05-02': 'r' }), 'SITE_UNAVAILABLE');
  assert.equal(c({ '2027-05-01': 'x' }, '2027-04-30'), 'RELEASE_NOT_OPEN');
  assert.equal(c({ '2027-05-01': 'x' }), 'SITE_UNAVAILABLE');
  assert.equal(c({ '2027-05-01': 'r' }, '2027-04-30'), 'SITE_UNAVAILABLE');
  assert.equal(c({}), null);
});

test('opening time follows each site\'s own window, at Mountain midnight', () => {
  const now = at('2027-01-02T02:35:00Z'); // still Jan 1 in Utah
  assert.equal(openingTime('2027-05-01', '2027-05-01', now), null);
  assert.equal(openingTime('2027-05-02', '2027-05-01', now), at('2027-01-02T07:00:00Z'));
  assert.equal(openingTime('2027-05-20', '2027-05-01', now), at('2027-01-20T07:00:00Z'));
  assert.equal(openingTime('2027-12-15', '2027-12-01', now), at('2027-01-15T07:00:00Z')); // 11 months
  assert.equal(openingTime('2027-08-10', '2027-05-01', now), at('2027-04-10T06:00:00Z')); // daylight time
  assert.equal(openingTime('2027-07-01', '2027-05-01', now), at('2027-03-01T07:00:00Z'));
  // Feb 28 + 4 months is Jun 28, so Jun 29 and 30 first open on Mar 1.
  assert.equal(openingTime('2027-06-30', '2027-05-01', now), at('2027-03-01T07:00:00Z'));
  assert.equal(mountainMidnight('2027-03-14'), at('2027-03-14T07:00:00Z'));
  assert.equal(mountainMidnight('2027-03-15'), at('2027-03-15T06:00:00Z'));
});

test('websites never share a group; old entries count as Recreation.gov', () => {
  const release_time_iso = new Date(Date.now() + 1e6).toISOString();
  const make = (base, campsite_id) => createSchedule({ base, facility_id: '1', facility_name: 'P', campsite_id, site_label: 'S', arrival_date: '2027-07-31', nights: 1, release_time_iso }, []);
  const old = make('https://www.recreation.gov', '1');
  delete old.site;
  const list = [old, make('https://utahstateparks.reserveamerica.com', '2'), make('https://www.recreation.gov', '3')];
  assert.deepEqual(nextGroup(list).entries.map((s) => s.campsite_id), ['1', '3']);
  assert.equal(list[1].site, 'utah');
  assert.equal(groupConfig([list[1]]).timing.dry_run, false);
  assert.equal(liveHold([{ site: 'utah', hold_until: 10 }], 'utah', 5), true);
  assert.equal(liveHold([{ site: 'utah', hold_until: 10 }], 'recreation', 5), false);
});
