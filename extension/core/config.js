// Config defaults and validation (design §4). Shared by the extension and Node.
export const LIVE_BASE_URL = 'https://www.recreation.gov';
export const MODES = ['CART_ONLY', 'PREFILL_AND_HOLD', 'AUTO_PAY'];

const DEFAULTS = {
  target: { occupants: 1, equipment: 'TENT' },
  timing: {
    clock_sync_lead_seconds: 60,
    prewarm_lead_seconds: 15,
    fire_offset_ms: 0,
    release_not_open_retry_ms: 250,
    max_release_wait_seconds: 20,
    request_timeout_ms: 2500,
    rate_limit_pause_threshold_ms: 10000,
    dry_run: false,
    dry_run_base_url: 'http://127.0.0.1:8787',
  },
  fallback: {
    enable_playwright_fallback: true,
    escalate_after_consecutive_network_errors: 2,
    escalate_on_schema_mismatch: true,
    single_session_cdp_port: 9222,
  },
  checkout: {
    mode: 'CART_ONLY',
    hold_window_seconds: 900,
    cart_only: { auto_focus_cart_tab: true, sound_alert: true, webhook_url: '' },
    prefill_and_hold: {
      fill_equipment_and_vehicle: true,
      fill_emergency_or_guest_info: true,
      check_non_payment_acknowledgments: false,
      vehicle_length_ft: 0,
      vehicle_plate: '',
    },
    auto_pay: {
      enabled: false,
      max_total_price_usd: 0,
      require_exact_date_match: true,
      payment_source: 'browser_autofill_saved_card',
      allow_payment_retry_on_timeout: false,
    },
  },
};

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function merge(defaults, value) {
  if (!isObject(defaults)) return value === undefined ? defaults : value;
  const out = { ...(isObject(value) ? value : {}) };
  for (const key of Object.keys(defaults)) out[key] = merge(defaults[key], out[key]);
  return out;
}

const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s ?? '') && !Number.isNaN(Date.parse(s))
  && new Date(s).toISOString().startsWith(s);

function findSecretKeys(value, path = '') {
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([k, v]) => [
    ...(/card_?number|cvv|cvc|password|card_?exp/i.test(k) ? [path + k] : []),
    ...findSecretKeys(v, `${path}${k}.`),
  ]);
}

/** Returns the config with defaults applied, or throws listing every problem. */
export function loadConfig(raw) {
  const c = merge(DEFAULTS, raw);
  const errors = [];
  const t = c.target ?? {};

  if (!/^\d+$/.test(t.facility_id ?? '')) errors.push('target.facility_id must be a numeric string');
  if (!isDate(t.arrival_date)) errors.push('target.arrival_date must be YYYY-MM-DD');
  if (!isDate(t.departure_date)) errors.push('target.departure_date must be YYYY-MM-DD');
  if (isDate(t.arrival_date) && isDate(t.departure_date) && t.departure_date <= t.arrival_date) {
    errors.push('target.departure_date must be after arrival_date');
  }
  if (!/(Z|[+-]\d{2}:\d{2})$/.test(t.release_time_iso ?? '') || Number.isNaN(Date.parse(t.release_time_iso))) {
    errors.push('target.release_time_iso must be ISO-8601 with a timezone offset');
  }

  const list = c.campsite_shortlist;
  if (!Array.isArray(list) || list.length === 0) {
    errors.push('campsite_shortlist must be a non-empty array');
  } else {
    const ranks = list.map((s) => s.rank).sort((a, b) => a - b);
    if (!ranks.every((r, i) => r === i + 1)) errors.push('campsite_shortlist ranks must be unique, contiguous, starting at 1');
    if (!list.every((s) => /^\d+$/.test(s.campsite_id ?? ''))) errors.push('every campsite_id must be a numeric string');
    // Scheduled entries carry their own dates, so one site may appear once per arrival date.
    if (new Set(list.map((s) => `${s.campsite_id} ${s.arrival_date ?? ''}`)).size !== list.length) errors.push('campsite_id values must be unique');
    c.campsite_shortlist = [...list].sort((a, b) => a.rank - b.rank);
  }

  const { mode, auto_pay: pay } = c.checkout;
  if (!MODES.includes(mode)) errors.push(`checkout.mode must be one of ${MODES.join(', ')}`);
  if (mode === 'AUTO_PAY') {
    if (pay.enabled !== true) errors.push('AUTO_PAY requires checkout.auto_pay.enabled = true');
    if (!Number.isFinite(pay.max_total_price_usd) || pay.max_total_price_usd <= 0) {
      errors.push('AUTO_PAY requires a finite checkout.auto_pay.max_total_price_usd > 0');
    }
  }
  if (pay.allow_payment_retry_on_timeout !== false) {
    errors.push('allow_payment_retry_on_timeout must be false: payment is never resubmitted');
  }
  for (const key of findSecretKeys(c)) errors.push(`do not store secrets in config (${key})`);

  if (errors.length) throw new Error(`Invalid config:\n- ${errors.join('\n- ')}`);
  return c;
}

export const baseUrl = (config) => (config.timing.dry_run ? config.timing.dry_run_base_url : LIVE_BASE_URL).replace(/\/$/, '');
