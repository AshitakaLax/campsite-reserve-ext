const $ = (id) => document.getElementById(id);
$('version').textContent = `Version ${chrome.runtime.getManifest().version}`;

async function render() {
  const { status } = await chrome.storage.local.get('status');
  const { events = [] } = await chrome.storage.session.get('events');
  $('status').textContent = status ? `${status.status} ${status.reason ?? status.error ?? status.site?.site_label ?? ''}` : 'IDLE';
  const until = status?.expires ?? (['SCHEDULED', 'ARMED'].includes(status?.status) ? status.release : null);
  const s = until ? Math.max(0, Math.ceil((until - Date.now()) / 1000)) : null;
  $('countdown').textContent = s === null ? '' : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  $('events').textContent = events.slice(-12).map((e) => `${e.ts.slice(11, 23)} ${e.event} ${e.rank ?? ''} ${e.class ?? ''}`).join('\n');
}

$('schedules').onclick = () => chrome.runtime.sendMessage({ type: 'schedule.open' });
$('arm').onclick = async () => {
  $('error').textContent = '';
  try {
    const config = JSON.parse($('config').value);
    const contract = $('contract').value.trim() ? JSON.parse($('contract').value) : null;
    const res = await chrome.runtime.sendMessage({ type: 'arm', config, contract });
    if (!res.ok) $('error').textContent = res.error;
  } catch (e) { $('error').textContent = e.message; }
};
$('disarm').onclick = () => chrome.runtime.sendMessage({ type: 'disarm' });
setInterval(render, 500);
render();
