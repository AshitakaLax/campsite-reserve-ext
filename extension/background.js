import { loadConfig, baseUrl, LIVE_BASE_URL } from './core/config.js';
import { contractProblems } from './core/adapter.js';
import { pageRequest } from './core/request.js';
import { createFastRunner } from './core/fast-runner.js';
import { runRelease } from './core/release.js';
import { buildHandoff } from './core/handoff.js';
import { holdExpiresAt } from './core/checkout.js';
import { createDomRunner } from './core/dom-runner.js';
import { createUtahRunner, campsiteUrl, parseCampsite, openingTime } from './core/utah.js';
import { SITES, WATCH_MS } from './core/sites.js';
import { createSchedule, nextGroup, groupConfig, groupResults, liveHold, dueAt, PENDING, WATCHING, LATE_GRACE_MS } from './core/schedule.js';
import { findUpdate } from './core/update.js';

const HOST = 'com.campsite_reserve.coordinator';
const LEAD_MS = 10 * 60_000;
let port = null;
// The single execution lock for this profile: { controller, kind: 'armed' | 'schedule' | 'check' }.
let active = null;

const setStatus = async (status, extra = {}) => {
  await chrome.storage.local.set({ status: { status, at: Date.now(), ...extra } });
  send({ type: 'status', status, ...extra });
};

function send(message) {
  try { port?.postMessage(message); return port !== null; } catch { return false; }
}

const log = async (record) => {
  const entry = { ts: new Date().toISOString(), ...record };
  send({ type: 'log', record: entry });
  const { events = [] } = await chrome.storage.session.get('events');
  await chrome.storage.session.set({ events: [...events, entry].slice(-200) });
};

function connect() {
  if (port) return;
  try {
    port = chrome.runtime.connectNative(HOST);
  } catch { return; }
  port.onMessage.addListener((m) => {
    if (m.type === 'arm') arm(m.config, m.contract).catch((e) => setStatus('ERROR', { error: e.message }));
    if (m.type === 'disarm') disarm();
  });
  port.onDisconnect.addListener(() => { void chrome.runtime.lastError; port = null; });
  send({ type: 'hello', version: chrome.runtime.getManifest().version });
}

async function notify(title, message, config) {
  await chrome.notifications.create({ type: 'basic', iconUrl: 'icon.png', title, message, requireInteraction: true, priority: 2 });
  if (config?.checkout.cart_only.sound_alert) {
    try {
      if (!(await chrome.offscreen.hasDocument())) {
        await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['AUDIO_PLAYBACK'], justification: 'Cart hold alert' });
      }
      await chrome.runtime.sendMessage({ type: 'beep' });
    } catch { /* sound is best effort */ }
  }
}

/** The one recreation.gov tab we drive (never open a second one). */
async function siteTab(base) {
  const url = new URL(base);
  const tabs = await chrome.tabs.query({ url: `${url.protocol}//${url.hostname}/*` });
  const existing = tabs.find((t) => new URL(t.url).origin === url.origin);
  if (tabs.length > 1) await log({ event: 'WARNING_MULTIPLE_TABS', count: tabs.length });
  const tab = existing ?? await chrome.tabs.create({ url: `${base}/`, active: true });
  await loaded(tab.id);
  return tab;
}

async function loaded(tabId) {
  for (let i = 0; i < 100; i++) {
    if ((await chrome.tabs.get(tabId)).status === 'complete') return;
    await new Promise((r) => setTimeout(r, 100));
  }
}

const inPage = (tabId) => async (request) => {
  const [frame] = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: pageRequest, args: [request] });
  return frame.result ?? { error: 'INJECTION_FAILED' };
};

async function arm(rawConfig, contract) {
  const config = loadConfig(rawConfig);
  if (active && active.kind !== 'armed') throw new Error('A scheduled reservation is running');
  disarm();
  await chrome.storage.local.set({ armed: { config: rawConfig, contract: contract ?? null } });
  const release = Date.parse(config.target.release_time_iso);
  if (release - Date.now() > LEAD_MS) {
    // Service workers do not survive for days; an alarm wakes us at T-10m.
    await chrome.alarms.create('release', { when: release - LEAD_MS });
    await setStatus('SCHEDULED', { release });
  } else {
    execute().catch((e) => setStatus('ERROR', { error: e.message }));
  }
}

