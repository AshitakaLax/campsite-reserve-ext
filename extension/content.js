// Right-click an NR (not yet released) square on a campground's availability grid to
// schedule that site. Runs as a classic content script, so it cannot import modules.
(() => {
  const CELL = '#availability-table td.not-yet-released, #availability-table button[aria-label*="Not Yet Released"]';
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const two = (n) => String(n).padStart(2, '0');
  const isoDate = (d) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
  let host = null;

  function readCell(target) {
    const td = target.closest?.(CELL)?.closest('td');
    const button = td?.querySelector('button[aria-label]');
    const row = td?.closest('tr');
    // e.g. "Jul 2, 2027 - Site 034 is Not Yet Released. Click NR to learn more."
    const m = button?.getAttribute('aria-label').match(/^(\w+ \d{1,2}, \d{4}) - Site (.+?) is Not Yet Released/i);
    const facility = location.pathname.match(/\/campgrounds\/(\d+)/)?.[1];
    if (!m || !/^\d+$/.test(row?.id ?? '') || !facility) return null;
    return {
      button,
      item: {
        base: location.origin,
        facility_id: facility,
        facility_name: document.title.split(/,| - /)[0].trim(),
        campsite_id: row.id,
        site_label: `Site ${m[2].trim()}`,
        loop: row.querySelector('.loop-name')?.textContent.trim() ?? '',
        arrival_date: isoDate(new Date(m[1])),
      },
    };
  }

  /** Recreation.gov's own NR dialog states the opening time, in this browser's timezone. */
  async function readRelease({ button, item }) {
    const pattern = /beginning on (\d\d)\/(\d\d)\/(\d{4}), check back on (\d\d)\/(\d\d)\/(\d{4}) at (\d\d?):(\d\d) ([AP])M/i;
    button.click();
    for (let i = 0; i < 50; i++) {
      await wait(50);
      const dialog = [...document.querySelectorAll('[role="dialog"]')].find((d) => pattern.test(d.textContent));
      if (!dialog) continue;
      const [, sm, sd, sy, m, d, y, h, min, half] = dialog.textContent.match(pattern);
      [...dialog.querySelectorAll('button')].find((b) => /got it|close/i.test(b.textContent || b.getAttribute('aria-label')))?.click();
      if (`${sy}-${sm}-${sd}` !== item.arrival_date) return null;
      return new Date(+y, m - 1, +d, (h % 12) + (/p/i.test(half) ? 12 : 0), +min);
    }
    return null;
  }

  function close() { host?.remove(); host = null; }

  async function open(cell, x, y) {
    close();
    const mine = (host = document.createElement('div'));
    host.id = 'campsite-reserve-panel';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>
      form { position: fixed; z-index: 2147483647; width: 290px; box-sizing: border-box; padding: 16px; background: #fff; color: #1d241f;
        border: 1px solid #c3ccc5; border-radius: 8px; box-shadow: 0 8px 28px #0004; font: 14px/1.4 system-ui, sans-serif; }
      h2 { font-size: 16px; margin: 0; } p { margin: 2px 0 12px; color: #5a655d; }
      label { display: block; margin-bottom: 10px; } input { display: block; width: 100%; box-sizing: border-box; font: inherit; padding: 6px; margin-top: 3px; }
      button { font: inherit; padding: 7px 12px; cursor: pointer; border-radius: 5px; border: 1px solid #c3ccc5; background: #fff; color: inherit; }
      button[type=submit] { background: #2e7d32; border-color: #2e7d32; color: #fff; } button:disabled { opacity: .5; cursor: default; }
      #msg { min-height: 1.4em; margin: 8px 0 0; } a { color: #2e7d32; cursor: pointer; text-decoration: underline; }
    </style>
    <form role="dialog" aria-label="Schedule this campsite">
      <h2></h2><p id="stay"></p>
      <label>Nights <input id="nights" type="number" min="1" max="14" value="1" required></label>
      <label>Opens (your time) <input id="opens" type="datetime-local" required></label>
      <button type="submit" disabled>Schedule</button> <button type="button" id="close">Close</button>
      <p id="msg" role="status">Reading the opening time…</p>
      <a id="all" role="button" tabindex="0">View scheduled reservations</a>
    </form>`;
    const $ = (s) => root.querySelector(s);
    const form = $('form');
    form.style.left = `${Math.max(8, Math.min(x, innerWidth - 300))}px`;
    form.style.top = `${Math.max(8, Math.min(y, innerHeight - 340))}px`;
    $('h2').textContent = `${cell.item.site_label}, ${cell.item.facility_name}`;
    const stay = () => {
      const from = new Date(`${cell.item.arrival_date}T00:00:00`);
      const to = new Date(from);
      to.setDate(to.getDate() + (Number($('#nights').value) || 1));
      const f = (d) => d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
      $('#stay').textContent = `${f(from)} → ${f(to)}`;
    };
    stay();
    $('#nights').oninput = stay;
    $('#close').onclick = close;
    $('#all').onclick = () => chrome.runtime.sendMessage({ type: 'schedule.open' });
    // Keep the site's own keyboard shortcuts and modal handling away from the form.
    for (const type of ['keydown', 'keyup', 'keypress']) form.addEventListener(type, (e) => { if (e.key === 'Escape') close(); e.stopPropagation(); });
    form.onsubmit = async (e) => {
      e.preventDefault();
      $('[type=submit]').disabled = true;
      let res;
      try {
        res = await chrome.runtime.sendMessage({
          type: 'schedule.add',
          item: { ...cell.item, nights: Number($('#nights').value), release_time_iso: new Date($('#opens').value).toISOString() },
        });
      } catch { res = { error: 'The extension was updated. Refresh this page and try again.' }; }
      $('#msg').textContent = res?.ok ? 'Scheduled. It will be added to your cart when it opens.' : res?.error ?? 'Could not schedule';
      if (!res?.ok) $('[type=submit]').disabled = false;
    };
    const release = await readRelease(cell);
    if (host !== mine) return; // closed or reopened meanwhile
    document.body.append(host);
    if (release) $('#opens').value = `${isoDate(release)}T${two(release.getHours())}:${two(release.getMinutes())}`;
    $('#msg').textContent = release ? 'Opening time read from Recreation.gov.' : 'Could not read the opening time. Enter it yourself.';
    $('[type=submit]').disabled = false;
    $('#nights').focus();
  }

  document.addEventListener('contextmenu', (e) => {
    const cell = readCell(e.target);
    if (!cell) return; // the normal menu everywhere else
    e.preventDefault();
    e.stopPropagation();
    open(cell, e.clientX, e.clientY);
  }, true);
  document.addEventListener('pointerdown', (e) => { if (host && !e.composedPath().includes(host)) close(); }, true);

  // Outline squares that are already scheduled. The grid re-renders, so repaint.
  const style = document.createElement('style');
  style.textContent = '#availability-table [data-campsite-scheduled] { outline: 3px solid #2e7d32; outline-offset: -3px; }';
  document.head?.append(style);
  async function paint() {
    if (!chrome.runtime?.id) { clearInterval(timer); return; } // extension reloaded
    if (!document.querySelector('#availability-table')) return;
    const { schedules = [] } = await chrome.storage.local.get('schedules');
    const wanted = new Set(schedules.filter((s) => s.status === 'SCHEDULED').map((s) => `${s.campsite_id} ${s.arrival_date}`));
    for (const td of document.querySelectorAll('#availability-table td.not-yet-released')) {
      const cell = wanted.size ? readCell(td) : null;
      td.toggleAttribute('data-campsite-scheduled', Boolean(cell && wanted.has(`${cell.item.campsite_id} ${cell.item.arrival_date}`)));
    }
  }
  const timer = setInterval(paint, 1500);
})();
