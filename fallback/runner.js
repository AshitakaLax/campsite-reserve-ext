// Playwright fallback: drives the shared page runner through the user's own Chrome.
import { chromium } from 'playwright';
import { createDomRunner } from '../extension/core/dom-runner.js';

/** Attach to the user's running Chrome (shared session; no second login). */
export async function attach(cdpPort, base) {
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
  const context = browser.contexts()[0];
  const origin = new URL(base).origin;
  const page = context.pages().find((p) => p.url().startsWith(origin)) ?? await context.newPage();
  return { browser, page };
}

export function createUiRunner({ page, base, config, ui, timeoutMs }) {
  const driver = {
    navigate: (url) => page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs ?? 8000 }),
    run: (func, arg) => page.evaluate(func, arg),
  };
  return createDomRunner({ name: 'playwright', driver, base, config, ui, timeoutMs });
}
