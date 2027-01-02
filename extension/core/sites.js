// The websites scheduled reservations support. Adding one means an entry here, a runner,
// and a grid adapter in content.js.
import { LIVE_BASE_URL } from './config.js';
import { UTAH_BASE_URL } from './utah.js';

export const WATCH_MS = 12 * 3_600_000;
const LOOPBACK = /^http:\/\/127\.0\.0\.1:\d+$/;

export const SITES = {
  recreation: {
    id: 'recreation',
    name: 'Recreation.gov',
    base: LIVE_BASE_URL,
    clockPath: '/api/accounts/status',
    timing: { release_not_open_retry_ms: 1000, max_release_wait_seconds: 120 },
    square: 'NR',
    help: 'On a campground\'s availability grid, right-click an NR square. The opening time is read from the site.',
    hold: 'The site is added to your cart. You then have 15 minutes to check out and pay.',
  },
  utah: {
    id: 'utah',
    name: 'Utah State Parks',
    base: UTAH_BASE_URL,
    clockPath: '/',
    timing: { release_not_open_retry_ms: 2000, max_release_wait_seconds: 180 },
    watch: true, // may open later than midnight
    stayOnPage: true,
    unknownCartOk: true,
    square: 'X or a',
    help: 'On a park\'s Date Range Availability grid, right-click an X, or a small a in a triangle. Dates open at midnight Mountain Time; if yours opens late, it is checked every minute for 12 hours.',
    hold: 'The dates are booked as far as the order page. Finish the details and pay there straight away: the site does not say how long it holds them. Dates usually open at midnight, so be at your computer.',
  },
};

/** The website for an origin. Loopback (tests) says which one it imitates. */
export function siteFor(base, claimed) {
  return Object.values(SITES).find((s) => s.base === base) ?? (LOOPBACK.test(base ?? '') ? SITES[claimed ?? 'recreation'] : undefined);
}
