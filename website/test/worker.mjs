/**
 * The site's Worker (website/worker): the pure helpers first, then every
 * endpoint end to end under `wrangler dev` — the real Workers runtime, serving
 * website/dist, with a throwaway local D1 per run.
 *
 *   npm run build && npm run test:worker
 */
import { readdirSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startDev } from './dev-server.mjs';
import {
  BUDDY_CONSENT_ERROR, CODE_EXPIRED, CODE_NETWORK_LIMIT, CODE_NUMBER_LIMIT, CODE_SEND_FAILED, CODE_TOO_MANY, CODE_WRONG, CONSENT_ERROR, EMAIL_ERROR,
  GSTIN_ERROR, LINK_ONLY_ERROR, PHONE_ERROR, cleanComment, cleanText, csvCell, describeTrip, groupINR, isEmail, isGstin, istStamp,
  maskPhone, networkOf, normalizePhone, shiftDay, splitStoredTrip, toCsv, tripFare,
} from '../worker/lib.js';
import { CITIES, cityFromPath } from '../src/cities/list.mjs';
import { PAGES } from '../worker/forms.js';
import { startTwoFactorStub } from './twofactor-stub.mjs';
import {
  DAY_SQL, DIRECT, aheadBand, cleanEvents, deviceOf, fareBand, isBot, sourceOf, speedBand, summarize,
} from '../worker/stats.js';

/** A day's totals exactly as the Worker computes them: DAY_SQL on SQLite (here Node's), then summarize. */
function dayTotals(beacons, day) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE beacons (id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT, at INTEGER, vid TEXT, device TEXT, city TEXT, country TEXT, events TEXT)');
  const insert = db.prepare("INSERT INTO beacons (day, at, vid, device, city, country, events) VALUES (?, 0, ?, ?, ?, '', ?)");
  for (const b of beacons) insert.run(b.day || day, b.vid, b.device, b.city, JSON.stringify(b.events));
  return summarize(DAY_SQL.map((sql) => db.prepare(sql).all(day)));
}
import { compact, renderDashboard } from '../worker/dashboard.js';

/** The newest beacon's `column`, read from the local D1's files that `wrangler dev` keeps in `dir`. */
function beaconColumn(dir, column) {
  const files = readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith('.sqlite')).map((f) => path.join(dir, String(f)));
  for (const file of files) {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const row = db.prepare(`SELECT ${column} AS v FROM beacons ORDER BY id DESC LIMIT 1`).get();
      if (row) return row.v;
    } catch { /* not the site's database */ } finally { db.close(); }
  }
  return undefined;
}

const PASSWORD = 'test-password-ʀʙ-2026';

