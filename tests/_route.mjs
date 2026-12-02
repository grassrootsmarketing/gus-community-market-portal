// tests/_route.mjs — VALID-BINDING route harness.
//
// Codex finding 2. tests/live_flows.test.mjs calls PostgREST and RPCs directly with a
// service-role key. That is real database-contract evidence and it found five defects, but it
// proves nothing about the API ROUTE: not the binding guard, not the role cookie, not CSRF, not
// request parsing, not authorization, not email containment. Claiming Step 4 complete on that
// basis was the same mistake this project keeps making — a control exercised in principle rather
// than in fact.
//
// This harness invokes the ACTUAL exported handler with a canonical request:
//   * real HTTP method
//   * real JSON body
//   * real role cookie (dh_owner_session / dh_retailer_session / dh_brand_session)
//   * real CSRF evidence (sec-fetch-site: same-origin) unless a test is asserting denial
//   * a VALID binding against the rebuilt staging database
//
// Supabase is REAL — the handler reads and writes staging. Stripe and Resend are spied, because
// a route test must not reach a payment provider or send mail. Every spied call is recorded so a
// test can assert that mail was contained or that no provider call happened at all.
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { TARGETS, _resetBindingCache } from '../api/_env.js';

const { SB_URL, SB_KEY, SB_REF } = process.env;
if (!SB_URL || !SB_KEY || !SB_REF) { console.error('SB_URL, SB_KEY, SB_REF required'); process.exit(2); }
if (['dkgjvsstbgnhcfboqqnd', 'ecapmcyumpjjgjwuokyv', 'eubbgurdwqmwqduamwhn'].includes(SB_REF)) {   // demohub-prod, the retired production, the retired staging
  console.error(`REFUSING: ${SB_REF} is production or a retired project.`); process.exit(2);
}

export const ORIGIN = 'https://staging.demohubhq.test';

// The shipped TARGETS map has projectRef: null so production cannot validate on a placeholder.
// A valid-binding test has to stand in for that, so the ref is set on the live object at run time
// and never committed. This is the same technique brand_signup.test.mjs uses.
TARGETS.preview.projectRef = SB_REF;

export const ENV = {
  VERCEL_ENV: 'preview',
  SUPABASE_URL: SB_URL,
  SUPABASE_SERVICE_KEY: SB_KEY,
  SUPABASE_ANON_KEY: 'anon-not-used-by-these-routes',
  SITE_ORIGIN: ORIGIN,
  STRIPE_SECRET_KEY: 'sk_test_harness',
  STRIPE_WEBHOOK_SECRET: 'whsec_harness',
  RESEND_API_KEY: 'harness-resend-key',
  EMAIL_ALLOWLIST: 'sink@fixture.test',
  VERIFY_PEPPER: 'x'.repeat(40),
  CRON_SECRET: 'harness-cron-secret',
  SEED_SECRET: 'harness-seed-secret',
  ANTHROPIC_API_KEY: 'harness-anthropic',
  // Checkout ships behind a launch flag and is OFF by default — api/checkout.js returns
  // 503 checkout_disabled before it reads a session. Route tests must turn it on explicitly,
  // and tests/launch_flags.test.mjs separately proves the default-off behaviour, so enabling it
  // here does not erase that guarantee.
  CHECKOUT_ENABLED: 'true',
  BOOKING_CODES_ENABLED: 'true',   // booking codes (0085, Codex BC R1): issuance + redemption switch, on for the suites
  // Codex v6 requires the COI proof to run with upload ON and AI verification OFF -- the
  // exact closed-launch configuration in which an upload lands 'pending' and therefore
  // needs a human reviewer. COI_AI_VERIFICATION_ENABLED is deliberately ABSENT, so it
  // takes its default-off value rather than being set to a string that happens to be false.
  COI_UPLOAD_ENABLED: 'true',
  // Release B: slot/blackout editing is a kill switch (SLOT_EDITING_ENABLED, off by default). Route
  // tests exercise the editors, so it is on here; tests/launch_flags.test.mjs proves the default.
  SLOT_EDITING_ENABLED: 'true',
};

