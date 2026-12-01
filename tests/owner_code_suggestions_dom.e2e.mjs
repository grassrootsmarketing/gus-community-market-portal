// tests/owner_code_suggestions_dom.e2e.mjs (David, 2026-12-01): suggestion buttons on a retailer's Booking codes card
// in the owner panel. A click fills in the kind, uses, expiry and note for a common kind of code. Nothing is created
// until Generate code is clicked, and the request then carries exactly what the suggestion filled in.
// Real browser against a local server; every API call is stubbed (no database).
/* global document, OWNER_CODE_SUGGESTIONS */
import { createRequire } from 'node:module';
const BASE = process.env.DOM_BASE || 'http://localhost:4175';
const require = createRequire((process.env.PLAYWRIGHT_ROOT || process.cwd()).replace(/\\/g, '/') + '/package.json');
const { chromium } = require('playwright');
let pass = 0, fail = 0;
const ok = (n, c, d) => { if (c) { pass++; console.log('  ok   ' + n); } else { fail++; console.log('  FAIL ' + n + (d ? ' ' + d : '')); } };
const json = (route, o, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(o) });
const gus = { id: 'r-gus', slug: 'gus', name: "Gus's Community Market", verification_status: 'approved', billing_tier: 'free', created_at: '2026-09-01T00:00:00Z' };
const creates = [];
const profile = () => ({ ok: true, retailer: gus, settings: {}, booking_url: 'https://www.demohubhq.com/r/gus', admin_url: 'https://www.demohubhq.com/r/gus/admin', venues: [], admins: [], contacts: [], upcoming: [], brands: [], codes: creates.map((c, i) => ({ id: 'c' + i, code: 'GUS-FREE-TEST' + i, kind: c.kind, max_uses: c.max_uses === 'unlimited' ? null : c.max_uses, use_count: 0, expires_at: c.expires_at, active: true, note: c.note, created_by: 'owner', redemptions: [] })), codes_complete: { codes: true, redemptions: true }, codes_enabled: true });
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
const errs = []; page.on('pageerror', e => errs.push(String(e.message || e)));
await page.route('**/api/**', async (route) => {
  const url = new URL(route.request().url());
  if (!url.pathname.endsWith('/api/admin-auth')) return json(route, { ok: true });
  let body = {}; try { body = route.request().postDataJSON() || {}; } catch (_) {}
  if (body.action === 'owner-data') return json(route, { ok: true, email: 'david@demohubhq.com', generated_at: '2026-12-01T18:00:00Z', headline: { total_retailers: 1, total_brands: 10 }, trends: { retailer_signups: [], brand_signups: [], demos_per_month: [] }, tables: {}, watchlist: {} });
  if (body.action === 'owner-list-retailers') return json(route, { ok: true, retailers: [gus] });
  if (body.action === 'owner-retailer-profile') return json(route, profile());
  if (body.action === 'owner-codes-create') { creates.push(body); return json(route, { ok: true, code: { code: 'GUS-FREE-TEST' + (creates.length - 1) } }); }
  return json(route, { ok: true, items: [], incidents: [], retailers: [], brands: [], queue: [] });
});
const form = () => page.evaluate(() => ({ kind: document.getElementById('oCodeKind').value, uses: document.getElementById('oCodeUses').value, exp: document.getElementById('oCodeExpires').value, note: document.getElementById('oCodeNote').value }));
const chip = (label) => page.locator('#oCodeSuggest button[data-act="suggest"]', { hasText: label });
try {
  await page.goto(BASE + '/owner', { waitUntil: 'networkidle' });
  await page.evaluate(() => document.querySelector('.owner-tab[data-tab="retailers"]').click());
  await page.waitForTimeout(500);
  await page.locator('#retailerRows button[data-act="open"]').first().click();
  await page.waitForTimeout(700);
  ok('1. the Booking codes card shows five suggestions', await page.locator('#oCodeSuggest button[data-act="suggest"]').count() === 5);
  ok('2. every option a suggestion sets exists in the dropdowns', await page.evaluate(() => { const has = (id, v) => [...document.getElementById(id).options].some(o => o.value === v); return OWNER_CODE_SUGGESTIONS.every(x => has('oCodeKind', x.kind) && has('oCodeUses', x.uses) && has('oCodeExpires', x.expires)); }));
  let f = await form();
  ok('3. before any click the form is at its defaults', f.kind === 'fee' && f.uses === '1' && f.exp === '30' && f.note === '', JSON.stringify(f));

  await chip('Standing free code').click();
  f = await form();
  ok('4. Standing free code fills in no fee, unlimited uses, never expires', f.kind === 'fee' && f.uses === 'unlimited' && f.exp === '' && f.note === 'Standing free demo code', JSON.stringify(f));
  ok('5. a click on a suggestion creates nothing', creates.length === 0);
  ok('6. the chosen suggestion is marked and the status line says what was filled in', await chip('Standing free code').getAttribute('aria-pressed') === 'true' && /Filled in: No demo fee, unlimited uses, never expires/.test(await page.locator('#oCodesStatus').innerText()));

  await chip('Fill an open slot').click();
  f = await form();
  ok('7. another suggestion replaces the earlier suggested note', f.kind === 'lead_time' && f.uses === '1' && f.exp === '7' && f.note === 'Open slot this week', JSON.stringify(f));
  ok('8. only the latest suggestion is marked', await chip('Standing free code').getAttribute('aria-pressed') === 'false' && await chip('Fill an open slot').getAttribute('aria-pressed') === 'true');

  await page.fill('#oCodeNote', 'Hodo, Noriega, Dec 6');
  await chip('Welcome a new brand').click();
  f = await form();
  ok('9. a note the owner typed is kept when a suggestion is clicked', f.note === 'Hodo, Noriega, Dec 6' && f.kind === 'fee' && f.uses === '1' && f.exp === '30', JSON.stringify(f));

  await page.fill('#oCodeNote', '');
  await chip('Standing free code').click();
  await page.locator('#ownerCodesCard button[data-act="gen"]').click();
  await page.waitForTimeout(700);
  const c = creates[0] || {};
  ok('10. Generate code sends exactly the suggested standing code', creates.length === 1 && c.retailer_id === 'r-gus' && c.kind === 'fee' && c.max_uses === 'unlimited' && c.expires_at === null && c.note === 'Standing free demo code', JSON.stringify(c));
  ok('11. the new code is listed afterwards', /GUS-FREE-TEST0/.test(await page.locator('#oCodesList').innerText()));

  await chip('Broker with several brands').click();
  await page.locator('#ownerCodesCard button[data-act="gen"]').click();
  await page.waitForTimeout(700);
  const b = creates[1] || {};
  const days = b.expires_at ? (new Date(b.expires_at).getTime() - Date.now()) / 864e5 : 0;
  ok('12. the broker suggestion sends 5 uses and a 30 day expiry', b.kind === 'fee' && b.max_uses === 5 && days > 29.9 && days < 30.1, JSON.stringify(b));
  ok('13. no page errors', errs.length === 0, errs.join(' | '));
} finally { await browser.close(); }
console.log(`\nowner code suggestions (DOM): ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
