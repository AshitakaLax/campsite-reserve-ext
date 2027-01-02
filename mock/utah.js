// Mock of Utah State Parks (ReserveAmerica), using the markup of the real pages.
import { createServer } from 'node:http';

const DAY = 86400000;
const iso = (t) => new Date(t).toISOString().slice(0, 10);
const us = (d) => `${d.slice(5, 7)}/${d.slice(8)}/${d.slice(0, 4)}`;
const words = (d) => { const [w, day, m, y] = new Date(d).toUTCString().replace(',', '').split(' '); return `${w} ${m} ${day} ${y}`; };
const fromUs = (v) => { const [m, d, y] = v.split('/').map(Number); return iso(Date.UTC(y, m - 1, d)); };

/** `state.window` is the last bookable arrival; change it to open more dates. */
export async function startUtahMock({ window, afterBook = 'held', signedIn = true } = {}) {
  const state = { window, taken: new Set(), holds: [], posts: 0, reads: 0, signedIn };
  const sites = [['6675', 'CC02'], ['6676', 'CC03']];
  const status = (site, date, first) => {
    if (state.taken.has(site)) return 'r';
    if (date <= state.window) return 'a';
    return first <= state.window ? 'b' : 'x';
  };
  const letter = { a: 'A', b: 'a', x: 'X', r: 'R' };
  const html = (body) => `<!doctype html><title>Campsite Details - Mock Park, UT - Utah State Parks</title><body>${body}</body>`;
  const signIn = html('<form><input type="password"></form>');
  const days = (start) => Array.from({ length: 14 }, (_, i) => iso(Date.parse(start) + i * DAY));

  const grid = (start) => html(`<style>.br{display:flex}.td{width:50px;height:40px}</style><span id="cgroundName">Mock Park, UT</span>
    <div class="td weeknav week1"><a href='javascript: executePaging("/campsiteCalendar.do?page=matrix&calarvdate=${us(iso(Date.parse(start) - 14 * DAY))}&parkId=342171")'>Prev</a></div>
    <div class="td weeknav week2"><a href='javascript: executePaging("/campsiteCalendar.do?page=matrix&calarvdate=${us(iso(Date.parse(start) + 14 * DAY))}&parkId=342171")'>Next</a></div>
    <div class="br">${days(start).map((d) => `<div class="th calendar"><div class="date">${Number(d.slice(8))}</div></div>`).join('')}</div>
    ${sites.map(([id, name]) => `<div class="br"><div class="td sn"><div class="siteListLabel"><a href="/camping/mock/r/campsiteDetails.do?siteId=${id}&contractCode=UT&parkId=342171">${name}</a></div></div>
      <div class="td loopName">Chokecherry</div>${days(start).map((d) => { const s = status(id, d, start); return `<div class="td status ${s}">${letter[s]}</div>`; }).join('')}</div>`).join('')}`);

  const details = (site, arrival, nights, error = '') => {
    const cells = days(arrival).map((d, i) => `<div id='avail${i + 1}' class='td status ${status(site, d, arrival)} slct' data-auto-id='mday${d.replaceAll('-', '')}'></div>`).join('');
    const bookable = status(site, arrival, arrival) === 'a';
    return html(`${error && `<div id="errormsgx" class="msg error">${error}</div>`}<strong>Max Reservation Window:</strong> ${words(state.window)}
      <a href="/viewShoppingCart.do">Shopping Cart</a>
      <form id="booksiteform" method="POST" action="/switchBookingAction.do"><input type="hidden" id="siteId" name="siteId" value="${site}">
      <input type="hidden" id="selStatus" value="selStatus"><input type="hidden" id="arrivaldate" name="arrivaldate" value="${words(arrival)}">
      <input type="number" id="lengthOfStay" name="lengthOfStay" value="${nights}"><button id="btnbookdates" type="submit">Book these Dates</button></form>${cells}
      <script>setTimeout(() => { document.querySelector('#selStatus').value = '${bookable ? 'a'.repeat(nights) : 'nullnull'}'; }, 100)</script>`);
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const q = url.searchParams;
    const send = (body) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(body); };
    if (url.pathname === '/grid') return send(grid(q.get('start')));
    if (url.pathname.endsWith('/campsiteDetails.do')) { state.reads += 1; return send(details(q.get('siteId'), fromUs(q.get('arvdate')), Number(q.get('lengthOfStay')))); }
    if (url.pathname === '/viewShoppingCart.do') return send(state.signedIn ? html('<h1>Unfamiliar cart page</h1>') : signIn);
    if (url.pathname === '/switchBookingAction.do') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const form = new URLSearchParams(body);
      const arrival = iso(Date.parse(`${form.get('arrivaldate')} UTC`));
      state.posts += 1;
      if (!state.signedIn) return send(signIn);
      if (afterBook === 'taken' && state.posts === 1) {
        state.taken.add(form.get('siteId'));
        return send(details(form.get('siteId'), arrival, Number(form.get('lengthOfStay')), 'The selected site is not available for these dates.'));
      }
      state.holds.push([form.get('siteId'), arrival, Number(form.get('lengthOfStay'))]);
      return send(html(afterBook === 'strange' ? '<h1>Something new</h1>' : '<h1>Order Details</h1><label>Number of vehicles <input></label>'));
    }
    return send(html('Mock Utah State Parks'));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { state, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}
