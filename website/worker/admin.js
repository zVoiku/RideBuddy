/**
 * /admin: the lists as CSV downloads and the site's analytics, behind HTTP
 * Basic auth — username "admin", password the ADMIN_PASSWORD secret.
 *
 *   GET /admin?days=1|7|30|90   dashboard (default 30 days)
 *   GET /admin/clients.csv      client waitlist, with the fare votes
 *   GET /admin/buddies.csv      driver applications (partners who drive themselves)
 *   GET /admin/agencies.csv     driver agency applications
 *   GET /admin/daily.csv        one row a day: visitors, page views, fares, signups
 *   GET /admin/events.csv?days=N  every stored event of the last N days (1–31, default 7):
 *                               page, click or named event, its details, session and visitor
 *                               IDs, and the visitor's first touch (W10)
 *   GET /admin/exclude?on=1|0   stop / resume counting this browser
 */
import { clock, dailyHistory, headlineFor, statsFor } from './analytics.js';
import { EVENT_DAYS_MAX, LINK_PAGES, renderDashboard, shell } from './dashboard.js';
import { addHit, countHits, networkHash, ready, sha256Hex } from './db.js';
import { PAGES } from './forms.js';
import { ADMIN_HEADERS, plain } from './http.js';
import { TOUCH_FIELDS, istDay, istStamp, shiftDay, splitStoredTrip, toCsv } from './lib.js';
import { otpReady } from './otp.js';

const ADMIN_FAILURE_CAP = 10;
const RANGES = [1, 7, 30, 90];

export async function handleAdmin(request, env, url, path) {
  // Basic auth sends the password with every request: never over plain HTTP.
  if (url.protocol === 'http:' && !['localhost', '127.0.0.1'].includes(url.hostname)) {
    return Response.redirect(`https://${url.host}${url.pathname}${url.search}`, 301);
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') return plain(405, 'Method not allowed.', { Allow: 'GET' });
  // No password set means locked, never open: these lists hold phone and licence numbers.
  if (!env.ADMIN_PASSWORD) return htmlPage(503, LOCKED);

  const db = env.DB;
  const salt = await ready(db);
  const bucket = `admin:${await networkHash(request, salt)}`;
  if (await countHits(db, bucket) >= ADMIN_FAILURE_CAP) return plain(429, 'Too many wrong passwords. Try again in an hour.');
  if (!(await authorized(request, env.ADMIN_PASSWORD))) {
    await addHit(db, bucket);
    return new Response('Password required.', {
      status: 401,
      headers: { ...ADMIN_HEADERS, 'WWW-Authenticate': 'Basic realm="JustDrivers admin", charset="UTF-8"' },
    });
  }

  if (path === '/admin') return htmlPage(200, await dashboard(request, env, url));
  if (path === '/admin/clients.csv') return download('clients', await clientsCsv(db));
  if (path === '/admin/buddies.csv') return download('drivers', await buddiesCsv(db));
  if (path === '/admin/agencies.csv') return download('agencies', await agenciesCsv(db));
  if (path === '/admin/daily.csv') return download('daily', await dailyCsv(request, env));
  if (path === '/admin/events.csv') return download('events', await eventsCsv(request, env, url));
  if (path === '/admin/exclude') return exclude(url);
  return plain(404, 'Not found.');
}

/** Username "admin" (any case), password ADMIN_PASSWORD, compared in constant time. */
async function authorized(request, password) {
  const m = (request.headers.get('authorization') || '').match(/^Basic\s+([A-Za-z0-9+/=]+)\s*$/i);
  if (!m) return false;
  let decoded;
  try {
    decoded = new TextDecoder().decode(Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0)));
  } catch {
    return false;
  }
  const i = decoded.indexOf(':');
  if (i < 0) return false;
  const [given, wanted] = await Promise.all([sha256Hex(decoded.slice(i + 1)), sha256Hex(password)]);
  let diff = 0;
  for (let k = 0; k < given.length; k += 1) diff |= given.charCodeAt(k) ^ wanted.charCodeAt(k);
  return diff === 0 && decoded.slice(0, i).trim().toLowerCase() === 'admin';
}

// ----- The dashboard -----------------------------------------------------------------------

const rangeOf = (url) => (RANGES.includes(Number(url.searchParams.get('days'))) ? Number(url.searchParams.get('days')) : 30);
const isExcluded = (request) => /(^|;\s*)rb_exclude=1(;|$)/.test(request.headers.get('cookie') || '');

