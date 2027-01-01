// Every selector and text pattern the Playwright path depends on. Override any of these
// with a "ui" block in the contract file when the site changes.
export const DEFAULT_UI = {
  campsite_path: '/camping/campsites/{campsite_id}',
  cart_path: '/cart',
  // Verified against the public campsite page on 2027-01-01:
  settle_ms: 2000,
  next_month: '^Next$',
  add_to_cart: '^Add to Cart$',
  not_released: 'Not Yet Released',
  available: '- Available|selected - Available',
  checkout_ok: '- (Available|Checkout)|selected',
  // NOT verified (they need a signed-in session). Check them before relying on them:
  success_url: '/(cart|orderdetails|checkout)',
  unavailable_text: 'no longer available|not available|unavailable|already (reserved|in a cart)',
  cart_empty_text: 'cart is empty|no items in your cart',
  proceed_to_checkout: 'proceed|continue to checkout',
  occupants_label: 'number of (people|occupants|campers)',
  equipment_label: 'equipment',
  vehicle_length_label: 'length',
  vehicle_plate_label: 'plate',
  acknowledgment_label: 'i (have read|agree|acknowledge|understand)',
  total_selector: '[data-testid="order-total"]',
  order_site_selector: '[data-campsite-id]',
  arrival_selector: '[data-testid="arrival-date"]',
  departure_selector: '[data-testid="departure-date"]',
  pay_button: '^(pay|pay now|complete (purchase|reservation))$',
  confirmation_text: 'confirmation|reservation (is )?confirmed',
};
