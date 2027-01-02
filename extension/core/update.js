// Finding, downloading and verifying a new release. No chrome APIs, no file writes.
export const LATEST_RELEASE_URL = 'https://api.github.com/repos/AshitakaLax/campsite-reserve-ext/releases/latest';
const ASSET_PREFIX = 'https://api.github.com/repos/AshitakaLax/campsite-reserve-ext/releases/assets/';
const MAX_BYTES = 20 * 1024 * 1024;

export function isNewer(candidate, current) {
  const a = candidate.split('.').map(Number);
  const b = current.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

/** Returns { version, url, digest, page } when `release` is installable and newer, else null. */
export function parseRelease(release, current) {
  const version = /^v(\d+\.\d+\.\d+)$/.exec(release?.tag_name ?? '')?.[1];
  if (!version || release.draft || release.prerelease || !isNewer(version, current)) return null;
  // The workflow attaches the zip a minute after publishing; until then there is nothing to offer.
  const asset = release.assets?.find((a) => a.name === `campsite-reserve-extension-${version}.zip`);
  if (!asset?.url?.startsWith(ASSET_PREFIX) || !/^sha256:[0-9a-f]{64}$/.test(asset.digest ?? '')) return null;
  return { version, url: asset.url, digest: asset.digest.slice(7), page: release.html_url };
}

export async function findUpdate(current, fetchImpl = fetch) {
  const res = await fetchImpl(LATEST_RELEASE_URL, { headers: { accept: 'application/vnd.github+json' }, cache: 'no-store', signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  return parseRelease(await res.json(), current);
}

const inflate = async (bytes) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());

/** Minimal zip reader: returns Map of path -> bytes. Rejects anything unusual. */
export async function unzip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = bytes.length - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error('The download is not a zip file');
  const files = new Map();
  let at = view.getUint32(end + 16, true);
  let total = 0;
  for (let n = view.getUint16(end + 10, true); n > 0; n--) {
    if (view.getUint32(at, true) !== 0x02014b50) throw new Error('The zip file is damaged');
    const method = view.getUint16(at + 10, true);
    const packed = view.getUint32(at + 20, true);
    const size = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const local = view.getUint32(at + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));
    at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
    if (name.endsWith('/')) continue;
    if (!/^[\w.-]+(\/[\w.-]+)*$/.test(name) || name.split('/').some((p) => /^\.+$/.test(p))) throw new Error(`Unexpected file in the zip: ${name}`);
    if ((total += size) > MAX_BYTES) throw new Error('The update is unexpectedly large');
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const raw = bytes.subarray(start, start + packed);
    const data = method === 0 ? raw : method === 8 ? await inflate(raw) : null;
    if (!data || data.length !== size) throw new Error(`Could not unpack ${name}`);
    files.set(name, data);
  }
  return files;
}

/** Downloads `update`, checks it against GitHub's checksum and returns its files. */
export async function downloadUpdate(update, extensionName, fetchImpl = fetch) {
  const res = await fetchImpl(update.url, { headers: { accept: 'application/octet-stream' }, cache: 'no-store', signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`The download failed (${res.status})`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
  if (hash !== update.digest) throw new Error('The download does not match GitHub\'s checksum, so it was not installed');
  const files = await unzip(bytes);
  const manifest = JSON.parse(new TextDecoder().decode(files.get('manifest.json') ?? new Uint8Array()) || '{}');
  if (manifest.name !== extensionName || manifest.version !== update.version) throw new Error('The download is not the expected version of this extension');
  return files;
}