// ---------------------------------------------------------------------------
// Provider spy. Supabase passes through to the real staging database; Stripe and
// Resend are intercepted so a route test can never charge a card or send an email.
// ---------------------------------------------------------------------------
export function installSpy() {
  const real = globalThis.fetch;
  const calls = { stripe: [], resend: [], supabase: 0, other: [] };
  // byPath: any other Stripe GET a test wants to control, keyed by the path without its query string (for example
  // '/v1/refunds/re_x' or '/v1/application_fees/fee_x/refunds'); used by tests/connected_checkout.test.mjs for the
  // settlement legs of a connected refund.
  const fixtures = { paymentIntents: {}, checkoutSessions: {}, byPath: {} };
  // the spy's own Checkout Sessions (round 7): by id (the CURRENT, mutable state a GET returns; a test changes it through
  // spy.sessions), and by the Idempotency-Key that created them (round 8, Codex R7-1: the SAVED FIRST RESPONSE, kept as
  // its serialized body exactly as Stripe keeps it; a same-key POST replays a copy of that body, never the current state).
  const sessions = new Map(), sessionsByKey = new Map(), requestsByKey = new Map(), clock = { offsetMs: 0 };
  // Test-only fault injection on the REAL staging passthrough AND on the spied Stripe surface. A test
  // can force a specific request (matched by url substring + optional method) to fail, so
  // failure/reconciliation paths are exercised deterministically WITHOUT any production code seam.
  // `once: true` fires for the first matching request only (one bad item among good ones). The
  // response carries both PostgREST's {message} and Stripe's {error:{message}} shapes. Never touched
  // by production. Round 8: a fault with `before` runs that async hook when the request is matched (a test
  // plays a concurrent actor between two of the handler's steps); with `passthrough: true` the request then
  // goes through normally instead of failing.
  const faults = [];
  const matchFault = async (u, opts) => {
    const i = faults.findIndex(f => u.includes(f.url) && (!f.method || String(opts.method || 'GET').toUpperCase() === f.method));
    if (i < 0) return null;
    const fault = faults[i];
    if (fault.once) faults.splice(i, 1);
    if (typeof fault.before === 'function') await fault.before(u, opts);
    if (fault.passthrough) return null;
    const body = { message: fault.message || 'injected_fault', error: { message: fault.message || 'injected_fault', type: 'injected_fault' } };
    return { ok: false, status: fault.status || 500, json: async () => body, text: async () => JSON.stringify(body) };
  };
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('api.stripe.com')) {
      // The whole form body is kept (it never carries a key): a checkout Session request runs past 300 characters and
      // tests/connected_checkout.test.mjs reads its payment_intent_data fields.
      calls.stripe.push({ url: u, method: (opts.method || 'GET'), body: String(opts.body || '').slice(0, 8000) });
      const fault = await matchFault(u, opts);
      if (fault) return fault;
      // Shapes the handlers actually consume.
      // TEST-CONTROLLED FIXTURES — Codex v6.
      // The previous spy returned an invented shape for every Stripe GET, which is fine for
      // proving a route does not call Stripe but useless for proving it handles a PAID
      // outcome: api/stripe-webhook.js retrieves the PaymentIntent with
      //     GET /v1/payment_intents/{id}?expand[]=latest_charge
      // and applies the ledger from the CHARGE it finds there. A test that cannot control
      // that object cannot drive a real payment through the handler.
      //
      // Fixtures are keyed by id and set by the test. An unregistered id falls through to
      // the generic shape below, so nothing that does not opt in changes behaviour.
      const piMatch = u.match(/\/v1\/payment_intents\/([^?\/]+)/);
      if (piMatch && fixtures.paymentIntents[decodeURIComponent(piMatch[1])]) {
        return jsonRes(fixtures.paymentIntents[decodeURIComponent(piMatch[1])]);
      }
      // byPath fixtures: keyed 'GET /v1/...' or 'POST /v1/...', or by the bare path for a GET. A function fixture is
      // called with the decoded form body and the url; a fixture (or function result) carrying __status answers with
      // that HTTP status and its body (for 429 / 500 fault cases).
      const pathOnly = u.replace(/^https?:\/\/api\.stripe\.com/, '').replace(/\?.*$/, '');
      const method = String(opts.method || 'GET').toUpperCase();
      const fx = fixtures.byPath[`${method} ${pathOnly}`] !== undefined ? fixtures.byPath[`${method} ${pathOnly}`] : (method === 'GET' ? fixtures.byPath[pathOnly] : undefined);
      if (fx !== undefined) {
        const val = typeof fx === 'function' ? fx(Object.fromEntries(new URLSearchParams(String(opts.body || ''))), u, opts) : fx;
        if (val && typeof val === 'object' && val.__status) { const body = val.body || { error: { message: 'fixture ' + val.__status, type: 'api_error' } }; return { ok: false, status: val.__status, json: async () => body, text: async () => JSON.stringify(body) }; }
        return jsonRes(val);
      }
      const csMatch = u.match(/\/v1\/checkout\/sessions\/([^?\/]+)/);
      if (csMatch && fixtures.checkoutSessions[decodeURIComponent(csMatch[1])]) {
        return jsonRes(fixtures.checkoutSessions[decodeURIComponent(csMatch[1])]);
      }
      // Checkout Sessions behave like the provider's (round 7, the reserved-attempt checkout; corrected in round 8 for
      // Codex R7-1): a create under an Idempotency-Key the spy has seen replays the body of the FIRST response, frozen at
      // creation (status open, payment_status unpaid), whatever the session's state has become since, exactly as Stripe
      // API v1 saves and replays the first response for a key; a create carries status open and payment_status unpaid;
      // a GET of a known session returns its CURRENT object (a test changes it through spy.sessions, keyed by id); an
      // unknown session is 404 as on Stripe.
      // POST /v1/checkout/sessions/{id}/expire (0123, the unpaid sweep): only an OPEN session can be expired, as on Stripe;
      // the session's current object changes, the saved first response for its Idempotency-Key does not.
      if (csMatch && method === 'POST' && /\/expire$/.test(pathOnly)) {
        const s = sessions.get(decodeURIComponent(csMatch[1]));
        if (s && s.status === 'open') { s.status = 'expired'; return jsonRes(JSON.parse(JSON.stringify(s))); }
        const bad = { error: { type: 'invalid_request_error', message: s ? 'Only Checkout Sessions with a status in ["open"] can be expired.' : 'No such checkout.session' } };
        return { ok: false, status: s ? 400 : 404, json: async () => bad, text: async () => JSON.stringify(bad) };
      }
      if (csMatch) {
        const known = sessions.get(decodeURIComponent(csMatch[1]));
        if (known) return jsonRes(known);
        const nf = { error: { type: 'invalid_request_error', message: 'No such checkout.session: ' + decodeURIComponent(csMatch[1]) } };
        return { ok: false, status: 404, json: async () => nf, text: async () => JSON.stringify(nf) };
      }
      if (u.includes('/checkout/sessions') && method === 'POST') {
        const key = opts.headers && (opts.headers['Idempotency-Key'] || opts.headers['idempotency-key']);
        // 0125 (Codex brand-walk order item 4): like the provider, a key is bound to the FIRST request's parameters. The
        // same key with a different body is refused, never replayed; a spy that only replays by key hides this.
        if (key && sessionsByKey.has(key)) {
          if (requestsByKey.has(key) && requestsByKey.get(key) !== String(opts.body || '')) {
            const bad = { error: { type: 'idempotency_error', message: 'Keys for idempotent requests can only be used with the same parameters they were first used with.' } };
            return { ok: false, status: 400, json: async () => bad, text: async () => JSON.stringify(bad) };
          }
          return jsonRes(JSON.parse(sessionsByKey.get(key)));
        }
        const form = Object.fromEntries(new URLSearchParams(String(opts.body || '')));
        // 0127: like the provider, a session is not created when its expires_at is less than 30 minutes away (or more
        // than 24 hours). `clock.offsetMs` lets a test play a request that reaches the provider late.
        if (form.expires_at !== undefined) {
          const left = Number(form.expires_at) * 1000 - (Date.now() + clock.offsetMs);
          if (!(left >= 30 * 60 * 1000 && left <= 24 * 3600 * 1000)) {
            const bad = { error: { type: 'invalid_request_error', param: 'expires_at', message: 'The `expires_at` timestamp must be between 30 minutes and 24 hours after Checkout Session creation.' } };
            return { ok: false, status: 400, json: async () => bad, text: async () => JSON.stringify(bad) };
          }
        }
        let total = 0; for (const [k, v] of Object.entries(form)) if (/^line_items\[\d+\]\[price_data\]\[unit_amount\]$/.test(k)) total += Number(v) * Number(form[k.replace('[price_data][unit_amount]', '[quantity]')] || 1);
        const created = { id: 'cs_test_' + Math.random().toString(36).slice(2, 10), object: 'checkout.session', created: Math.floor((Date.now() + clock.offsetMs) / 1000), status: 'open', payment_status: 'unpaid', mode: 'payment', amount_total: total || null, payment_intent: null, url: 'https://checkout.stripe.test/' + Math.random().toString(36).slice(2, 8), expires_at: form.expires_at !== undefined ? Number(form.expires_at) : null, metadata: Object.fromEntries(Object.entries(form).filter(([k]) => k.startsWith('metadata[')).map(([k, v]) => [k.slice(9, -1), v])) };
        sessions.set(created.id, created);
        if (key) { sessionsByKey.set(key, JSON.stringify(created)); requestsByKey.set(key, String(opts.body || '')); }
        return jsonRes(JSON.parse(JSON.stringify(created)));
      }
      if (u.includes('/checkout/sessions')) {
        return jsonRes({ object: 'list', data: [...sessions.values()], has_more: false });
      }
      // Real Stripe refunds always carry a currency; the worker forwards it to apply_refund_event,
      // and PostgREST refuses an RPC call with a missing argument.
      if (u.includes('/refunds')) return jsonRes({ id: 're_test_' + Math.random().toString(36).slice(2, 10), amount: 3000, currency: 'usd', status: 'succeeded' });
      return jsonRes({ id: 'obj_test', object: 'unknown' });
    }
    if (u.includes('api.resend.com')) {
      let parsed = null; try { parsed = JSON.parse(opts.body); } catch (_) {}
      calls.resend.push({ to: parsed && parsed.to, subject: parsed && parsed.subject, html: (parsed && parsed.html) || '', idempotency_key: (opts.headers && (opts.headers['Idempotency-Key'] || opts.headers['idempotency-key'])) || null });
      // Faults apply to the mail provider too, so a test can prove a failed send is retried rather
      // than recorded as delivered (the notification outbox keeps the row as failed with a backoff).
      const fault = await matchFault(u, opts);
      if (fault) return fault;
      return jsonRes({ id: 'email_test' });
    }
    if (u.includes(SB_REF)) {
      calls.supabase++;
      const fault = await matchFault(u, opts);
      if (fault) return fault;
      return real(url, opts);
    }
    calls.other.push(u.slice(0, 120));
    return real(url, opts);
  };
  return { calls, fixtures, faults, sessions, sessionsByKey, requestsByKey, clock, restore: () => { globalThis.fetch = real; } };
}
const jsonRes = (obj) => ({ ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj) });

