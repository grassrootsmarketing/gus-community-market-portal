// tests/unpaid_expiry_fencing.test.mjs (2026-11-22, Codex return review of 9891aba: R1, R2, R3). demohub-rebuild-check,
// Stripe spied; never production. The pauses are deterministic: a spy fault with a `before` hook stops one request of the
// checkout handler at an exact step, runs the workers there, and lets the request go on (or fails it).
//
// R2  a retry holding an old reservation is paused BEFORE its provider request; expiry starts; the request resumes.
//     Capacity stays reserved until that attempt's provider outcome is settled. Repeated for: creation succeeds, the
//     creation response is lost, the bind fails, two workers at once, a worker run again. Plus the handler's own bound:
//     outside its send window it sends nothing.
// R1  both workers interleaved with a keeps-all hold's checkout: before the reservation, after it and before the provider
//     request, after creation and before the bind, after the bind. provisional-sweep never releases an unpaid hold; the
//     bump's locked release refuses while an attempt is live.
// R3  more than a batch of persistently blocked groups, then ordinary due groups and ungrouped bookings: the later work
//     completes within three ticks; blocked groups carry their reason, age and next check; a persistent block turns the
//     heartbeat unhealthy while the request answers 200.
import pg from 'pg';
import { installSpy, callRoute, req, ok, summary, uniq, ENV, FIXTURE_PRODUCTS } from './_route.mjs';
import { HOURLY } from './_fixture_availability.mjs';
import { teardownRetailerFixtures } from './_teardown.mjs';

const SB = process.env.SB_URL, KEY = process.env.SB_KEY, DBURL = process.env.SB_DB_URL;
const TEST_REF = 'tileejdviuvijumjeplv';
if (!SB || !KEY || !SB.includes(TEST_REF)) { console.log('  FAIL SB_URL / SB_KEY must name demohub-rebuild-check'); process.exit(1); }
if (!DBURL || !DBURL.includes(TEST_REF)) { console.log('  FAIL SB_DB_URL must name demohub-rebuild-check'); process.exit(1); }
for (const ref of ['dkgjvsstbgnhcfboqqnd', 'ecapmcyumpjjgjwuokyv', 'eubbgurdwqmwqduamwhn']) if (DBURL.includes(ref) || SB.includes(ref)) { console.log('  FAIL REFUSING: production or retired project'); process.exit(1); }
const watchdog = setTimeout(() => { console.log('  FAIL watchdog: suite exceeded 22 minutes'); process.exit(1); }, 22 * 60 * 1000);