async function dashboard(request, env, url) {
  const db = env.DB;
  const today = istDay(clock(request, env));
  const days = rangeOf(url);
  const from = shiftDay(today, 1 - days);
  const prevTo = shiftDay(from, -1);
  const prevFrom = shiftDay(prevTo, 1 - days);
  // statsFor first: it sums any finished days the other reads rely on.
  const stats = await statsFor(db, { from, to: today, today });
  const [lists, before, now, prev] = await Promise.all([
    listsSummary(db), headlineFor(db, { from: prevFrom, to: prevTo }), signupCounts(db, from, today), signupCounts(db, prevFrom, prevTo),
  ]);
  return renderDashboard({
    range: { days, from, to: today }, lists, stats, before, signups: { now, before: prev },
    excluded: isExcluded(request), link: campaignLink(url), stamp: istStamp, otp: otpReady(env),
  });
}

// Waitlist rows with a phone are signups; rows without one are fare votes from
// visitors who didn't join (forms.js).
const SIGNUP = "phone <> ''";

async function listsSummary(db) {
  const s = await db.prepare(`SELECT
      (SELECT COUNT(*) FROM waitlist WHERE ${SIGNUP}) AS clients,
      (SELECT COUNT(DISTINCT phone) FROM waitlist WHERE ${SIGNUP}) AS client_phones,
      (SELECT MAX(created_at) FROM waitlist WHERE ${SIGNUP}) AS client_last,
      (SELECT COUNT(*) FROM buddies) AS buddies,
      (SELECT COUNT(DISTINCT phone) FROM buddies) AS buddy_phones,
      (SELECT MAX(created_at) FROM buddies) AS buddy_last,
      (SELECT COUNT(*) FROM agencies) AS agencies,
      (SELECT COUNT(DISTINCT phone) FROM agencies) AS agency_phones,
      (SELECT MAX(created_at) FROM agencies) AS agency_last`).first();
  return {
    clients: s.clients, clientPhones: s.client_phones, clientLast: s.client_last,
    buddies: s.buddies, buddyPhones: s.buddy_phones, buddyLast: s.buddy_last,
    agencies: s.agencies, agencyPhones: s.agency_phones, agencyLast: s.agency_last,
  };
}

/** Midnight IST at the start of `day`, as the UTC timestamp the lists store. */
const istStart = (day) => new Date(Date.parse(`${day}T00:00:00+05:30`)).toISOString();

/** Waitlist signups, applications and fare votes made on the IST days [from, to]. */
async function signupCounts(db, from, to) {
  const r = await db.prepare(`SELECT
      (SELECT COUNT(*) FROM waitlist WHERE ${SIGNUP} AND created_at >= ?1 AND created_at < ?2) AS waitlist,
      (SELECT COUNT(*) FROM buddies WHERE created_at >= ?1 AND created_at < ?2) AS buddies,
      (SELECT COUNT(*) FROM agencies WHERE created_at >= ?1 AND created_at < ?2) AS agencies,
      (SELECT COUNT(*) FROM waitlist WHERE vote = 'up' AND created_at >= ?1 AND created_at < ?2) AS up,
      (SELECT COUNT(*) FROM waitlist WHERE vote = 'down' AND created_at >= ?1 AND created_at < ?2) AS down,
      (SELECT COUNT(*) FROM waitlist WHERE vote IS NOT NULL AND comment IS NOT NULL AND created_at >= ?1 AND created_at < ?2) AS comments`)
    .bind(istStart(from), istStart(shiftDay(to, 1))).first();
  return { waitlist: r.waitlist, buddies: r.buddies, agencies: r.agencies, votes: { up: r.up, down: r.down, comments: r.comments } };
}