// ---------------------------------------------------------------------------
// Canonical request / response
// ---------------------------------------------------------------------------
export function mockRes() {
  return {
    statusCode: null, body: null, headers: {}, ended: false,
    setHeader(k, v) { this.headers[k] = v; return this; },
    getHeader(k) { return this.headers[k]; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; this.ended = true; return this; },
    send(b) { this.body = b; this.ended = true; return this; },
    // api/brand-account.js answers with res.status(n).end(JSON.stringify(body)); record that body too, so
    // a test can read what the route said and not only its status code.
    end(b) { if (b !== undefined && this.body == null) { try { this.body = JSON.parse(b); } catch (_) { this.body = b; } } this.ended = true; return this; },
    cookies() { const h = this.headers['Set-Cookie']; return !h ? [] : (Array.isArray(h) ? h : [h]); },
    cookie(name) {
      const c = this.cookies().find(x => x.startsWith(name + '='));
      if (!c) return null;
      const v = c.slice(name.length + 1).split(';')[0];
      return v === '' ? '' : decodeURIComponent(v);
    },
  };
}

// A canonical same-origin browser POST. Pass csrf:false to assert denial instead.
export function req({ method = 'POST', body = {}, cookies = {}, query = {}, csrf = true, headers = {} } = {}) {
  const cookieHeader = Object.entries(cookies).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; ');
  return {
    method,
    body,
    query,
    socket: { remoteAddress: '203.0.113.7' },
    headers: {
      'content-type': 'application/json',
      'x-real-ip': '203.0.113.7',
      origin: ORIGIN,
      ...(csrf ? { 'sec-fetch-site': 'same-origin' } : {}),
      ...(cookieHeader ? { cookie: cookieHeader } : {}),
      ...headers,
    },
  };
}