function disarm() {
  if (active?.kind === 'armed') {
    active.controller.abort();
    active = null;
  }
  chrome.alarms.clear('release');
  chrome.storage.local.remove('armed');
  setStatus('IDLE');
}

async function execute() {
  if (active) {
    if (active.kind !== 'armed') await setStatus('ERROR', { error: 'A scheduled reservation was already running' });
    return;
  }
  const lock = (active = { controller: new AbortController(), kind: 'armed' });
  const { controller } = lock;
  const { armed } = await chrome.storage.local.get('armed');
  if (!armed) { active = null; return; }
  connect();
  const config = loadConfig(armed.config);
  const base = baseUrl(config);
  const canEscalate = config.fallback.enable_playwright_fallback && port !== null;
  const usable = contractProblems(armed.contract).length === 0;
  const keepAlive = setInterval(() => { chrome.runtime.getPlatformInfo(); send({ type: 'heartbeat' }); }, 10_000);

  try {
    if (!usable && !canEscalate) {
      await setStatus('ERROR', { error: `Cannot arm: ${contractProblems(armed.contract).join('; ')}, and no coordinator for Playwright fallback` });
      return;
    }
    const tab = await siteTab(base);
    const runner = usable ? createFastRunner({ contract: armed.contract, base, config, send: inPage(tab.id) }) : null;
    await setStatus('ARMED', { release: Date.parse(config.target.release_time_iso) });

    const result = await runRelease({
      config, runner, base, log, canEscalate, signal: controller.signal,
      hooks: { warn: (reason) => notify('Campsite Reserve: check before release', reason, config) },
    });
    if (controller.signal.aborted) return;
    await chrome.storage.local.remove('armed'); // one run per arm; never re-fire
    await finish(result, config, tab);
  } finally {
    clearInterval(keepAlive);
    if (active === lock) active = null;
  }
}

// ---- Scheduled reservations (right-click an NR square) ----

let storeQueue = Promise.resolve();
/** Serialized read-modify-write, so the page and a run cannot overwrite each other. */
function updateSchedules(change) {
  const next = storeQueue.then(async () => {
    const { schedules = [] } = await chrome.storage.local.get('schedules');
    const updated = await change(schedules);
    if (updated) await chrome.storage.local.set({ schedules: updated });
  });
  storeQueue = next.catch(() => {});
  return next;
}
const applyResults = (results) => updateSchedules((list) => list.map((s) => ({ ...s, ...results.find((r) => r.id === s.id) })));

const navigateTab = (tabId) => async (url) => {
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { stop(); reject(new Error('page load timed out')); }, 10_000);
    const stop = () => { clearTimeout(timer); chrome.tabs.onUpdated.removeListener(listener); };
    const listener = (id, info) => { if (id === tabId && info.status === 'complete') { stop(); resolve(); } };
    chrome.tabs.onUpdated.addListener(listener);
  });
  done.catch(() => {});
  await chrome.tabs.update(tabId, { url });
  await done;
};

function pageDriver(tabId) {
  return {
    navigate: navigateTab(tabId),
    async run(func, arg) {
      const [frame] = await chrome.scripting.executeScript({ target: { tabId }, func, args: arg === undefined ? [] : [arg] });
      if (frame?.result === undefined || frame.result === null) throw new Error('page went away');
      return frame.result;
    },
  };
}

async function focusTab(tab) {
  await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
}

/** A public page, read without the user's session so nothing in their tab changes. */
async function fetchPage(url) {
  const res = await fetch(url, { credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(15_000) });
  const wait = Number(res.headers.get('retry-after'));
  return { status: res.status, body: await res.text(), retryAfterMs: wait > 0 ? wait * 1000 : undefined };
}

function createRunner(website, { base, config, tab }) {
  const driver = tab && pageDriver(tab.id);
  return website.id === 'utah' ? createUtahRunner({ driver, base, fetchPage }) : createDomRunner({ driver, base, config });
}

/** What to do with sites that did not open on time: keep checking them for 12 hours. */
const watchPatch = (s) => ({ id: s.id, status: WATCHING, due_at: undefined, reason: undefined, watch_until: s.watch_until ?? Date.parse(s.release_time_iso) + WATCH_MS, next_check: 0 });

