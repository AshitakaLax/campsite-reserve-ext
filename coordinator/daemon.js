#!/usr/bin/env node
// Local Coordinator: arms the extension, owns the Playwright standby, arbitrates the
// one-way handoff, writes telemetry and raises alerts.
import { createServer, connect } from 'node:net';
import { readFileSync, mkdirSync, rmSync, existsSync, chmodSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { loadConfig, baseUrl } from '../extension/core/config.js';
import { contractProblems } from '../extension/core/adapter.js';
import { runWaterfall } from '../extension/core/waterfall.js';
import { holdExpiresAt } from '../extension/core/checkout.js';
import { attach, createUiRunner } from '../fallback/runner.js';
import { prefill, autoPay } from '../fallback/checkout.js';
import { encode, decoder } from './framing.js';
import { createLogger } from './logger.js';
import { notify } from './notify.js';
import { stateDir, socketPath } from './paths.js';

export async function startCoordinator({ rawConfig, contract = null, logDir = 'logs', echo = true }) {
  const config = loadConfig(rawConfig);
  const base = baseUrl(config);
  const log = createLogger(logDir, echo);
  const release = Date.parse(config.target.release_time_iso);
  const alert = (title, message) => notify(config, title, message, log);
  const timers = [];
  let standby = null;
  let client = null;
  let handedOff = false; // circuit breaker: one handoff per run
  let finished;
  const done = new Promise((r) => { finished = r; });

  for (const problem of contractProblems(contract)) log({ event: 'CONTRACT_WARNING', problem });

  async function browserSession() {
    if (standby?.browser.isConnected()) return standby;
    standby = await attach(config.fallback.single_session_cdp_port, base);
    log({ event: 'PLAYWRIGHT_STANDBY' });
    return standby;
  }
  const ensureStandby = () => (config.fallback.enable_playwright_fallback ? browserSession() : null);

  async function checkout(result) {
    const expires = holdExpiresAt(config, result.won_at);
    log({ event: 'CART_WON', rank: result.site.rank, site_id: result.site.campsite_id, total_price: result.total_price, expires: new Date(expires).toISOString() });
    await alert(`Cart hold: ${result.site.site_label}`, `Complete checkout by ${new Date(expires).toLocaleTimeString()}`);
    timers.push(setTimeout(() => alert('Cart hold expiring', '3 minutes left'), Math.max(0, expires - 180_000 - Date.now())));

    const { mode } = config.checkout;
    if (mode === 'CART_ONLY') return;
    try {
      const { page } = await browserSession();
      await page.bringToFront();
      const args = { page, base, config, ui: contract?.ui, site: result.site, stateDir, log };
      if (mode === 'PREFILL_AND_HOLD') {
        const { filled } = await prefill(args);
        log({ event: 'PREFILLED', filled });
        await alert('Checkout prefilled', 'Review and click Pay yourself');
        return;
      }
      const paid = await autoPay(args);
      log({ event: paid.status, problems: paid.problems });
      if (paid.status === 'PAID') await alert('Payment submitted', 'Check your confirmation email');
      else if (paid.status === 'AMBIGUOUS_PAYMENT_STATE') await alert('PAYMENT STATE UNKNOWN', 'Check My Reservations before doing anything. Do NOT resubmit.');
      else await alert('AUTO_PAY stopped before paying', paid.problems.join('; '));
    } catch (e) {
      log({ event: 'CHECKOUT_ERROR', error: e.message });
      await alert('Finish checkout by hand', e.message.split('\n')[0]);
    }
  }

  async function takeOver(handoff) {
    if (handedOff) return log({ event: 'HANDOFF_REJECTED', reason: 'already handed off once this run' });
    handedOff = true;
    log({ event: 'HANDOFF', ...handoff, target: undefined });
    try {
      const { page } = await ensureStandby() ?? {};
      if (!page) throw new Error('Playwright fallback is disabled');
      await page.bringToFront();
      const uiConfig = { ...config, timing: { ...config.timing, release_not_open_retry_ms: Math.max(1000, config.timing.release_not_open_retry_ms) } };
      const result = await runWaterfall({
        shortlist: handoff.remaining_shortlist,
        runner: createUiRunner({ page, base, config, ui: contract?.ui }),
        config: uiConfig,
        // Dry runs may be armed after their release time.
        t0: config.timing.dry_run ? Date.parse(handoff.owner_released_at) : release,
        verifyFirst: handoff.ambiguous_attempt,
        log,
      });
      if (result.outcome === 'CART_WON') await checkout(result);
      else {
        log({ event: result.outcome, reason: result.reason });
        await alert('Campsite Reserve needs you', result.reason);
      }
      finished(result);
    } catch (e) {
      log({ event: 'FALLBACK_ERROR', error: e.message });
      await alert('Fallback failed: take over by hand', e.message.split('\n')[0]);
      finished({ outcome: 'PAUSED', reason: 'FALLBACK_ERROR' });
    }
  }

  async function onMessage(message) {
    if (message.type === 'hello') {
      log({ event: 'EXTENSION_CONNECTED' });
      // Reconnects after a handoff or a finished run must never re-arm.
      if (!armed) { armed = true; client.write(encode({ type: 'arm', config: rawConfig, contract })); }
    } else if (message.type === 'log') log(message.record);
    else if (message.type === 'status') log({ event: 'EXTENSION_STATUS', status: message.status, reason: message.reason, error: message.error });
    else if (message.type === 'handoff') await takeOver(message.handoff);
    else if (message.type === 'cart_won') { await checkout(message.result); finished(message.result); }
    else if (message.type === 'attention') {
      await alert('Campsite Reserve needs you', message.reason);
      finished(message);
    }
  }
  let armed = false;

  if (process.platform !== 'win32') {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    chmodSync(stateDir, 0o700);
    if (existsSync(socketPath)) {
      const live = await new Promise((r) => {
        const probe = connect(socketPath, () => { probe.end(); r(true); }).on('error', () => r(false));
      });
      if (live) throw new Error('another coordinator is already running (single owner per account)');
      rmSync(socketPath);
    }
  }
  const server = createServer((socket) => {
    client = socket;
    socket.on('error', () => {});
    socket.on('data', decoder((m) => onMessage(m).catch((e) => log({ event: 'ERROR', error: e.message }))));
  });
  await new Promise((r, reject) => server.once('error', reject).listen(socketPath, r));
  log({ event: 'COORDINATOR_READY', release: config.target.release_time_iso, dry_run: config.timing.dry_run });

  // T-10m (or now): fail early while there is still time to fix things.
  const smoke = async () => {
    if (!client) await alert('Extension not connected', 'Open Chrome and check the extension and native host');
    try { await ensureStandby(); } catch (e) {
      await alert('Playwright cannot reach Chrome', `CDP port ${config.fallback.single_session_cdp_port}: ${e.message.split('\n')[0]}`);
    }
  };
  timers.push(setTimeout(smoke, Math.max(15_000, release - 10 * 60_000 - Date.now())));

  // Without a cart contract the extension cannot check the cart, so do it here, once,
  // well before T-0 (the extension is issuing no requests, so there is still one owner).
  if (contractProblems(contract).length && config.fallback.enable_playwright_fallback) {
    timers.push(setTimeout(async () => {
      try {
        const { page } = await ensureStandby();
        const cart = await createUiRunner({ page, base, config, ui: contract?.ui }).checkCart(config.campsite_shortlist[0]);
        log({ event: 'PRECHECK_CART', runner: 'playwright', class: cart.state, reason: cart.reason });
        if (cart.state !== 'empty') await alert('Check your cart and login', cart.reason ?? `cart is ${cart.state}`);
      } catch (e) {
        await alert('Cart precheck failed', e.message.split('\n')[0]);
      }
    }, Math.max(15_000, release - 5 * 60_000 - Date.now())));
  }

  return {
    done,
    async close() {
      timers.forEach(clearTimeout);
      client?.destroy();
      await new Promise((r) => server.close(r));
      // Disconnects only; the user's Chrome stays open.
      await standby?.browser.close().catch(() => {});
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { values } = parseArgs({ options: { config: { type: 'string', default: 'config/config.json' }, contract: { type: 'string' } } });
  const readJson = (p) => JSON.parse(readFileSync(resolve(p), 'utf8'));
  const rawConfig = readJson(values.config);
  const fallbackContract = loadConfig(rawConfig).timing.dry_run ? 'contracts/mock.json' : 'contracts/live.json';
  const path = values.contract ?? fallbackContract;
  await startCoordinator({ rawConfig, contract: existsSync(path) ? readJson(path) : null });
}
