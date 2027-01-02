import { loadConfig, baseUrl, LIVE_BASE_URL } from './core/config.js';
import { contractProblems } from './core/adapter.js';
import { pageRequest } from './core/request.js';
import { createFastRunner } from './core/fast-runner.js';
import { runRelease } from './core/release.js';
import { buildHandoff } from './core/handoff.js';
import { holdExpiresAt } from './core/checkout.js';
import { createDomRunner } from './core/dom-runner.js';
import { createSchedule, nextGroup, groupConfig, groupResults, PENDING, LATE_GRACE_MS } from './core/schedule.js';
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
      const [frame] = await chrome.scripting.executeScript({ target: { tabId }, func, args: [arg] });
      if (frame?.result === undefined || frame.result === null) throw new Error('page went away');
      return frame.result;
    },
  };
}

async function focusTab(tab) {
  await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
}

/** Starts the next group once it is within 10 minutes; otherwise sets an alarm for it. */
async function tick() {
  if (active) return;
  const { schedules = [] } = await chrome.storage.local.get('schedules');
  const group = nextGroup(schedules);
  if (!group || active) return;
  const now = Date.now();
  if (now > group.release + LATE_GRACE_MS) {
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
    await applyResults(entries.map((s) => ({ id: s.id, status: 'RUNNING' })));
    const base = baseUrl(config);
    const tab = await siteTab(base);
    await focusTab(tab); // background tabs are throttled
    const runner = createDomRunner({ driver: pageDriver(tab.id), base, config });
    const result = await runRelease({
      config, runner, base, log, canEscalate: false, signal: lock.controller.signal, lateMs: LATE_GRACE_MS,
      hooks: { warn: (reason) => notify('Check before your site opens', WARNINGS[reason] ?? 'Could not confirm your cart is empty. Open it and check.', config) },
    });
    const expires = result.outcome === 'CART_WON' ? holdExpiresAt(config, result.won_at) : undefined;
    await applyResults(groupResults(entries, result, expires));
    await finish(result, config, tab, true);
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
  AUTH_EXPIRED: 'You are signed out of Recreation.gov. Sign in now.',
  CART_NOT_EMPTY: 'Your cart is not empty. Check out or empty it now.',
  CAPTCHA_REQUIRED: 'Recreation.gov is asking for a CAPTCHA.',
};

/** Lets the user confirm days ahead that sign-in and the cart can be read. */
async function checkNow() {
  if (active) throw new Error('A reservation run is in progress');
  const lock = (active = { controller: new AbortController(), kind: 'check' });
  try {
    const { schedules = [] } = await chrome.storage.local.get('schedules');
    const base = schedules.find((s) => s.status === PENDING)?.base ?? LIVE_BASE_URL;
    const tab = await siteTab(base);
    const cart = await createDomRunner({ driver: pageDriver(tab.id), base, config: null }).checkCart({ campsite_id: '0' });
    if (cart.state === 'empty') return 'Ready: you are signed in and your cart is empty.';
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
  return Date.now() < Date.parse(s.release_time_iso) ? { ...s, status: PENDING } : { ...s, status: 'NEEDS_YOU', reason: 'INTERRUPTED' };
}));

async function finish(result, config, tab, scheduled = false) {
  await log({ event: result.outcome, reason: result.reason, rank: result.site?.rank, site_id: result.site?.campsite_id });

  if (result.outcome === 'CART_WON') {
    const expires = holdExpiresAt(config, result.won_at);
    await setStatus('CART_WON', { site: result.site, expires });
    await chrome.action.setBadgeText({ text: 'HOLD' });
    const focus = config.checkout.cart_only.auto_focus_cart_tab;
    await chrome.tabs.update(tab.id, { url: `${baseUrl(config)}/cart`, active: focus });
    if (focus) await chrome.windows.update(tab.windowId, { focused: true });
    await loaded(tab.id); // let the coordinator's checkout start from a settled page
    // Scheduled runs always stop at the cart; the coordinator only knows its own run.
    const handled = !scheduled && send({ type: 'cart_won', result, expires });
    const manual = config.checkout.mode !== 'CART_ONLY' && !handled ? ' No coordinator connected: finish checkout by hand.' : '';
    await notify(`Cart hold: ${result.site.site_label}`, `Complete checkout by ${new Date(expires).toLocaleTimeString()}.${manual}`, config);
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
  await notify('Campsite Reserve needs you', result.reason, config);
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
};
// Only the extension's own pages may call these; content scripts run beside web content.
const privileged = {
  arm: (m) => arm(m.config, m.contract),
  disarm: () => disarm(),
  'schedule.remove': ({ id }) => updateSchedules((list) => list.filter((s) => s.id !== id || s.status === 'RUNNING')),
  'schedule.clear': () => updateSchedules((list) => list.filter((s) => [PENDING, 'RUNNING'].includes(s.status))),
  'schedule.up': ({ id, before }) => updateSchedules((list) => {
    const moved = list.find((s) => s.id === id);
    const rest = list.filter((s) => s.id !== id);
    const at = rest.findIndex((s) => s.id === before);
    return moved && at >= 0 ? [...rest.slice(0, at), moved, ...rest.slice(at)] : null;
  }),
  'schedule.stop': () => { if (active?.kind === 'schedule') active.controller.abort(); },
  'schedule.check': () => checkNow(),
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
