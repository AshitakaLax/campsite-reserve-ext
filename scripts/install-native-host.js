#!/usr/bin/env node
// Usage: npm run install-host -- <extension-id> [--edge] [--dir <NativeMessagingHosts dir>]
import { writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const NAME = 'com.campsite_reserve.coordinator';
const args = process.argv.slice(2);
const edge = args.includes('--edge');
const [id, flag, custom] = args.filter((a) => a !== '--edge');
if (!/^[a-p]{32}$/.test(id ?? '')) {
  console.error('Pass the 32-letter extension ID shown on chrome://extensions');
  process.exit(1);
}
const dir = resolve(dirname(fileURLToPath(import.meta.url)), '../coordinator');
const script = join(dir, 'native-host.js');
const win = process.platform === 'win32';
const launcher = join(dir, win ? 'native-host.bat' : 'native-host.sh');
const stateEnv = process.env.CAMPSITE_STATE_DIR;
writeFileSync(launcher, win
  ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
  : `#!/bin/sh\n${stateEnv ? `export CAMPSITE_STATE_DIR='${stateEnv}'\n` : ''}exec "${process.execPath}" "${script}" "$@"\n`);
if (!win) chmodSync(launcher, 0o755);

const defaults = {
  darwin: join(homedir(), 'Library/Application Support', edge ? 'Microsoft Edge' : 'Google/Chrome', 'NativeMessagingHosts'),
  linux: join(homedir(), '.config', edge ? 'microsoft-edge' : 'google-chrome', 'NativeMessagingHosts'),
  win32: dir,
};
// With --user-data-dir, Chrome on macOS/Linux looks in <user-data-dir>/NativeMessagingHosts.
const out = flag === '--dir' ? resolve(custom) : defaults[process.platform] ?? defaults.linux;
mkdirSync(out, { recursive: true });
const manifest = join(out, `${NAME}.json`);
writeFileSync(manifest, JSON.stringify({
  name: NAME, description: 'Campsite Reserve coordinator relay', path: launcher, type: 'stdio',
  allowed_origins: [`chrome-extension://${id}/`],
}, null, 2));
console.log(`Wrote ${manifest}`);
if (win) console.log(`Now run:\nreg add "HKCU\\Software\\${edge ? 'Microsoft\\Edge' : 'Google\\Chrome'}\\NativeMessagingHosts\\${NAME}" /ve /t REG_SZ /d "${manifest}" /f`);
