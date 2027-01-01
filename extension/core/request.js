// Performs one adapter request. MUST stay self-contained: the extension injects this
// function's source into the recreation.gov page (MAIN world), so it can use the page's
// cookies and login token without the token ever leaving the page.
export async function pageRequest(req) {
  const headers = { ...req.headers };
  if (req.auth) {
    let token;
    try {
      token = globalThis.localStorage.getItem(req.auth.local_storage_key);
      if (req.auth.json_path) {
        token = req.auth.json_path.split('.').reduce((o, k) => o?.[k], JSON.parse(token));
      }
    } catch { token = null; }
    if (!token) return { error: 'NO_AUTH_TOKEN' };
    headers[req.auth.header ?? 'authorization'] = (req.auth.prefix ?? 'Bearer ') + token;
  }
  const started = performance.now();
  try {
    const res = await fetch(req.url, {
      method: req.method,
      headers,
      body: req.body,
      credentials: 'include',
      cache: 'no-store',
      signal: AbortSignal.timeout(req.timeoutMs),
    });
    const body = await res.text();
    return {
      status: res.status,
      headers: {
        'content-type': res.headers.get('content-type') ?? '',
        'retry-after': res.headers.get('retry-after') ?? '',
      },
      body: body.slice(0, 200000),
      redirectedToLogin: res.redirected && /log-?in|sign-?in/i.test(res.url),
      latency_ms: Math.round(performance.now() - started),
    };
  } catch (e) {
    return { error: e.name === 'TimeoutError' ? 'TIMEOUT' : String(e.message), latency_ms: Math.round(performance.now() - started) };
  }
}
