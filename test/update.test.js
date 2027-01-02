import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isNewer, parseRelease, findUpdate, unzip, downloadUpdate } from '../extension/core/update.js';

const api = 'https://api.github.com/repos/AshitakaLax/campsite-reserve-ext/releases/assets/1';
const release = (version, over = {}, asset = {}) => ({
  tag_name: `v${version}`, html_url: 'https://github.com/x', draft: false, prerelease: false,
  assets: [{ name: `campsite-reserve-extension-${version}.zip`, url: api, digest: `sha256:${'a'.repeat(64)}`, ...asset }], ...over,
});

function zip(files) {
  const dir = mkdtempSync(join(tmpdir(), 'campsite-zip-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  execFileSync('zip', ['-qr', 'out.zip', '.'], { cwd: dir });
  return new Uint8Array(readFileSync(join(dir, 'out.zip')));
}
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('versions compare numerically', () => {
  assert.ok(isNewer('1.10.0', '1.9.9') && isNewer('2.0.0', '1.9.9'));
  assert.ok(!isNewer('1.2.0', '1.2.0') && !isNewer('1.1.9', '1.2.0'));
});

test('only a newer, complete release from this repository is offered', async () => {
  assert.equal(parseRelease(release('1.3.0'), '1.2.0').version, '1.3.0');
  assert.equal(parseRelease(release('1.2.0'), '1.2.0'), null);
  for (const bad of [release('1.3.0', { assets: [] }), release('1.3.0', { prerelease: true }), release('1.3.0', { draft: true }),
    release('1.3.0', {}, { url: 'https://evil.example/x.zip' }), release('1.3.0', {}, { digest: null }), { message: 'Not Found' }]) {
    assert.equal(parseRelease(bad, '1.2.0'), null);
  }
  await assert.rejects(findUpdate('1.2.0', async () => ({ ok: false, status: 403 })), /403/);
});

test('unzip reads real zips and rejects escapes and garbage', async () => {
  const big = 'x'.repeat(5000);
  const files = await unzip(zip({ 'a.txt': 'hi', 'core/b.js': big }));
  assert.deepEqual([...files.keys()].sort(), ['a.txt', 'core/b.js']);
  assert.equal(new TextDecoder().decode(files.get('core/b.js')), big);
  const evil = Buffer.from(zip({ 'aa/evil.js': 'x' })).toString('latin1').replaceAll('aa/evil.js', '../evil.js');
  await assert.rejects(unzip(new Uint8Array(Buffer.from(evil, 'latin1'))), /Unexpected file/);
  await assert.rejects(unzip(new Uint8Array(100)), /not a zip/);
});

test('a download is refused unless checksum, name and version all match', async () => {
  const bytes = zip({ 'manifest.json': JSON.stringify({ name: 'Campsite Reserve', version: '1.3.0' }) });
  const get = async () => new Response(bytes);
  const update = { version: '1.3.0', url: api, digest: sha(bytes) };
  assert.equal((await downloadUpdate(update, 'Campsite Reserve', get)).size, 1);
  await assert.rejects(downloadUpdate({ ...update, digest: 'b'.repeat(64) }, 'Campsite Reserve', get), /checksum/);
  await assert.rejects(downloadUpdate({ ...update, version: '1.4.0' }, 'Campsite Reserve', get), /expected version/);
  await assert.rejects(downloadUpdate(update, 'Other', get), /expected version/);
});
