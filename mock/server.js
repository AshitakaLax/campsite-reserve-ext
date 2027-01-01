#!/usr/bin/env node
// Local stub of the endpoints and pages the tool touches (design §9). Fake data only.
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

// Per-campsite list of outcomes, consumed one per attempt; the last one repeats.
export const SCENARIOS = {
  happy: {},
  waterfall: { 10001: ['taken'], 10002: ['taken'] },
  not_open: { 10001: ['not_open', 'not_open', 'not_open', 'ok'] },
  rate_limit: { 10001: ['rate_limit', 'ok'] },
  escalation: { 10001: ['taken'], 10002: ['malformed', 'ok'] },
  ghost_hold: { 10001: ['ghost'] }, // hold is created but the response is a 502
  captcha: { 10001: ['captcha'] },
  auth: { 10001: ['auth'] },
};

const page = (title, body) => `<!doctype html><meta charset="utf-8"><title>${title}</title>
<script>localStorage.setItem('mock_account', JSON.stringify({access_token:'mock-token'}))</script>${body}`;

const label = (d) => new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(d);

export async function startMock({ port = 0, scenario = 'happy', total = 78, payment = 'ok' } = {}) {
  const state = { attempts: [], cart: [], payments: 0, steps: structuredClone(SCENARIOS[scenario] ?? {}), total, payment };
  const next = (id) => {
    const steps = state.steps[id];
    return !steps ? 'ok' : steps.length > 1 ? steps.shift() : steps[0];
  };
  const hold = (campsite_id, arrival, departure) => {
    const item = { cart_id: `cart_${campsite_id}`, campsite_id, arrival, departure };
    state.cart.push(item);
    return item;
  };

  // One outcome model for both the API and the UI.
  function addToCart(id, arrival, departure) {
    state.attempts.push(id);
    const step = next(id);
    if (step === 'ok') return [200, { cart: { id: hold(id, arrival, departure).cart_id, total: state.total } }];
    if (step === 'ghost') { hold(id, arrival, departure); return [502, { error: 'bad gateway' }]; }
    if (step === 'taken') return [409, { error: 'Site is no longer available' }];
    if (step === 'not_open') return [400, { error: 'Dates not yet released' }];
    if (step === 'rate_limit') return [429, { error: 'slow down' }, { 'retry-after': '1' }];
    if (step === 'captcha') return [403, { error: 'captcha required' }];
    if (step === 'auth') return [401, { error: 'unauthorized' }];
    return [200, { unexpected: true }];
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://mock');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const send = (status, body, headers = {}) => {
      const json = typeof body !== 'string';
      res.writeHead(status, { 'content-type': json ? 'application/json' : 'text/html; charset=utf-8', ...headers });
      res.end(json ? JSON.stringify(body) : body);
    };
    const path = url.pathname;

    if (path.startsWith('/mock-api/')) {
      if (req.headers.authorization !== 'Bearer mock-token') return send(401, { error: 'unauthorized' });
      if (path === '/mock-api/cart') return send(200, { items: state.cart });
      const b = JSON.parse(raw);
      return send(...addToCart(b.campsite_id, b.arrival, b.departure));
    }
    if (path === '/mock-ui/add') {
      const b = JSON.parse(raw);
      return send(...addToCart(b.campsite_id, b.arrival, b.departure));
    }
    if (path === '/mock-ui/pay') {
      state.payments += 1;
      if (state.payment === 'hang') return; // never answer
      return send(200, { ok: true });
    }

    const site = path.match(/^\/camping\/campsites\/(\d+)$/)?.[1];
    if (site) {
      const unreleased = state.steps[site]?.[0] === 'not_open';
      if (unreleased) next(site);
      const status = unreleased ? 'Not Yet Released' : 'Available';
      // Two months around July 2027, mirroring the live calendar's aria-labels.
      const cells = [];
      for (let t = Date.UTC(2027, 6, 1); t < Date.UTC(2027, 8, 1); t += 86400000) {
        const d = new Date(t);
        cells.push(`<div role="button" tabindex="0" data-date="${d.toISOString().slice(0, 10)}" aria-label="${label(d)} - Unavailable">${d.getUTCDate()}</div>`);
      }
      return send(200, page(`Site ${site}`, `<button>Next</button><div id="cal">${cells.join('')}</div>
<button id="add" disabled>Add to Cart</button><div role="alert" id="msg"></div>
<script>
const picked = [];
// Like the live page: placeholders first, real statuses once availability "loads".
setTimeout(() => {
  for (const cell of document.getElementById('cal').children) {
    cell.setAttribute('aria-label', cell.getAttribute('aria-label').replace('Unavailable', '${status}'));
  }
}, 500);
document.getElementById('cal').onclick = (e) => {
  picked.push(e.target.dataset.date);
  e.target.setAttribute('aria-label', e.target.getAttribute('aria-label').replace(' - ', ' selected - '));
  document.getElementById('add').disabled = picked.length < 2;
};
document.getElementById('add').onclick = async () => {
  const r = await fetch('/mock-ui/add', { method: 'POST', body: JSON.stringify({ campsite_id: '${site}', arrival: picked[0], departure: picked[1] }) });
  if (r.ok && (await r.json()).cart) location.href = '/cart';
  else if (r.status === 409) document.getElementById('msg').textContent = 'Site is no longer available';
};
</script>`));
    }
    if (path === '/cart') {
      const items = state.cart.map((i) => `<li data-campsite-id="${i.campsite_id}">Campsite ${i.campsite_id}</li>`).join('');
      return send(200, page('Cart', items ? `<ul>${items}</ul><a href="/checkout">Proceed to checkout</a>` : '<p>Your cart is empty</p>'));
    }
    if (path === '/checkout') {
      const i = state.cart[0] ?? {};
      return send(200, page('Checkout', `
<label>Number of people <input id="people"></label>
<label>Equipment <select id="equipment"><option></option><option>TENT</option><option>RV</option></select></label>
<label>Vehicle length <input id="length"></label>
<label>License plate <input id="plate"></label>
<label><input type="checkbox" id="ack"> I agree to the rules</label>
<div data-campsite-id="${i.campsite_id}"></div>
<span data-testid="arrival-date">${i.arrival}</span> <span data-testid="departure-date">${i.departure}</span>
<div data-testid="order-total">$${state.total.toFixed(2)}</div>
<button id="pay">Pay</button><div id="done"></div>
<script>
document.getElementById('pay').onclick = async () => {
  await fetch('/mock-ui/pay', { method: 'POST' });
  document.getElementById('done').textContent = 'Reservation confirmed';
};
</script>`));
    }
    send(200, page('Mock Recreation', '<h1>Mock Recreation.gov</h1>'));
  });

  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return {
    state,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => { server.closeAllConnections(); return new Promise((r) => server.close(r)); },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const mock = await startMock({ port: Number(process.env.PORT ?? 8787), scenario: process.argv[2] ?? 'happy' });
  console.log(`mock (${process.argv[2] ?? 'happy'}) on ${mock.url}; scenarios: ${Object.keys(SCENARIOS).join(', ')}`);
}