const spy = installSpy();
const H = { apikey: KEY, Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json', Prefer: 'return=representation' };
const db = async (path, opts = {}) => { const r = await fetch(`${SB}/rest/v1/${path}`, { ...opts, headers: { ...H, ...(opts.headers || {}) } }); const t = await r.text(); let j = null; try { j = t ? JSON.parse(t) : null; } catch (_) {} return { ok: r.ok, status: r.status, body: j }; };
const rpc = async (fn, args) => { const r = await fetch(`${SB}/rest/v1/rpc/${fn}`, { method: 'POST', headers: H, body: JSON.stringify(args) }); const t = await r.text(); let j = null; try { j = t ? JSON.parse(t) : null; } catch (_) {} return { ok: r.ok, status: r.status, body: j, text: t }; };
const one = (r) => (r && Array.isArray(r.body) ? r.body[0] : null);
const val = (r) => (Array.isArray(r.body) ? r.body[0] : r.body) || {};
const LA = 'America/Los_Angeles';
function dayP(n) { const d = new Date(Date.now() + n * 864e5); const p = {}; for (const x of new Intl.DateTimeFormat('en-US', { timeZone: LA, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d)) p[x.type] = p[x.type] || x.value; return `${p.year}-${p.month}-${p.day}`; }
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
ENV.PROVISIONAL_HOLDS_ENABLED = 'true';
ENV.CONNECTED_CHECKOUT_ENABLED = 'true';
const ACCT = 'acct_fence_' + uniq('x').replace(/-/g, '');
const CATALOG = [{ id: 'cat-1', ...FIXTURE_PRODUCTS[0] }];
const CRON = { authorization: 'Bearer ' + ENV.CRON_SECRET };
const c1 = new pg.Client({ connectionString: DBURL, ssl: { rejectUnauthorized: false } }); await c1.connect();

console.log('\nFixtures');
async function mkRetailer(prefix, connected) {
  const slug = uniq(prefix);
  const id = one(await db('retailers', { method: 'POST', body: JSON.stringify({ slug, name: connected ? 'Fence Connected Market' : 'Fence Keeps-all Market', billing_email: `${slug}@fixture.test`, billing_tier: 'pro', billing_status: 'active',
    platform_keeps_all: !connected, stripe_account_id: connected ? ACCT : null, stripe_charges_enabled: connected, stripe_payouts_enabled: connected, stripe_account_status: connected ? 'active' : null, timezone: LA, auto_confirm_bookings: true, cancellation_mode: 'refundable', verification_status: 'approved' }) })).id;
  await db('settings', { method: 'POST', body: JSON.stringify({ retailer_id: id, demo_fee: 20, advance_booking_days: 0 }) });
  const venue = one(await db('venues', { method: 'POST', body: JSON.stringify({ retailer_id: id, name: 'Main', address: '1 Fence St', demo_fee: 20, availability: HOURLY }) })).id;
  return { id, slug, venue, connected };
}
const K = await mkRetailer('fnk', false), C = await mkRetailer('fnc', true);
const brandIds = [];
async function mkBrand(label, coi) {
  const email = `${uniq(label)}@fixture.test`;
  const body = { email, company_name: label + ' Brand', contact_name: label + ' Contact', phone: '555-0176', is_verified: true, products: CATALOG };
  if (coi) Object.assign(body, { default_coi_url: `brands/${label}.pdf`, default_coi_expires: dayP(400), coi_verification_status: 'approved' });
  const id = one(await db('brands', { method: 'POST', body: JSON.stringify(body) })).id; brandIds.push(id);
  const tok = one(await db('brand_account_tokens', { method: 'POST', body: JSON.stringify({ brand_id: id, email, token: 'tk-' + uniq('t'), expires_at: new Date(Date.now() + 36e5).toISOString() }) }));
  const cookie = (await callRoute('brand-account.js', req({ body: { action: 'verify', token: tok.token } }))).cookie('dh_brand_session');
  for (const store of [K, C]) {
    const chk = await callRoute('booking.js', req({ body: { action: 'agreement-check', retailer_slug: store.slug }, cookies: { dh_brand_session: cookie } }));
    await callRoute('booking.js', req({ body: { action: 'agreement-sign', retailer_slug: store.slug, signed_name: 'Fixture Owner', policy_hash: chk.body.policies.policy_hash }, cookies: { dh_brand_session: cookie } }));
  }
  return { id, cookie };
}
const A = await mkBrand('fna', true), B = await mkBrand('fnb', false);
let dayN = 100;
const bookRaw = (brand, store, date) => callRoute('book.js', req({ body: { retailer_slug: store.slug, venue_id: store.venue, demo_date: date, demo_time: '13:00', product_skus: [CATALOG[0]], op_key: ('op-' + uniq('k')).replace(/[^A-Za-z0-9_-]/g, '') }, cookies: { dh_brand_session: brand.cookie } }));
async function book(brand, store, date) {
  const bk = await bookRaw(brand, store, date || dayP(dayN++));
  if (!bk.body || !bk.body.booking_id) throw new Error('book failed ' + bk.statusCode + ' ' + JSON.stringify(bk.body).slice(0, 200));
  return bk.body.booking_id;
}
const checkout = (brand, ids) => callRoute('checkout.js', req({ body: { booking_ids: ids }, cookies: { dh_brand_session: brand.cookie } }));
const stateOf = async (id) => one(await db(`bookings?id=eq.${id}&select=status,payment_status,held_expires_at,unpaid_expires_at,payment_intent_id`));
const groupOfBooking = async (b) => (one(await db(`payment_allocations?booking_id=eq.${b}&select=payment_group_id`)) || {}).payment_group_id;
const groupOf = async (gid) => one(await db(`payment_groups?id=eq.${gid}&select=id,status,unpaid_expiry_started_at,unpaid_expired_at,unpaid_expiry_next_check_at,unpaid_expiry_blocked_reason,unpaid_expiry_blocked_since,unpaid_expiry_blocked_count`));
const attemptsOf = async (gid) => (await db(`payment_attempts?payment_group_id=eq.${gid}&select=id,status,stripe_checkout_session_id,last_error,create_lease_until,reserved_at&order=created_at.asc`)).body || [];
const creates = () => spy.calls.stripe.filter(c => String(c.method).toUpperCase() === 'POST' && /\/checkout\/sessions$/.test(c.url.replace(/\?.*$/, ''))).length;
const unpaidSweep = () => callRoute('unpaid-sweep.js', req({ body: {}, headers: CRON }));
const holdSweep = () => callRoute('provisional-sweep.js', req({ body: {}, headers: CRON }));
// fixture writes on a direct connection: a deadline in the past (the immutability trigger is bypassed for that statement)
async function pastDeadline(when, ...ids) {
  await c1.query('BEGIN'); await c1.query("SET LOCAL session_replication_role = 'replica'");
  await c1.query('UPDATE bookings SET unpaid_expires_at = $2::timestamptz WHERE id = ANY($1::uuid[])', [ids, when]);
  await c1.query('COMMIT');
}
const DUE = '2003-01-01T00:00:00Z';
// time passing for chosen groups: the fence backdated, their creation leases in the past, the next check cleared
async function age(...gids) {
  if (!gids.length) return;
  await db(`payment_groups?id=in.(${gids.join(',')})&unpaid_expiry_started_at=not.is.null`, { method: 'PATCH', body: JSON.stringify({ unpaid_expiry_started_at: '2001-01-02T00:00:00Z', unpaid_expiry_next_check_at: null }) });
  await db(`payment_attempts?payment_group_id=in.(${gids.join(',')})&create_lease_until=not.is.null`, { method: 'PATCH', body: JSON.stringify({ create_lease_until: '2001-01-02T00:00:00Z' }) });
}
// the fair queue (R3) gives a blocked group a next-check time; this makes it due again WITHOUT moving any clock of the protocol
const recheck = (...gids) => db(`payment_groups?id=in.(${gids.join(',')})`, { method: 'PATCH', body: JSON.stringify({ unpaid_expiry_next_check_at: null }) });
async function sweepAged(gid, done, max = 10) { for (let i = 0; i < max; i++) { await age(gid); await unpaidSweep(); if (await done()) return true; } return false; }
// a reservation with no session behind it, first made 40 minutes ago, its last lease long over
async function oldReservation(brand, store) {
  const b = await book(brand, store);
  spy.faults.push({ url: 'api.stripe.com/v1/checkout/sessions', method: 'POST', once: true, status: 500, message: 'provider down' });
  const r = await checkout(brand, [b]);
  const gid = await groupOfBooking(b);
  const at = await attemptsOf(gid);
  await db(`payment_attempts?id=eq.${at[0].id}`, { method: 'PATCH', body: JSON.stringify({ reserved_at: new Date(Date.now() - 40 * 60 * 1000).toISOString(), create_lease_until: new Date(Date.now() - 39 * 60 * 1000).toISOString() }) });
  return { b, gid, attempt: at[0].id, first: r };
}
ok('fixtures: keeps-all store, connected store, an insured brand and an uninsured brand', !!K.id && !!C.id && !!A.cookie && !!B.cookie);

try {
  console.log('\nR2. a retry paused before its provider request while expiry starts');
  {
    const o = await oldReservation(A, C);
    ok('R2-0. the fixture: a reserved attempt with no session, 40 minutes old, its lease over', o.first.statusCode === 502 && (await attemptsOf(o.gid))[0].status === 'reserved' && !(await attemptsOf(o.gid))[0].stripe_checkout_session_id);
    const seen = {};
    spy.faults.push({ url: 'api.stripe.com/v1/checkout/sessions', method: 'POST', once: true, passthrough: true, before: async () => {
      // the retry holds the reservation (a fresh lease) and is about to send. The deadline passes now.
      await pastDeadline(DUE, o.b);
      seen.t1 = (await unpaidSweep()).body; seen.t2 = (await unpaidSweep()).body; seen.t3 = (await holdSweep()).body;
      seen.booking = await stateOf(o.b); seen.group = await groupOf(o.gid); seen.attempts = await attemptsOf(o.gid); seen.creates = creates();
    } });
    const before = creates();
    const r = await checkout(A, [o.b]);
    ok('R2-1. paused before the provider request: expiry started and fenced the group, but nothing was released and nothing was searched or failed', !!seen.group && !!seen.group.unpaid_expiry_started_at && !seen.group.unpaid_expired_at && seen.booking.status === 'pending_payment' && seen.attempts.length === 1 && seen.attempts[0].status === 'reserved' && seen.group.unpaid_expiry_blocked_reason === 'blocked_creation_lease', JSON.stringify({ g: seen.group, a: seen.attempts && seen.attempts.map(x => x.status), t1: seen.t1 && seen.t1.blocked_reasons }));
    ok('R2-2. the reservation it was handed carried a lease in the future although the reservation itself was 40 minutes old', Date.parse(seen.attempts[0].create_lease_until) > Date.now() - 5000 + 0 && Date.parse(seen.attempts[0].reserved_at) < Date.now() - 30 * 60 * 1000, JSON.stringify(seen.attempts[0]));
    const at = await attemptsOf(o.gid);
    ok('R2-3. the request resumed and reached the provider AFTER expiry had begun: one session, bound to the same attempt, and the booking still holds its place', creates() === before + 1 && at.length === 1 && at[0].status === 'open' && !!at[0].stripe_checkout_session_id && (await stateOf(o.b)).status === 'pending_payment' && r.statusCode === 200, r.statusCode + ' ' + JSON.stringify(r.body).slice(0, 160));
    const sid = at[0].stripe_checkout_session_id;
    await recheck(o.gid); await unpaidSweep();
    const mid = await groupOf(o.gid);
    ok('R2-4. the next tick settles THAT session with the provider (expired there) but still does not release before the quiescence point', spy.sessions.get(sid).status === 'expired' && !mid.unpaid_expired_at && (await stateOf(o.b)).status === 'pending_payment', JSON.stringify(mid));
    const done = await sweepAged(o.gid, async () => (await stateOf(o.b)).status === 'expired');
    ok('R2-5. only after the provider outcome is settled and the quiescence point has passed is capacity released, once', done && (await groupOf(o.gid)).status === 'failed' && (await attemptsOf(o.gid))[0].status === 'expired');
    const again = await checkout(A, [o.b]);
    ok('R2-6. no session can be created for it afterwards', again.statusCode === 409 && creates() === before + 1, again.statusCode + ' ' + JSON.stringify(again.body));
  }
  {
    // the provider created the session but the response was lost (timeout): outcome unknown to the handler
    const o = await oldReservation(A, C);
    let made = null;
    spy.faults.push({ url: 'api.stripe.com/v1/checkout/sessions', method: 'POST', once: true, status: 500, message: 'response lost', before: async (u, opts) => {
      made = await (await fetch(u, opts)).json();   // the provider processes the request...
      await pastDeadline(DUE, o.b);                 // ...the deadline passes, and the handler never sees the answer
    } });
    const r = await checkout(A, [o.b]);
    await unpaidSweep(); await unpaidSweep();
    const g = await groupOf(o.gid), at = await attemptsOf(o.gid);
    ok('R2-7. creation outcome unknown: the handler reports a provider failure, the reservation is kept, and expiry waits for the lease instead of failing it', r.statusCode === 502 && !!made && made.id && at[0].status === 'reserved' && !at[0].stripe_checkout_session_id && !!g.unpaid_expiry_started_at && !g.unpaid_expired_at && g.unpaid_expiry_blocked_reason === 'blocked_creation_lease' && (await stateOf(o.b)).status === 'pending_payment' && spy.sessions.get(made.id).status === 'open', r.statusCode + ' ' + JSON.stringify({ g, a: at.map(x => x.status) }));
    const done = await sweepAged(o.gid, async () => (await stateOf(o.b)).status === 'expired');
    const at2 = await attemptsOf(o.gid);
    ok('R2-8. after quiescence the provider is searched, the unbound session is found and expired there, and only then is the reservation failed and the booking released', done && spy.sessions.get(made.id).status === 'expired' && at2[0].status === 'failed' && at2[0].stripe_checkout_session_id === made.id, JSON.stringify(at2));
  }
  {
    // the bind fails after creation
    const o = await oldReservation(A, C);
    spy.faults.push({ url: '/rpc/register_payment_attempt', method: 'POST', once: true, status: 500, message: 'bind failed', before: async () => { await pastDeadline(DUE, o.b); } });
    const sessions = spy.sessions.size;
    const r = await checkout(A, [o.b]);
    const sid = [...spy.sessions.values()].slice(-1)[0].id;
    await unpaidSweep(); await unpaidSweep();
    ok('R2-9. bind failed after creation: one unbound open session exists, and expiry blocks on the lease', r.statusCode === 503 && spy.sessions.size === sessions + 1 && spy.sessions.get(sid).status === 'open' && (await attemptsOf(o.gid))[0].status === 'reserved' && (await stateOf(o.b)).status === 'pending_payment' && !(await groupOf(o.gid)).unpaid_expired_at, r.statusCode + ' ' + JSON.stringify(r.body));
    // two workers at once, then the same worker again
    await age(o.gid);
    const [w1, w2] = await Promise.all([unpaidSweep(), unpaidSweep()]);
    const done = await sweepAged(o.gid, async () => (await stateOf(o.b)).status === 'expired');
    const w3 = await unpaidSweep();
    const at = await attemptsOf(o.gid);
    ok('R2-10. two workers at once and a rerun: no error, the session expired on the provider, the reservation failed once with that session, the booking released once', w1.statusCode === 200 && w2.statusCode === 200 && w3.statusCode === 200 && done && spy.sessions.get(sid).status === 'expired' && at.length === 1 && at[0].status === 'failed' && at[0].stripe_checkout_session_id === sid && (await groupOf(o.gid)).status === 'failed', JSON.stringify({ w1: w1.body && w1.body.errors, w2: w2.body && w2.body.errors, at }));
  }
  {
    // the ledger refuses a NEW attempt for a fenced group; binding a live reservation stays possible (R2-3 above)
    const b = await book(A, K);
    const first = await checkout(A, [b]);
    const gid = first.body.payment_group_id;
    await callRoute('stripe-webhook.js', (await import('./_route.mjs')).rawReq(JSON.stringify({ id: 'evt_' + uniq('x'), type: 'ignored' }), {})).catch(() => {});
    await rpc('expire_payment_attempt', { p_session_id: first.body.session_id });
    await pastDeadline(DUE, b);
    const beg = val(await rpc('begin_unpaid_group_expiry', { p_group_id: gid }));
    const reg = await rpc('register_payment_attempt', { p_group_id: gid, p_session_id: 'cs_test_direct_' + uniq('s'), p_payment_intent: null, p_hash: 'h-direct', p_schema: 1 });
    const rsv = await rpc('reserve_payment_attempt', { p_group_id: gid, p_hash: 'h-direct', p_schema: 1, p_request: 'a=b' });
    ok('R2-11. once fenced, the ledger grants no reservation and accepts no direct registration for the group', beg.outcome === 'expiring' && !reg.ok && /unpaid_expired/.test(reg.text) && !rsv.ok && /unpaid_expired/.test(rsv.text) && (await attemptsOf(gid)).filter(a => ['open', 'reserved'].includes(a.status)).length === 0, reg.text.slice(0, 120) + ' | ' + rsv.text.slice(0, 120));
    const early = val(await rpc('finalize_unpaid_group_expiry', { p_group_id: gid }));
    ok('R2-12. finalize refuses before the quiescence point even with no live attempt, because a lease was granted for this group', early.outcome === 'not_quiescent' && (await stateOf(b)).status === 'pending_payment', JSON.stringify(early));
  }
  {
    // the handler's own bound: outside its send window it sends nothing
    const b = await book(A, C);
    const before = creates();
    spy.faults.push({ url: '/rpc/reserve_payment_attempt', method: 'POST', once: true, passthrough: true, before: async () => { await sleep(31500); } });
    const r = await checkout(A, [b]);
    const gid = await groupOfBooking(b);
    ok('R2-13. a handler that is 31 seconds late does not send its provider request: 503 checkout_slow, no session created, the reservation kept for a retry', r.statusCode === 503 && r.body.error === 'checkout_slow' && creates() === before && (await attemptsOf(gid))[0].status === 'reserved', r.statusCode + ' ' + JSON.stringify(r.body));
    const retry = await checkout(A, [b]);
    ok('R2-14. the retry gets a fresh lease and creates the session under the same attempt', retry.statusCode === 200 && creates() === before + 1 && (await attemptsOf(gid)).length === 1 && (await attemptsOf(gid))[0].status === 'open', retry.statusCode + ' ' + JSON.stringify(retry.body).slice(0, 120));
  }

  console.log('\nU. unknown provider outcome: a client timeout is not provider completion');
  // fixture write on the direct connection: the provider-side deadline of a reservation, moved into the past (write-once otherwise)
  const providerDeadlinePassed = async (attemptId) => { await c1.query('BEGIN'); await c1.query("SET LOCAL session_replication_role = 'replica'"); await c1.query("UPDATE payment_attempts SET provider_expires_at = now() - interval '10 minutes' WHERE id = $1", [attemptId]); await c1.query('COMMIT'); };
  const blockedReason = async (gid) => (await groupOf(gid)).unpaid_expiry_blocked_reason;
  // a checkout whose provider request times out on the client: the handler never learns what the provider did
  async function timedOut(brand, store) {
    const b = await book(brand, store);
    const held = {};
    spy.faults.push({ url: 'api.stripe.com/v1/checkout/sessions', method: 'POST', once: true, before: async (u, opts) => { held.u = u; held.opts = { method: 'POST', headers: opts.headers, body: opts.body }; const e = new Error('The operation was aborted due to timeout'); e.name = 'TimeoutError'; throw e; } });
    const r = await checkout(brand, [b]);
    const gid = await groupOfBooking(b);
    return { b, gid, r, held, attempt: (await attemptsOf(gid))[0].id };
  }
  {
    const o = await timedOut(A, C);
    const at0 = (await attemptsOf(o.gid))[0];
    const exp = (await db(`payment_attempts?id=eq.${o.attempt}&select=provider_expires_at,provider_request`)).body[0];
    ok('U-1. the client timed out: 502, the reservation is kept with its stored request and a provider-side deadline, and nothing exists on the provider yet', o.r.statusCode === 502 && at0.status === 'reserved' && !at0.stripe_checkout_session_id && !!exp.provider_expires_at && /expires_at=\d+/.test(exp.provider_request) && [...spy.sessions.values()].every(s => !s.metadata || s.metadata.payment_group_id !== o.gid), o.r.statusCode + ' ' + JSON.stringify(o.r.body));
    await pastDeadline(DUE, o.b);
    const listsBefore = spy.calls.stripe.filter(c => /\/v1\/checkout\/sessions\?/.test(c.url)).length;
    for (let i = 0; i < 4; i++) { await age(o.gid); await unpaidSweep(); }
    const searched = spy.calls.stripe.filter(c => /\/v1\/checkout\/sessions\?/.test(c.url)).length > listsBefore;
    ok('U-2. the worker waited out the lease, searched the provider and found NOTHING, four times over: the reservation is still reserved and the booking still holds its place', searched && (await attemptsOf(o.gid))[0].status === 'reserved' && (await stateOf(o.b)).status === 'pending_payment' && !(await groupOf(o.gid)).unpaid_expired_at && (await blockedReason(o.gid)) === 'blocked_provider_window', JSON.stringify(await groupOf(o.gid)));
    // the provider was still working: the session appears AFTER the worker's waiting period and its empty searches
    const late = await (await fetch(o.held.u, o.held.opts)).json();
    ok('U-3. the provider finishes late: a payable session now exists for that same key and request', !!late.id && spy.sessions.get(late.id).status === 'open' && late.metadata.payment_group_id === o.gid, JSON.stringify(late).slice(0, 160));
    ok('U-4. and the booking was still holding its place when it appeared: nothing had been given away', (await stateOf(o.b)).status === 'pending_payment');
    const done = await sweepAged(o.gid, async () => (await stateOf(o.b)).status === 'expired');
    const at = await attemptsOf(o.gid);
    ok('U-5. the next search finds it, expires it on the provider, records it on the reservation, and only then releases the booking', done && spy.sessions.get(late.id).status === 'expired' && at.length === 1 && at[0].status === 'failed' && at[0].stripe_checkout_session_id === late.id && /session_expired/.test(at[0].last_error || ''), JSON.stringify(at));
  }
  {
    // the session appears late and is PAID before the worker sees it
    const o = await timedOut(A, C);
    await pastDeadline(DUE, o.b);
    for (let i = 0; i < 2; i++) { await age(o.gid); await unpaidSweep(); }
    const late = await (await fetch(o.held.u, o.held.opts)).json();
    Object.assign(spy.sessions.get(late.id), { status: 'complete', payment_status: 'paid' });
    for (let i = 0; i < 3; i++) { await age(o.gid); await unpaidSweep(); }
    ok('U-6. a late session that was paid blocks the group for a person: reservation kept, booking kept, nothing released', (await attemptsOf(o.gid))[0].status === 'reserved' && (await stateOf(o.b)).status === 'pending_payment' && !(await groupOf(o.gid)).unpaid_expired_at && (await blockedReason(o.gid)) === 'blocked_unbound_session_complete');
  }
  {
    // nothing ever appears: only the provider-side deadline ends the reservation
    const o = await timedOut(A, C);
    await pastDeadline(DUE, o.b);
    for (let i = 0; i < 3; i++) { await age(o.gid); await unpaidSweep(); }
    const refused = val(await rpc('fail_unresolved_reservation', { p_attempt_id: o.attempt }));
    ok('U-7. before the provider-side deadline the database itself refuses to end the reservation', refused.outcome === 'provider_window_open' && (await attemptsOf(o.gid))[0].status === 'reserved' && (await stateOf(o.b)).status === 'pending_payment', JSON.stringify(refused));
    await providerDeadlinePassed(o.attempt);
    const done = await sweepAged(o.gid, async () => (await stateOf(o.b)).status === 'expired');
    const at = await attemptsOf(o.gid);
    ok('U-8. once that deadline and its margin have passed (the provider can no longer create or collect on it), the reservation is failed for that reason and the booking released once', done && at[0].status === 'failed' && /provider_deadline_passed/.test(at[0].last_error || '') && !at[0].stripe_checkout_session_id && (await groupOf(o.gid)).status === 'failed', JSON.stringify(at));
    const replay = await fetch(o.held.u, { ...o.held.opts });
    spy.clock.offsetMs = 0;
    ok('U-9. a replay of that request after its deadline is refused by the provider: no session can be created from it', (await (async () => { spy.clock.offsetMs = 24 * 3600e3; const r2 = await fetch(o.held.u, { ...o.held.opts, headers: { ...o.held.opts.headers, 'Idempotency-Key': 'late-' + uniq('k') } }); spy.clock.offsetMs = 0; return r2.status; })()) === 400 && !!replay);
  }
  {
    // a reservation with NO provider-side deadline (made before 0127): never released on an empty search
    const b = await book(A, C);
    const cl = await c1.query('SELECT * FROM checkout_claim_group($1,$2,$3::uuid[],false,$4,1000,false)', [A.id, C.id, [b], ACCT]);
    const gid = cl.rows[0].payment_group_id;
    const rv = val(await rpc('reserve_payment_attempt', { p_group_id: gid, p_hash: 'h-legacy', p_schema: 1 }));
    await pastDeadline(DUE, b);
    for (let i = 0; i < 5; i++) { await age(gid); await unpaidSweep(); }
    const unb = val(await rpc('fail_unresolved_reservation', { p_attempt_id: rv.attempt_id, p_now: new Date(Date.now() + 30 * 864e5).toISOString() }));
    ok('U-10. a reservation with no provider-side deadline stays blocked however often the search is empty, and the database refuses to end it even a month later', (await attemptsOf(gid))[0].status === 'reserved' && (await stateOf(b)).status === 'pending_payment' && (await blockedReason(gid)) === 'blocked_unresolved_reservation' && unb.outcome === 'unbounded', JSON.stringify(unb));
    await db(`payment_groups?id=eq.${gid}`, { method: 'PATCH', body: JSON.stringify({ unpaid_expiry_blocked_since: new Date(Date.now() - 3 * 3600e3).toISOString(), unpaid_expiry_next_check_at: null }) });
    const loud = await unpaidSweep();
    ok('U-11. and it is reported as a persistent block for a person, not left silent', loud.statusCode === 200 && loud.body.degraded === true && loud.body.persistent_blocked.some(p => p.group === gid && p.reason === 'blocked_unresolved_reservation'), JSON.stringify(loud.body && loud.body.persistent_blocked));
    // put its age back to now so the fair-queue section below starts from a clean, recent state
    await db(`payment_groups?id=eq.${gid}`, { method: 'PATCH', body: JSON.stringify({ unpaid_expiry_blocked_since: new Date().toISOString() }) });
  }
  {
    // a pause AFTER the handler's clock check and BEFORE the request reaches the provider
    const b = await book(A, C);
    // the case where lateness matters: the pay-by time is 20 minutes away, so the request's expires_at is the 32-minute floor
    await pastDeadline(new Date(Date.now() + 20 * 60 * 1000).toISOString(), b);
    const sessions = spy.sessions.size;
    spy.faults.push({ url: 'api.stripe.com/v1/checkout/sessions', method: 'POST', once: true, passthrough: true, before: async () => { spy.clock.offsetMs = 10 * 60 * 1000; } });   // it arrives 10 minutes late
    const r = await checkout(A, [b]);
    spy.clock.offsetMs = 0;
    const gid = await groupOfBooking(b);
    ok('U-12. a request that reaches the provider 10 minutes after the handler checked its clock is refused BY THE PROVIDER (its expires_at is under 30 minutes away): no session, the reservation kept', r.statusCode === 502 && spy.sessions.size === sessions && (await attemptsOf(gid))[0].status === 'reserved', r.statusCode + ' ' + JSON.stringify(r.body));
    const exp = Date.parse((await db(`payment_attempts?payment_group_id=eq.${gid}&select=provider_expires_at`)).body[0].provider_expires_at);
    ok('U-13. the stored deadline of that request is the 32-minute floor, so nothing made from it could be paid later than that', exp - Date.now() < 33 * 60 * 1000 && exp > Date.now() + 25 * 60 * 1000, String(exp - Date.now()));
    const far = await book(A, C);
    spy.faults.push({ url: 'api.stripe.com/v1/checkout/sessions', method: 'POST', once: true, passthrough: true, before: async () => { spy.clock.offsetMs = 10 * 60 * 1000; } });
    const rf = await checkout(A, [far]);
    spy.clock.offsetMs = 0;
    const sFar = rf.body && rf.body.session_id ? spy.sessions.get(rf.body.session_id) : null;
    const payByFar = Date.parse((await stateOf(far)).unpaid_expires_at);
    ok('U-13b. with the pay-by time a day away, a request that arrives 10 minutes late does create a session, and that session carries the stored end time (no later than the pay-by time, at most 23 hours)', rf.statusCode === 200 && !!sFar && sFar.expires_at * 1000 <= payByFar && sFar.expires_at * 1000 <= Date.now() + 23 * 3600e3 + 5000, rf.statusCode + ' ' + JSON.stringify(sFar && sFar.expires_at));
  }
  {
    // the pause switch: the worker changes nothing while every safe path stays in force
    const b = await book(A, C);
    await pastDeadline(DUE, b);
    ENV.UNPAID_SWEEP_PAUSED = 'true';
    const paused = await unpaidSweep();
    const stillThere = (await stateOf(b)).status;
    const refusedPay = await checkout(A, [b]);
    const heldTry = await bookRaw(B, C, dayP(dayN++));
    delete ENV.UNPAID_SWEEP_PAUSED;
    const hb = (await db(`cron_heartbeat?cron_name=eq.unpaid-sweep&select=outcome,summary&order=ran_at.desc&limit=1`)).body || [];
    ok('U-14. paused: the worker answers 200 paused, writes a heartbeat that says so, and expires nothing', paused.statusCode === 200 && paused.body.paused === true && stillThere === 'pending_payment', JSON.stringify(paused.body));
    ok('U-15. paused: the safe paths are all still in force (a due booking cannot be paid, an uninsured brand cannot take a hold at a connected store)', refusedPay.statusCode === 409 && refusedPay.body.error === 'unpaid_expired' && heldTry.statusCode === 409 && heldTry.body.error === 'store_requires_insurance_on_file', refusedPay.statusCode + ' ' + heldTry.statusCode);
    ok('U-16. and the job stays visible to monitoring while paused', hb.length === 1 && hb[0].summary && hb[0].summary.paused === true);
    await unpaidSweep();
    ok('U-17. unpaused, the next run picks the booking up again', (await stateOf(b)).status === 'expired');
  }

  console.log('\nR1. one expiry path for an unpaid hold (keeps-all store, uninsured brand)');
  const overdueHold = (id) => db(`bookings?id=eq.${id}`, { method: 'PATCH', body: JSON.stringify({ held_expires_at: new Date(Date.now() - 3600e3).toISOString() }) });
  {
    const h = await book(B, K);
    const s0 = await stateOf(h);
    ok('R1-0. the fixture: a held, unpaid booking at the keeps-all store', s0.status === 'held' && s0.payment_status === 'unpaid');
    const snaps = {};
    const snap = async (name) => { await overdueHold(h); await pastDeadline(DUE, h); const a = (await holdSweep()), b = (await unpaidSweep()); const gid = await groupOfBooking(h); snaps[name] = { hold: a.body, unpaid: b.body, st: await stateOf(h), at: gid ? await attemptsOf(gid) : [], g: gid ? await groupOf(gid) : null }; };
    // (a) after the claim, before the reservation
    spy.faults.push({ url: '/rpc/reserve_payment_attempt', method: 'POST', once: true, passthrough: true, before: async () => { await snap('before_reservation'); } });
    const before = creates();
    const r = await checkout(B, [h]);
    const a = snaps.before_reservation;
    ok('R1-1. both workers run between the claim and the reservation: the hold is still held and unpaid; provisional-sweep left it to the unpaid sweep, which only fenced the group', a.st.status === 'held' && a.st.payment_status === 'unpaid' && (a.hold.left_to_unpaid_sweep >= 1) && !!a.g && !!a.g.unpaid_expiry_started_at && !a.g.unpaid_expired_at, JSON.stringify({ hold: a.hold, g: a.g }));
    ok('R1-2. the reservation is then refused, so no provider request is ever sent for the expiring hold', r.statusCode === 409 && r.body.error === 'unpaid_expired' && creates() === before && a.at.length === 0, r.statusCode + ' ' + JSON.stringify(r.body));
  }
  {
    const h = await book(B, K);
    const snaps = {};
    const snap = async (name) => { await overdueHold(h); await pastDeadline(DUE, h); const a = await holdSweep(), b = await unpaidSweep(), a2 = await holdSweep(); const gid = await groupOfBooking(h); snaps[name] = { hold: a.body, hold2: a2.body, unpaid: b.body, st: await stateOf(h), at: await attemptsOf(gid), g: await groupOf(gid) }; };
    // (b) after the reservation, before the provider request; (c) after creation, before the bind
    spy.faults.push({ url: 'api.stripe.com/v1/checkout/sessions', method: 'POST', once: true, passthrough: true, before: async () => { await snap('before_provider'); } });
    spy.faults.push({ url: '/rpc/register_payment_attempt', method: 'POST', once: true, passthrough: true, before: async () => { await snap('before_bind'); } });
    const r = await checkout(B, [h]);
    const gid = await groupOfBooking(h);
    const b1 = snaps.before_provider, b2 = snaps.before_bind;
    ok('R1-3. both workers run after the reservation and before the provider request: still held, the reservation untouched, nothing released', b1.st.status === 'held' && b1.at.length === 1 && b1.at[0].status === 'reserved' && !b1.g.unpaid_expired_at && b1.hold.left_to_unpaid_sweep >= 1, JSON.stringify({ st: b1.st.status, at: b1.at.map(x => x.status), hold: b1.hold }));
    ok('R1-4. both workers run after creation and before the bind: still held, the reservation untouched, nothing released', b2.st.status === 'held' && b2.at.length === 1 && b2.at[0].status === 'reserved' && !b2.g.unpaid_expired_at, JSON.stringify({ st: b2.st.status, at: b2.at.map(x => x.status) }));
    const at = await attemptsOf(gid);
    ok('R1-5. the request completes: a manual-capture session bound to the same attempt', r.statusCode === 200 && at.length === 1 && at[0].status === 'open', r.statusCode + ' ' + JSON.stringify(r.body).slice(0, 140));
    // (d) after the bind
    await overdueHold(h); await recheck(gid);
    const hs = await holdSweep(), us = await unpaidSweep();
    const sid = at[0].stripe_checkout_session_id;
    ok('R1-6. both workers run after the bind: provisional-sweep still does not touch the unpaid hold; the unpaid sweep expires the session on the provider and waits', (await stateOf(h)).status === 'held' && hs.statusCode === 200 && us.statusCode === 200 && spy.sessions.get(sid).status === 'expired' && !(await groupOf(gid)).unpaid_expired_at, JSON.stringify({ hold: hs.body, unpaid: us.body && us.body.blocked_reasons }));
    const bump = val(await rpc('release_unpaid_held_booking', { p_booking_id: h, p_target: 'expired' }));
    ok('R1-7. the bump\'s locked release refuses this hold while its group is not quiescent', ['attempt_live', 'not_quiescent'].includes(bump.outcome) && (await stateOf(h)).status === 'held', JSON.stringify(bump));
    const done = await sweepAged(gid, async () => (await stateOf(h)).status === 'expired');
    ok('R1-8. the unpaid sweep is the one that releases it, after the provider outcome is settled', done && (await groupOf(gid)).status === 'failed' && (await attemptsOf(gid))[0].status === 'expired');
  }
  {
    // an authorized hold is not the unpaid sweep's: it is left for the provider-aware release
    const h = await book(B, K);
    const r = await checkout(B, [h]);
    const gid = r.body.payment_group_id, sid = r.body.session_id;
    const pi = 'pi_fence_' + uniq('p');
    const auth = val(await rpc('apply_verified_authorization', { p_session_id: sid, p_payment_intent: pi, p_charge: 'ch_fence_' + uniq('c'), p_amount: 2000, p_currency: 'usd' }));
    const st = await stateOf(h);
    await pastDeadline(DUE, h);
    const us = await unpaidSweep(); await unpaidSweep();
    const st2 = await stateOf(h), g = await groupOf(gid);
    ok('R1-9. once authorized, the unpaid sweep never expires the hold and leaves no fence on its group', st.payment_status === 'authorized' && st2.status === 'held' && st2.payment_status === 'authorized' && !g.unpaid_expired_at && !g.unpaid_expiry_started_at && us.statusCode === 200, JSON.stringify({ auth, st2, g }));
    const direct = val(await rpc('expire_unpaid_booking', { p_booking_id: h })), bump = val(await rpc('release_unpaid_held_booking', { p_booking_id: h }));
    ok('R1-10. neither one-step function touches an authorized hold', direct.outcome === 'not_unpaid' && bump.outcome === 'not_unpaid_held', JSON.stringify({ direct, bump }));
  }
  {
    // the bump: a hold that never reached checkout is released under its lock; the insured brand then gets the slot
    const date = dayP(dayN++);
    const h = await book(B, K, date);
    // the slot holds one demo: the hold fills it, so the insured brand's first booking can only succeed by bumping it
    const got = await bookRaw(A, K, date);
    const after = await bookRaw(A, K, date);
    ok('R1-11. a full slot holding an unpaid hold that never reached checkout: the insured booking bumps it through the locked release, and exactly one place changes hands', got.statusCode === 200 && (await stateOf(h)).status === 'expired' && after.statusCode === 409 && after.body.error === 'slot_full', got.statusCode + ' ' + JSON.stringify(got.body).slice(0, 120) + ' then ' + after.statusCode);
    const date2 = dayP(dayN++);
    const h2 = await book(B, K, date2);
    await checkout(B, [h2]);   // an open session: this hold may still be paid
    for (let i = 0; i < 12; i++) { const x = await bookRaw(A, K, date2); if (x.statusCode !== 200) break; }
    const refused = await bookRaw(A, K, date2);
    ok('R1-12. a hold with a live payment attempt is not bumped: the slot stays full and the hold stays held', refused.statusCode === 409 && refused.body.error === 'slot_full' && (await stateOf(h2)).status === 'held', refused.statusCode + ' ' + JSON.stringify(refused.body));
  }
  ok('R1-13. provisional-sweep contains no write to an unpaid booking', !/status: 'expired'/.test((await import('node:fs')).readFileSync('api/provisional-sweep.js', 'utf8')) && !/method: 'PATCH'/.test((await import('node:fs')).readFileSync('api/provisional-sweep.js', 'utf8')));

  console.log('\nR3. a fair queue');
  {
    const BLOCKED = 27;
    const blocked = [];
    for (let i = 0; i < BLOCKED; i++) { const b = await book(A, C); const r = await checkout(A, [b]); Object.assign(spy.sessions.get(r.body.session_id), { status: 'complete', payment_status: 'paid' }); blocked.push({ b, gid: r.body.payment_group_id }); }
    const ordinary = [];
    for (let i = 0; i < 3; i++) { const b = await book(A, C); const r = await checkout(A, [b]); ordinary.push({ b, gid: r.body.payment_group_id, sid: r.body.session_id }); }
    const loose = [await book(A, C), await book(A, C)];
    await pastDeadline('2001-06-01T00:00:00Z', ...blocked.map(x => x.b));        // the blocked ones are the OLDEST due work
    await pastDeadline('2002-06-01T00:00:00Z', ...ordinary.map(x => x.b), ...loose);
    const ticks = [];
    for (let i = 0; i < 3; i++) { await age(...ordinary.map(x => x.gid)); ticks.push((await unpaidSweep()).body); }
    const ordStates = await Promise.all(ordinary.map(x => stateOf(x.b))), looseStates = await Promise.all(loose.map(stateOf));
    ok('R3-1. with 27 persistently blocked groups ahead of them, the ordinary due groups and the ungrouped bookings are all released within three ticks', ordStates.every(s => s.status === 'expired') && looseStates.every(s => s.status === 'expired'), JSON.stringify({ ord: ordStates.map(s => s.status), loose: looseStates.map(s => s.status), ticks: ticks.map(t => [t.scanned, t.blocked, t.expired_groups, t.expired_bookings]) }));
    const bStates = await Promise.all(blocked.map(x => stateOf(x.b))), bGroups = await Promise.all(blocked.map(x => groupOf(x.gid)));
    ok('R3-2. nothing was released to relieve the blockage: all 27 still hold their place', bStates.every(s => s.status === 'pending_payment') && bGroups.every(g => !g.unpaid_expired_at));
    ok('R3-3. every blocked group carries its reason, when it first blocked, how often, and a next check in the future', bGroups.every(g => g.unpaid_expiry_blocked_reason === 'blocked_payment_pending' && !!g.unpaid_expiry_blocked_since && g.unpaid_expiry_blocked_count >= 1 && Date.parse(g.unpaid_expiry_next_check_at) > Date.now()), JSON.stringify(bGroups[0]));
    const quiet = (await unpaidSweep()).body;
    ok('R3-4. until their next check the blocked groups are not offered again, and the run reports how many are blocked and for how long', quiet.scanned < 25 && quiet.blocked === 0 && quiet.blocked_total >= BLOCKED && typeof quiet.oldest_blocked_minutes === 'number', JSON.stringify(quiet).slice(0, 260));
    const before = (await db(`cron_heartbeat?cron_name=eq.unpaid-sweep&select=outcome&order=ran_at.desc&limit=1`)).body || [];
    ok('R3-5. a run whose blockages are recent is a healthy run', before.length === 1 && before[0].outcome === 'succeeded' && !quiet.degraded);
    await db(`payment_groups?id=eq.${blocked[0].gid}`, { method: 'PATCH', body: JSON.stringify({ unpaid_expiry_blocked_since: new Date(Date.now() - 3 * 3600e3).toISOString() }) });
    const loud = await unpaidSweep();
    const hb = (await db(`cron_heartbeat?cron_name=eq.unpaid-sweep&select=outcome,summary&order=ran_at.desc&limit=1`)).body || [];
    ok('R3-6. a group blocked for three hours: the request still answers 200, but the run is reported degraded and the heartbeat says failed, naming the group and the reason', loud.statusCode === 200 && loud.body.degraded === true && loud.body.persistent_blocked.length === 1 && loud.body.persistent_blocked[0].group === blocked[0].gid && hb[0].outcome === 'failed' && hb[0].summary && hb[0].summary.reason === 'persistent_blocked', JSON.stringify({ body: loud.body && loud.body.persistent_blocked, hb: hb[0] && hb[0].outcome }));
    // backoff grows and is bounded
    const n1 = val(await rpc('note_unpaid_group_blocked', { p_group_id: blocked[1].gid, p_reason: 'blocked_provider_unknown' })), n2 = val(await rpc('note_unpaid_group_blocked', { p_group_id: blocked[1].gid, p_reason: 'blocked_provider_unknown' }));
    for (let i = 0; i < 8; i++) await rpc('note_unpaid_group_blocked', { p_group_id: blocked[1].gid, p_reason: 'blocked_provider_unknown' });
    const n9 = val(await rpc('note_unpaid_group_blocked', { p_group_id: blocked[1].gid, p_reason: 'blocked_provider_unknown' }));
    const lease = val(await rpc('note_unpaid_group_blocked', { p_group_id: blocked[2].gid, p_reason: 'blocked_creation_lease', p_retry_seconds: 150 }));
    ok('R3-7. the backoff doubles and stops at six hours; a wait for the quiescence point uses that wait and does not lengthen the backoff', n2.next_check_in_seconds === 2 * n1.next_check_in_seconds && n9.next_check_in_seconds === 21600 && lease.next_check_in_seconds === 150 && (await groupOf(blocked[2].gid)).unpaid_expiry_blocked_count === (bGroups[2].unpaid_expiry_blocked_count), JSON.stringify({ n1, n2, n9, lease }));
    // a blocked group that is paid leaves the queue and loses its marks
    const win = blocked[3];
    const sidRow = (await attemptsOf(win.gid))[0];
    await rpc('apply_verified_payment', { p_session_id: sidRow.stripe_checkout_session_id, p_payment_intent: 'pi_r3_' + uniq('p'), p_charge: 'ch_r3_' + uniq('c'), p_amount: 3000, p_currency: 'usd', p_connect_dest: ACCT, p_on_behalf_of: ACCT, p_application_fee: 1000, p_transfer_id: null, p_fee_id: null });
    await db(`payment_groups?id=eq.${win.gid}`, { method: 'PATCH', body: JSON.stringify({ unpaid_expiry_next_check_at: null }) });
    await unpaidSweep();
    const wg = await groupOf(win.gid);
    ok('R3-8. when the awaited payment is applied, the group is no longer expiring or blocked and the booking is paid', wg.status === 'paid' && !wg.unpaid_expiry_started_at && !wg.unpaid_expiry_blocked_reason && !wg.unpaid_expiry_blocked_since && (await stateOf(win.b)).payment_status === 'paid', JSON.stringify(wg));
  }

  console.log('\nK. KNOWN RISK, recorded: a store cancelling an unpaid hold whose payment page is still open');
  // This path is NOT made provider-safe by this release. It is the existing store cancellation (api/booking-action.js),
  // which marks the booking cancelled without settling the open session first. The test pins what happens today so a
  // later change to it is deliberate: capacity IS released while the session can still be paid, and a payment that then
  // arrives is not applied to the cancelled booking but lands in a reconciliation case for a person.
  {
    const staffEmail = `staff-${K.slug}@fixture.test`;
    await db('retailer_admins', { method: 'POST', body: JSON.stringify({ retailer_id: K.id, email: staffEmail, email_normalized: staffEmail, name: 'Fence Staff', role: 'admin' }) });
    const tok = one(await db('admin_tokens', { method: 'POST', body: JSON.stringify({ email: staffEmail, retailer_id: K.id }) }));
    const staff = (await callRoute('admin-auth.js', req({ body: { action: 'verify', token: tok.token } }))).cookie('dh_retailer_session');
    const date = dayP(dayN++);
    const h = await book(B, K, date);
    const co = await checkout(B, [h]);
    const sid = co.body.session_id, gid = co.body.payment_group_id;
    const cancel = await callRoute('booking-action.js', req({ body: { action: 'cancel', category: 'store_caused', booking_id: h }, cookies: { dh_retailer_session: staff } }));
    const st = await stateOf(h);
    ok('K-1. today: the store\'s cancel marks the unpaid hold cancelled while its session is still open on the provider', cancel.statusCode === 200 && st.status === 'cancelled' && spy.sessions.get(sid).status === 'open', cancel.statusCode + ' ' + JSON.stringify(cancel.body).slice(0, 160) + ' ' + JSON.stringify(st));
    const taken = await bookRaw(A, K, date);
    ok('K-2. today: that releases the slot at once (another brand can book it) although the first session could still be paid', taken.statusCode === 200, taken.statusCode + ' ' + JSON.stringify(taken.body).slice(0, 120));
    const retry = await checkout(B, [h]);
    ok('K-3. the cancelled booking can not start or resume a payment through the site', retry.statusCode === 409 && !retry.body.url, retry.statusCode + ' ' + JSON.stringify(retry.body));
    const late = val(await rpc('apply_verified_authorization', { p_session_id: sid, p_payment_intent: 'pi_known_' + uniq('p'), p_charge: 'ch_known_' + uniq('c'), p_amount: 2000, p_currency: 'usd' }));
    const after = await stateOf(h);
    ok('K-4. a card authorization that still arrives on that open session is NOT applied to the cancelled booking; it is recorded for a person', after.status === 'cancelled' && after.payment_status === 'unpaid' && late.outcome !== 'applied' && late.outcome !== 'authorized', JSON.stringify(late).slice(0, 300));
    const us = await unpaidSweep();
    ok('K-5. the unpaid sweep does not touch the cancelled booking', us.statusCode === 200 && (await stateOf(h)).status === 'cancelled');
  }
  console.log('\nT. attribution: a session of an earlier attempt is not the outcome of the current reservation (Codex review of fc74a92)');
  {
    const providerDeadlinePassedT = async (attemptId) => { await c1.query('BEGIN'); await c1.query("SET LOCAL session_replication_role = 'replica'"); await c1.query("UPDATE payment_attempts SET provider_expires_at = now() - interval '10 minutes' WHERE id = $1", [attemptId]); await c1.query('COMMIT'); };
    const reasonOf = async (gid) => (await groupOf(gid)).unpaid_expiry_blocked_reason;
    const isoSec = (sec) => new Date(sec * 1000).toISOString();
    // Attempt A gets a session, that session expires on the provider, and the brand comes back: the handler records A
    // as expired and reserves attempt B, whose provider request times out. The outcome of B is unknown and its provider
    // deadline is in the future. The expired session of A was created seconds before B was reserved: inside the search.
    async function earlierSessionThenUnresolved(brand, store) {
      const b = await book(brand, store);
      const first = await checkout(brand, [b]);
      const gid = first.body.payment_group_id, sidA = first.body.session_id;
      spy.sessions.get(sidA).status = 'expired';
      const held = {};
      spy.faults.push({ url: 'api.stripe.com/v1/checkout/sessions', method: 'POST', once: true, before: async (u, opts) => { held.u = u; held.opts = { method: 'POST', headers: opts.headers, body: opts.body }; const e = new Error('The operation was aborted due to timeout'); e.name = 'TimeoutError'; throw e; } });
      const second = await checkout(brand, [b]);
      const at = await attemptsOf(gid);
      return { b, gid, sidA, first, second, held, at, attemptA: at[0] && at[0].id, attemptB: at[1] && at[1].id };
    }
    const full = async (id) => (await db(`payment_attempts?id=eq.${id}&select=id,status,stripe_checkout_session_id,last_error,reserved_at,provider_expires_at`)).body[0];

    const o = await earlierSessionThenUnresolved(A, C);
    const b0 = await full(o.attemptB);
    ok('T-0. the fixture: attempt A is expired with its session recorded, attempt B is reserved with no session and a provider deadline still in the future, and the session of A was created within five minutes before B', o.first.statusCode === 200 && o.second.statusCode === 502 && o.at.length === 2 && o.at[0].status === 'expired' && o.at[0].stripe_checkout_session_id === o.sidA && b0.status === 'reserved' && !b0.stripe_checkout_session_id && Date.parse(b0.provider_expires_at) > Date.now() + 20 * 60 * 1000 && spy.sessions.get(o.sidA).created * 1000 > Date.parse(b0.reserved_at) - 300000, o.first.statusCode + ' ' + o.second.statusCode + ' ' + JSON.stringify(o.at));
    await pastDeadline(DUE, o.b);
    const listsBefore = spy.calls.stripe.filter(c => /\/v1\/checkout\/sessions\?/.test(c.url)).length;
    for (let i = 0; i < 4; i++) { await age(o.gid); await unpaidSweep(); }
    const searched = spy.calls.stripe.filter(c => /\/v1\/checkout\/sessions\?/.test(c.url)).length > listsBefore;
    const b1 = await full(o.attemptB), g1 = await groupOf(o.gid);
    ok('T-1. the search returns only the expired session of A: B stays reserved, the group does not finalize, and the booking keeps its place', searched && b1.status === 'reserved' && !b1.stripe_checkout_session_id && !g1.unpaid_expired_at && g1.status !== 'failed' && (await stateOf(o.b)).status === 'pending_payment', JSON.stringify({ b: b1, g: g1, booking: await stateOf(o.b) }));
    ok('T-2. the group waits for the provider deadline of B itself (blocked_provider_window), not for anything about A', g1.unpaid_expiry_blocked_reason === 'blocked_provider_window', String(g1.unpaid_expiry_blocked_reason));
    const sA = spy.sessions.get(o.sidA);
    const viaOld = val(await rpc('fail_payment_attempt', { p_attempt_id: o.attemptB, p_session_id: o.sidA, p_error: 'x' }));
    const viaNew = val(await rpc('fail_reservation_by_session', { p_attempt_id: o.attemptB, p_session_id: o.sidA, p_session_created: isoSec(sA.created || 0), p_session_expires_at: sA.expires_at ? isoSec(sA.expires_at) : null }));
    ok('T-3. the database itself refuses a session recorded on another attempt, through both functions, and B is untouched', viaOld.outcome === 'session_of_other_attempt' && viaNew.outcome === 'session_of_other_attempt' && (await full(o.attemptB)).status === 'reserved', JSON.stringify({ viaOld, viaNew }));
    const exp = Date.parse(b0.provider_expires_at);
    const early = val(await rpc('fail_reservation_by_session', { p_attempt_id: o.attemptB, p_session_id: 'cs_test_unrecorded_' + uniq('s'), p_session_created: new Date(Date.parse(b0.reserved_at) - 60000).toISOString(), p_session_expires_at: new Date(exp).toISOString() }));
    const wrongDeadline = val(await rpc('fail_reservation_by_session', { p_attempt_id: o.attemptB, p_session_id: 'cs_test_unrecorded_' + uniq('s'), p_session_created: new Date().toISOString(), p_session_expires_at: new Date(exp + 120000).toISOString() }));
    ok('T-4. an unrecorded session is refused when it was created before B was reserved, or does not carry the deadline of the stored request of B', early.outcome === 'session_predates_reservation' && wrongDeadline.outcome === 'session_deadline_mismatch' && (await full(o.attemptB)).status === 'reserved', JSON.stringify({ early, wrongDeadline }));
    await age(o.gid);
    const [w1, w2] = await Promise.all([unpaidSweep(), unpaidSweep()]);
    for (let i = 0; i < 3; i++) { await age(o.gid); await unpaidSweep(); }
    ok('T-5. two workers at once and three more ticks: no error, the same safe result (B reserved, booking kept, nothing finalized)', w1.statusCode === 200 && w2.statusCode === 200 && (await full(o.attemptB)).status === 'reserved' && (await stateOf(o.b)).status === 'pending_payment' && !(await groupOf(o.gid)).unpaid_expired_at && (await attemptsOf(o.gid)).length === 2, JSON.stringify({ w1: w1.body && w1.body.errors, w2: w2.body && w2.body.errors }));
    // the session of B itself now appears, open: the provider finished the request late
    const late = await (await fetch(o.held.u, o.held.opts)).json();
    ok('T-6. the session of B itself appears, open, from the stored request and key of B', !!late.id && late.id !== o.sidA && spy.sessions.get(late.id).status === 'open' && (await stateOf(o.b)).status === 'pending_payment', JSON.stringify(late).slice(0, 160));
    const done = await sweepAged(o.gid, async () => (await stateOf(o.b)).status === 'expired');
    const atEnd = await attemptsOf(o.gid);
    ok('T-7. a correctly attributed session still permits normal cleanup: the session of B is expired on the provider, recorded on B (not the one of A), and only then is the booking released', done && spy.sessions.get(late.id).status === 'expired' && atEnd.length === 2 && atEnd[1].status === 'failed' && atEnd[1].stripe_checkout_session_id === late.id && atEnd[0].stripe_checkout_session_id === o.sidA && (await groupOf(o.gid)).status === 'failed', JSON.stringify(atEnd));

    // the session of B appears and is PAID
    const p = await earlierSessionThenUnresolved(A, C);
    await pastDeadline(DUE, p.b);
    for (let i = 0; i < 2; i++) { await age(p.gid); await unpaidSweep(); }
    const paid = await (await fetch(p.held.u, p.held.opts)).json();
    Object.assign(spy.sessions.get(paid.id), { status: 'complete', payment_status: 'paid' });
    for (let i = 0; i < 3; i++) { await age(p.gid); await unpaidSweep(); }
    ok('T-8. the session of B appears complete: the group blocks for a person, B stays reserved, the booking is kept', (await full(p.attemptB)).status === 'reserved' && (await stateOf(p.b)).status === 'pending_payment' && !(await groupOf(p.gid)).unpaid_expired_at && (await reasonOf(p.gid)) === 'blocked_unbound_session_complete', JSON.stringify(await groupOf(p.gid)));

    // nothing of B ever appears: only the provider deadline of B ends it, and the session of A is never written on it
    const q = await earlierSessionThenUnresolved(A, C);
    await pastDeadline(DUE, q.b);
    for (let i = 0; i < 2; i++) { await age(q.gid); await unpaidSweep(); }
    const stillHeld = (await full(q.attemptB)).status === 'reserved' && (await stateOf(q.b)).status === 'pending_payment';
    await providerDeadlinePassedT(q.attemptB);
    const doneQ = await sweepAged(q.gid, async () => (await stateOf(q.b)).status === 'expired');
    const bq = await full(q.attemptB);
    ok('T-9. nothing of B appears: it is held until the provider deadline of B has passed, then failed for that reason, with no session written on it', stillHeld && doneQ && bq.status === 'failed' && /provider_deadline_passed/.test(bq.last_error || '') && !bq.stripe_checkout_session_id, JSON.stringify(bq));

    // a legacy reservation (no stored request, no provider deadline) in a group with an earlier expired session
    const lb = await book(A, C);
    const lfirst = await checkout(A, [lb]);
    const lgid = lfirst.body.payment_group_id, lsid = lfirst.body.session_id;
    spy.sessions.get(lsid).status = 'expired';
    await rpc('expire_payment_attempt', { p_session_id: lsid });
    const hashA = (await db(`payment_attempts?payment_group_id=eq.${lgid}&select=canonical_request_hash`)).body[0].canonical_request_hash;
    const lrv = val(await rpc('reserve_payment_attempt', { p_group_id: lgid, p_hash: hashA, p_schema: 1 }));
    // and an unrecorded expired session that names the group, created after the legacy reservation
    const stray = { id: 'cs_test_stray_' + uniq('s').replace(/[^a-z0-9]/gi, ''), object: 'checkout.session', created: Math.floor(Date.now() / 1000) + 2, status: 'expired', payment_status: 'unpaid', expires_at: null, metadata: { payment_group_id: lgid } };
    spy.sessions.set(stray.id, stray);
    await pastDeadline(DUE, lb);
    for (let i = 0; i < 5; i++) { await age(lgid); await unpaidSweep(); }
    const lat = await full(lrv.attempt_id);
    const direct = val(await rpc('fail_reservation_by_session', { p_attempt_id: lrv.attempt_id, p_session_id: stray.id, p_session_created: isoSec(stray.created), p_session_expires_at: null }));
    ok('T-10. a legacy reservation with no provider deadline: neither the expired session of the earlier attempt nor an unrecorded expired session of the group clears it; it stays blocked for a person', !!lrv.attempt_id && lat.status === 'reserved' && !lat.stripe_checkout_session_id && (await stateOf(lb)).status === 'pending_payment' && !(await groupOf(lgid)).unpaid_expired_at && (await reasonOf(lgid)) === 'blocked_unresolved_reservation' && direct.outcome === 'unattributable_no_deadline', JSON.stringify({ lat, direct, reason: await reasonOf(lgid) }));
    spy.sessions.delete(stray.id);
    await db(`payment_groups?id=eq.${lgid}`, { method: 'PATCH', body: JSON.stringify({ unpaid_expiry_blocked_since: new Date().toISOString() }) });

    // another attempt of the group whose own outcome was never learned could own the session: refused as ambiguous
    const m = await earlierSessionThenUnresolved(A, C);
    await c1.query('BEGIN'); await c1.query("SET LOCAL session_replication_role = 'replica'");
    await c1.query("UPDATE payment_attempts SET stripe_checkout_session_id = NULL WHERE id = $1", [m.attemptA]);
    await c1.query('COMMIT');
    const mb = await full(m.attemptB);
    const amb = val(await rpc('fail_reservation_by_session', { p_attempt_id: m.attemptB, p_session_id: 'cs_test_unrecorded_' + uniq('s'), p_session_created: new Date().toISOString(), p_session_expires_at: mb.provider_expires_at }));
    ok('T-11. while another attempt of the group has no recorded session and its provider window could still have produced one, an unrecorded session is not attributed to B', amb.outcome === 'ambiguous_other_reservation' && (await full(m.attemptB)).status === 'reserved', JSON.stringify(amb));
  }
} finally {
  clearTimeout(watchdog);
  try { await c1.query('ROLLBACK'); } catch (_) {}
  try { await c1.end(); } catch (_) {}
  spy.restore();
  try { console.log('\n:: teardown ::'); const counts = await teardownRetailerFixtures({ sbUrl: SB, sbKey: KEY, retailerIds: [K.id, C.id], brandIds, log: () => {} }); console.log('  teardown:', JSON.stringify(counts).slice(0, 220)); }
  catch (e) { console.log('  teardown failed (rows left on demohub-rebuild-check):', String((e && e.message) || e)); }
}
process.exit(summary('unpaid expiry fencing: R1, R2, R3 (routes + workers + database, demohub-rebuild-check)') ? 0 : 1);
