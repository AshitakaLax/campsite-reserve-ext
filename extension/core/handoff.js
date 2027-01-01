/** Handoff payload (design §8). Built only after the extension has stopped issuing requests. */
export function buildHandoff(config, result, runStartedAt = new Date()) {
  const stamp = runStartedAt.toISOString().replace(/[-:]/g, '').replace('T', '_').slice(0, 15);
  return {
    handoff_id: `ho_${stamp}_${Math.random().toString(16).slice(2, 6)}`,
    reason: result.reason,
    last_error: result.detail ?? null,
    ambiguous_attempt: result.ambiguous_attempt === true,
    owner_released_at: new Date().toISOString(),
    current_rank_index: result.index,
    remaining_shortlist: config.campsite_shortlist.slice(result.index),
    target: config.target,
    checkout_mode: config.checkout.mode,
    cdp_port: config.fallback.single_session_cdp_port,
  };
}
