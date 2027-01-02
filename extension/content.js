// Right-click a square that is not open yet on a campground's availability grid (NR on
// Recreation.gov, X or the small "a" on Utah State Parks) to schedule that site. Runs as a classic content script, so it cannot import modules.
(() => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const two = (n) => String(n).padStart(2, '0');
  const isoDate = (d) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
  let host = null;

  // One adapter per website: which squares, what they say, and when they open.
  const recreation = {
    grid: '#availability-table',
    cells: '#availability-table td.not-yet-released, #availability-table button[aria-label*="Not Yet Released"]',
    source: 'Opening time read from Recreation.gov.',
    read(target) {
      const td = target.closest?.(this.cells)?.closest('td');
      const button = td?.querySelector('button[aria-label]');
      const row = td?.closest('tr');
      // e.g. "Jul 2, 2027 - Site 034 is Not Yet Released. Click NR to learn more."
      const m = button?.getAttribute('aria-label').match(/^(\w+ \d{1,2}, \d{4}) - Site (.+?) is Not Yet Released/i);
      const facility = location.pathname.match(/\/campgrounds\/(\d+)/)?.[1];
      if (!m || !/^\d+$/.test(row?.id ?? '') || !facility) return null;
      return {
        button,
        item: {
          site: 'recreation',
          facility_id: facility,
          facility_name: document.title.split(/,| - /)[0].trim(),
          campsite_id: row.id,
          site_label: `Site ${m[2].trim()}`,
          loop: row.querySelector('.loop-name')?.textContent.trim() ?? '',
          arrival_date: isoDate(new Date(m[1])),
        },
      };
    },
    /** Recreation.gov's own NR dialog states the opening time, in this browser's timezone. */
    async opens({ button, item }) {
      const pattern = /beginning on (\d\d)\/(\d\d)\/(\d{4}), check back on (\d\d)\/(\d\d)\/(\d{4}) at (\d\d?):(\d\d) ([AP])M/i;
      button.click();
      for (let i = 0; i < 50; i++) {
        await wait(50);
        const dialog = [...document.querySelectorAll('[role="dialog"]')].find((d) => pattern.test(d.textContent));
        if (!dialog) continue;
        const [, sm, sd, sy, m, d, y, h, min, half] = dialog.textContent.match(pattern);
        [...dialog.querySelectorAll('button')].find((b) => /got it|close/i.test(b.textContent || b.getAttribute('aria-label')))?.click();
        if (`${sy}-${sm}-${sd}` !== item.arrival_date) return {};
        return { at: new Date(+y, m - 1, +d, (h % 12) + (/p/i.test(half) ? 12 : 0), +min) };
      }
      return {};
    },
  };

  const utah = {
    grid: '.td.status',
    cells: '.td.status.x, .td.status.b', // "X", and the small "a" in a triangle
    source: 'Worked out from this site\'s booking window: midnight Mountain Time. If it opens later, it keeps checking for 12 hours.',
    /** First date shown: the paging links point two weeks either side of it. */
    start() {
      const linked = (n) => document.querySelector(`.weeknav.week${n} a`)?.getAttribute('href')?.match(/calarvdate=(\d\d)\/(\d\d)\/(\d{4})/);
      const shown = Number(document.querySelector('.th.calendar .date')?.textContent);
      for (const [link, shift] of [[linked(2), -14], [linked(1), 14]]) {
        if (!link) continue;
        const date = new Date(+link[3], link[1] - 1, +link[2] + shift);
        if (date.getDate() === shown) return date; // must agree with the header
      }
      return null;
    },
    read(target) {
      const cell = target.closest?.(this.cells);
      const row = cell?.closest('.br');
      const link = row?.querySelector('.siteListLabel a[href*="siteId="]');
      const start = link && this.start();
      if (!start) return null;
      const query = new URL(link.href).searchParams;
      const index = [...row.querySelectorAll('.td.status')].indexOf(cell);
      return {
        item: {
          site: 'utah',
          facility_id: query.get('parkId'),
          facility_name: (document.querySelector('#cgroundName')?.textContent ?? document.title.split(' - ')[1] ?? '').replace(/, UT\s*$/, '').trim(),
          campsite_id: query.get('siteId'),
          site_label: `Site ${link.textContent.trim()}`,
          loop: row.querySelector('.loopName')?.textContent.trim() ?? '',
          arrival_date: isoDate(new Date(start.getFullYear(), start.getMonth(), start.getDate() + index)),
        },
      };
    },
    async opens({ item }) {
      const res = await chrome.runtime.sendMessage({ type: 'utah.opens', item }).catch(() => null);
      return res?.ok ? { at: new Date(res.value) } : { note: res?.error };
    },
  };

  const adapter = () => (location.hostname === 'utahstateparks.reserveamerica.com' || document.querySelector('.siteListLabel') ? utah : recreation);
  const readCell = (target) => adapter().read(target);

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
      $('#msg').textContent = res?.ok ? 'Scheduled. It will be held for you when it opens.' : res?.error ?? 'Could not schedule';
      if (!res?.ok) $('[type=submit]').disabled = false;
    };
    const { at: release, note } = await adapter().opens(cell);
    if (host !== mine) return; // closed or reopened meanwhile
    document.body.append(host);
    if (release) $('#opens').value = `${isoDate(release)}T${two(release.getHours())}:${two(release.getMinutes())}`;
    $('#msg').textContent = release ? adapter().source : note ?? 'Could not read the opening time. Enter it yourself.';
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
  style.textContent = '[data-campsite-scheduled] { outline: 3px solid #2e7d32; outline-offset: -3px; }';
  document.head?.append(style);
  async function paint() {
    if (!chrome.runtime?.id) { clearInterval(timer); return; } // extension reloaded
    if (!document.querySelector(adapter().grid)) return;
    const { schedules = [] } = await chrome.storage.local.get('schedules');
    const wanted = new Set(schedules.filter((s) => ['SCHEDULED', 'WATCHING'].includes(s.status) && s.base === location.origin).map((s) => `${s.campsite_id} ${s.arrival_date}`));
    for (const td of document.querySelectorAll(adapter().cells)) {
      const cell = wanted.size ? readCell(td) : null;
      td.toggleAttribute('data-campsite-scheduled', Boolean(cell && wanted.has(`${cell.item.campsite_id} ${cell.item.arrival_date}`)));
    }
  }
  const timer = setInterval(paint, 1500);
})();
