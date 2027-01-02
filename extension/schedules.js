import { SITES } from './core/sites.js';
import { campsiteUrl } from './core/utah.js';

const $ = (id) => document.getElementById(id);
const LABELS = {
  SCHEDULED: 'Scheduled', RUNNING: 'Running', WATCHING: 'Not open yet, checking every minute', IN_CART: 'In your cart: finish checkout', UNAVAILABLE: 'Taken',
  SKIPPED: 'Skipped', NEEDS_YOU: 'Needs you', MISSED: 'Missed',
};
const REASONS = {
  AUTH_EXPIRED: 'You were signed out', CAPTCHA_REQUIRED: 'The site asked for a CAPTCHA', CART_NOT_EMPTY: 'Your cart was not empty',
  AMBIGUOUS_CART_STATE: 'Could not read your cart: check it', RELEASE_WINDOW_NEVER_OPENED: 'It never opened', RATE_LIMITED: 'The site asked us to slow down',
  CHECK_PAGE: 'Look at the booking page: it may be held',
  INTERRUPTED: 'The browser stopped mid-run: check your cart',
};

const sections = new Map(); // website id -> <section>
const send = async (message, site) => {
  const res = await chrome.runtime.sendMessage({ ...message, site });
  sections.get(site).querySelector('.message').textContent = res?.ok ? res.value ?? '' : res?.error ?? 'No reply from the extension';
};
const day = (iso) => new Date(`${iso}T00:00:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });

function countdown(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const d = Math.floor(s / 86400);
  const two = (n) => String(n).padStart(2, '0');
  return `${d ? `${d}d ` : ''}${two(Math.floor(s / 3600) % 24)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
}

// textContent only: names come from a web page.
function cell(row, text, detail) {
  const td = row.insertCell();
  td.append(text);
  if (detail) {
    const small = document.createElement('small');
    small.textContent = detail;
    td.append(small);
  }
  return td;
}

function button(text, title, onclick, disabled = false) {
  const b = document.createElement('button');
  Object.assign(b, { textContent: text, title, onclick, disabled });
  b.setAttribute('aria-label', title);
  return b;
}

const siteLink = (s) => (s.site === 'utah' ? campsiteUrl(s.base, s) : `${s.base}/camping/campsites/${encodeURIComponent(s.campsite_id)}`);

function renderSection(section, site, schedules) {
  const find = (selector) => section.querySelector(selector);
  const act = (message) => send(message, site);
  const order = (s) => (s.status === 'RUNNING' ? 0 : ['SCHEDULED', 'WATCHING'].includes(s.status) ? 1 : 2);
  const rows = schedules.map((s, i) => ({ s, i })).sort((a, b) => order(a.s) - order(b.s)
    || (order(a.s) === 2 ? Date.parse(b.s.release_time_iso) - Date.parse(a.s.release_time_iso) : Date.parse(a.s.release_time_iso) - Date.parse(b.s.release_time_iso))
    || a.i - b.i);
  find('.empty').hidden = rows.length > 0;
  find('table').hidden = rows.length === 0;
  find('.clear').hidden = !rows.some(({ s }) => order(s) === 2);
  const body = document.createElement('tbody');
  let previous = null;
  for (const { s } of rows) {
    const row = body.insertRow();
    row.dataset.status = s.status;
    const pending = s.status === 'SCHEDULED';
    const link = document.createElement('a');
    Object.assign(link, { href: siteLink(s), target: '_blank', rel: 'noopener', textContent: s.site_label });
    cell(row, link, s.facility_name);
    cell(row, `${day(s.arrival_date)} → ${day(s.departure_date)}`, `${s.nights} night${s.nights > 1 ? 's' : ''}`);
    const release = Date.parse(s.release_time_iso);
    cell(row, new Date(release).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }), pending ? 'x' : '');
    if (pending) Object.assign(row.cells[2].lastChild, { className: 'countdown', textContent: countdown(release - Date.now()) }).dataset.until = release;
    const status = cell(row, LABELS[s.status] ?? s.status, s.expires ? 'x' : REASONS[s.reason] ?? s.reason);
    if (s.expires) Object.assign(status.lastChild, { className: 'countdown', textContent: countdown(s.expires - Date.now()) }).dataset.until = s.expires;
    const actions = row.insertCell();
    const shares = pending && previous?.status === 'SCHEDULED' && previous.release_time_iso === s.release_time_iso;
    if (shares) actions.append(button('↑', `Try ${s.site_label} before ${previous.site_label}`, () => act({ type: 'schedule.up', id: s.id, before: previousId(rows, s) })));
    if (s.status !== 'RUNNING') {
      actions.append(button(order(s) === 1 ? 'Cancel' : 'Remove', `${order(s) === 1 ? 'Cancel' : 'Remove'} ${s.site_label}, ${s.arrival_date}`, () => act({ type: 'schedule.remove', id: s.id })));
    } else actions.append(button('Stop', `Stop ${s.site_label}`, () => act({ type: 'schedule.stop' })));
    previous = s;
  }
  find('table').tBodies[0].replaceWith(body);
}
async function render() {
  const { schedules = [] } = await chrome.storage.local.get('schedules');
  for (const [site, section] of sections) renderSection(section, site, schedules.filter((s) => (s.site ?? 'recreation') === site));
}
const previousId = (rows, s) => rows[rows.findIndex((r) => r.s.id === s.id) - 1].s.id;

for (const site of Object.values(SITES)) {
  const section = $('website').content.firstElementChild.cloneNode(true);
  section.id = site.id;
  const link = Object.assign(document.createElement('a'), { href: site.base, target: '_blank', rel: 'noopener', textContent: 'Open website' });
  section.querySelector('h2').append(site.name, link);
  section.querySelector('.hold').textContent = site.hold;
  section.querySelector('.empty').textContent = `Nothing scheduled. ${site.help}`;
  section.querySelector('.check').onclick = async () => {
    section.querySelector('.message').textContent = 'Checking your sign-in and cart…';
    await send({ type: 'schedule.check' }, site.id);
  };
  section.querySelector('.clear').onclick = () => send({ type: 'schedule.clear' }, site.id);
  sections.set(site.id, section);
  $('websites').append(section);
}
$('version').textContent = `Version ${chrome.runtime.getManifest().version}`;
chrome.storage.onChanged.addListener((changes) => { if (changes.schedules) render(); });
setInterval(() => document.querySelectorAll('.countdown').forEach((e) => { e.textContent = countdown(Number(e.dataset.until) - Date.now()); }), 1000);
render();
