// api/provisional-sweep.js, the 24h provisional-hold expiry sweep (docs/provisional-holds.md
// phase 4). Cron every 15 min behind CRON_SECRET (same auth pattern as refund-worker).
//
// For each 'held' booking past held_expires_at:
//   - COI now covered            -> SKIP. The brand did their part; resolution belongs to the
//                                   capture paths (retailer confirm, or the COI-approval hook for
//                                   auto-confirm retailers). Never punish an insured brand with an
//                                   expiry. (The Stripe auth itself dies at ~7d worst-case.)
//   - authorized (auth placed)   -> cancel the PI ($0 charged, $0 fee), converge the ledger via
//                                   apply_authorization_canceled, email "hold released".
//   - unpaid (never authorized)  -> NOT handled here. bookings.unpaid_expires_at governs it and api/unpaid-sweep.js
//                                   releases it through the locked protocol, after settling any attempt with the
//                                   provider (Codex return review R1). held_expires_at governs authorized holds only.
//
// Idempotent + safe to rerun: every mutation is guarded on current state, and a failed Stripe
// cancel leaves the booking held for the next tick.

import { getBinding, sendBindingFailure } from './_env.js';
import { coiCovered } from './_coi-coverage.js';
import { releaseHeldBooking } from './_provisional.js';

let _b = null;
const CRON_SECRET = process.env.CRON_SECRET;
const BATCH = 25;

async function sb(path, opts = {}) {
  const r = await fetch(`${_b.supabaseUrl}/rest/v1/${path}`, {
    ...opts,
    headers: { apikey: _b.serviceKey, Authorization: `Bearer ${_b.serviceKey}`, 'Content-Type': 'application/json', Prefer: 'return=representation', ...(opts.headers || {}) },
  });
  const t = await r.text(); let j = null; try { j = t ? JSON.parse(t) : null; } catch (_) {}
  if (!r.ok) throw new Error((j && j.message) || t || ('HTTP ' + r.status));
  return j;
}

// Phase E: per-job liveness. One APPEND-ONLY cron_heartbeat row per completed run, same write shape
// as brand-account.js's daily cron. The public status route judges each cron_name by its latest
// completed row (only when provisional holds are enabled, an intentionally-off feature must not
// degrade production). Codex F-03: 'succeeded' only when every due booking was handled without error;
// any per-booking release/expiry error writes 'failed' (summary.partial=true) and returns 500.
// Best-effort: a heartbeat failure must never fail the sweep itself.
const CRON_NAME = 'provisional-sweep';
async function heartbeat(outcome, startMs, summary) {
  try {
    if (!_b) return;
    await sb('cron_heartbeat', {
      method: 'POST',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ cron_name: CRON_NAME, outcome, duration_ms: Date.now() - startMs, summary }),
    });
  } catch (_) { /* best-effort */ }
}

export default async function handler(req, res) {
  if (req.method !== 'POST' && req.method !== 'GET') return res.status(405).json({ error: 'POST only' });
  const provided = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!CRON_SECRET || provided !== CRON_SECRET) return res.status(401).json({ error: 'unauthorized' });
  try { _b = await getBinding(); } catch (e) { return sendBindingFailure(res, e); }

  const startMs = Date.now();
  const out = { ok: true, scanned: 0, released: 0, left_to_unpaid_sweep: 0, skipped_covered: 0, errors: 0 };
  let firstError = null;   // F-03: first per-booking error for the failed heartbeat (truncated, no PII)
  const noteError = (msg) => { if (!firstError) firstError = String(msg || 'unknown_error').slice(0, 200); };
  try {
    const now = new Date().toISOString();
    const due = await sb(`bookings?status=eq.held&held_expires_at=lt.${encodeURIComponent(now)}&select=id,status,payment_status,payment_intent_id,brand_id,demo_date,contact_email&order=held_expires_at.asc&limit=${BATCH}`) || [];
    out.scanned = due.length;

    for (const b of due) {
      try {
        // covered brands are never expired by the sweep
        // A brand row that cannot be read is NOT evidence that the brand is uninsured: the hold is left alone, the run
        // is reported as failed and the next tick reads again. (Until R1 an unpaid-only guard sat below this read; an
        // authorized hold must never be released on a failed read.)
        let brand = null;
        try {
          const br = await sb(`brands?id=eq.${encodeURIComponent(b.brand_id)}&select=default_coi_url,default_coi_expires,coi_verification_status`);
          brand = (Array.isArray(br) && br[0]) || null;
        } catch (_) { brand = null; }
        if (!brand) { out.errors++; noteError('brand_unreadable'); console.warn('sweep: brand unreadable for booking', b.id, 'hold left alone'); continue; }
        if (coiCovered(brand, b.demo_date).covered) { out.skipped_covered++; continue; }

        if (b.payment_status === 'authorized' && b.payment_intent_id) {
          const r = await releaseHeldBooking(b, { target: 'expired', reason: 'hold_expired_24h', notify: true });
          // P0-1: releaseHeldBooking may discover the hold was captured out from under the sweep (a
          // confirm landed at the same tick). It converges to PAID and reports was_captured, that is
          // NOT an expiry and NOT an error; the booking is correctly paid, so just record and move on.
          if (r.ok && r.was_captured) { out.captured_at_expiry = (out.captured_at_expiry || 0) + 1; }
          else if (r.ok) out.released++;
          else { out.errors++; noteError('release: ' + (r.error || 'failed')); console.warn('sweep release failed for', b.id, r.error); }
          continue;
        }

        // Codex return review R1: an UNPAID held booking is not this sweep's to expire. Its deadline is
        // bookings.unpaid_expires_at and its only way out is the unpaid sweep's locked protocol (0123, 0126), which
        // settles any attempt with the provider first. This sweep used to read for an open attempt and then PATCH the
        // row: a second, unlocked expiry path that ignored reserved attempts and raced a checkout. It is gone.
        out.left_to_unpaid_sweep++;
      } catch (e) {
        out.errors++;
        noteError((e && e.message) || e);
        console.error('sweep error for booking', b.id, (e && e.message) || e);
      }
    }
    console.log('provisional-sweep:', JSON.stringify(out));
    // F-03 run verdict: 'succeeded' iff out.errors === 0 (no per-booking release/expiry error).
    // Otherwise a SEPARATE 'failed' row with summary.partial=true and a 500, the bookings that
    // errored are still 'held' and the next tick retries them, but this run was not clean.
    if (out.errors === 0) {
      await heartbeat('succeeded', startMs, out);
      return res.status(200).json(out);
    }
    out.ok = false;
    await heartbeat('failed', startMs, { ...out, partial: true, first_error: firstError });
    return res.status(500).json({ ...out, error: 'partial_failure', first_error: firstError });
  } catch (e) {
    console.error('provisional-sweep failed:', (e && e.message) || e);
    // A SEPARATE 'failed' row, never a rewrite of the last success (rows are append-only).
    await heartbeat('failed', startMs, { ...out, ok: false, error: String((e && e.message) || e).slice(0, 500) });
    return res.status(500).json({ ok: false, error: String((e && e.message) || e) });
  }
}
