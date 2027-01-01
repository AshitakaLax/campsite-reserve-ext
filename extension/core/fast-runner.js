import { buildRequest, parseAddToCart, parseCartStatus } from './adapter.js';

/** Fast-path runner. `send` executes a request descriptor (in the page, or via fetch in tests). */
export function createFastRunner({ contract, base, config, send }) {
  const options = (site) => ({ base, site, target: config.target, timeoutMs: config.timing.request_timeout_ms });
  const safeSend = async (req) => {
    try { return await send(req); } catch (e) { return { error: String(e.message) }; }
  };
  return {
    name: 'extension',
    async attemptAddToCart(site) {
      const res = await safeSend(buildRequest(contract, 'add_to_cart', options(site)));
      return { ...parseAddToCart(contract, res), latency_ms: res.latency_ms };
    },
    async checkCart(site) {
      return parseCartStatus(contract, await safeSend(buildRequest(contract, 'cart_status', options(site))), site);
    },
  };
}