let failures = 0;
const check = (ok, msg) => { console.log(`${ok ? '  ok ' : '  FAIL'} ${msg}`); if (!ok) failures += 1; };
const same = (got, want, msg) => check(got === want, got === want ? msg : `${msg} — got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);

// ----- Helpers (Node) ---------------------------------------------------------------

function units() {
  console.log('helpers');
  const phones = [
    ['98708 71324', '+919870871324'],
    ['+91 98708-71324', '+919870871324'],
    ['+919870871324', '+919870871324'],
    ['919870871324', '+919870871324'],
    ['09870871324', '+919870871324'],
    ['(987) 087-1324', '+919870871324'],
    ['6000000000', '+916000000000'],
    ['0172 270 0000', null], // a landline: a one-time code can't reach it
    ['+91 0172 2700000', null],
    ['5987654321', null], // Indian mobiles start 6–9
    ['0091 98708 71324', '+919870871324'],
    ['+44 7911 123456', null], // every form has a fixed +91: foreign numbers are refused
    ['0044 7911 123456', null],
    ['+1 (415) 555-2671', null],
    ['98708 7132', null], // a digit short
    ['+91 98708 7132', null],
    ['12345', null],
    ['9870871324 9870871324', null],
    ['call me', null],
    ['+1', null],
    ['', null],
    [undefined, null],
  ];
  for (const [input, want] of phones) {
    const r = normalizePhone(input);
    same(r.ok ? r.phone : null, want, `phone ${JSON.stringify(input)} -> ${want ?? 'refused'}`);
    if (!want) same(r.error, PHONE_ERROR, `  …with the field message`);
  }
  same(maskPhone('+919870871324'), '+91 XXXXX XX324', 'where a code went, without the number');

  same(describeTrip({ type: 'round', from: 'Sector 17', to: 'Shimla', date: '2026-10-12', ret: '2026-10-14', time: '09:00', fare: 5492 }),
    'Round trip · Sector 17 → Shimla · 12–14 Oct, 09:00', 'trip: round (the fare has its own column)');
  same(describeTrip({ type: 'round', from: 'Mohali', to: 'Manali', date: '2026-10-30', ret: '2026-11-01', time: '06:00', fare: 7012 }),
    'Round trip · Mohali → Manali · 30 Oct – 1 Nov, 06:00', 'trip: round across a month end');
  same(describeTrip({ type: 'one', from: 'Sector 17', to: 'Shimla', date: '2026-10-12', time: '20:30', fare: 1860 }),
    'One way · Sector 17 → Shimla · 12 Oct, 20:30', 'trip: one way');
  same(describeTrip({ type: 'hourly', from: 'Sector 17', to: '', date: '2026-10-12', time: '09:00', hours: 4, fare: 996 }),
    'Hourly · 4 h from Sector 17 · 12 Oct, 09:00', 'trip: hourly');
  same([tripFare({ fare: 5492 }), tripFare({ fare: '5492' }), tripFare({ fare: 0 }), tripFare({ fare: 1e8 }), tripFare(null)].join(' '), '5492    ', 'trip fare: a whole positive number, else none');
  same(JSON.stringify(splitStoredTrip('Round trip · Sector 17 → Shimla · 12–14 Oct, 09:00 · ₹5,492', null)),
    '{"trip":"Round trip · Sector 17 → Shimla · 12–14 Oct, 09:00","fare":5492}', 'a row saved before the fare column: the fare is split off its trip');
  same(JSON.stringify(splitStoredTrip('One way · A → B · 12 Oct', 1860)), '{"trip":"One way · A → B · 12 Oct","fare":1860}', 'a current row is read as it is');

  same(JSON.stringify(['Too high', 'Too high, see https://cheaper.example/x', 'https://cheaper.example/x', 'www.cheaper.example', '  ', 'x'.repeat(400)].map((c) => cleanComment(c))),
    JSON.stringify([{ ok: true, text: 'Too high' }, { ok: true, text: 'Too high, see https://cheaper.example/x' }, { ok: false, error: LINK_ONLY_ERROR },
      { ok: false, error: LINK_ONLY_ERROR }, { ok: true, text: '' }, { ok: true, text: 'x'.repeat(280) }]), 'comments: words kept, links alone refused, capped at 280');
  check(isEmail('ops@tricitydrivers.in') && !isEmail('ops@') && !isEmail('ops tricity@x.in'), 'work email: looks like one, or not');
  check(isGstin('03ABCDE1234F1Z5') && !isGstin('03ABCDE1234F1Z') && !isGstin('03abcde1234f1z5') && !isGstin('03ABCDE1234F1Y5'), 'GSTIN: 15 characters in the GST pattern');
  same(describeTrip({ type: 'one', from: 'A\u0000\n B', to: 'x'.repeat(200), date: '12/10/2026', time: '9am', fare: '1860' }),
    `One way · A B → ${'x'.repeat(80)}`, 'trip: malformed parts are dropped, text is cleaned and capped');
  same(describeTrip({ type: 'boat' }), null, 'trip: unknown type -> none');
  same(describeTrip('Round trip to Shimla'), null, 'trip: not an object -> none');

  same([996, 5492, 123456, 12345678].map(groupINR).join(' '), '996 5,492 1,23,456 1,23,45,678', 'Indian digit grouping');
  same(istStamp('2026-09-25T08:33:00.000Z'), '2026-09-25 14:03', 'IST timestamp');
  same(istStamp('2026-09-25T20:00:00.000Z'), '2026-09-26 01:30', 'IST timestamp past midnight');

  same(networkOf('49.36.12.7'), '49.36.12.7', 'network: IPv4 as is');
  same(networkOf('2401:4900:1c2a:8e3f:1:2:3:4'), '2401:4900:1c2a:8e3f::/64', 'network: IPv6 cut to its /64');
  same(networkOf('2401:4900::1'), '2401:4900:0:0::/64', 'network: compressed IPv6');
  same(networkOf('::ffff:49.36.12.7'), '49.36.12.7', 'network: IPv4-mapped IPv6');
  same(networkOf(null), 'unknown', 'network: missing');

  same(csvCell('+919870871324'), '+919870871324', 'csv: a phone number stays as written');
  same(csvCell('=HYPERLINK("x")'), `"'=HYPERLINK(""x"")"`, 'csv: a formula opens as text');
  same(['-1', '@a', '+x'].map(csvCell).join(' '), "'-1 '@a '+x", 'csv: other formula starters neutralised');
  same(csvCell('PB01 2011, 0012345'), '"PB01 2011, 0012345"', 'csv: commas quoted');
  same(toCsv(['A', 'B'], [[1, 'x']]), '\uFEFFA,B\r\n1,x\r\n', 'csv: BOM + CRLF');
  same(cleanText('  Voiku \n\t Zavadschi\u0000 ', 100), 'Voiku Zavadschi', 'text: whitespace and control characters');
  same(cleanText('ab😀cd', 3), 'ab😀', 'text: capped by character, not UTF-16 unit');
  same([shiftDay('2026-09-26', 1), shiftDay('2026-03-01', -1), shiftDay('2026-12-31', 1)].join(' '), '2026-09-27 2026-02-28 2027-01-01', 'days move across month and year ends');
}

function cityUnits() {
  console.log('\ncity pages');
  for (const [p, want] of [
    ['/Chandigarh', 'chandigarh'], ['/chandigarh/', 'chandigarh'], ['/MOHALI', 'mohali'], ['/New%20Chandigarh/', 'new-chandigarh'],
    ['/new_chandigarh', 'new-chandigarh'], ['/NewChandigarh', 'new-chandigarh'], ['/zirakpur/more', null], ['/chandigarhh', null], ['/%E0%A4', null], ['/', null],
  ]) same(cityFromPath(p), want, `the address ${p} names ${want ? `/${want}/` : 'no city page'}`);
  same(CITIES.map((c) => PAGES[c.slug]).join(), 'Chandigarh page,Mohali page,Panchkula page,Zirakpur page,Kharar page,New Chandigarh page',
    'a signup made on a city page is named after its city (forms.js PAGES)');
  const joined = new Map(dayTotals([{ vid: 'K', device: 'Phone', city: 'Kharar', events: [
    { n: 'page_view', p: '/kharar/', f: 1 }, { n: 'signup_completed', p: '/kharar/', d: { source: 'hero' } },
    { n: 'signup_completed', p: '/new-chandigarh/', d: { source: 'hero' } },
  ] }], '2026-09-26').map(([m, k, v]) => [`${m}|${k}`, v]));
  check(joined.get('waitlist|Kharar page') === 1 && joined.get('waitlist|New Chandigarh page') === 1 && !joined.has('waitlist|Chandigarh page'),
    'the analytics count a Join the Waitlist signup on a city page as that page\'s');
}

function analyticsUnits() {
  console.log('\nanalytics helpers');
  const events = cleanEvents({ e: [
    { n: 'pageview', p: '/beta/#contact', f: 1, r: 'L.Instagram.com', u: { source: 'WhatsApp', medium: 'group', x: 'no' } },
    { n: 'click', p: '/estimate/', l: '  Get\n Estimate ', w: 'estimate form', h: '/estimate/' },
    { n: 'estimate_completed', p: '/estimate/', d: { trip: 'one', fare: 1611.4, night: false, nested: { a: 1 }, 'Bad-Key': 1, pickup_area: 'x'.repeat(99) } },
    { n: 'Bad Name', p: '/' }, { n: 'pageview', p: 'https://evil.example/' }, { n: 'pageview', p: '/ok', f: 2, r: 'not a host!' }, null, 'x',
  ] });
  same(events.length, 4, 'events: malformed names, pages and entries are dropped');
  same(JSON.stringify(events[0]), '{"n":"pageview","p":"/beta/#contact","f":1,"r":"l.instagram.com","u":{"source":"whatsapp","medium":"group"}}', 'events: a landing view keeps its referrer and campaign, lower-cased');
  same(events[1].l, 'Get Estimate', 'events: labels are cleaned');
  same(JSON.stringify(events[2].d), `{"trip":"one","fare":1611.4,"night":false,"pickup_area":"${'x'.repeat(60)}"}`, 'events: details keep flat primitives only, capped');
  same(JSON.stringify(events[3]), '{"n":"pageview","p":"/ok"}', 'events: a bad referrer and a bad landing flag are dropped');
  same(cleanEvents({ e: Array(40).fill({ n: 'click', p: '/' }) }).length, 25, 'events: at most 25 per beacon');

  const android = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Mobile Safari/537.36';
  const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
  const tablet = 'Mozilla/5.0 (Linux; Android 13; SM-X200) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36';
  const desktop = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15';
  same([android, iphone, tablet, desktop].map(deviceOf).join(' '), 'Phone Phone Tablet Computer', 'device from the browser');
  const insta = 'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Mobile Safari/537.36 Instagram 350.0';
  check(!isBot(android) && !isBot(insta) && isBot('Googlebot/2.1') && isBot('Mozilla/5.0 HeadlessChrome/129.0') && isBot(''), 'crawlers and headless browsers are not visitors; in-app browsers are');

  same([{ u: { source: 'whatsapp' } }, { r: 'www.google.co.in' }, { r: 'l.instagram.com' }, { r: 'lm.facebook.com' }, {}, { r: '(internal)' }, { r: 'www.tribuneindia.com' }].map(sourceOf).join(' | '),
    `WhatsApp | Google | Instagram | Facebook | ${DIRECT} | ${DIRECT} | tribuneindia.com`, 'where a visit came from');
  same([0, 2, 7, 20, 45].map(aheadBand).join(' | '), 'Same day | 1–3 days ahead | 4–7 days ahead | 8–30 days ahead | Over 30 days ahead', 'how far ahead, banded');
  same([999, 1611, 5492, 12000].map(fareBand).join(' | '), 'Under ₹1,000 | ₹1,000–1,999 | ₹5,000–9,999 | ₹10,000 and up', 'fares, banded');
  same([1200, 3100, 5200].map(speedBand).join(' '), 'Fast Slowish Slow', 'page speed, banded at 2.5 s and 4 s');
  same([999, 12900, 128400, 12900000].map(compact).join(' | '), '999 | 12,900 | 1.3 L | 1.3 Cr', 'big numbers in lakh and crore');

  // A day: A lands from Instagram, prices a trip and joins; B arrives by a tagged
  // WhatsApp link and applies to drive; C comes back from another page (internal).
  const totals = new Map(dayTotals([
    { vid: 'A', device: 'Phone', city: 'Chandigarh', events: [
      { n: 'pageview', p: '/estimate/', f: 1, r: 'l.instagram.com' }, { n: 'estimate_started', p: '/estimate/' },
      { n: 'estimate_completed', p: '/estimate/', d: { trip: 'one', pickup_area: 'Sector 17', pickup_city: 'Chandigarh', dest_city: 'Shimla', km: 114, fare: 1611, ahead: 1, weekday: 6, hour: 9 } },
    ] },
    { vid: 'B', device: 'Computer', city: 'Mohali', events: [
      { n: 'pageview', p: '/beta/', f: 1, u: { source: 'whatsapp', medium: 'group', campaign: 'drivers' } },
      { n: 'buddy_application_opened', p: '/beta/' }, { n: 'phone_invalid', p: '/beta/', d: { form: 'buddy' } },
      { n: 'buddy_application_submitted', p: '/beta/' }, { n: 'perf', p: '/beta/', d: { lcp: 4600, net: '3g' } },
    ] },
    { vid: 'A', device: 'Phone', city: 'Chandigarh', events: [
      { n: 'click', p: '/estimate/', w: 'estimate result', l: 'Join the Waitlist' }, { n: 'waitlist_joined', p: '/estimate/', d: { source: 'estimate' } },
      { n: 'place_refused', p: '/estimate/', d: { kind: 'pickup', area: 'Connaught Place', city: 'New Delhi' } },
    ] },
    { vid: 'C', device: 'Phone', city: 'Panchkula', events: [{ n: 'pageview', p: '/estimate/', f: 1, r: '(internal)' }] },
    // H: an old tagged link, /beta/?utm_source=flyer…#apply: Home sends it on to Contact, so it arrives from our own page, its tags along.
    { vid: 'H', device: 'Phone', city: 'Kharar', events: [{ n: 'page_view', p: '/contact/#apply', f: 1, r: '(internal)', u: { source: 'flyer', medium: 'group', campaign: 'launch' } }] },
    // E's page view never arrived, but a fare did: E still reached every step before it.
    { vid: 'E', device: 'Phone', city: 'Zirakpur', events: [{ n: 'estimate_completed', p: '/estimate/', d: { trip: 'round', dest_city: 'Manali', fare: 6200 } }] },
    // Another day: not part of this one's totals.
    { day: '2026-09-25', vid: 'D', device: 'Phone', city: 'Delhi', events: [{ n: 'pageview', p: '/', f: 1 }] },
  ], '2026-09-26').map(([m, k, v]) => [`${m}|${k}`, v]));
  const got = (k) => totals.get(k) || 0;
  same([got('visitors|'), got('pageviews|'), got('page_views|/estimate/'), got('page_visitors|/estimate/')].join(' '), '5 4 2 2', 'a day: visitors, views, per page');
  same([got('source|Instagram'), got('source|WhatsApp'), got(`source|${DIRECT}`), got('campaign|whatsapp\tgroup\tdrivers')].join(' '), '1 1 2 1', 'a day: sources and the campaign');
  same([got('source|flyer'), got('campaign|flyer\tgroup\tlaunch')].join(' '), '1 1', 'a day: a campaign counts through an old link that Home sends on');
  same(['1 opened', '2 started', '3 saw a fare', '4 joined the waitlist'].map((s) => got(`funnel_estimate|${s}`)).join(' '), '3 2 2 1', 'a day: the estimator funnel, in people; a later step implies the earlier ones');
  same([got('funnel_buddy|1 opened the form'), got('funnel_buddy|2 sent it'), got('buddy_source|WhatsApp'), got('signup_source|Instagram')].join(' '), '1 1 1 1', 'a day: partner recruitment and who signed up from where');
  same([got('dest|Shimla'), got('pickup|Sector 17, Chandigarh'), got('trip|One way'), got('ahead|1–3 days ahead'), got('weekday|Saturday'), got('fare_sum|'), got('km_sum|')].join(' '), '1 1 1 1 1 7811 114', 'a day: what was priced');
  same([got('refused|Pickup\tConnaught Place, New Delhi'), got('problem|Mistyped phone number (partner application)'), got('speed|/beta/\tSlow'), got('speed_net|3g\tSlow')].join(' '), '1 1 1 1', 'a day: refusals, problems and speed');
  same(got('click|/estimate/\testimate result\tJoin the Waitlist'), 1, 'a day: clicks by page, place and label');

  // PRD 10.2's names count as the names before them did: page_view, signup_completed
  // (a hero signup by the page it was on), estimate_refused (a place refused, or a
  // lookup gone wrong), buddy_interest_submitted, otp_failed by source and cause.
  const prd = new Map(dayTotals([
    { vid: 'F', device: 'Phone', city: 'Mohali', events: [
      { n: 'page_view', p: '/about/', f: 1, r: 'www.google.com' },
      { n: 'signup_completed', p: '/about/', d: { source: 'hero', lead_id: 7, is_repeat: false } },
      { n: 'page_view', p: '/estimate/' }, { n: 'estimate_started', p: '/estimate/', d: { trip: 'one' } },
      { n: 'estimate_refused', p: '/estimate/', d: { reason: 'too_short', trip: 'one', area: 'Phase 7', city: 'Mohali' } },
      { n: 'estimate_refused', p: '/estimate/', d: { reason: 'route_failed', trip: 'one' } },
      { n: 'estimate_completed', p: '/estimate/', d: { trip: 'one', dest_city: 'Shimla', fare: 1612, estimate_id: 'est_x', long_drive: false } },
      { n: 'signup_completed', p: '/estimate/', d: { source: 'estimate', estimate_id: 'est_x', is_repeat: true, days_ahead: 3 } },
      { n: 'otp_failed', p: '/contact/', d: { source: 'hero', reason: 'send_failed', cause: 'network_limit' } },
    ] },
    { vid: 'G', device: 'Computer', city: 'Chandigarh', events: [
      { n: 'page_view', p: '/contact/', f: 1 }, { n: 'buddy_application_opened', p: '/contact/' },
      { n: 'buddy_interest_submitted', p: '/contact/', d: { buddy_interest_id: 'buddy_4', type: 'individual' } },
      { n: 'signup_completed', p: '/contact/', d: { source: 'hero' } },
    ] },
  ], '2026-09-27').map(([m, k, v]) => [`${m}|${k}`, v]));
  const pg = (k) => prd.get(k) || 0;
  same([pg('pageviews|'), pg('visitors|'), pg('page_views|/about/')].join(' '), '3 2 1', 'PRD names: page_view counts as a page view');
  same([pg('waitlist|About page'), pg('waitlist|Under an estimate'), pg('waitlist|Contact page')].join(' '), '1 1 1', 'PRD names: signup_completed, a hero signup by the page it was on');
  same(['1 opened', '2 started', '3 saw a fare', '4 joined the waitlist'].map((s) => pg(`funnel_estimate|${s}`)).join(' '), '1 1 1 1', 'PRD names: the estimator funnel');
  same([pg('funnel_buddy|2 sent it'), pg('refused|Under 40 km\tPhase 7, Mohali'), pg('problem|Route lookup failed'),
    pg('problem|One-time code not confirmed (Join the Waitlist: too many codes)')].join(' '), '1 1 1 1',
  'PRD names: buddy_interest_submitted; estimate_refused as a refusal or a problem; otp_failed by source and cause');

  // The page escapes everything visitors can influence.
  const evil = '<img src=x onerror=alert(1)>';
  const html = renderDashboard({
    range: { days: 7, from: '2026-09-20', to: '2026-09-26' },
    lists: { clients: 0, clientPhones: 0, clientLast: null, buddies: 0, buddyPhones: 0, buddyLast: null },
    stats: { totals: new Map([[`click\u0000/\t${evil}\t${evil}`, 3], ['visitors\u0000', 1], [`source\u0000${evil}`, 1]]), days: Array.from({ length: 7 }, (_, i) => ({ day: shiftDay('2026-09-20', i), visitors: i, pageviews: i * 2 })) },
    before: new Map(), signups: { now: { waitlist: 0, buddies: 0 }, before: { waitlist: 0, buddies: 0 } },
    excluded: false, link: null, stamp: (x) => x,
  });
  check(!html.includes('<img') && html.includes('&#60;img src=x onerror=alert(1)&#62;'), 'dashboard: labels from visitors are escaped');
  check((html.match(/class="col"/g) || []).length === 7 && html.includes('Show as a table'), 'dashboard: one column a day, with the table beside it');
  const withVotes = visible(renderDashboard({
    range: { days: 7, from: '2026-09-20', to: '2026-09-26' },
    lists: { clients: 3, clientPhones: 2, clientLast: null, buddies: 1, buddyPhones: 1, buddyLast: null, agencies: 2, agencyPhones: 2, agencyLast: null },
    stats: { totals: new Map(), days: [] }, before: new Map(),
    signups: { now: { waitlist: 3, buddies: 1, agencies: 2, votes: { up: 5, down: 2, comments: 1 } }, before: { waitlist: 0, buddies: 0, agencies: 0 } },
    excluded: false, link: null, stamp: (x) => x,
  }));
  check(/Driver agencies 2 entries · 2 different numbers/.test(withVotes) && /Agency applications 2/.test(withVotes), 'dashboard: the driver agencies list and their tile');
  check(/👍 The fare works 5 👎 It doesn’t 2/.test(withVotes) && /1 vote came with a comment/.test(withVotes), 'dashboard: the 👍/👎 on fares');
}

// ----- Requests ------------------------------------------------------------------------

/** A request with full control of the headers (Host, Origin). */
function raw(base, { method = 'GET', path: p, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const u = new URL(p, base);
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function post(base, p, body, headers = {}) {
  return raw(base, {
    method: 'POST', path: p, body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', Origin: base, ...headers },
  });
}

const basic = (user, pass) => `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
const admin = (base, p, { user = 'admin', pass = PASSWORD, ip, headers = {} } = {}) => raw(base, {
  path: p, headers: { Authorization: basic(user, pass), ...(ip ? { 'CF-Connecting-IP': ip } : {}), ...headers },
});
/** The dashboard's visible text, in one line. */
const visible = (html) => html.replace(/<style>[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/g, '').replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ');
const json = (r) => { try { return JSON.parse(r.text); } catch { return null; } };
const csvRows = (text) => text.replace(/^\uFEFF/, '').trimEnd().split('\r\n');
/** The attribution columns every list ends with (admin.js ATTR_HEAD), and a list's rows with them left off where they are blank. */
const ATTR_HEAD = ',Visitor ID,UTM source,UTM medium,UTM campaign,UTM term,UTM content,Referrer,Landing page,Internal';
const listRows = (text) => csvRows(text).map((r, i) => (i ? r.replace(/,{9}$/, '') : r));

// ----- Endpoints ------------------------------------------------------------------------

async function locked() {
  console.log('\nwithout ADMIN_PASSWORD');
  const dev = await startDev({ port: 8788 });
  try {
    const page = await raw(dev.base, { path: '/admin' });
    check(page.status === 503 && page.text.includes('ADMIN_PASSWORD'), `/admin is locked, with the setup steps (${page.status})`);
    const file = await admin(dev.base, '/admin/clients.csv');
    check(file.status === 503 && !file.text.includes('+91'), `the downloads are locked too, whatever the credentials (${file.status})`);
    // No TWOFACTOR_API_KEY either: no code can be sent, so nothing with a phone number saves.
    const refused = await post(dev.base, '/api/waitlist', { phone: '9870871324', source: 'contact', consent: true });
    check(refused.status === 503 && json(refused)?.reason === 'not_configured' && json(refused)?.error === CODE_SEND_FAILED,
      `without the 2Factor key, a signup is refused: "${json(refused)?.error}" (${refused.status})`);
    const app = await post(dev.base, '/api/buddy', { type: 'individual', name: 'A B', phone: '9870871324', licence: 'PB01 2011', city: 'Mohali' });
    same(app.status, 503, '…and so is a partner application');
    same((await post(dev.base, '/api/feedback', { estimate_id: 'est_nokey00000000001', vote: 'up' })).status, 200, 'a 👍 on a fare needs no code and still saves');
  } finally {
    await dev.stop();
  }
}

async function endpoints() {
  console.log('\nwith ADMIN_PASSWORD');
  // OTP_OFF (test servers only): this suite is about the forms' fields and lists; the one-time codes have their own.
  const dev = await startDev({ port: 8787, password: PASSWORD, vars: { RB_TEST: '1', OTP_OFF: '1' } });
  const B = dev.base;
  try {
    for (const [p, want] of [['/', 200], ['/estimate/', 200], ['/about/', 200], ['/contact/', 200], ['/sitemap.xml', 200], ['/no-such-page', 404]]) {
      same((await raw(B, { path: p })).status, want, `static site still served: ${p}`);
    }
    // DS03: the city pages, and the other ways their addresses get typed, sent on for good.
    for (const c of CITIES) same((await raw(B, { path: `/${c.slug}/` })).status, 200, `the ${c.name} page is served at /${c.slug}/`);
    for (const [from, to] of [
      ['/Chandigarh', '/chandigarh/'], ['/MOHALI/', '/mohali/'], ['/Panchkula', '/panchkula/'], ['/Zirakpur/', '/zirakpur/'], ['/Kharar', '/kharar/'],
      ['/New-Chandigarh', '/new-chandigarh/'], ['/new_chandigarh/', '/new-chandigarh/'], ['/NewChandigarh', '/new-chandigarh/'],
      ['/New%20Chandigarh?utm_source=flyer', '/new-chandigarh/?utm_source=flyer'],
    ]) {
      const r = await raw(B, { path: from });
      check(r.status === 301 && r.headers.location === to, `${from} goes to ${to} for good (${r.status} ${r.headers.location || ''})`);
    }
    // The driver terms' address before the rename to JustDrivers: on to /partner/terms/, for good, the query along.
    same((await raw(B, { path: '/partner/terms/' })).status, 200, 'the Partner Terms of Use are served at /partner/terms/');
    for (const [from, to] of [['/buddy/terms/', '/partner/terms/'], ['/buddy/terms', '/partner/terms/'], ['/Buddy/Terms/?ref=sms', '/partner/terms/?ref=sms']]) {
      const r = await raw(B, { path: from });
      check(r.status === 301 && r.headers.location === to, `${from} goes to ${to} for good (${r.status} ${r.headers.location || ''})`);
    }
    same((await raw(B, { path: '/buddy/jobs/' })).status, 404, '…and nothing else under /buddy/ moved');
    // W12: Home is the root, for search engines too; /beta/, its address before, goes there for good, and /buddy opens the partner application.
    const home = await raw(B, { path: '/' });
    check(/<body data-page="home">/.test(home.text) && !/noindex|Coming soon/.test(home.text) && !home.headers['x-robots-tag'] && home.headers['cache-control'] === 'no-cache',
      'Home is at /, open to search engines and checked on each visit; no holding page');
    for (const [from, to] of [
      ['/beta/', '/'], ['/beta', '/'], ['/Beta/?utm_source=whatsapp&utm_medium=group', '/?utm_source=whatsapp&utm_medium=group'],
      ['/buddy', '/contact/#apply'], ['/buddy/', '/contact/#apply'], ['/Buddy?utm_source=flyer', '/contact/?utm_source=flyer#apply'],
    ]) {
      const r = await raw(B, { path: from });
      check(r.status === 301 && r.headers.location === to, `${from} goes to ${to} for good (${r.status} ${r.headers.location || ''})`);
    }
    same((await raw(B, { path: '/betas/' })).status, 404, '…and only /beta/ itself');
    same((await raw(B, { path: '/robots.txt' })).text.replace(/\s+/g, ' ').trim(), 'User-agent: * Allow: / Sitemap: https://justdrivers.in/sitemap.xml', 'robots.txt closes no page to search engines, and names the sitemap');
    check((await raw(B, { path: '/sitemap.xml' })).text.includes('<loc>https://justdrivers.in/</loc>'), 'the sitemap lists Home at the root');
    const bare = await raw(B, { path: '/kharar' });
    check([301, 307, 308].includes(bare.status) && bare.headers.location === '/kharar/', `/kharar goes to /kharar/ (${bare.status} ${bare.headers.location || ''})`);
    same((await raw(B, { path: '/chandigarhh' })).status, 404, 'a near miss is still not found');

    // The client waitlist. A page cached from before PRD sources sends its page as the source.
    const leads = [];
    for (const phone of ['98708 71324', '+91 98708-71324', '09870871324']) {
      const r = await post(B, '/api/waitlist', { phone, source: 'contact' });
      check(r.status === 200 && json(r)?.ok === true, `waitlist accepts "${phone}" (${r.status})`);
      leads.push([json(r)?.lead_id, json(r)?.is_repeat]);
    }
    same(JSON.stringify(leads), '[[1,false],[1,true],[1,true]]', 'each signup names its lead (the number\'s first signup) and whether it is a repeat');
    const trip = { type: 'round', from: 'Sector 17', to: 'Shimla', date: '2026-10-12', ret: '2026-10-14', time: '09:00', fare: 5492 };
    const oneWay = { type: 'one', from: 'Sector 17', to: 'Shimla', date: '2026-10-12', time: '20:30', fare: 1860 };
    const foreign = await post(B, '/api/waitlist', { phone: '+44 7911 123456', source: 'contact', consent: true });
    check(foreign.status === 400 && json(foreign)?.errors?.phone === PHONE_ERROR, `a foreign number is refused: every form is +91 (${foreign.status})`);
    const unticked = await post(B, '/api/waitlist', { phone: '9811100000', source: 'home', consent: false });
    check(unticked.status === 400 && json(unticked)?.errors?.consent === CONSENT_ERROR, `the consent tick is required where the form has it (${unticked.status})`);
    for (const [phone, page] of [['9811100001', 'home'], ['9811100002', 'how'], ['9811100003', 'about']]) {
      // How It Works is gone: only a page cached from before it sends `how`, as the source.
      const body = page === 'how' ? { phone, source: page, consent: true } : { phone, source: 'hero', page, consent: true };
      same((await post(B, '/api/waitlist', body)).status, 200, `the Join the Waitlist pop-up saves from the ${page} page`);
    }
    const fromEstimate = await post(B, '/api/waitlist', { phone: '9811100004', source: 'estimate', consent: true, trip });
    check(fromEstimate.status === 200 && json(fromEstimate)?.lead_id === 7 && json(fromEstimate)?.is_repeat === false, `an estimate signup carries its trip and fare (lead ${json(fromEstimate)?.lead_id})`);
    const bad = await post(B, '/api/waitlist', { phone: '98708 7132', source: 'contact' });
    check(bad.status === 400 && json(bad)?.errors?.phone === PHONE_ERROR, `a number a digit short is refused with the field message (${bad.status})`);
    same((await post(B, '/api/waitlist', { phone: '9870871324', source: 'homepage' })).status, 400, 'an unknown source is refused');
    same((await post(B, '/api/waitlist', { phone: '9000000009', source: 'contact', website: 'http://spam.example' })).status, 200, 'a filled honeypot gets a quiet 200…');

    // 👍/👎 on fares: one row per fare, phone blank unless that visitor joins from it.
    const est1 = 'est_test000000000001', est2 = 'est_test000000000002', est3 = 'est_test000000000003';
    same((await post(B, '/api/feedback', { estimate_id: est1, vote: 'up', trip: oneWay })).status, 200, 'a 👍 is saved, without a phone');
    const linkOnly = await post(B, '/api/feedback', { estimate_id: est1, vote: 'down', comment: 'https://cheaper.example/x' });
    check(linkOnly.status === 400 && json(linkOnly)?.errors?.comment === LINK_ONLY_ERROR, `a comment that is only a link is refused (${linkOnly.status})`);
    same((await post(B, '/api/feedback', { estimate_id: est1, vote: 'down', comment: 'Too high for a one-way trip', trip: oneWay })).status, 200, 'the vote changes to 👎, with a comment');
    same((await post(B, '/api/feedback', { estimate_id: est1, vote: 'up', trip: oneWay })).status, 200, '…and back to 👍; the comment stays');
    same((await post(B, '/api/waitlist', { phone: '9811100005', source: 'estimate', consent: true, estimate_id: est1, trip: oneWay })).status, 200, 'the voter joins from the same fare: their row gets the number');
    same((await post(B, '/api/waitlist', { phone: '9811100006', source: 'estimate', consent: true, estimate_id: est2, trip })).status, 200, 'another joins first…');
    same((await post(B, '/api/feedback', { estimate_id: est2, vote: 'down', comment: 'Expected under 5,000', trip })).status, 200, '…then votes 👎 with a comment on the same fare');
    same((await post(B, '/api/feedback', { estimate_id: est3, vote: 'down', trip })).status, 200, 'a 👎 from someone who never joins');
    same((await post(B, '/api/feedback', { estimate_id: 'est_x', vote: 'up' })).status, 400, 'a malformed estimate id is refused');
    same((await post(B, '/api/feedback', { estimate_id: est3, vote: 'meh' })).status, 400, 'a vote other than up or down is refused');

    // Requests a browser on our own pages would never send.
    same((await post(B, '/api/waitlist', { phone: '9870871324', source: 'contact' }, { Origin: 'https://evil.example' })).status, 403, 'another site\'s page is refused');
    same((await raw(B, { method: 'POST', path: '/api/waitlist', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 403, 'no Origin is refused');
    same((await post(B, '/api/waitlist', 'phone=9870871324', { 'Content-Type': 'application/x-www-form-urlencoded' })).status, 415, 'a non-JSON body is refused');
    same((await post(B, '/api/waitlist', '{"phone":')).status, 400, 'broken JSON is refused');
    same((await post(B, '/api/waitlist', '[]')).status, 400, 'a JSON array is refused');
    same((await post(B, '/api/waitlist', { phone: '9870871324', source: 'contact', pad: 'x'.repeat(5000) })).status, 413, 'an oversized body is refused');
    same((await raw(B, { path: '/api/waitlist' })).status, 405, 'GET is not allowed');
    same((await post(B, '/api/nothing', {})).status, 404, 'unknown API paths are 404');

    // Partner applications: individual drivers and driver agencies, from a network of
    // their own so the waitlist posts above don't use up its hourly allowance.
    const apply = (body) => post(B, '/api/buddy', body, { 'CF-Connecting-IP': '198.51.100.20' });
    const empty = await apply({ type: 'individual', name: ' ', phone: '', licence: '', city: '' });
    check(empty.status === 400 && Object.keys(json(empty)?.errors || {}).join() === 'name,phone,licence,city', `an empty application reports all four fields (${empty.status})`);
    const first = await apply({ type: 'individual', name: 'Voiku Zavadschi', phone: '+919870871324', licence: 'VNS8893', city: 'Mohali' });
    check(first.status === 200 && json(first)?.buddy_interest_id === 'buddy_1', `an application is saved, with the city, and named (${json(first)?.buddy_interest_id})`);
    same((await apply({ name: '=HYPERLINK("http://x","click")', phone: '98708 71324', licence: 'PB01 2011, 0012345' })).status, 200, 'an application from a page cached before the city field is still saved');
    const agencyEmpty = await apply({ type: 'agency', agency: '', contact: '', phone: '', city: '' });
    check(agencyEmpty.status === 400 && Object.keys(json(agencyEmpty)?.errors || {}).join() === 'agency,contact,phone,city', `an empty agency application reports its four fields (${agencyEmpty.status})`);
    const agencyBad = await apply({ type: 'agency', agency: 'Tricity Drivers', contact: 'Gurpreet Kaur', phone: '9811122233', city: 'Panchkula', email: 'ops@', gstin: '03ABCDE1234F1Z' });
    check(agencyBad.status === 400 && json(agencyBad)?.errors?.email === EMAIL_ERROR && json(agencyBad)?.errors?.gstin === GSTIN_ERROR, `a mistyped email or GSTIN is refused, optional as they are (${agencyBad.status})`);
    const agencySaved = await apply({ type: 'agency', agency: 'Tricity Drivers', contact: 'Gurpreet Kaur', phone: '9811122233', city: 'Panchkula', drivers: '6–20', email: 'Ops@TricityDrivers.in', gstin: '03abcde1234f1z5' });
    check(agencySaved.status === 200 && json(agencySaved)?.buddy_interest_id === 'agency_1', `an agency application is saved, and named (${json(agencySaved)?.buddy_interest_id})`);
    same((await apply({ type: 'agency', agency: 'Solo Cabs', contact: 'Aman', phone: '9811122233', city: 'Zirakpur', drivers: 'lots' })).status, 200, 'an agency with no optional fields (an unknown driver count is left out)');

    // The downloads.
    const clients = await admin(B, '/admin/clients.csv');
    same(clients.status, 200, 'clients.csv downloads with the password');
    check(/attachment; filename="justdrivers-clients-\d{4}-\d{2}-\d{2}\.csv"/.test(clients.headers['content-disposition'] || ''), 'as a dated attachment, named for JustDrivers');
    check(clients.text.startsWith('\uFEFF'), 'with a byte-order mark for Excel');
    const c = listRows(clients.text);
    const after = (row) => row.replace(/^\d+,\d{4}-\d{2}-\d{2} \d{2}:\d{2},/, '');
    same(c[0], `ID,Submitted (IST),Phone,Source,Page,Trip,Fare (₹),👍/👎,Comment,Consent,Phone verified,Repeat${ATTR_HEAD}`, 'clients header');
    same(c.length, 11, 'nine signups and one vote from someone who never joined; the honeypot ones are not listed');
    check(/^1,\d{4}-\d{2}-\d{2} \d{2}:\d{2},\+919870871324,hero,Contact page,,,,,,,$/.test(c[1]), `first signup, normalised and timestamped in IST; a page sent as the source is a hero signup from that page (${c[1]})`);
    check(c[2].endsWith(',+919870871324,hero,Contact page,,,,,,,(repeat)') && c[3].endsWith('(repeat)'), 'the same number in other formats is marked (repeat)');
    same([c[4], c[5], c[6]].map(after).join(' | '), '+919811100001,hero,Home page,,,,,Yes,, | +919811100002,hero,How It Works page,,,,,Yes,, | +919811100003,hero,About page,,,,,Yes,,',
      'pop-up signups: source hero, the page they joined from, and the consent (a page cached with How It Works still saves)');
    same(after(c[7]), '+919811100004,estimate,Estimate page,"Round trip · Sector 17 → Shimla · 12–14 Oct, 09:00",5492,,,Yes,,', 'the estimate signup: trip and fare in their own columns');
    same(after(c[8]), '+919811100005,estimate,Estimate page,"One way · Sector 17 → Shimla · 12 Oct, 20:30",1860,👍,Too high for a one-way trip,Yes,,', 'vote first, then joined: one row, latest vote, the comment kept');
    same(after(c[9]), '+919811100006,estimate,Estimate page,"Round trip · Sector 17 → Shimla · 12–14 Oct, 09:00",5492,👎,"Expected under 5,000",Yes,,', 'joined first, then voted: the same row');
    same(after(c[10]), ',estimate,Estimate page,"Round trip · Sector 17 → Shimla · 12–14 Oct, 09:00",5492,👎,,,,', 'a vote from someone who never joined: no phone, never a repeat');

    const buddies = await admin(B, '/admin/buddies.csv', { user: 'Admin' });
    same(buddies.status, 200, 'buddies.csv downloads (username in any case)');
    check(/attachment; filename="justdrivers-drivers-\d{4}-\d{2}-\d{2}\.csv"/.test(buddies.headers['content-disposition'] || ''), `…as justdrivers-drivers-<date>.csv (${buddies.headers['content-disposition'] || ''})`);
    const b = listRows(buddies.text);
    same(b[0], `ID,Submitted (IST),Name,Phone,Licence,City or base,Phone verified,Consent,Consent version,Language,Repeat${ATTR_HEAD}`, 'buddies header');
    check(b[1].endsWith(',Voiku Zavadschi,+919870871324,VNS8893,Mohali,,,,,'), `an application row (${b[1]})`);
    check(b[2].endsWith(`,"'=HYPERLINK(""http://x"",""click"")",+919870871324,"PB01 2011, 0012345",,,,,,(repeat)`), 'a formula-like name opens as text; a licence with a comma stays one cell; same phone is a repeat');

    const agencies = await admin(B, '/admin/agencies.csv');
    same(agencies.status, 200, 'agencies.csv downloads');
    const a = listRows(agencies.text);
    same(a[0], `ID,Submitted (IST),Agency name,Contact person,Phone,City or base,Drivers,Work email,GSTIN,Phone verified,Consent,Consent version,Language,Repeat${ATTR_HEAD}`, 'agencies header');
    same(a.slice(1).map(after).join(' | '), 'Tricity Drivers,Gurpreet Kaur,+919811122233,Panchkula,6–20,ops@tricitydrivers.in,03ABCDE1234F1Z5,,,,, | Solo Cabs,Aman,+919811122233,Zirakpur,,,,,,,,(repeat)',
      'agency rows: email lower-cased, GSTIN upper-cased, optional fields blank, a repeat number marked');

    const dash = await admin(B, '/admin');
    const dv = visible(dash.text);
    check(dash.status === 200 && /Client waitlist 9 entries · 7 different numbers/.test(dv) && /Driver applications 2 entries · 1 number\b/.test(dv)
      && /Driver agencies 2 entries · 1 number\b/.test(dv), `the admin page counts entries and numbers; votes without a phone are not signups (${dv.match(/Client waitlist[^.]*?numbers?/)?.[0]})`);
    check(/👍 The fare works 1 👎 It doesn’t 2/.test(dv), 'the dashboard counts the latest vote on each fare');
    check(/One-time codes: no 2Factor key ?, so no phone form can save\. Add TWOFACTOR_API_KEY as a Secret/.test(dv), 'the admin page says when the 2Factor key is missing');
    check(dash.headers['cache-control'] === 'no-store' && /noindex/.test(dash.headers['x-robots-tag'] || ''), 'admin responses are never cached or indexed');

    // A Join the Waitlist signup from a city page keeps the page it was made on.
    same((await post(B, '/api/waitlist', { phone: '9811100055', source: 'hero', page: 'new-chandigarh', consent: true }, { 'CF-Connecting-IP': '198.51.100.21' })).status, 200,
      'a signup from a city page is saved');
    check(listRows((await admin(B, '/admin/clients.csv')).text).at(-1).endsWith(',+919811100055,hero,New Chandigarh page,,,,,Yes,,'), '…named after its page in the list');

    // W08/B01: the consent box, the version of its wording and the language it was read in, kept with the application.
    const VERSION = 'draft-2026-12-03 (pending CL-03)';
    const consentApp = { type: 'individual', name: 'Consent Test', phone: '9811100050', licence: 'PB01 20110012345', city: 'Mohali', consent_version: VERSION, language: 'hi' };
    same(json(await apply({ ...consentApp, consent: false }))?.errors?.consent, BUDDY_CONSENT_ERROR, 'an application without the consent tick is refused');
    same((await apply({ ...consentApp, consent: true })).status, 200, '…and saved with it');
    same((await apply({ type: 'agency', agency: 'Consent Cabs', contact: 'Simran Kaur', phone: '9811100051', city: 'Kharar', consent: true, consent_version: VERSION, language: 'en' })).status, 200, 'an agency too');
    same(listRows((await admin(B, '/admin/buddies.csv')).text).at(-1).replace(/^\d+,[^,]+,/, ''), `Consent Test,+919811100050,PB01 20110012345,Mohali,,Yes,${VERSION},Hindi,`,
      'buddies.csv: Consent, its version and the language (Hindi)');
    same(listRows((await admin(B, '/admin/agencies.csv')).text).at(-1).replace(/^\d+,[^,]+,/, ''), `Consent Cabs,Simran Kaur,+919811100051,Kharar,,,,,Yes,${VERSION},English,`,
      'agencies.csv: the same (English)');
    same((await apply({ ...consentApp, phone: '9811100054', consent: true, language: 'fr', consent_version: 'x'.repeat(200) })).status, 200, 'an unknown language is left blank, an overlong version cut');
    same(listRows((await admin(B, '/admin/buddies.csv')).text).at(-1).split(',').slice(-3).join(), `${'x'.repeat(60)},,`, '…as the list shows');
    const short = await apply({ type: 'individual', name: 'Al', phone: '9811100052', licence: 'PB01', city: 'M', consent: true });
    same(Object.keys(json(short)?.errors || {}).join(), 'name,licence,city', 'a name under 3 characters, a licence under 6 and a city under 2 are refused, as the form refuses them');
    const shortAgency = await apply({ type: 'agency', agency: 'A', contact: 'Al', phone: '9811100053', city: 'Kharar', consent: true });
    same(Object.keys(json(shortAgency)?.errors || {}).join(), 'agency,contact', '…and an agency\'s one-letter name and two-letter contact');

    // Attribution (W10): the cookies src/site.js sets ride on every form; each list row keeps them.
    const touch = encodeURIComponent(JSON.stringify({ utm_source: 'whatsapp', utm_medium: 'group', utm_campaign: 'launch', utm_term: 'driver', utm_content: 'v2', referrer: 'l.instagram.com', landing_page: '/about/' }));
    const cookies = { 'CF-Connecting-IP': '198.51.100.40', Cookie: `visitor_id=k3v9x0q2m8w4r7t1z5y6; rb_ft=${touch}; rb_internal=1` };
    same((await post(B, '/api/waitlist', { phone: '9811100040', source: 'about', consent: true }, cookies)).status, 200, 'a signup with the attribution cookies is saved');
    same((await post(B, '/api/buddy', { type: 'individual', name: 'Attr Test', phone: '9811100041', licence: 'PB01 4', city: 'Mohali' }, cookies)).status, 200, '…and an application');
    const ATTR_CELLS = 'k3v9x0q2m8w4r7t1z5y6,whatsapp,group,launch,driver,v2,l.instagram.com,/about/,Yes';
    check(csvRows((await admin(B, '/admin/clients.csv')).text).at(-1).endsWith(`,+919811100040,hero,About page,,,,,Yes,,,${ATTR_CELLS}`), 'clients.csv: the visitor_id, all five utm values, the referrer, the landing page and Internal');
    check(csvRows((await admin(B, '/admin/buddies.csv')).text).at(-1).endsWith(`,Attr Test,+919811100041,PB01 4,Mohali,,,,,,${ATTR_CELLS}`), 'buddies.csv: the same');
    same((await post(B, '/api/waitlist', { phone: '9811100042', source: 'contact', consent: true }, { 'CF-Connecting-IP': '198.51.100.41', Cookie: 'visitor_id=<x>; rb_ft=%7Bnot-json' })).status, 200, 'malformed cookies don\'t stop a signup');
    check(csvRows((await admin(B, '/admin/clients.csv')).text).at(-1).endsWith(',+919811100042,hero,Contact page,,,,,Yes,,,,,,,,,,,'), '…and are left blank');

    // Getting in.
    const none = await raw(B, { path: '/admin' });
    check(none.status === 401 && /^Basic realm="JustDrivers admin"/.test(none.headers['www-authenticate'] || ''), `no credentials: asked for them, for "JustDrivers admin" (${none.status} ${none.headers['www-authenticate'] || ''})`);
    same((await admin(B, '/admin', { pass: 'wrong' })).status, 401, 'a wrong password is refused');
    same((await admin(B, '/admin', { user: 'root' })).status, 401, 'a wrong username is refused');
    const tries = [];
    for (let i = 0; i < 10; i += 1) tries.push((await admin(B, '/admin', { pass: 'guess', ip: '203.0.113.9' })).status);
    same(tries.join(' '), Array(10).fill(401).join(' '), 'ten wrong passwords from one network…');
    same((await admin(B, '/admin', { ip: '203.0.113.9' })).status, 429, '…lock that network out for an hour, right password or not');
    same((await admin(B, '/admin', { ip: '203.0.113.10' })).status, 200, 'other networks are unaffected');
    const insecure = await raw(B, { path: '/admin', headers: { Host: 'www.justdrivers.in' } });
    // wrangler dev rewrites the Location host back to its own http origin; on Cloudflare it is https://www.justdrivers.in/admin.
    check(insecure.status === 301 && /\/admin$/.test(insecure.headers.location || ''), `plain-HTTP admin redirects to HTTPS (${insecure.status})`);

    // The flood cap: 20 per network per hour, both forms together.
    const flood = [];
    for (let i = 0; i < 21; i += 1) flood.push((await post(B, '/api/waitlist', { phone: '9000000001', source: 'contact' }, { 'CF-Connecting-IP': '198.51.100.7' })).status);
    same(flood.slice(0, 20).every((s) => s === 200) && flood[20], 429, 'the 21st submission in an hour from one network is refused');
    same((await post(B, '/api/buddy', { name: 'A B', phone: '9000000002', licence: 'X1' }, { 'CF-Connecting-IP': '198.51.100.7' })).status, 429, 'the cap covers both forms');
    same((await post(B, '/api/waitlist', { phone: '9000000003', source: 'contact' }, { 'CF-Connecting-IP': '198.51.100.8' })).status, 200, 'another network can still sign up');
    // Code checks (Verify) have their own allowance, 60 an hour: pressing Verify never uses up the 20 (N7).
    const checks = [];
    for (let i = 0; i < 21; i += 1) checks.push((await post(B, '/api/waitlist', { phone: '9000000004', source: 'contact', code: '123456', website: 'x' }, { 'CF-Connecting-IP': '198.51.100.9' })).status);
    same(checks.every((s) => s === 200) && (await post(B, '/api/waitlist', { phone: '9000000005', source: 'contact', website: 'x' }, { 'CF-Connecting-IP': '198.51.100.9' })).status, 200,
      'twenty-one code checks from one network are not refused, and leave its 20 form posts untouched');
    same((await post(B, '/api/waitlist', { phone: '9811100099', source: 'hero', page: 'nowhere', consent: true }, { 'CF-Connecting-IP': '198.51.100.10' })).status, 200, 'a hero signup with an unknown page is still saved');
    check(csvRows((await admin(B, '/admin/clients.csv')).text).at(-1).includes(',+919811100099,hero,,'), '…as hero, with no page');
  } finally {
    await dev.stop();
  }
}

async function analytics() {
  console.log('\nanalytics (test clock)');
  const dev = await startDev({ port: 8789, password: PASSWORD, vars: { RB_TEST: '1' } });
  const B = dev.base;
  const UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Mobile Safari/537.36';
  const YESTERDAY = '2026-09-25T10:00:00+05:30';
  const TODAY = '2026-09-26T11:00:00+05:30';
  const beacon = (events, { ip = '49.36.9.9', now = TODAY, ua = UA, headers = {} } = {}) => raw(B, {
    method: 'POST', path: '/api/e', body: typeof events === 'string' ? events : JSON.stringify({ e: events }),
    headers: { 'Content-Type': 'text/plain;charset=UTF-8', Origin: B, 'User-Agent': ua, 'CF-Connecting-IP': ip, 'X-RB-Now': now, ...headers },
  });
  // Every request here carries the test clock. One on the real clock would sum
  // TODAY as a finished day once the real date has moved past it.
  const at = (now) => ({ headers: { 'X-RB-Now': now } });
  try {
    // Yesterday: A lands from Google and joins the waitlist under a fare.
    same((await beacon([
      { n: 'pageview', p: '/estimate/', f: 1, r: 'www.google.co.in' }, { n: 'estimate_started', p: '/estimate/' },
      { n: 'estimate_completed', p: '/estimate/', d: { trip: 'one', pickup_area: 'Sector 17', pickup_city: 'Chandigarh', dest_city: 'Shimla', km: 114, fare: 1611, ahead: 1, weekday: 6, hour: 9 } },
      { n: 'waitlist_joined', p: '/estimate/', d: { source: 'estimate' } },
    ], { ip: '49.36.1.1', now: YESTERDAY })).status, 204, 'a beacon is taken, answered with 204');
    // Today: B by a tagged WhatsApp link, mistypes a number on Contact, then joins.
    await beacon([
      { n: 'pageview', p: '/beta/', f: 1, u: { source: 'whatsapp', medium: 'group', campaign: 'launch' } }, { n: 'pageview', p: '/contact/' },
      { n: 'phone_invalid', p: '/contact/', d: { form: 'contact' } }, { n: 'waitlist_joined', p: '/contact/', d: { source: 'contact' } },
      { n: 'click', p: '/contact/', w: 'header', l: '<script>alert(1)</script>' }, { n: 'perf', p: '/beta/', d: { lcp: 1800, net: '4g' } },
    ], { ip: '49.36.2.2' });
    // The team's own browser, marked by ?internal=1 (src/site.js): answered, never counted (Visitors stays 3 below).
    same((await beacon([{ n: 'pageview', p: '/about/', f: 1 }], { ip: '49.36.4.4', headers: { Cookie: 'visitor_id=internal00000000001; rb_internal=1' } })).status, 204, 'a browser marked ?internal=1 is answered, not counted');
    // C: a browser that sends neither Origin nor Sec-Fetch-Site is still taken.
    same((await raw(B, { method: 'POST', path: '/api/e', body: JSON.stringify({ e: [{ n: 'pageview', p: '/', f: 1 }] }), headers: { 'User-Agent': UA, 'CF-Connecting-IP': '49.36.3.3', 'X-RB-Now': TODAY } })).status, 204, 'a beacon without Origin is taken');
    // Not visitors, or not ours.
    await beacon([{ n: 'pageview', p: '/', f: 1 }], { ip: '49.36.4.4', ua: 'Mozilla/5.0 (compatible; Googlebot/2.1)' });
    await beacon([{ n: 'pageview', p: '/', f: 1 }], { ip: '49.36.5.5', headers: { Cookie: 'theme=x; rb_exclude=1' } });
    same((await beacon([{ n: 'pageview', p: '/', f: 1 }], { ip: '49.36.6.6', headers: { Origin: 'https://evil.example' } })).status, 403, 'another site\'s page cannot post');
    same((await raw(B, { method: 'POST', path: '/api/e', body: '{"e":[]}', headers: { 'Sec-Fetch-Site': 'cross-site', 'User-Agent': UA } })).status, 403, 'a cross-site beacon without Origin is refused');
    same((await beacon('{"e":[')).status, 400, 'broken JSON is refused');
    same((await beacon(JSON.stringify({ e: [{ n: 'click', p: '/', l: 'x'.repeat(20000) }] }))).status, 413, 'an oversized beacon is refused');
    same((await raw(B, { path: '/api/e' })).status, 405, 'GET is not allowed');

    // The session (src/site.js rb_sid, 30 minutes idle) is kept with each beacon.
    await beacon([{ n: 'page_view', p: '/about/', f: 1 }], { ip: '49.36.2.2', headers: { Cookie: 'visitor_id=sess0000000000000001; rb_sid=s1x2y3z4a5b6c7d8' } });
    same(beaconColumn(dev.dir, 'session_id'), 's1x2y3z4a5b6c7d8', 'a beacon keeps the session it was sent in');

    const week = await admin(B, '/admin?days=7', at(TODAY));
    same(week.status, 200, 'the dashboard opens');
    const w = visible(week.text);
    check(/Visitors 3 ▲ new/.test(w) && /Page views 5 /.test(w) && /Fares shown 1 /.test(w),
      `7 days: yesterday (summed) and today (live) together; crawler, excluded browser and others' pages not counted (${w.match(/Visitors [^A-Z]*/)?.[0]})`);
    check(/Opened the estimate page 1 Started filling it in 100% of the step before 1 Saw a fare 100% of the step before 1 Joined the waitlist there 100% of the step before 1 /.test(w), 'the estimator funnel');
    check(/Google 1/.test(w) && /WhatsApp 1/.test(w) && /Direct or an app 1/.test(w) && /whatsapp \/ group \/ launch 1/.test(w), 'sources and the campaign');
    check(/Shimla 1/.test(w) && /Sector 17, Chandigarh 1/.test(w) && /Average fare shown: ₹1,611/.test(w), 'what was priced');
    check(/Mistyped phone number \(Contact page\) 1/.test(w) && / Home 1 /.test(w) && /Home \(at \/beta\/, before it moved\) 1/.test(w) && /Contact 1/.test(w), 'problems and pages, Home under its address now and the one before');
    check(w.includes('Before Home moved to /, that address was the “Coming soon” page'), '…with a note while the days shown include /beta/');
    const linkPages = [...week.text.matchAll(/<option value="(\/[^"]*)"[^>]*>([^<]+)</g)].map((m) => `${m[1]} ${m[2]}`);
    check(linkPages[0] === '/ Home' && !linkPages.some((p) => /beta|Holding/.test(p)), `the campaign link maker offers Home at the root, and no page that is gone (${linkPages.slice(0, 3).join(', ')} …)`);
    check(!week.text.includes('<script>alert') && week.text.includes('&#60;script&#62;alert(1)&#60;/script&#62;'), 'a label sent in a beacon is shown escaped, never run');
    check(/script-src 'nonce-[0-9a-f]{32}'/.test(week.headers['content-security-policy'] || '') && week.text.includes(`<script nonce="${(week.headers['content-security-policy'].match(/nonce-([0-9a-f]{32})/) || [])[1]}">`),
      'the page runs only its own script (CSP nonce)');

    const today = visible((await admin(B, '/admin?days=1', at(TODAY))).text);
    check(/Visitors 2 ▲ 100% vs yesterday/.test(today) && /Pick 7 days or more/.test(today), `Today: two visitors, compared with yesterday (${today.match(/Visitors [^A-Z]*/)?.[0]})`);

    const daily = await admin(B, '/admin/daily.csv', at(TODAY));
    same(csvRows(daily.text).join(' | '), 'Date,Visitors,Page views,Fares shown,Waitlist signups,Driver applications,Agency applications | 2026-09-25,1,1,1,0,0,0 | 2026-09-26,2,4,0,0,0,0', 'the daily CSV: one row a day');

    const off = await admin(B, '/admin/exclude?on=1&days=7', at(TODAY));
    check(off.status === 303 && off.headers.location === '/admin?days=7#counting'
      && /^rb_exclude=1; Path=\/; Max-Age=157680000; HttpOnly; SameSite=Lax$/.test(off.headers['set-cookie']?.[0] || ''),
      `"Don't count this browser" sets a long-lived cookie (${off.headers['set-cookie']?.[0]})`);
    check(visible((await admin(B, '/admin', { headers: { Cookie: 'rb_exclude=1', 'X-RB-Now': TODAY } })).text).includes('This browser is not counted'), '…and the dashboard says so');
    check(/Max-Age=0/.test((await admin(B, '/admin/exclude?on=0', at(TODAY))).headers['set-cookie']?.[0] || ''), '"Count it again" clears it');

    const made = await admin(B, `/admin?days=7&lm_page=${encodeURIComponent('/contact/#apply')}&lm_source=WhatsApp+Group&lm_medium=status&lm_campaign=Drivers+Oct!`, at(TODAY));
    const want = `${B}/contact/?utm_source=whatsapp-group&utm_medium=status&utm_campaign=drivers-oct#apply`;
    check(made.text.includes(`value="${want.replaceAll('&', '&#38;')}"`), `the campaign link maker: ${want}`);

    // Totals outlive the detail: a day from 400 days ago is summed, then its beacons go.
    await beacon([{ n: 'pageview', p: '/', f: 1 }], { ip: '49.36.7.7', now: '2025-08-22T10:00:00+05:30' });
    await admin(B, '/admin?days=7', at(TODAY));
    check(csvRows((await admin(B, '/admin/daily.csv', at(TODAY))).text).includes('2025-08-22,1,1,0,0,0,0'), 'a day past 13 months keeps its daily totals');

    // A backlog of twelve unsummed days: summed newest first, eight per request,
    // with a notice until they're all in.
    for (let i = 3; i <= 14; i += 1) {
      await beacon([{ n: 'pageview', p: '/', f: 1 }], { ip: `49.36.8.${i}`, now: new Date(Date.parse(TODAY) - i * 86400000).toISOString() });
    }
    const first = visible((await admin(B, '/admin?days=30', at(TODAY))).text);
    check(/Still adding up 4 earlier days in this period/.test(first), `a backlog is summed in steps, and says so (${first.match(/Still adding up[^.]*/)?.[0] || 'no notice'})`);
    const second = visible((await admin(B, '/admin?days=30', at(TODAY))).text);
    check(!/Still adding up/.test(second) && /Visitors 15 /.test(second), `…and the next load completes it (${second.match(/Visitors [^A-Z]*/)?.[0]})`);

    // W10: every stored event, as a download — on a day of its own, past the others, so their totals stay as they are.
    const LATER = '2026-12-20T10:00:00+05:30';
    const ft = encodeURIComponent(JSON.stringify({ utm_source: 'whatsapp', utm_medium: 'group', utm_campaign: 'drivers', referrer: 'l.instagram.com', landing_page: '/kharar/' }));
    same((await beacon([
      { n: 'page_view', p: '/kharar/', f: 1, r: 'l.instagram.com', u: { source: 'whatsapp', medium: 'group', campaign: 'drivers' } },
      { n: 'click', p: '/kharar/', w: 'Kharar — Routes', l: 'Get Estimate: Manali', h: '/estimate/' },
      { n: 'city_switched', p: '/kharar/', d: { from: 'kharar', to: 'mohali' } },
    ], { ip: '49.36.10.10', now: LATER, headers: { Cookie: `visitor_id=evts000000000000001; rb_sid=evsess00000001; rb_ft=${ft}` } })).status, 204, 'events of a later day are stored');
    const events = await admin(B, '/admin/events.csv?days=1', at(LATER));
    check(events.status === 200 && /attachment; filename="justdrivers-events-\d{4}-\d{2}-\d{2}\.csv"/.test(events.headers['content-disposition'] || ''), 'events.csv downloads, as a dated attachment');
    const ev = csvRows(events.text);
    same(ev[0], 'Time (IST),Event,Page,Label,Where,Link,Details,Session ID,Visitor ID,Device,City,Country,UTM source,UTM medium,UTM campaign,UTM term,UTM content,Referrer,Landing page',
      'events.csv: its columns');
    const WHO = 'evsess00000001,evts000000000000001,Phone,,,whatsapp,group,drivers,,,l.instagram.com,/kharar/';
    // City and country come from Cloudflare's request.cf, whatever the local runtime makes up for them.
    same(ev.slice(1).map((r) => r.replace(/(evts000000000000001,Phone),[^,]*,[^,]*,/, '$1,,,')).join(' | '), [
      `2026-12-20 10:00,page_view,/kharar/,,,,"{""landing"":1,""from"":""l.instagram.com"",""campaign"":{""source"":""whatsapp"",""medium"":""group"",""campaign"":""drivers""}}",${WHO}`,
      `2026-12-20 10:00,click,/kharar/,Get Estimate: Manali,Kharar — Routes,/estimate/,,${WHO}`,
      `2026-12-20 10:00,city_switched,/kharar/,,,,"{""from"":""kharar"",""to"":""mohali""}",${WHO}`,
    ].join(' | '), 'events.csv: one row per event, its details, the session and visitor IDs, and the visitor\'s first touch');
    same(csvRows((await admin(B, '/admin/events.csv?days=1', at('2026-12-25T10:00:00+05:30'))).text).length, 1, 'a day with nothing stored: the columns alone');
    const wide = csvRows((await admin(B, '/admin/events.csv?days=999', at(LATER))).text);
    check(wide.length === 4 && csvRows((await admin(B, '/admin/events.csv?days=x', at(LATER))).text).length === 4,
      'any number of days is held to 31, and anything else means 7');
    check(visible((await admin(B, '/admin?days=7', at(LATER))).text).includes('Every event, last 7 days (CSV)'), 'the dashboard links the download');
  } finally {
    await dev.stop();
  }
}

/** A database created before the vote, consent, city and agency columns: brought up to date in place. */
async function migration() {
  console.log('\nan older database');
  const seed = [
    'CREATE TABLE waitlist (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL, phone TEXT NOT NULL, source TEXT NOT NULL, trip TEXT)',
    'CREATE TABLE buddies (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL, name TEXT NOT NULL, phone TEXT NOT NULL, licence TEXT NOT NULL)',
    "INSERT INTO waitlist (created_at, phone, source, trip) VALUES ('2026-10-01T05:00:00.000Z', '+919870871324', 'estimate', 'Round trip · Sector 17 → Shimla · 12–14 Oct, 09:00 · ₹5,492')",
    "INSERT INTO waitlist (created_at, phone, source, trip) VALUES ('2026-10-01T06:00:00.000Z', '+447911123456', 'contact', NULL)",
    "INSERT INTO buddies (created_at, name, phone, licence) VALUES ('2026-10-01T07:00:00.000Z', 'Old Applicant', '+919000000001', 'PB01 1')",
  ].join('; ');
  const dev = await startDev({ port: 8786, password: PASSWORD, seed, vars: { RB_TEST: '1', OTP_OFF: '1' } });
  const B = dev.base;
  try {
    same((await post(B, '/api/feedback', { estimate_id: 'est_migration00000001', vote: 'down', comment: 'Fine otherwise', trip: { type: 'one', from: 'Mohali', to: 'Kasauli', date: '2026-10-20', time: '08:00', fare: 1650 } })).status, 200, 'a vote is saved into the older waitlist table');
    same((await post(B, '/api/buddy', { type: 'individual', name: 'New Applicant', phone: '9000000002', licence: 'PB01 2', city: 'Kharar' })).status, 200, 'an application with a city, into the older buddies table');
    same((await post(B, '/api/buddy', { type: 'agency', agency: 'Hill Drivers', contact: 'Ravi', phone: '9000000003', city: 'Mohali' })).status, 200, 'and an agency, into a table that did not exist');
    const c = listRows((await admin(B, '/admin/clients.csv')).text).map((r) => r.replace(/^(\d+),[^,]+,/, '$1,'));
    same(c.slice(1).join(' | '), '1,+919870871324,estimate,Estimate page,"Round trip · Sector 17 → Shimla · 12–14 Oct, 09:00",5492,,,,, | 2,+447911123456,hero,Contact page,,,,,,, | 3,,estimate,Estimate page,"One way · Mohali → Kasauli · 20 Oct, 08:00",1650,👎,Fine otherwise,,,',
      'old rows keep their data (a page saved as the source becomes a hero signup from it), the old fare is split into its column, new rows have every column');
    const b = listRows((await admin(B, '/admin/buddies.csv')).text).map((r) => r.replace(/^(\d+),[^,]+,/, '$1,'));
    same(b.slice(1).join(' | '), '1,Old Applicant,+919000000001,PB01 1,,,,,, | 2,New Applicant,+919000000002,PB01 2,Kharar,,,,,', 'the buddies table gains the city, phone-verified and consent columns');
    same(csvRows((await admin(B, '/admin/agencies.csv')).text).length, 2, 'the agencies list exists and has the new application');
  } finally {
    await dev.stop();
  }
}

/** One-time codes on (otp.js), 2Factor played by test/twofactor-stub.mjs: nothing saves without the code sent to the number. */
async function otp() {
  console.log('\none-time codes');
  const stub = await startTwoFactorStub(8784);
  const dev = await startDev({
    port: 8785, password: PASSWORD,
    vars: { RB_TEST: '1', TWOFACTOR_API_KEY: 'test-key-0001', TWOFACTOR_TEMPLATE: 'JustDrivers OTP', TWOFACTOR_API_BASE: stub.url, OTP_DAILY_CAP: '30' },
  });
  const B = dev.base;
  const ip = (n) => ({ 'CF-Connecting-IP': `198.51.100.${n}` });
  const later = (sec, n) => ({ ...ip(n), 'X-RB-Now': new Date(Date.now() + sec * 1000).toISOString() });
  try {
    const join = { phone: '98111 00101', source: 'home', consent: true };
    const first = await post(B, '/api/waitlist', join, ip(1));
    same(first.status, 202, 'a signup first gets a code');
    same(JSON.stringify(['otp', 'sentTo', 'resendIn', 'expiresIn'].map((k) => json(first)?.[k])), '["sent","+91 XXXXX XX101",30,300]', '…and is told where it went, masked');
    const sms = stub.messages.at(-1);
    same(JSON.stringify([sms.method, sms.key, sms.phone, sms.template]), JSON.stringify(['GET', 'test-key-0001', '9811100101', 'JustDrivers OTP']),
      'the code goes to 2Factor with the API key, the 10-digit number and the named template');
    check(/^\d{6}$/.test(sms.code), `…and a 6-digit code made by the Worker (${sms.code})`);
    same(csvRows((await admin(B, '/admin/clients.csv')).text).length, 1, 'nothing is on the list before the code');
    check(/One-time codes: on ?\. Every phone form saves only after the code/.test(visible((await admin(B, '/admin')).text)), 'the admin page says the codes are on');

    const code = stub.codeFor('+919811100101');
    const wrong = code === '000000' ? '000001' : '000000';
    const w1 = await post(B, '/api/waitlist', { ...join, code: wrong }, ip(1));
    check(w1.status === 400 && json(w1)?.errors?.code === CODE_WRONG && json(w1)?.reason === 'wrong', `a wrong code is refused (${w1.status})`);
    await post(B, '/api/waitlist', { ...join, code: wrong }, ip(1));
    same(json(await post(B, '/api/waitlist', { ...join, code: wrong }, ip(1)))?.errors?.code, CODE_TOO_MANY, 'three wrong tries use the code up…');
    same(json(await post(B, '/api/waitlist', { ...join, code }, ip(1)))?.errors?.code, CODE_TOO_MANY, '…so even the right one no longer works');
    const soon = await post(B, '/api/waitlist', join, ip(1));
    check(soon.status === 429 && json(soon)?.reason === 'resend_wait' && /^Wait \d+ seconds, then ask for a new code\.$/.test(json(soon)?.error || ''),
      `a new code within 30 seconds is refused ("${json(soon)?.error}")`);
    same((await post(B, '/api/waitlist', join, later(31, 1))).status, 202, 'after 30 seconds, a new code');
    const code2 = stub.codeFor('+919811100101');
    same((await post(B, '/api/waitlist', { ...join, code: code2 }, later(40, 1))).status, 200, 'the right code saves the signup');
    same(json(await post(B, '/api/waitlist', { ...join, code: code2 }, later(45, 1)))?.errors?.code, CODE_EXPIRED, 'a code works once');

    const about = { phone: '9811100102', source: 'about', consent: true };
    await post(B, '/api/waitlist', about, ip(2));
    same(json(await post(B, '/api/waitlist', { ...about, code: stub.codeFor('+919811100102') }, later(301, 2)))?.errors?.code, CODE_EXPIRED, 'a code past 5 minutes has expired');

    const busy = { phone: '9811100103', source: 'home', consent: true };
    const sends = [];
    for (const sec of [0, 31, 62, 93]) sends.push(await post(B, '/api/waitlist', busy, later(sec, 3)));
    check(sends.slice(0, 3).every((r) => r.status === 202) && sends[3].status === 429 && json(sends[3])?.error === CODE_NUMBER_LIMIT,
      `three codes to a number an hour, then "${json(sends[3])?.error}"`);

    stub.failNext = 1;
    const refused = await post(B, '/api/waitlist', { phone: '9811100104', source: 'home', consent: true }, ip(4));
    check(refused.status === 502 && json(refused)?.error === CODE_SEND_FAILED && json(refused)?.reason === 'send_failed', `2Factor refusing the SMS (Status "Error", on HTTP 200) is reported (${refused.status})`);
    same((await post(B, '/api/waitlist', { phone: '9811100104', source: 'home', consent: true }, ip(4))).status, 202, '…and the visitor can ask again at once');

    const net = [];
    for (let i = 0; i < 11; i += 1) net.push(await post(B, '/api/waitlist', { phone: `98112002${String(i).padStart(2, '0')}`, source: 'home', consent: true }, ip(5)));
    check(net.slice(0, 10).every((r) => r.status === 202) && net[10].status === 429 && json(net[10])?.error === CODE_NETWORK_LIMIT,
      `ten codes from one network an hour, then "${json(net[10])?.error}"`);

    const quiet = stub.messages.length;
    same(json(await post(B, '/api/waitlist', { phone: '9811100106', source: 'home', consent: false }, ip(6)))?.errors?.consent, CONSENT_ERROR, 'a form that doesn\'t pass is refused before any code…');
    same((await post(B, '/api/waitlist', { phone: '9811100106', source: 'home', consent: true, website: 'http://spam.example' }, ip(6))).status, 200, '…and a filled honeypot gets its quiet 200…');
    same(stub.messages.length, quiet, '…neither sends an SMS');

    const individual = { type: 'individual', name: 'Harpreet Singh', phone: '9811100107', licence: 'PB01 20110012345', city: 'Mohali' };
    same((await post(B, '/api/buddy', individual, ip(7))).status, 202, 'a partner application gets a code…');
    same((await post(B, '/api/buddy', { ...individual, code: stub.codeFor('+919811100107') }, ip(7))).status, 200, '…and saves with it');
    const agency = { type: 'agency', agency: 'Hill Drivers', contact: 'Ravi', phone: '9811100108', city: 'Mohali' };
    same((await post(B, '/api/buddy', agency, ip(8))).status, 202, 'so does an agency application…');
    same((await post(B, '/api/buddy', { ...agency, code: stub.codeFor('+919811100108') }, ip(8))).status, 200, '…saved with its code');

    const trip = { type: 'one', from: 'Sector 17', to: 'Shimla', date: '2026-10-12', time: '09:00', fare: 1612 };
    same((await post(B, '/api/feedback', { estimate_id: 'est_otp0000000000001', vote: 'down', trip }, ip(9))).status, 200, 'a vote needs no code');
    const signup = { phone: '9811100109', source: 'estimate', consent: true, estimate_id: 'est_otp0000000000001', trip };
    same((await post(B, '/api/waitlist', signup, ip(9))).status, 202, 'joining under that fare gets a code…');
    same((await post(B, '/api/waitlist', { ...signup, code: stub.codeFor('+919811100109') }, ip(9))).status, 200, '…and lands on the vote\'s row');

    const after = (row) => row.replace(/^\d+,\d{4}-\d{2}-\d{2} \d{2}:\d{2},/, '');
    same(listRows((await admin(B, '/admin/clients.csv')).text).slice(1).map(after).join(' | '),
      '+919811100101,hero,Home page,,,,,Yes,Yes, | +919811100109,estimate,Estimate page,"One way · Sector 17 → Shimla · 12 Oct, 09:00",1612,👎,,Yes,Yes,',
      'the list: only numbers proven with a code, marked Phone verified');
    same(listRows((await admin(B, '/admin/buddies.csv')).text).slice(1).map(after).join(), 'Harpreet Singh,+919811100107,PB01 20110012345,Mohali,Yes,,,,', 'buddies.csv: Phone verified');
    same(listRows((await admin(B, '/admin/agencies.csv')).text).slice(1).map(after).join(), 'Hill Drivers,Ravi,+919811100108,Mohali,,,,Yes,,,,', 'agencies.csv: Phone verified');

    // The daily cap (OTP_DAILY_CAP, 30 here): past it, no more SMS today.
    let capped = null;
    for (let i = 0; i < 40 && !capped; i += 1) {
      const r = await post(B, '/api/waitlist', { phone: `98113003${String(i).padStart(2, '0')}`, source: 'home', consent: true }, ip(20 + i));
      if (r.status === 503) capped = r;
    }
    const delivered = stub.messages.filter((m) => m.delivered).length;
    check(!!capped && json(capped)?.reason === 'daily_cap' && json(capped)?.error === CODE_SEND_FAILED && delivered === 30,
      `the site-wide daily cap stops the SMS at 30 delivered; the one 2Factor refused doesn't count (${delivered} delivered)`);
  } finally {
    await dev.stop();
    await stub.close();
  }
}

async function main() {
  units();
  cityUnits();
  analyticsUnits();
  await locked();
  await endpoints();
  await migration();
  await otp();
  await analytics();
  console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
