// tests/owner_demo_store_hidden.test.mjs (David, 2026-12-22): the sample store (is_demo) refills itself with made-up
// demos every night. The owner calendar's "All retailers" view and the overview counts leave it out; picking the
// sample store by name still shows it. Runs against demohub-rebuild-check through the route harness, read-only
// apart from the owner session the other owner suites also build.
import { callRoute, req, ok, summary } from './_route.mjs';
const SB = process.env.SB_URL, KEY = process.env.SB_KEY;
if (!SB || !KEY) { console.log('SB_URL and SB_KEY required (run through run-test.sh)'); process.exit(1); }
const H = { apikey: KEY, Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json', Prefer: 'return=representation' };
const db = async (path, opts = {}) => { const r = await fetch(`${SB}/rest/v1/${path}`, { ...opts, headers: { ...H, ...(opts.headers || {}) } }); const t = await r.text(); let j = null; try { j = t ? JSON.parse(t) : null; } catch { j = t; } return { status: r.status, body: j }; };
const OWNER_EMAIL = 'david@demohubhq.com';
const ownerRid = (await db('retailers?slug=eq.__owner__&select=id')).body[0].id;
const tok = (await db('admin_tokens', { method: 'POST', body: JSON.stringify({ email: OWNER_EMAIL, retailer_id: ownerRid }) })).body[0];
const cookie = (await callRoute('admin-auth.js', req({ body: { action: 'owner-verify', token: tok.token } }))).cookie('dh_owner_session');
ok('owner session exists', !!cookie);
const post = (body) => callRoute('admin-auth.js', req({ body, cookies: { dh_owner_session: cookie } }));

// its own sample store, one confirmed booking and one demo this month; removed again at the end
const wipe = async (id) => { for (const t of ['notification_deliveries', 'notification_events', 'demos', 'bookings', 'venues']) await db(`${t}?retailer_id=eq.${id}`, { method: 'DELETE' }); return db(`retailers?id=eq.${id}`, { method: 'DELETE' }); };
for (const old of ((await db('retailers?slug=like.zz-demo-hidden-*&select=id')).body || [])) await wipe(old.id);   // a run that died halfway
const slug = 'zz-demo-hidden-' + Date.now();
const store = (await db('retailers', { method: 'POST', body: JSON.stringify({ slug, name: 'zz Sample Store Hidden Test', billing_email: 'demo@demohubhq.com', is_demo: true, verification_status: 'approved', platform_keeps_all: true, timezone: 'America/Los_Angeles' }) })).body[0];
ok('test sample store created', !!(store && store.id), JSON.stringify(store).slice(0, 160));
const venue = (await db('venues', { method: 'POST', body: JSON.stringify({ retailer_id: store.id, name: 'zz Sample Venue', demo_fee: 0, active: true, max_demos_per_slot: 1, availability: { schedule: Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map(d => [String(d), [{ open: '09:00', close: '20:00' }]])), slots: [{ start: '11:00', hours: 3 }], blackouts: [] } }) })).body[0];
ok('test venue created', !!(venue && venue.id), JSON.stringify(venue).slice(0, 160));
const ymd = (d) => d.toISOString().slice(0, 10);
const today = new Date(); const from = ymd(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1))), to = ymd(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 0)));
const common = { retailer_id: store.id, venue_id: venue.id, contact_name: 'Sample Person', contact_email: 'sample@example.com', contact_phone: '(503) 555-0100', product: 'Sample', demo_date: ymd(today), demo_time: '11:00', duration_hours: 3, status: 'confirmed' };
const bkIns = await db('bookings', { method: 'POST', body: JSON.stringify({ ...common, brand_name: 'zz Sample Brand' }) });
ok('test booking created', bkIns.status === 201, JSON.stringify(bkIns.body).slice(0, 200));
const dmIns = await db('demos', { method: 'POST', body: JSON.stringify({ ...common, company_name: 'zz Sample Brand', demo_fee: 0, booking_id: bkIns.body[0].id, confirmed_at: new Date().toISOString() }) });
ok('test demo created', dmIns.status === 201, JSON.stringify(dmIns.body).slice(0, 200));
const demoStores = (await db('retailers?is_demo=is.true&select=id,name')).body || [];
const demoIds = new Set(demoStores.map(r => r.id));

const all = await post({ action: 'owner-calendar', from, to });
ok('All retailers answers 200', all.statusCode === 200, String(all.statusCode));
ok('All retailers shows no sample store booking', (all.body.bookings || []).every(b => !demoIds.has(b.retailer_id)));
ok('the sample store is still in the dropdown, flagged', (all.body.retailers || []).some(r => demoIds.has(r.id) && r.is_demo === true));
ok('real stores are not flagged', (all.body.retailers || []).filter(r => !demoIds.has(r.id)).every(r => r.is_demo === false));
const truth = (await db(`bookings?demo_date=gte.${from}&demo_date=lte.${to}&status=in.(pending,confirmed,held,pending_payment,completed)&select=id,retailer_id`)).body || [];
ok(`All retailers still shows every real booking (${truth.filter(b => !demoIds.has(b.retailer_id)).length})`, (all.body.bookings || []).length === truth.filter(b => !demoIds.has(b.retailer_id)).length && all.body.total === (all.body.bookings || []).length, `got ${(all.body.bookings || []).length}, total ${all.body.total}`);

const one = await post({ action: 'owner-calendar', from, to, retailer_id: store.id });
ok('picking the sample store shows its bookings', one.statusCode === 200 && (one.body.bookings || []).length > 0 && one.body.bookings.every(b => b.retailer_id === store.id), `${one.statusCode} ${(one.body.bookings || []).length}`);

const data = await post({ action: 'owner-data' });
const month = new Date().toISOString().slice(0, 7);
const demos = (await db('demos?select=retailer_id,demo_date')).body || [];
const realThisMonth = demos.filter(d => !demoIds.has(d.retailer_id) && (d.demo_date || '').slice(0, 7) === month).length;
ok(`overview demos this month counts real stores only (${realThisMonth})`, data.statusCode === 200 && data.body.headline.demos_this_month === realThisMonth, `got ${data.body && data.body.headline && data.body.headline.demos_this_month}`);
ok('the sample store is not in the top retailers table', (data.body.tables.top_retailers || []).every(r => !demoIds.has(r.id)));
ok('the sample store is not listed as dormant', (data.body.watchlist.dormant_retailers || []).every(r => !demoIds.has(r.id)));
// clean up the test store the way the nightly seed wipes its own (events first, so nothing is ever sent)
const gone = await wipe(store.id);
ok('test sample store removed', gone.status < 300, JSON.stringify(gone.body).slice(0, 160));
summary('owner demo store hidden');
