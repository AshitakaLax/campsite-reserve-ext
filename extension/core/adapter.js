// Endpoint Adapter (design §6 note). Every request shape and response parser for the
// fast path lives here, driven by a "contract" JSON file. Nothing else knows about endpoints.

export function contractProblems(contract) {
  if (!contract) return ['no endpoint contract loaded'];
  const problems = [];
  for (const name of ['add_to_cart', 'cart_status']) {
    const e = contract[name];
    if (!e?.path || !e?.method) problems.push(`contract.${name} needs method and path`);
    else if (!e.path.startsWith('/') && e.path !== 'REPLACE_ME') problems.push(`contract.${name}.path must start with /`);
    else if (JSON.stringify(e).includes('REPLACE_ME')) problems.push(`contract.${name} still contains REPLACE_ME`);
  }
  if (!contract.add_to_cart?.cart_id_path) problems.push('contract.add_to_cart.cart_id_path is required');
  if (!contract.cart_status?.items_path) problems.push('contract.cart_status.items_path is required');
  return problems;
}

export const getPath = (obj, path) => (path ? path.split('.').reduce((o, k) => o?.[k], obj) : obj);

function fill(template, vars) {
  if (typeof template === 'string') {
    return template.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
  }
  if (Array.isArray(template)) return template.map((v) => fill(v, vars));
  if (template && typeof template === 'object') {
    return Object.fromEntries(Object.entries(template).map(([k, v]) => [k, fill(v, vars)]));
  }
  return template;
}

export function buildRequest(contract, name, { base, target, site, timeoutMs }) {
  const e = contract[name];
  const vars = {
    facility_id: target.facility_id,
    campsite_id: site?.campsite_id ?? '',
    arrival_date: target.arrival_date,
    departure_date: target.departure_date,
    arrival_iso: `${target.arrival_date}T00:00:00.000Z`,
    departure_iso: `${target.departure_date}T00:00:00.000Z`,
  };
  const headers = { accept: 'application/json', ...fill(e.headers ?? {}, vars) };
  const body = e.body === undefined ? undefined : JSON.stringify(fill(e.body, vars));
  if (body !== undefined) headers['content-type'] = 'application/json';
  return { url: base + fill(e.path, vars), method: e.method, headers, body, auth: contract.auth ?? null, timeoutMs };
}

const DEFAULT_PATTERNS = {
  captcha: 'captcha|challenge|verification token',
  release_not_open: 'not yet (released|available|open)|not_yet_released|release[_ ]not[_ ]open',
  unavailable: 'unavailable|not available|already (reserved|in a cart|held)|sold out|conflict|invalid date',
  auth: 'log ?in|sign ?in|unauthorized',
};

const pattern = (contract, name) => new RegExp(contract?.patterns?.[name] ?? DEFAULT_PATTERNS[name], 'i');

function parseJson(text) {
  try { return JSON.parse(text); } catch { return undefined; }
}

function retryAfterMs(headers) {
  const value = headers?.['retry-after'];
  if (!value) return undefined;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, ms) : undefined;
}

// Classes shared by both endpoints (design §6 error matrix).
export function classifyFailure(contract, res) {
  const { status, body = '', headers = {}, redirectedToLogin } = res;
  if (res.error === 'NO_AUTH_TOKEN' || status === 401 || redirectedToLogin) return { status: 'AUTH_EXPIRED' };
  if (status === 429) return { status: 'RATE_LIMITED', retry_after_ms: retryAfterMs(headers) };
  if (res.error || !status || status >= 500) return { status: 'TRANSIENT_ERROR', detail: res.error };
  const isHtml = /text\/html/i.test(headers['content-type'] ?? '');
  // A 403 we cannot explain is treated as a block: stop and let the human look.
  if (status === 403 || ((isHtml || status >= 400) && pattern(contract, 'captcha').test(body))) {
    return { status: 'CAPTCHA_REQUIRED' };
  }
  if (isHtml && status < 300 && pattern(contract, 'auth').test(body)) return { status: 'AUTH_EXPIRED' };
  return null;
}

export function parseAddToCart(contract, res) {
  const failure = classifyFailure(contract, res);
  if (failure) return { http_status: res.status, ...failure };
  const out = { http_status: res.status };
  const json = parseJson(res.body);
  const cartId = json && getPath(json, contract.add_to_cart.cart_id_path);
  if (res.status >= 200 && res.status < 300 && cartId) {
    return { ...out, status: 'CART_WON', cart_id: String(cartId), total_price: getPath(json, contract.add_to_cart.total_price_path ?? 'total_price') };
  }
  const text = res.body ?? '';
  if (pattern(contract, 'release_not_open').test(text)) return { ...out, status: 'RELEASE_NOT_OPEN' };
  if (res.status === 409 || (res.status < 500 && pattern(contract, 'unavailable').test(text))) {
    return { ...out, status: 'SITE_UNAVAILABLE' };
  }
  return { ...out, status: 'SCHEMA_MISMATCH', detail: 'Missing expected cart hold field in response body' };
}

/** Is `site` already held? state: holding | other | empty | unknown */
export function parseCartStatus(contract, res, site) {
  const failure = classifyFailure(contract, res);
  if (failure) return { state: 'unknown', reason: failure.status };
  const json = parseJson(res.body);
  const items = json && getPath(json, contract.cart_status.items_path);
  if (res.status < 200 || res.status >= 300 || !Array.isArray(items)) return { state: 'unknown', reason: 'SCHEMA_MISMATCH' };
  if (items.length === 0) return { state: 'empty' };
  const idPath = contract.cart_status.campsite_id_path ?? 'campsite_id';
  const mine = items.find((i) => String(getPath(i, idPath)) === String(site?.campsite_id));
  return mine
    ? { state: 'holding', cart_id: String(getPath(mine, contract.cart_status.cart_id_path ?? 'cart_id') ?? '') }
    : { state: 'other' };
}
