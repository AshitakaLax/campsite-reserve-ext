// Checkout boundary rules (design §7), kept pure so every gate is unit-testable.

/** Pre-submit assertions. Anything unreadable counts as a failure (fail closed). */
export function autoPayProblems(config, expectedSite, order) {
  const { checkout, target } = config;
  const pay = checkout.auto_pay;
  const problems = [];
  if (checkout.mode !== 'AUTO_PAY' || pay.enabled !== true) problems.push('AUTO_PAY is not double opted in');
  if (String(order.campsite_id ?? '') !== String(expectedSite.campsite_id)) problems.push('campsite_id differs or unreadable');
  if (pay.require_exact_date_match !== false
    && (order.arrival_date !== target.arrival_date || order.departure_date !== target.departure_date)) {
    problems.push('dates differ or unreadable');
  }
  if (!Number.isFinite(order.total_price) || order.total_price <= 0) problems.push('total price unreadable');
  else if (order.total_price > pay.max_total_price_usd) problems.push(`total ${order.total_price} exceeds cap ${pay.max_total_price_usd}`);
  return problems;
}

export const holdExpiresAt = (config, wonAt) => wonAt + config.checkout.hold_window_seconds * 1000;
