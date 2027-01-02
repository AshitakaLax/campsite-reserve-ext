const $ = (id) => document.getElementById(id);
const LABELS = {
  SCHEDULED: 'Scheduled', RUNNING: 'Running', IN_CART: 'In your cart: finish checkout', UNAVAILABLE: 'Taken',
  SKIPPED: 'Skipped', NEEDS_YOU: 'Needs you', MISSED: 'Missed',
};
const REASONS = {
  AUTH_EXPIRED: 'You were signed out', CAPTCHA_REQUIRED: 'The site asked for a CAPTCHA', CART_NOT_EMPTY: 'Your cart was not empty',
  AMBIGUOUS_CART_STATE: 'Could not read your cart: check it', RELEASE_WINDOW_NEVER_OPENED: 'It never opened', RATE_LIMITED: 'The site asked us to slow down',
  INTERRUPTED: 'The browser stopped mid-run: check your cart',
};

const send = async (message) => {
  const res = await chrome.runtime.sendMessage(message);
  $('message').textContent = res?.ok ? res.value ?? '' : res?.error ?? 'No reply from the extension';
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

async function render() {
  const { schedules = [] } = await chrome.storage.local.get('schedules');
  const order = (s) => (s.status === 'RUNNING' ? 0 : s.status === 'SCHEDULED' ? 1 : 2);
  const rows = schedules.map((s, i) => ({ s, i })).sort((a, b) => order(a.s) - order(b.s)
    || (order(a.s) === 2 ? Date.parse(b.s.release_time_iso) - Date.parse(a.s.release_time_iso) : Date.parse(a.s.release_time_iso) - Date.parse(b.s.release_time_iso))
    || a.i - b.i);
  $('empty').hidden = rows.length > 0;
  $('table').hidden = rows.length === 0;
  $('clear').hidden = !rows.some(({ s }) => order(s) === 2);
  const body = document.createElement('tbody');
  let previous = null;
  for (const { s } of rows) {
    const row = body.insertRow();
    row.dataset.status = s.status;
    const pending = s.status === 'SCHEDULED';
    const link = document.createElement('a');
    Object.assign(link, { href: `${s.base}/camping/campsites/${encodeURIComponent(s.campsite_id)}`, target: '_blank', rel: 'noopener', textContent: s.site_label });
    cell(row, link, s.facility_name);
    cell(row, `${day(s.arrival_date)} → ${day(s.departure_date)}`, `${s.nights} night${s.nights > 1 ? 's' : ''}`);
    const release = Date.parse(s.release_time_iso);
    cell(row, new Date(release).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }), pending ? 'x' : '');
    if (pending) Object.assign(row.cells[2].lastChild, { className: 'countdown', textContent: countdown(release - Date.now()) }).dataset.until = release;
    const status = cell(row, LABELS[s.status] ?? s.status, s.status === 'IN_CART' ? 'x' : REASONS[s.reason] ?? s.reason);
    if (s.status === 'IN_CART') Object.assign(status.lastChild, { className: 'countdown', textContent: countdown(s.expires - Date.now()) }).dataset.until = s.expires;
    const actions = row.insertCell();
    const shares = pending && previous?.status === 'SCHEDULED' && previous.release_time_iso === s.release_time_iso;
    if (shares) actions.append(button('↑', `Try ${s.site_label} before ${previous.site_label}`, () => send({ type: 'schedule.up', id: s.id, before: previousId(rows, s) })));
    if (s.status !== 'RUNNING') {
      actions.append(button(pending ? 'Cancel' : 'Remove', `${pending ? 'Cancel' : 'Remove'} ${s.site_label}, ${s.arrival_date}`, () => send({ type: 'schedule.remove', id: s.id })));
    } else actions.append(button('Stop', `Stop ${s.site_label}`, () => send({ type: 'schedule.stop' })));
    previous = s;
  }
  $('table').tBodies[0].replaceWith(body);
}
const previousId = (rows, s) => rows[rows.findIndex((r) => r.s.id === s.id) - 1].s.id;

$('check').onclick = async () => {
  $('message').textContent = 'Checking your sign-in and cart…';
  await send({ type: 'schedule.check' });
};
$('clear').onclick = () => send({ type: 'schedule.clear' });
$('version').textContent = `Version ${chrome.runtime.getManifest().version}`;
chrome.storage.onChanged.addListener((changes) => { if (changes.schedules) render(); });
setInterval(() => document.querySelectorAll('.countdown').forEach((e) => { e.textContent = countdown(Number(e.dataset.until) - Date.now()); }), 1000);
render();