// Import the handler fresh each call so module-level binding cache cannot leak between tests.
export async function callRoute(file, request) {
  process.env = { ...ENV };
  _resetBindingCache();
  const mod = await import(pathToFileURL(resolve('api', file)).href + '?t=' + Date.now() + Math.random());
  const res = mockRes();
  await mod.default(request, res);
  return res;
}

// api/stripe-webhook.js reads the RAW body off the request stream, because a signature must be
// verified against the exact bytes Stripe sent — not a re-serialised parse of them. So a webhook
// request cannot be the plain object the other routes accept; it has to be a readable stream.
export function rawReq(rawBody, { signature = null, headers = {} } = {}) {
  const { Readable } = require_stream();
  const stream = Readable.from([Buffer.from(rawBody)]);
  stream.method = 'POST';
  stream.query = {};
  stream.socket = { remoteAddress: '203.0.113.7' };
  stream.headers = {
    'content-type': 'application/json',
    ...(signature ? { 'stripe-signature': signature } : {}),
    ...headers,
  };
  return stream;
}
function require_stream() { return streamMod; }
import * as streamMod from 'node:stream';

export const state = { pass: 0, fail: 0, fails: [] };
export function ok(name, cond, extra = '') {
  if (cond) { state.pass++; console.log(`  ok   ${name}`); }
  else { state.fail++; state.fails.push(`${name} ${extra}`); console.log(`  FAIL ${name} ${extra}`); }
}
export function summary(label) {
  console.log(`\n${label}: ${state.pass} passed, ${state.fail} failed`);
  if (state.fail) { console.log('FAILURES:'); state.fails.forEach(f => console.log('  x ' + f)); }
  return state.fail === 0;
}
export const uniq = (p) => `${p}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

// Codex product-list P-1 (2026-10-07): every brand-created booking must carry 1..40 selected items. Suites that
// book as a brand send this fixture unless the case is about the rule itself.
export const FIXTURE_PRODUCTS = Object.freeze([{ name: 'Fixture Snack', size: '4 oz', sku: 'FX-001', upc: '012345678905', distributor: 'unfi', distributor_item_number: '0001234', case_pack: 12 }]);
