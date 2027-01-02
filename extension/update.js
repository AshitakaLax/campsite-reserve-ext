// Installs an update by writing it into the folder this extension was loaded from.
// Chrome only allows that after the user has picked the folder, once.
import { downloadUpdate } from './core/update.js';

const $ = (id) => document.getElementById(id);
const { name, version: current } = chrome.runtime.getManifest();
const say = (text) => { $('message').textContent = text; };
const ask = async (type) => {
  const res = await chrome.runtime.sendMessage({ type });
  if (!res?.ok) throw new Error(res?.error ?? 'The extension did not answer');
  return res.value;
};

// The folder handle is remembered in IndexedDB (chrome.storage cannot hold it).
function store(mode, run) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('update', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('handles');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      try {
        const request = run(open.result.transaction('handles', mode).objectStore('handles'));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      } catch (e) { reject(e); }
    };
  });
}
const savedFolder = () => store('readonly', (s) => s.get('folder')).catch(() => undefined);
const saveFolder = (handle) => store('readwrite', (s) => s.put(handle, 'folder')).catch(() => {}); // only costs a re-pick

async function write(folder, path, data) {
  const parts = path.split('/');
  const file = parts.pop();
  let dir = folder;
  for (const part of parts) dir = await dir.getDirectoryHandle(part, { create: true });
  const stream = await (await dir.getFileHandle(file, { create: true })).createWritable();
  await stream.write(data);
  await stream.close();
}

/** True only if `folder` is the very folder Chrome loaded this extension from. */
async function isOurFolder(folder) {
  try { // look before writing anything into a folder picked by mistake
    const manifest = JSON.parse(await (await (await folder.getFileHandle('manifest.json')).getFile()).text());
    if (manifest.name !== name) return false;
  } catch { return false; }
  const probe = `update-check-${crypto.randomUUID()}.txt`;
  await write(folder, probe, probe);
  try {
    return (await (await fetch(chrome.runtime.getURL(probe), { cache: 'no-store' })).text()) === probe;
  } catch { return false; } finally { await folder.removeEntry(probe).catch(() => {}); }
}

async function getFolder() {
  const saved = await savedFolder();
  if (saved && (await saved.requestPermission({ mode: 'readwrite' }).catch(() => 'denied')) === 'granted' && await isOurFolder(saved)) return saved;
  const picked = await window.showDirectoryPicker({ id: 'extension', mode: 'readwrite' });
  if (!(await isOurFolder(picked))) {
    throw new Error('That is not the folder this extension is loaded from. Its path is shown under "Source" or "Loaded from" in the extension\'s details on the extensions page.');
  }
  await saveFolder(picked);
  return picked;
}

async function install() {
  $('install').disabled = true;
  try {
    const { update } = await chrome.storage.local.get('update');
    if (!update) return await render();
    await ask('update.allowed');
    // The folder comes first: the browser only shows its picker right after a click.
    say('Waiting for access to the extension folder…');
    const folder = await getFolder();
    say(`Downloading version ${update.version}…`);
    const files = await downloadUpdate(update, name);
    await ask('update.allowed'); // a reservation may have come due meanwhile
    say('Installing…');
    // Everything is verified in memory by now. The manifest goes last.
    for (const [path, data] of files) if (path !== 'manifest.json') await write(folder, path, data);
    await write(folder, 'manifest.json', files.get('manifest.json'));
    await ask('update.restart');
  } catch (e) {
    say(e.name === 'AbortError' ? 'No folder was chosen, so nothing was changed.' : e.message);
    $('manual').hidden = false;
    $('install').disabled = false;
  }
}

async function render() {
  const { update } = await chrome.storage.local.get('update');
  $('available').hidden = !update;
  $('check').hidden = Boolean(update);
  if (!update) {
    $('title').textContent = `Version ${current} is the latest`;
    return;
  }
  $('title').textContent = `Version ${update.version} is available`;
  $('page').href = update.page;
  $('explain').textContent = (await savedFolder())
    ? `You have version ${current}.`
    : `You have version ${current}. The first time, your browser asks you to choose the folder this extension is loaded from and allow changes to it.`;
}

$('install').onclick = install;
$('check').onclick = async () => {
  say('Checking…');
  try { await ask('update.check'); say(''); } catch (e) { say(`Could not check: ${e.message}`); }
  await render();
};
if (location.hash === '#updated') {
  say(`Updated to version ${current}. Refresh any open Recreation.gov tabs.`);
  await render();
} else {
  await render();
  if ($('available').hidden) $('check').click();
}