let watchRunning = false;
/** One background read per watched site per minute. The tab is only used once a site opens. */
async function watchOnce() {
  if (active || watchRunning) return;
  watchRunning = true;
  try {
    const { schedules = [] } = await chrome.storage.local.get('schedules');
    const now = Date.now();
    const results = [];
    for (const s of schedules.filter((x) => x.status === WATCHING && (x.next_check ?? 0) <= now)) {
      if (liveHold(schedules, s.site)) continue; // never work towards a second hold
      if (now > s.watch_until) {
        results.push({ id: s.id, status: 'NEEDS_YOU', reason: 'RELEASE_WINDOW_NEVER_OPENED' });
        continue;
      }
      const seen = await createRunner(SITES[s.site], { base: s.base }).peek(s).catch(() => ({ status: 'TRANSIENT_ERROR' }));
      await log({ event: 'WATCH', site_id: s.campsite_id, class: seen.status });
      if (seen.status === 'READY') results.push({ id: s.id, status: PENDING, due_at: now });
      else if (seen.status === 'SITE_UNAVAILABLE') results.push({ id: s.id, status: 'UNAVAILABLE' });
      else results.push({ id: s.id, next_check: now + (['RATE_LIMITED', 'CAPTCHA_REQUIRED'].includes(seen.status) ? 5 : 1) * 60_000 - 5000 });
    }
    // Only touch entries that are still being watched: the user may have cancelled one.
    if (results.length) {
      await updateSchedules((list) => list.map((s) => (s.status === WATCHING ? { ...s, ...results.find((r) => r.id === s.id) } : s)));
    }
  } finally { watchRunning = false; }
}

/** Starts the next group once it is within 10 minutes; otherwise sets an alarm for it. */
async function tick() {
  if (active) return;
  await watchOnce();
  const { schedules = [] } = await chrome.storage.local.get('schedules');
  const group = nextGroup(schedules);
  if (!group || active) return;
  const now = Date.now();
  if (now > group.release + LATE_GRACE_MS) {
    if (SITES[group.entries[0].site]?.watch && now < group.release + WATCH_MS) {
      await applyResults(group.entries.map(watchPatch)); // late, but it may still be free
      return tick();
    }
    await applyResults(group.entries.map((s) => ({ id: s.id, status: 'MISSED', reason: 'The browser was not running' })));
    await notify('Missed a scheduled reservation', group.entries.map((s) => s.site_label).join(', '));
    return tick();
  }
  if (group.release - now > LEAD_MS) {
    await chrome.alarms.create('schedule', { when: group.release - LEAD_MS });
    return;
  }
  await runGroup();
}

