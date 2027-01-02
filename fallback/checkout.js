// PREFILL_AND_HOLD and AUTO_PAY handlers (design §7). No payment data is ever read,
// typed or stored here: payment comes from the browser's own saved card.
import { existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { autoPayProblems } from '../extension/core/checkout.js';
import { DEFAULT_UI } from '../extension/core/ui.js';

const re = (s) => new RegExp(s, 'i');

async function fillField(page, label, value, filled) {
  const field = page.getByLabel(re(label)).first();
  if (!(await field.count()) || value === '' || value === 0 || value === undefined) return;
  try {
    if (await field.evaluate((e) => e.tagName === 'SELECT')) await field.selectOption({ label: String(value) }, { timeout: 2000 });
    else await field.fill(String(value), { timeout: 2000 });
    filled.push(label);
  } catch { /* leave it for the human */ }
}

export async function prefill({ page, base, config, ui: overrides = {} }) {
  const ui = { ...DEFAULT_UI, ...overrides };
  const options = config.checkout.prefill_and_hold;
  if (!new URL(page.url()).pathname.match(/orderdetails|checkout/)) {
    await page.goto(base + ui.cart_path, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: re(ui.proceed_to_checkout) }).or(page.getByRole('link', { name: re(ui.proceed_to_checkout) }))
      .first().click({ timeout: 8000 }).catch(() => {});
    await page.waitForLoadState('domcontentloaded');
  }
  const filled = [];
  await page.locator('input, select').first().waitFor({ timeout: 8000 }).catch(() => {});
  if (options.fill_emergency_or_guest_info) await fillField(page, ui.occupants_label, config.target.occupants, filled);
  if (options.fill_equipment_and_vehicle) {
    await fillField(page, ui.equipment_label, config.target.equipment, filled);
    await fillField(page, ui.vehicle_length_label, options.vehicle_length_ft, filled);
    await fillField(page, ui.vehicle_plate_label, options.vehicle_plate, filled);
  }
  if (options.check_non_payment_acknowledgments) {
    for (const box of await page.getByRole('checkbox', { name: re(ui.acknowledgment_label) }).all()) {
      await box.check({ timeout: 2000 }).catch(() => {});
    }
  }
  return { filled };
}

async function readOrder(page, ui) {
  const attr = async (selector, name) => {
    const el = page.locator(selector).first();
    if (!(await el.count())) return undefined;
    return name ? el.getAttribute(name) : (await el.innerText()).trim();
  };
  const total = await attr(ui.total_selector);
  const amount = total?.match(/^\D*?\$\s*([\d,]+\.\d{2})\s*$/)?.[1];
  return {
    campsite_id: await attr(ui.order_site_selector, 'data-campsite-id'),
    arrival_date: await attr(ui.arrival_selector),
    departure_date: await attr(ui.departure_selector),
    total_price: amount === undefined ? undefined : Number(amount.replace(/,/g, '')),
  };
}

export async function autoPay({ page, base, config, site, stateDir, ui: overrides = {}, timeoutMs = 20000, log = () => {} }) {
  const ui = { ...DEFAULT_UI, ...overrides };
  await prefill({ page, base, config, ui });

  // Written before the click so a crash or restart can never submit twice.
  mkdirSync(stateDir, { recursive: true });
  const marker = join(stateDir, `payment_${site.campsite_id}_${config.target.arrival_date}${config.timing.dry_run ? '_dry' : ''}.lock`);
  if (existsSync(marker)) return { status: 'HELD_FOR_HUMAN', problems: ['a payment was already submitted for this site and date'] };

  const order = await readOrder(page, ui);
  const problems = autoPayProblems(config, site, order);
  const button = page.getByRole('button', { name: re(ui.pay_button) });
  if (!problems.length && ((await button.count()) !== 1 || await button.isDisabled())) {
    problems.push('pay button missing, ambiguous or disabled');
  }
  log({ event: 'AUTO_PAY_ASSERT', problems, total_price: order.total_price });
  if (problems.length) return { status: 'HELD_FOR_HUMAN', problems };

  writeFileSync(marker, new Date().toISOString(), { flag: 'wx' });
  log({ event: 'PAYMENT_SUBMIT' });
  try {
    await button.click({ timeout: timeoutMs });
    await page.getByText(re(ui.confirmation_text)).first().waitFor({ timeout: timeoutMs });
    return { status: 'PAID', total_price: order.total_price };
  } catch {
    return { status: 'AMBIGUOUS_PAYMENT_STATE' };
  }
}
