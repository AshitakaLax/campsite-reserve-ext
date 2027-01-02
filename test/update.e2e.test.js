// The real extension, loaded from a scratch folder, replaces its own files and restarts.
// Only the browser's native folder picker is simulated: automation cannot operate it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { chromium } from 'playwright';

const ASSET = 'https://api.github.com/repos/AshitakaLax/campsite-reserve-ext/releases/assets/1';

test('update button installs the new version and restarts', { timeout: 60000 }, async () => {
  const work = mkdtempSync(join(tmpdir(), 'campsite-update-'));
  const [loaded, next] = [join(work, 'extension'), join(work, 'next')];
  cpSync('extension', loaded, { recursive: true });
  cpSync('extension', next, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(next, 'manifest.json'), 'utf8'));
  writeFileSync(join(next, 'manifest.json'), JSON.stringify({ ...manifest, version: '99.0.0' }));
  writeFileSync(join(next, 'core/brand-new.js'), 'export {};');
  execFileSync('zip', ['-qr', join(work, 'u.zip'), '.'], { cwd: next });
  const zip = readFileSync(join(work, 'u.zip'));
  const update = { version: '99.0.0', url: ASSET, digest: createHash('sha256').update(zip).digest('hex'), page: 'https://github.com/' };

  const context = await chromium.launchPersistentContext(join(work, 'profile'), {
    channel: 'chromium', args: [`--disable-extensions-except=${loaded}`, `--load-extension=${loaded}`],
  });
  try {
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
    const id = new URL(worker.url()).host;
    // Load unpacked needs Developer mode, and Chrome checks it again on every restart.
    const settings = await context.newPage();
    await settings.goto('chrome://extensions');
    await settings.evaluate(() => chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }));
    await settings.close();
    // Let the worker's own startup check finish before planting an update.
    await worker.evaluate(async () => { while (!(await chrome.storage.local.get('updateCheckedAt')).updateCheckedAt) await new Promise((r) => setTimeout(r, 50)); });
    await new Promise((r) => setTimeout(r, 1500));
    const soon = { id: 'a', base: 'https://www.recreation.gov', status: 'SCHEDULED', site_label: 'Site 040', facility_name: 'Mock', campsite_id: '1', nights: 1, arrival_date: '2027-07-04', departure_date: '2027-07-05' };
    const schedule = (ms) => worker.evaluate((s) => chrome.storage.local.set({ schedules: [s] }), { ...soon, release_time_iso: new Date(Date.now() + ms).toISOString() });
    await worker.evaluate((u) => chrome.storage.local.set({ update: u }), update);

    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${id}/popup.html`);
    const button = popup.getByRole('button', { name: 'Update to version 99.0.0' });
    await button.waitFor();
    if (process.env.SHOT_DIR) { await popup.setViewportSize({ width: 364, height: 560 }); await popup.screenshot({ path: join(process.env.SHOT_DIR, 'popup.png') }); }
    const opened = context.waitForEvent('page');
    await button.click();
    const page = await opened;
    await page.route(ASSET, (route) => route.fulfill({ body: zip, contentType: 'application/octet-stream' }));

    let folder = next; // the wrong folder first
    const inside = (path) => join(folder, path);
    await page.exposeFunction('diskRead', (p) => readFileSync(inside(p), 'utf8'));
    await page.exposeFunction('diskWrite', (p, b64) => { mkdirSync(dirname(inside(p)), { recursive: true }); writeFileSync(inside(p), Buffer.from(b64, 'base64')); });
    await page.exposeFunction('diskRemove', (p) => rmSync(inside(p)));
    await page.evaluate(() => {
      const dir = (prefix) => ({
        getDirectoryHandle: async (n) => dir(`${prefix}${n}/`),
        removeEntry: (n) => window.diskRemove(prefix + n),
        getFileHandle: async (n) => ({
          getFile: async () => ({ text: () => window.diskRead(prefix + n) }),
          createWritable: async () => {
            let data;
            return {
              write: async (d) => { data = typeof d === 'string' ? new TextEncoder().encode(d) : d; },
              close: () => window.diskWrite(prefix + n, btoa(Array.from(data, (c) => String.fromCharCode(c)).join(''))),
            };
          },
        }),
      });
      window.showDirectoryPicker = async () => dir('');
    });
    const install = page.getByRole('button', { name: 'Download and install' });
    await install.waitFor();
    if (process.env.SHOT_DIR) await page.screenshot({ path: join(process.env.SHOT_DIR, 'update.png') });

    await schedule(12 * 60000);
    await install.click();
    await page.getByText('Update after it finishes').waitFor();
    await schedule(3 * 86400000);

    await install.click();
    await page.getByText('not the folder this extension is loaded from').waitFor();
    assert.ok(!readdirSync(next).some((f) => f.startsWith('update-check')));
    assert.notEqual(JSON.parse(readFileSync(join(loaded, 'manifest.json'), 'utf8')).version, '99.0.0');

    folder = loaded;
    const done = context.waitForEvent('page');
    await install.click();
    const after = await done; // opened by the restarted extension
    await after.getByText('Updated to version 99.0.0').waitFor();
    assert.ok(readdirSync(join(loaded, 'core')).includes('brand-new.js'));
    assert.ok(!readdirSync(loaded).some((f) => f.startsWith('update-check')));
    const kept = await after.evaluate(async () => chrome.storage.local.get(['schedules', 'update']));
    assert.equal(kept.schedules.length, 1);
    assert.equal(kept.update, undefined);
  } finally {
    await context.close();
    rmSync(work, { recursive: true, force: true });
  }
});