async function runGroup() {
  if (active) return;
  const lock = (active = { controller: new AbortController(), kind: 'schedule' });
  const keepAlive = setInterval(() => chrome.runtime.getPlatformInfo(), 10_000);
  let entries = [];
  try {
    // Entries can be added, removed or reordered until five minutes before release.
    const read = async () => nextGroup((await chrome.storage.local.get('schedules')).schedules ?? []);
    let group = await read();
    while (group && Date.now() < group.release - 5 * 60_000) {
      await new Promise((r) => setTimeout(r, 1000));
      if (lock.controller.signal.aborted) return;
      group = await read();
      if (!group || group.release - Date.now() > LEAD_MS) return;
    }
    if (!group) return;
    entries = group.entries;
    const config = groupConfig(entries);
    const website = SITES[entries[0].site ?? 'recreation'];
    if (liveHold((await chrome.storage.local.get('schedules')).schedules, website.id)) {
      await applyResults(entries.map((s) => ({ id: s.id, status: 'NEEDS_YOU', reason: 'CART_NOT_EMPTY' })));
      await notify(`${website.name}: not attempted`, 'Another site may still be held for you. Finish or release it first.', config);
      return;
    }
    await applyResults(entries.map((s) => ({ id: s.id, status: 'RUNNING' })));
    const base = baseUrl(config);
    const tab = await siteTab(base);
    await focusTab(tab); // background tabs are throttled
    const runner = createRunner(website, { base, config, tab });
    const result = await runRelease({
      config, runner, base, log, canEscalate: false, signal: lock.controller.signal, lateMs: LATE_GRACE_MS,
      clockPath: website.clockPath, unknownCartOk: website.unknownCartOk,
      hooks: { warn: (reason) => notify(`${website.name}: check before your site opens`, WARNINGS[reason] ?? 'Could not confirm your cart is empty. Open it and check.', config) },
    });
    if (website.watch && result.reason === 'RELEASE_WINDOW_NEVER_OPENED') {
      // Entries already passed over were taken; the rest have simply not opened yet.
      await applyResults(entries.map((s, i) => (i < result.index ? { id: s.id, status: 'UNAVAILABLE' } : watchPatch(s))));
      await setStatus('IDLE');
      if (!entries[0].watch_until) await notify(`${website.name}: not open yet`, 'Still checking every minute for 12 hours.', config);
      return;
    }
    const expires = result.outcome === 'CART_WON' ? holdExpiresAt(config, result.won_at) : undefined;
    // Utah does not state how long it holds a site, so no countdown is shown for it.
    await applyResults(groupResults(entries, result, website.stayOnPage ? undefined : expires));
    if (expires || result.reason === 'CHECK_PAGE') {
      // Remember the (possible) hold, and stop watching the alternatives to it.
      const hold_until = expires ?? holdExpiresAt(config, Date.now());
      const held = entries[result.index];
      await updateSchedules((list) => list.map((s) => {
        if (s.id === held.id) return { ...s, hold_until };
        const alternative = s.status === WATCHING && s.site === held.site && s.release_time_iso === held.release_time_iso;
        return alternative ? { ...s, status: 'SKIPPED', reason: 'Another site was held' } : s;
      }));
    }
    await finish(result, config, tab, website);
  } catch (e) {
    await applyResults(entries.map((s) => ({ id: s.id, status: 'NEEDS_YOU', reason: e.message })));
    await notify('A scheduled reservation failed', e.message);
  } finally {
    clearInterval(keepAlive);
    if (active === lock) active = null;
    tick().catch(() => {});
  }
}

const WARNINGS = {
  AUTH_EXPIRED: 'You are signed out. Sign in now.',
  CART_NOT_EMPTY: 'Your cart is not empty. Check out or empty it now.',
  CAPTCHA_REQUIRED: 'The website is asking for a CAPTCHA.',
};

/** Lets the user confirm days ahead that sign-in and the cart can be read. */
async function checkNow(websiteId) {
  const website = SITES[websiteId];
  if (!website) throw new Error('Unknown website');
  if (active) throw new Error('A reservation run is in progress');
  const lock = (active = { controller: new AbortController(), kind: 'check' });
  try {
    const { schedules = [] } = await chrome.storage.local.get('schedules');
    const base = schedules.find((s) => s.status === PENDING && (s.site ?? 'recreation') === websiteId)?.base ?? website.base;
    const tab = await siteTab(base);
    const cart = await createRunner(website, { base, config: null, tab }).checkCart({ campsite_id: '0' });
    if (cart.state === 'empty') return 'Ready: you are signed in and your cart is empty.';
    if (website.unknownCartOk && cart.state === 'unknown' && !cart.reason) return 'You are signed in. Check in the opened tab that your cart is empty.';
    throw new Error(WARNINGS[cart.state === 'other' ? 'CART_NOT_EMPTY' : cart.reason] ?? 'Could not confirm your cart is empty. Scheduled runs stop when that happens, so open the cart and check.');
  } finally {
    if (active === lock) active = null;
    tick().catch(() => {});
  }
}

const openSchedules = async () => {
  const url = chrome.runtime.getURL('schedules.html');
  const [tab] = await chrome.tabs.query({ url });
  if (tab) await focusTab(tab); else await chrome.tabs.create({ url });
};

/** A worker restart loses the in-memory run, so nothing may be left marked RUNNING. */
const recover = () => updateSchedules((list) => list.map((s) => {
  if (s.status !== 'RUNNING') return s;
  // Before release nothing was sent, so it is safe to start over.
  return Date.now() < dueAt(s) ? { ...s, status: PENDING } : { ...s, status: 'NEEDS_YOU', reason: 'INTERRUPTED' };
}));

