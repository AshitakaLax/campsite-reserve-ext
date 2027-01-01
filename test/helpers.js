import { readFileSync } from 'node:fs';
import { loadConfig } from '../extension/core/config.js';

export const readJson = (p) => JSON.parse(readFileSync(new URL(`../${p}`, import.meta.url), 'utf8'));
export const contract = readJson('contracts/mock.json');

export function rawConfig(base, { mode = 'CART_ONLY', releaseInMs = 0, pay = {}, timing = {} } = {}) {
  const raw = readJson('config/config.example.json');
  raw.target.release_time_iso = new Date(Date.now() + releaseInMs).toISOString();
  Object.assign(raw.timing, { dry_run: true, dry_run_base_url: base, clock_sync_lead_seconds: 3, prewarm_lead_seconds: 1, ...timing });
  raw.checkout.mode = mode;
  raw.checkout.cart_only.sound_alert = false;
  Object.assign(raw.checkout.auto_pay, pay);
  return raw;
}
export const config = (...args) => loadConfig(rawConfig(...args));
