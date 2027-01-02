// Scheduled reservations: pure data rules, no chrome APIs.
import { loadConfig } from './config.js';
import { SITES, siteFor } from './sites.js';

export const PENDING = 'SCHEDULED';
export const WATCHING = 'WATCHING'; // opened late or not at all: re-checked every minute
export const LATE_GRACE_MS = 10 * 60_000; // still worth trying this long after release
/** When an entry should run next: its release, or sooner/later if watching found it open. */
export const dueAt = (s) => s.due_at ?? Date.parse(s.release_time_iso);

const addDays = (iso, days) => new Date(Date.parse(iso) + days * 86_400_000).toISOString().slice(0, 10);

/** Validates untrusted input from the page and returns a new schedule entry. */
export function createSchedule(input, existing, now = Date.now()) {
  const nights = Number(input.nights);
  const website = siteFor(input.base, input.site);
  if (!website) throw new Error('This website is not supported');
  if (!Number.isInteger(nights) || nights < 1 || nights > 14) throw new Error('Nights must be between 1 and 14');
  const release = Date.parse(input.release_time_iso);
  if (!Number.isFinite(release)) throw new Error('Enter the date and time the site opens');
  if (release <= now) throw new Error('That opening time has already passed');
  const text = (v) => String(v ?? '').trim().slice(0, 120);
  const entry = {
    id: crypto.randomUUID(),
    site: website.id,
    base: input.base,
    facility_id: String(input.facility_id),
    facility_name: text(input.facility_name),
    campsite_id: String(input.campsite_id),
    site_label: text(input.site_label),
    loop: text(input.loop),
    arrival_date: input.arrival_date,
    departure_date: /^\d{4}-\d{2}-\d{2}$/.test(input.arrival_date ?? '') ? addDays(input.arrival_date, nights) : '',
    nights,
    release_time_iso: new Date(release).toISOString(),
    created_at: now,
    status: PENDING,
  };
  groupConfig([entry]); // throws on bad ids or dates
  if (existing.some((s) => [PENDING, WATCHING].includes(s.status) && s.base === entry.base && s.campsite_id === entry.campsite_id && s.arrival_date === entry.arrival_date)) {
    throw new Error('This site and arrival date is already scheduled');
  }
  return entry;
}

const siteOf = (s) => s.site ?? 'recreation'; // entries from before 1.2.0 have none

/** Earliest pending release, with every entry that shares it, in list (priority) order. */
export function nextGroup(list) {
  const pending = list.filter((s) => s.status === PENDING);
  if (!pending.length) return null;
  const release = Math.min(...pending.map(dueAt));
  const first = pending.find((s) => dueAt(s) === release);
  return { release, entries: pending.filter((s) => dueAt(s) === release && s.base === first.base && siteOf(s) === siteOf(first)) };
}

export function groupConfig(entries) {
  const [first] = entries;
  const website = SITES[siteOf(first)];
  const live = first.base === website.base;
  return loadConfig({
    target: { facility_id: first.facility_id, arrival_date: first.arrival_date, departure_date: first.departure_date, release_time_iso: new Date(dueAt(first)).toISOString() },
    campsite_shortlist: entries.map((s, i) => ({ ...s, rank: i + 1 })),
    timing: { dry_run: !live, ...(live ? {} : { dry_run_base_url: first.base }), ...website.timing },
    checkout: { mode: 'CART_ONLY' },
  });
}

/** A hold (or possible hold) on this website that the user may still be paying for. */
export const liveHold = (list, site, now = Date.now()) => list.some((s) => siteOf(s) === site && s.hold_until > now);

/** What each entry in a finished group becomes. At most one is ever held. */
export function groupResults(entries, result, expires) {
  return entries.map((entry, i) => {
    if (result.reason === 'DISARMED') return { id: entry.id, status: 'SKIPPED', reason: 'Stopped by you' };
    if (i < result.index || result.reason === 'ALL_SHORTLIST_SITES_EXHAUSTED') return { id: entry.id, status: 'UNAVAILABLE' };
    if (result.outcome === 'CART_WON') {
      return i === result.index ? { id: entry.id, status: 'IN_CART', expires } : { id: entry.id, status: 'SKIPPED', reason: 'Another site was held' };
    }
    return { id: entry.id, status: 'NEEDS_YOU', reason: result.reason };
  });
}