/** `scheduled` is the website of a scheduled run, or null for a coordinator-style run. */
async function finish(result, config, tab, scheduled = null) {
  await log({ event: result.outcome, reason: result.reason, rank: result.site?.rank, site_id: result.site?.campsite_id });

  if (result.outcome === 'CART_WON') {
    const expires = holdExpiresAt(config, result.won_at);
    await setStatus('CART_WON', { site: result.site, ...(scheduled?.stayOnPage ? {} : { expires }) });
    await chrome.action.setBadgeText({ text: 'HOLD' });
    const focus = config.checkout.cart_only.auto_focus_cart_tab;
    // Utah's hold lives on the page it opened, so that tab must not be navigated.
    await chrome.tabs.update(tab.id, { ...(scheduled?.stayOnPage ? {} : { url: `${baseUrl(config)}/cart` }), active: focus });
    if (focus) await chrome.windows.update(tab.windowId, { focused: true });
    await loaded(tab.id); // let the coordinator's checkout start from a settled page
    // Scheduled runs always stop at the cart; the coordinator only knows its own run.
    const handled = !scheduled && send({ type: 'cart_won', result, expires });
    const manual = config.checkout.mode !== 'CART_ONLY' && !handled ? ' No coordinator connected: finish checkout by hand.' : '';
    await notify(`Cart hold: ${result.site.site_label}`, scheduled?.stayOnPage ? 'Finish the details and pay on the order page now.' : `Complete checkout by ${new Date(expires).toLocaleTimeString()}.${manual}`, config);
    return;
  }

  if (result.reason === 'DISARMED') return setStatus('IDLE');

  if (result.outcome === 'ESCALATE') {
    // We have stopped issuing requests; only now does ownership move.
    const handoff = buildHandoff(config, result);
    if (send({ type: 'handoff', handoff })) {
      await setStatus('HANDED_OFF', { reason: result.reason });
      return;
    }
    result = { outcome: 'PAUSED', reason: `HANDOFF_FAILED (${result.reason})` };
  }

  await setStatus(result.outcome, { reason: result.reason });
  await focusTab(tab);
  if (!scheduled) send({ type: 'attention', outcome: result.outcome, reason: result.reason });
  await notify('Campsite Reserve needs you', result.reason === 'CHECK_PAGE' ? 'Look at the booking page now: the site may be held for you.' : result.reason, config);
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'release') execute().catch((e) => setStatus('ERROR', { error: e.message }));
  if (alarm.name === 'reconnect') connect();
  // Every alarm also re-checks the schedule, in case Chrome dropped the exact one.
  ready.then(tick).catch(() => {});
  checkForUpdate().catch(() => {});
});

// ---- Updates from GitHub releases ----

const CHECK_EVERY_MS = 6 * 3_600_000;

async function checkForUpdate({ force = false } = {}) {
  const { updateCheckedAt = 0, update } = await chrome.storage.local.get(['updateCheckedAt', 'update']);
  const { version } = chrome.runtime.getManifest();
  // Never poll GitHub during a run: every request then should be for the campsite.
  if (!force && (active || Date.now() - updateCheckedAt < CHECK_EVERY_MS) && update?.version !== version) return;
  await chrome.storage.local.set({ updateCheckedAt: Date.now() });
  const found = await findUpdate(version);
  if (found) {
    await chrome.storage.local.set({ update: found });
    if (!(await chrome.action.getBadgeText({}))) await chrome.action.setBadgeText({ text: 'NEW' });
  } else {
    await chrome.storage.local.remove('update');
    if ((await chrome.action.getBadgeText({})) === 'NEW') await chrome.action.setBadgeText({ text: '' });
  }
}

/** Installing restarts the extension, which must never interrupt a reservation. */
async function assertUpdateAllowed() {
  const { schedules = [], armed } = await chrome.storage.local.get(['schedules', 'armed']);
  const due = [nextGroup(schedules)?.release, armed && Date.parse(armed.config.target.release_time_iso)].filter(Boolean);
  if (active || due.some((t) => t - Date.now() < LEAD_MS + 5 * 60_000)) {
    throw new Error('A reservation is running or opens within 15 minutes. Update after it finishes.');
  }
}

