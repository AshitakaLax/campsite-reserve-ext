import { loadConfig, baseUrl } from './core/config.js';
import { contractProblems } from './core/adapter.js';
import { pageRequest } from './core/request.js';
import { createFastRunner } from './core/fast-runner.js';
import { runRelease } from './core/release.js';
import { buildHandoff } from './core/handoff.js';
import { holdExpiresAt } from './core/checkout.js';

const HOST = 'com.campsite_reserve.coordinator';
const LEAD_MS = 10 * 60_000;
let port = null;
let active = null; // AbortController: the single execution lock for this profile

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
  active?.abort();
  active = null;
  chrome.alarms.clear('release');
  chrome.storage.local.remove('armed');
  setStatus('IDLE');
}

async function execute() {
  if (active) return;
  const controller = (active = new AbortController());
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
    if (active === controller) active = null;
  }
}

async function finish(result, config, tab) {
  await log({ event: result.outcome, reason: result.reason, rank: result.site?.rank, site_id: result.site?.campsite_id });

  if (result.outcome === 'CART_WON') {
    const expires = holdExpiresAt(config, result.won_at);
    await setStatus('CART_WON', { site: result.site, expires });
    await chrome.action.setBadgeText({ text: 'HOLD' });
    const focus = config.checkout.cart_only.auto_focus_cart_tab;
    await chrome.tabs.update(tab.id, { url: `${baseUrl(config)}/cart`, active: focus });
    if (focus) await chrome.windows.update(tab.windowId, { focused: true });
    await loaded(tab.id); // let the coordinator's checkout start from a settled page
    const handled = send({ type: 'cart_won', result, expires });
    const manual = config.checkout.mode !== 'CART_ONLY' && !handled ? ' No coordinator connected: finish checkout by hand.' : '';
    await notify(`Cart hold: ${result.site.site_label}`, `Complete checkout by ${new Date(expires).toLocaleTimeString()}.${manual}`, config);
    return;
  }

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
  await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
  send({ type: 'attention', outcome: result.outcome, reason: result.reason });
  await notify('Campsite Reserve needs you', result.reason, config);
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'release') execute().catch((e) => setStatus('ERROR', { error: e.message }));
  if (alarm.name === 'reconnect') connect();
});

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || message.type === 'beep') return false;
  const handlers = {
    arm: () => arm(message.config, message.contract),
    disarm: () => disarm(),
    connect: () => connect(),
  };
  Promise.resolve(handlers[message.type]?.())
    .then(() => reply({ ok: true }), (e) => reply({ ok: false, error: e.message }));
  return true;
});

chrome.alarms.create('reconnect', { periodInMinutes: 0.5 });
connect();