const slug = (s) => String(s || '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

/** The campaign link the form below the dashboard asked for: utm_* before any #. */
function campaignLink(url) {
  const source = slug(url.searchParams.get('lm_source'));
  if (!source) return null;
  const page = LINK_PAGES.find(([p]) => p === url.searchParams.get('lm_page'))?.[0] || LINK_PAGES[0][0];
  const medium = slug(url.searchParams.get('lm_medium'));
  const campaign = slug(url.searchParams.get('lm_campaign'));
  const [path, hash] = page.split('#');
  const q = new URLSearchParams({ utm_source: source });
  if (medium) q.set('utm_medium', medium);
  if (campaign) q.set('utm_campaign', campaign);
  return { page, source, medium, campaign, url: `${url.origin}${path}?${q}${hash ? `#${hash}` : ''}` };
}

/**
 * Stop or resume counting this browser: a cookie on the admin's own browser,
 * for the whole domain it was set on (justdrivers.in, or ridebuddy.co.in from
 * before the move) and its www, that /api/e drops beacons for. Visitors never
 * get it.
 */
function exclude(url) {
  const on = url.searchParams.get('on') === '1';
  const site = url.hostname.match(/(?:^|\.)(justdrivers\.in|ridebuddy\.co\.in)$/);
  const domain = site ? `; Domain=${site[1]}` : '';
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  const cookie = `rb_exclude=${on ? '1' : ''}; Path=/; Max-Age=${on ? 5 * 365 * 86400 : 0}; HttpOnly; SameSite=Lax${secure}${domain}`;
  return new Response(null, {
    status: 303,
    headers: { ...ADMIN_HEADERS, 'Set-Cookie': cookie, Location: `/admin?days=${rangeOf(url)}#counting` },
  });
}

// ----- Downloads ---------------------------------------------------------------------------

/** Already on the same list under an earlier row (rows without a phone never are). */
const REPEAT = (table) => `(t.phone <> '' AND EXISTS (SELECT 1 FROM ${table} p WHERE p.phone = t.phone AND p.id < t.id))`;
const VOTE = { up: '👍', down: '👎' };

/** Where a row came from (forms.js, lib.js attribution()), after each list's own columns. */
const ATTR_SQL = `visitor_id, ${TOUCH_FIELDS.join(', ')}, internal`;
const ATTR_HEAD = ['Visitor ID', 'UTM source', 'UTM medium', 'UTM campaign', 'UTM term', 'UTM content', 'Referrer', 'Landing page', 'Internal'];
const attrCells = (r) => [r.visitor_id || '', ...TOUCH_FIELDS.map((f) => r[f] || ''), r.internal ? 'Yes' : ''];

/** Signups, and the 👍/👎 on fares: phone blank where the voter didn't join. */
async function clientsCsv(db) {
  const { results } = await db.prepare(
    `SELECT id, created_at, phone, source, page, trip, fare, vote, comment, consent, verified, ${ATTR_SQL}, ${REPEAT('waitlist')} AS is_repeat FROM waitlist t ORDER BY id`,
  ).all();
  // Source as PRD S9 names it (estimate, hero); the page a hero signup was made on beside it.
  return toCsv(
    ['ID', 'Submitted (IST)', 'Phone', 'Source', 'Page', 'Trip', 'Fare (₹)', '👍/👎', 'Comment', 'Consent', 'Phone verified', 'Repeat', ...ATTR_HEAD],
    results.map((r) => {
      const { trip, fare } = splitStoredTrip(r.trip, r.fare);
      return [r.id, istStamp(r.created_at), r.phone, r.source, PAGES[r.page] || r.page || '', trip, fare ?? '', VOTE[r.vote] || '',
        r.comment || '', r.consent ? 'Yes' : '', r.verified ? 'Yes' : '', r.is_repeat ? '(repeat)' : '', ...attrCells(r)];
    }),
  );
}

/** An application's consent (W08/B01): ticked, the wording's version, and the language it was read in. */
const CONSENT_HEAD = ['Consent', 'Consent version', 'Language'];
const LANGUAGE = { hi: 'Hindi', en: 'English' };
const consentCells = (r) => [r.consent ? 'Yes' : '', r.consent_version || '', LANGUAGE[r.language] || ''];

async function buddiesCsv(db) {
  const { results } = await db.prepare(
    `SELECT id, created_at, name, phone, licence, city, verified, consent, consent_version, language, ${ATTR_SQL}, ${REPEAT('buddies')} AS is_repeat
       FROM buddies t ORDER BY id`,
  ).all();
  return toCsv(
    ['ID', 'Submitted (IST)', 'Name', 'Phone', 'Licence', 'City or base', 'Phone verified', ...CONSENT_HEAD, 'Repeat', ...ATTR_HEAD],
    results.map((r) => [r.id, istStamp(r.created_at), r.name, r.phone, r.licence, r.city || '', r.verified ? 'Yes' : '', ...consentCells(r),
      r.is_repeat ? '(repeat)' : '', ...attrCells(r)]),
  );
}

async function agenciesCsv(db) {
  const { results } = await db.prepare(
    `SELECT id, created_at, agency, contact, phone, city, drivers, email, gstin, verified, consent, consent_version, language, ${ATTR_SQL},
       ${REPEAT('agencies')} AS is_repeat FROM agencies t ORDER BY id`,
  ).all();
  return toCsv(
    ['ID', 'Submitted (IST)', 'Agency name', 'Contact person', 'Phone', 'City or base', 'Drivers', 'Work email', 'GSTIN', 'Phone verified', ...CONSENT_HEAD,
      'Repeat', ...ATTR_HEAD],
    results.map((r) => [r.id, istStamp(r.created_at), r.agency, r.contact, r.phone, r.city, r.drivers || '', r.email || '', r.gstin || '',
      r.verified ? 'Yes' : '', ...consentCells(r), r.is_repeat ? '(repeat)' : '', ...attrCells(r)]),
  );
}

/** The most rows the events download holds: past it, ask for fewer days. */
const EVENT_ROWS_MAX = 20000;

/**
 * Every event the analytics stored on the last `days` IST days, today
 * included, oldest first (W10): one row each, with the beacon's session and
 * visitor IDs and the visitor's first touch (src/site.js; analytics.js).
 */
async function eventsCsv(request, env, url) {
  const db = env.DB;
  await ready(db);
  const asked = Math.round(Number(url.searchParams.get('days')));
  const days = Number.isFinite(asked) && asked >= 1 ? Math.min(asked, EVENT_DAYS_MAX) : 7;
  const today = istDay(clock(request, env));
  const { results } = await db.prepare(
    `SELECT b.at, b.device, b.city, b.country, b.visitor_id, b.session_id, b.touch,
       json_extract(j.value, '$.n') AS n, json_extract(j.value, '$.p') AS p, json_extract(j.value, '$.l') AS l,
       json_extract(j.value, '$.w') AS w, json_extract(j.value, '$.h') AS h, json_extract(j.value, '$.d') AS d,
       json_extract(j.value, '$.f') AS f, json_extract(j.value, '$.r') AS r, json_extract(j.value, '$.u') AS u
     FROM beacons b, json_each(b.events) j
     WHERE b.day BETWEEN ?1 AND ?2 ORDER BY b.id, j.key LIMIT ?3`,
  ).bind(shiftDay(today, 1 - days), today, EVENT_ROWS_MAX).all();
  const parse = (s) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
  return toCsv(
    ['Time (IST)', 'Event', 'Page', 'Label', 'Where', 'Link', 'Details', 'Session ID', 'Visitor ID', 'Device', 'City', 'Country',
      'UTM source', 'UTM medium', 'UTM campaign', 'UTM term', 'UTM content', 'Referrer', 'Landing page'],
    results.map((r) => {
      // A page view's details: whether the visit landed here, the site it came from, its campaign.
      const view = r.n === 'page_view' || r.n === 'pageview';
      const details = view
        ? Object.fromEntries(Object.entries({ landing: r.f || null, from: r.r || null, campaign: parse(r.u) }).filter(([, v]) => v != null))
        : parse(r.d);
      const touch = parse(r.touch) || {};
      return [istStamp(new Date(r.at * 1000).toISOString()), r.n, r.p, r.l || '', r.w || '', r.h || '',
        details && Object.keys(details).length ? JSON.stringify(details) : '', r.session_id || '', r.visitor_id || '', r.device, r.city || '', r.country || '',
        ...TOUCH_FIELDS.map((k) => touch[k] || '')];
    }),
  );
}

/** One row per IST day since the first: the analytics' daily totals plus the lists' signups. */
async function dailyCsv(request, env) {
  const db = env.DB;
  const today = istDay(clock(request, env));
  const live = (await statsFor(db, { from: today, to: today, today })).totals;
  const history = await dailyHistory(db);
  const liveGet = (metric, key = '') => live.get(`${metric}\u0000${key}`) || 0;
  if (liveGet('visitors')) history.set(today, { visitors: liveGet('visitors'), pageviews: liveGet('pageviews'), fares: liveGet('event', 'estimate_completed') });
  const perDay = (table, where = '1') => db.prepare(`SELECT substr(datetime(created_at, '+330 minutes'), 1, 10) AS day, COUNT(*) AS n FROM ${table} WHERE ${where} GROUP BY day`);
  const [w, b, a] = (await db.batch([perDay('waitlist', SIGNUP), perDay('buddies'), perDay('agencies')]))
    .map((r) => new Map(r.results.map((x) => [x.day, x.n])));
  const days = [...new Set([...history.keys(), ...w.keys(), ...b.keys(), ...a.keys()])].sort();
  return toCsv(
    ['Date', 'Visitors', 'Page views', 'Fares shown', 'Waitlist signups', 'Driver applications', 'Agency applications'],
    days.map((d) => {
      const x = history.get(d) || {};
      return [d, x.visitors || 0, x.pageviews || 0, x.fares || 0, w.get(d) || 0, b.get(d) || 0, a.get(d) || 0];
    }),
  );
}

function download(name, csv) {
  return new Response(csv, {
    headers: {
      ...ADMIN_HEADERS,
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="justdrivers-${name}-${istDay()}.csv"`,
    },
  });
}

// ----- Pages -------------------------------------------------------------------------------

const LOCKED = `
  <section class="card">
    <h1>Admin is locked</h1>
    <p>Set a password to open it: Cloudflare → Workers &amp; Pages → <b>ridebuddy</b> → Settings → Variables and secrets →
    Add → type <b>Secret</b>, name <code>ADMIN_PASSWORD</code>. Then sign in here with username <b>admin</b>.</p>
    <p class="note">Waitlist signups, fare votes, driver and agency applications and visits are being saved in the meantime.</p>
  </section>`;

function htmlPage(status, body) {
  const nonce = crypto.randomUUID().replaceAll('-', '');
  return new Response(shell(body, nonce), {
    status,
    headers: {
      ...ADMIN_HEADERS,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
    },
  });
}