async function restartIntoUpdate() {
  await assertUpdateAllowed();
  await chrome.storage.local.set({ updatedFrom: chrome.runtime.getManifest().version });
  setTimeout(() => chrome.runtime.reload(), 200); // let the reply out first
}

/** First start after an install: say so, and drop the offer. */
async function afterUpdate() {
  const { updatedFrom } = await chrome.storage.local.get('updatedFrom');
  if (!updatedFrom) return;
  await chrome.storage.local.remove('updatedFrom');
  if (updatedFrom === chrome.runtime.getManifest().version) return; // nothing changed: keep offering it
  await chrome.storage.local.remove('update');
  await chrome.action.setBadgeText({ text: '' });
  await chrome.tabs.create({ url: chrome.runtime.getURL('update.html#updated') });
}

const handlers = {
  'schedule.add': async ({ item }, sender) => {
    // The page supplies the details, but not where it is.
    const base = new URL(sender.url).origin;
    // Validate inside the queue, so two tabs cannot both pass the duplicate check.
    await updateSchedules((list) => [...list, createSchedule({ ...item, base }, list)]);
    tick().catch(() => {});
  },
  'schedule.open': () => openSchedules(),
  /** When does this square open? Read from the site's own stated booking window. */
  'utah.opens': async ({ item }, sender) => {
    const site = { campsite_id: String(item.campsite_id), facility_id: String(item.facility_id), arrival_date: item.arrival_date, departure_date: item.arrival_date };
    if (![site.campsite_id, site.facility_id].every((v) => /^\d+$/.test(v)) || !/^\d{4}-\d\d-\d\d$/.test(site.arrival_date)) throw new Error('Could not read this square');
    site.departure_date = new Date(Date.parse(site.arrival_date) + 86_400_000).toISOString().slice(0, 10);
    const { body } = await fetchPage(campsiteUrl(new URL(sender.url).origin, site));
    const { window } = parseCampsite(body);
    if (!window) throw new Error('Could not read the booking window. Enter the opening time yourself.');
    const at = openingTime(site.arrival_date, window);
    if (!at) throw new Error('This date is already inside the booking window, so X means the site is closed or taken then.');
    return at;
  },
};
// Only the extension's own pages may call these; content scripts run beside web content.
const privileged = {
  arm: (m) => arm(m.config, m.contract),
  disarm: () => disarm(),
  'schedule.remove': ({ id }) => updateSchedules((list) => list.filter((s) => s.id !== id || s.status === 'RUNNING')),
  'schedule.clear': ({ site }) => updateSchedules((list) => list.filter((s) => (s.site ?? 'recreation') !== site || [PENDING, WATCHING, 'RUNNING'].includes(s.status))),
  'schedule.up': ({ id, before }) => updateSchedules((list) => {
    const moved = list.find((s) => s.id === id);
    const rest = list.filter((s) => s.id !== id);
    const at = rest.findIndex((s) => s.id === before);
    return moved && at >= 0 ? [...rest.slice(0, at), moved, ...rest.slice(at)] : null;
  }),
  'schedule.stop': () => { if (active?.kind === 'schedule') active.controller.abort(); },
  'schedule.check': ({ site }) => checkNow(site),
  'update.open': async () => { await chrome.tabs.create({ url: chrome.runtime.getURL('update.html') }); },
  'update.check': () => checkForUpdate({ force: true }),
  'update.allowed': () => assertUpdateAllowed(),
  'update.restart': () => restartIntoUpdate(),
};

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || message.type === 'beep') return false;
  const own = sender.url?.startsWith(chrome.runtime.getURL(''));
  const handler = handlers[message.type] ?? (own ? privileged[message.type] : undefined);
  ready.then(() => { if (!handler) throw new Error('Not allowed'); return handler(message, sender); })
    .then((value) => reply({ ok: true, value }), (e) => reply({ ok: false, error: e.message }));
  return true;
});

const ready = recover();
ready.then(tick).catch(() => {});
afterUpdate().then(() => checkForUpdate()).catch(() => {});
chrome.runtime.onStartup.addListener(() => {}); // wake when the browser opens
chrome.alarms.create('reconnect', { periodInMinutes: 0.5 });
connect();
