/**
 * End-to-end check of the site: /estimate/ against the real Google Maps APIs,
 * and the forms on Home, /estimate/, /about/ and /contact/ through the Worker into D1.
 *
 * Serves dist/ and the Worker with `wrangler dev` (throwaway local D1), drives
 * the pages headless, re-prices every estimate with the backend's
 * fare_breakdown, and reads each form's row back through the admin download.
 * Needs a built dist/, GOOGLE_MAPS_BROWSER_KEY (website/.env) and Chromium via
 * Playwright.
 *
 *   NODE_PATH=/opt/node22/lib/node_modules PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers \
 *     node website/test/verify.mjs
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { startDev } from './dev-server.mjs';
import { startTwoFactorStub } from './twofactor-stub.mjs';
import { CITIES, CITY_PAGES, cityRoutes, cityTips, cityTitle, measuredRoutes } from '../src/cities/cities.mjs';
import { BUDDY_COPY, CONSENT_VERSION } from '../src/shared/buddy.mjs';

const require = createRequire(import.meta.url);
const { chromium, request } = require('playwright');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const SHOTS = process.env.SHOTS || path.join(HERE, '..', '..', '..', 'tmp-shots');
// Where the built site is served for the browser. In the sandbox the Google key
// only allows the production referrers, so the default there is the real
// hostname on port 80, resolved to 127.0.0.1 inside Chromium (below). On a
// machine whose key allows localhost, VERIFY_HOST=localhost VERIFY_PORT=8098.
const HOST = process.env.VERIFY_HOST || 'www.justdrivers.in';
const PORT = Number(process.env.VERIFY_PORT || 80);
const ORIGIN = `http://${HOST}${PORT === 80 ? '' : `:${PORT}`}`;
const PY = path.join(ROOT, 'backend', '.venv', 'bin', 'python');
const ADMIN_PASSWORD = 'verify-only';
const PHONE_ERROR = 'Enter a valid mobile number.';
const CONSENT_ERROR = 'Tick the box to join the waitlist.';
const WAITLIST_JOINED = "You're on the waitlist. One message when booking opens.";
// PRD 6.3's refusals (audit F04, W04).
const TOO_SHORT = 'JustDrivers is for outstation trips. Pick a destination 40 km or more away.';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** Today + n days in IST, as the date fields take it, and as the waitlist confirmation shows it. */
const istDay = (n) => new Date(Date.now() + (330 + n * 1440) * 60000).toISOString().slice(0, 10);
const shownDay = (iso) => { const [y, m, d] = iso.split('-').map(Number); return `${d} ${MONTHS[m - 1]} ${y}`; };
const DISCLAIMER = 'Indicative fare for the route, date and time you entered, using the route’s standard drive time without traffic. This is not a booking or an offer. Rates can change before booking opens. Terms of Use apply.';
const CODE_WRONG = 'That code doesn’t match. Try again.';
const COMMENT = 'Too high for one way, we usually pay 1,200 a day.';
/** The result's condition lines (Rate Table v1.10 §2.4), as shown. */
const conds = (page) => page.locator('.rb-conds li').allTextContents().then((l) => l.map((t) => t.trim()));
const ON_THE_ROAD = 'Fuel, tolls and parking are paid by you on the road.';
const EXTRA_TIME = 'Extra time is ₹1.99 a minute, added to the final fare.';
const NIGHT = 'Includes a night charge. Your trip runs between 10 PM and 6 AM.';
const REST_STOP = 'This trip needs more than 12 hours of driving. Your driver needs rest for a safe trip. The fare includes a rest stop.';
const DRIVE_THROUGH = 'Driving through without a rest stop. You and your driver both agree before the trip.';

function backendTotal(inputs) {
  const script = `
import json, sys, importlib.util, os
os.environ.setdefault("USE_INMEMORY_DB", "true"); os.environ.setdefault("DB_NAME", "verify"); os.environ.setdefault("MONGO_URL", "mongodb://localhost:1")
spec = importlib.util.spec_from_file_location("server", ${JSON.stringify(path.join(ROOT, 'backend', 'server.py'))})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
t = json.load(sys.stdin); p = t.get("pickup")
b = m.fare_breakdown(trip_type=t["tripType"], one_way=t["oneWay"], distance_km=t["distanceKm"], duration_hours=t.get("durationHours", 0),
                     days=t.get("days", 0), scheduled_at=(f"{p['date']}T{p['time']}:00+05:30" if p else None), customer_stay=t.get("customerStay", False),
                     drive_through=t.get("driveThrough", False))
print(json.dumps({"total": b["total"], "trip_days": b["trip_days"], "night": b["night_trigger"]}))`;
  const r = spawnSync(PY, ['-c', script], { input: JSON.stringify(inputs), encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
}

let failures = 0;
const check = (ok, msg) => { console.log(`${ok ? '  ok ' : '  FAIL'} ${msg}`); if (!ok) failures += 1; };
let faresShown = 0; // estimates this run produced, to match against /admin

/** The distinct values of a beacons column (visitor_id, session_id: W10), read from the local D1's files. */
function beaconColumn(dir, column) {
  const py = `
import glob, sqlite3, sys
out = set()
for p in glob.glob(sys.argv[1] + '/**/*.sqlite', recursive=True):
    try:
        out |= {r[0] or '' for r in sqlite3.connect('file:' + p + '?mode=ro', uri=True).execute('SELECT ${column} FROM beacons')}
    except sqlite3.Error:
        pass
print('\\n'.join(sorted(out)))`;
  return (spawnSync('python3', ['-c', py, dir], { encoding: 'utf8' }).stdout || '').split('\n').filter((x) => x !== '');
}
const beaconVisitorIds = (dir) => beaconColumn(dir, 'visitor_id');

/** Everything the analytics stored (the beacons' events), read from the local D1's files. */
function storedBeacons(dir) {
  const py = `
import glob, sqlite3, sys
out = []
for p in glob.glob(sys.argv[1] + '/**/*.sqlite', recursive=True):
    try:
        out += [r[0] for r in sqlite3.connect('file:' + p + '?mode=ro', uri=True).execute('SELECT events FROM beacons')]
    except sqlite3.Error:
        pass
print('\\n'.join(out))`;
  return spawnSync('python3', ['-c', py, dir], { encoding: 'utf8' }).stdout || '';
}

async function pickPlace(page, inputSel, text) {
  await page.fill(inputSel, text);
  await page.waitForSelector('.rb-suggest__item', { timeout: 20000 });
  const first = await page.locator('.rb-suggest__item').first();
  const label = (await first.locator('.rb-suggest__main').textContent()).trim();
  await first.click();
  // Selected once the field shows the resolved description and nothing is still loading.
  await page.waitForFunction(([sel, typed]) => { const el = document.querySelector(sel); return el && el.value !== typed && !document.querySelector('.rb-suggest') && !document.querySelector('.rb-place__busy'); }, [inputSel, text], { timeout: 20000 });
  return label;
}

/** A list as the admin download serves it, one array per row (quoted cells kept whole). */
async function download(dev, list) {
  const res = await fetch(`${dev.base}/admin/${list}.csv`, { headers: { Authorization: `Basic ${Buffer.from(`admin:${ADMIN_PASSWORD}`).toString('base64')}` } });
  const text = (await res.text()).replace(/^\uFEFF/, '').trimEnd();
  return text.split('\r\n').slice(1).map((line) => line.match(/("(?:[^"]|"")*"|[^,]*)(,|$)/g).map((c) => c.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"')));
}

/**
 * The header's parts, measured the same way on Home and the standalone
 * pages: box, and the styles that make it look the way it does.
 */
function headerGeometry() {
  const box = (el) => { const b = el.getBoundingClientRect(); return [b.x, b.y, b.width, b.height].map(Math.round).join(','); };
  const css = (el, ...props) => props.map((p) => getComputedStyle(el)[p]).join('|');
  const shown = (el) => !!el && getComputedStyle(el).display !== 'none';
  const header = document.querySelector('header');
  const nav = header.querySelector('nav');
  const brand = header.querySelector('a');
  const burger = [...header.querySelectorAll('button')].find((b) => /menu/i.test(b.getAttribute('aria-label') || ''));
  const links = shown(nav) ? [...nav.querySelectorAll('a')] : [];
  const cta = shown(nav) ? nav.querySelector('button') : null;
  return {
    header: `${box(header)}|${css(header, 'position', 'backgroundColor', 'boxShadow', 'borderBottom')}`,
    logo: box(brand.querySelector('img')),
    name: (() => { const word = brand.querySelector('span'); const text = word.querySelector('span') || word; return `${box(text)}|${css(text, 'fontFamily', 'fontSize', 'fontWeight', 'color', 'lineHeight')}`; })(),
    // DS01: the beta tag beside the wordmark.
    beta: (() => { const tag = [...brand.querySelectorAll('span')].find((x) => x.textContent.trim() === 'beta'); return tag ? `${box(tag)}|${css(tag, 'backgroundColor', 'color', 'fontSize', 'borderRadius')}` : null; })(),
    links: links.map((a) => `${a.textContent.trim()}@${box(a)}|${css(a, 'fontSize', 'fontWeight')}`),
    cta: cta && `${cta.textContent.trim()}@${box(cta)}|${css(cta, 'backgroundColor', 'color', 'borderRadius', 'fontSize')}`,
    burger: shown(burger) ? box(burger) : null,
    // Which page is underlined as the current one: meant to differ between the two.
    current: links.find((a) => getComputedStyle(a).borderBottomColor !== 'rgba(0, 0, 0, 0)')?.textContent.trim() || null,
  };
}

/** The open mobile menu (the full-screen overlay), measured the same way on both pages. */
function menuGeometry() {
  const box = (el) => { const b = el.getBoundingClientRect(); return [b.x, b.y, b.width, b.height].map(Math.round).join(','); };
  const menu = [...document.querySelectorAll('div')].find((d) => getComputedStyle(d).position === 'fixed' && getComputedStyle(d).zIndex === '60');
  if (!menu) return null;
  return [...menu.querySelectorAll('a, button')].map((el) => `${el.textContent.trim() || el.getAttribute('aria-label')}@${box(el)}|${getComputedStyle(el).fontSize}`);
}

/** The pickup time, through its two dropdowns: the hour, then the minutes. */
async function setTime(page, hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  await page.selectOption('#rb-pickup-hour', String(h));
  await page.selectOption('#rb-pickup-minute', String(m));
}

/** The sections under the map, label and value as written: "Trip type: Round Trip | Trip duration: 3 days | Est. distance: 228 km". */
const estTiles = (page) => page.locator('.rb-tiles > .rb-tile').evaluateAll((els) => els.map((e) => {
  const text = (sel) => e.querySelector(sel)?.textContent.trim();
  return `${text('.rb-tile__label')}: ${text('.rb-tile__value')}`;
}).join(' | '));

/**
 * The sections under the map as drawn: alike — each an icon, a label set like
 * Est. distance's and a value set like its "N km", each on one line, with
 * nothing more (no "each way" line); on a wide screen the three side by side,
 * on a phone one under the other, each across the width. The fare panel holds
 * the fare alone.
 */
const tilesLook = (page) => page.evaluate(() => {
  const tiles = [...document.querySelectorAll('.rb-tiles > .rb-tile')];
  const box = (el) => el.getBoundingClientRect();
  const font = (el) => { const cs = getComputedStyle(el); return [cs.fontFamily, cs.fontSize, cs.fontWeight, cs.color, cs.textTransform, cs.letterSpacing].join(' '); };
  const lines = (el) => { const r = document.createRange(); r.selectNodeContents(el); return r.getClientRects().length; };
  const labels = tiles.map((t) => t.querySelector('.rb-tile__label'));
  const values = tiles.map((t) => t.querySelector('.rb-tile__value'));
  const [a, b, c] = tiles.map(box);
  const fare = document.querySelector('.rb-fare__value');
  return {
    alike: tiles.length === 3 && tiles.every((t) => t.querySelector('svg') && t.innerText.split('\n').filter((l) => l.trim()).length === 2)
      && labels.every((l) => font(l) === font(labels[2])) && values.every((v) => font(v) === font(values[2])),
    oneLine: [...labels, ...values].every((el) => lines(el) === 1) && tiles.every((t) => t.scrollWidth <= t.clientWidth),
    inRow: a.top === b.top && b.top === c.top && a.right <= b.left + 1 && b.right <= c.left + 1,
    // Each across the inside (the borders aside, which round to whole pixels).
    stacked: tiles.every((t) => Math.abs(box(t).width - t.parentElement.clientWidth) < 1) && b.top >= a.bottom - 1 && c.top >= b.bottom - 1,
    fareAlone: !document.querySelector('.rb-farepanel .rb-fare__trip') && document.querySelector('.rb-farepanel').innerText.replace(/\s+/g, ' ').trim().startsWith(`ESTIMATED FARE ${fare.textContent} Inclusive of all taxes`),
  };
});

async function estimateAndCompare(page, name) {
  await page.getByRole('button', { name: 'Get Estimate' }).click();
  const outcome = await Promise.race([
    page.waitForSelector('[data-testid="fare-estimate"]', { timeout: 45000 }).then(() => 'fare'),
    page.waitForSelector('.rb-error-msg, .rb-form-error', { timeout: 45000 }).then(async (el) => 'page error: ' + (await el.textContent())),
  ]);
  if (outcome !== 'fare') throw new Error(`${name}: ${outcome}`);
  const shown = (await page.locator('[data-testid="fare-estimate"]').textContent()).trim();
  const last = await page.evaluate(() => window.__rbLastEstimate);
  faresShown += 1;
  const py = backendTotal(last.inputs);
  check(last.result.total_fare === py.total, `${name}: page ₹${last.result.total_fare} == backend ₹${py.total} (shown "${shown}", ${last.inputs.distanceKm?.toFixed?.(2) ?? 0} km, ${(last.inputs.durationHours || 0).toFixed(2)} h)`);
  check(last.result.trip_days === py.trip_days && last.result.night_charge_applied === py.night, `${name}: days ${last.result.trip_days}/${py.trip_days}, night ${last.result.night_charge_applied}/${py.night}`);
  return last;
}

async function main() {
  // The radius gate applied to whatever place the visitor picks (maps.js).
  globalThis.__GOOGLE_MAPS_BROWSER_KEY__ = '';
  const { withinService } = await import('../src/estimate/maps.js');
  const cp = withinService('pickup', { lat: 28.6315, lng: 77.2167 });
  check(!cp.ok && cp.reason === 'pickup_out_of_area' && cp.message === 'Pickups are within the Chandigarh Tricity.', `radius gate: Connaught Place, New Delhi is refused as a pickup, in PRD 6.3's words ("${cp.message}")`);
  check(withinService('pickup', { lat: 30.7046, lng: 76.7179 }).ok && withinService('pickup', { lat: 30.6942, lng: 76.8606 }).ok, 'radius gate: Mohali and Panchkula are accepted as pickups');
  check(withinService('destination', { lat: 31.1048, lng: 77.1734 }).ok && withinService('destination', { lat: 26.9124, lng: 75.7873 }).ok, 'radius gate: Shimla and Jaipur are accepted as destinations');
  const mumbai = withinService('destination', { lat: 19.076, lng: 72.8777 });
  check(!mumbai.ok && mumbai.reason === 'destination_too_far' && mumbai.message === 'Destinations within 600 km of Chandigarh.', `radius gate: Mumbai is refused as a destination ("${mumbai.message}")`);

  // The site as Cloudflare serves it: static files first, the Worker for /api and
  // /admin — with one-time codes on, 2Factor played by test/twofactor-stub.mjs.
  const stub = await startTwoFactorStub(8783);
  const dev = await startDev({
    port: PORT, password: ADMIN_PASSWORD,
    vars: { RB_TEST: '1', TWOFACTOR_API_KEY: 'verify-key', TWOFACTOR_API_BASE: stub.url },
  });

  // Every page is checked with the server on each visit, and asks for the
  // scripts and stylesheet built with it by content, kept a year (src/_headers,
  // build.mjs versionAssets): a cached page can't meet a newer script.
  const served = async (p) => { const r = await fetch(`${dev.base}${p}`); return { cache: r.headers.get('cache-control'), body: Buffer.from(await r.arrayBuffer()) }; };
  for (const page of ['/', '/estimate/', '/about/', '/contact/', ...CITIES.map((c) => `/${c.slug}/`)]) {
    const { cache, body } = await served(page);
    const refs = [...body.toString().matchAll(/(?:src|href)="(\/(?:estimate\/app\.js|shared\/pages\.js|shared\/site\.css|site\.js))(\?v=[0-9a-f]{12})?"/g)];
    const wrong = [];
    for (const [, file, v] of refs) {
      const asset = await served(`${file}${v || ''}`);
      if (v !== `?v=${createHash('sha256').update(asset.body).digest('hex').slice(0, 12)}` || asset.cache !== 'public, max-age=31536000, immutable') wrong.push(`${file}${v || ''} (${asset.cache})`);
    }
    check(cache === 'no-cache' && refs.length >= 1 && !wrong.length,
      `${page}: revalidated each visit (${cache}); loads ${refs.map((r) => r[1]).join(', ')} by content, kept a year${wrong.length ? ` — wrong: ${wrong.join(', ')}` : ''}`);
  }

  /** Types the code the stand-in 2Factor got for `phone` and verifies it, after one wrong try when `wrongFirst`. */
  const enterCode = async (pg, scope, fieldId, phone, wrongFirst = false, verify = 'Verify Number') => {
    const code = stub.codeFor(phone);
    if (wrongFirst) {
      await pg.fill(fieldId, code === '000000' ? '000001' : '000000');
      await scope.getByRole('button', { name: verify }).click();
      const err = await scope.locator('[role="alert"], .rb-error-msg').first().textContent({ timeout: 10000 }).catch(() => '');
      check(err === CODE_WRONG, `${phone}: a wrong code is refused ("${err}")`);
    }
    await pg.fill(fieldId, code || '');
    await scope.getByRole('button', { name: verify }).click();
  };
  // Counted like a visitor: a browser that doesn't call itself headless, and
  // site.js's opt-in for automation (it skips navigator.webdriver otherwise).
  // The user agent is set for the whole browser at launch: a context's override
  // misses the beacon a page sends as it is left (site.js on pagehide), which
  // the Worker would then drop as a headless browser.
  const probeBrowser = await chromium.launch();
  const probe = await probeBrowser.newPage();
  const userAgent = (await probe.evaluate(() => navigator.userAgent)).replace('HeadlessChrome', 'Chrome');
  await probeBrowser.close();
  const browser = await chromium.launch({ args: [...(HOST === 'localhost' ? [] : [`--host-resolver-rules=MAP ${HOST} 127.0.0.1`]), `--user-agent=${userAgent}`] });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 1000 }, userAgent });
  await ctx.addInitScript(() => { window.__rbCountAutomation = true; });
  // The cookie notice would sit over buttons near the bottom: this browser has said OK already (the notice has its own check, last).
  await ctx.addCookies([{ name: 'rb_cookie_ok', value: '1', domain: HOST, path: '/' }]);
  // In the Claude Code sandbox, outbound HTTPS only works through the agent
  // proxy, and Chromium's tunnels through it die while Node's succeed. So the
  // browser talks to localhost directly and every other request is replayed
  // from Node and fulfilled — transparent to the page. On a normal machine
  // HTTPS_PROXY is unset and none of this engages.
  const blocked = [];
  let rc = null;
  const viaProxy = async (context) => {
    if (!process.env.HTTPS_PROXY) return;
    rc ??= await request.newContext({ proxy: { server: process.env.HTTPS_PROXY }, ignoreHTTPSErrors: true });
    await context.route((u) => !(u.hostname === HOST || u.hostname === 'localhost' || u.hostname === '127.0.0.1'), async (route) => {
      try {
        // Half a navigation's 30 s: a replay the proxy leaves hanging (a font
        // stylesheet, say, which holds up the page's scripts) gives up in time.
        const res = await rc.fetch(route.request(), { maxRedirects: 0, timeout: 15000 });
        await route.fulfill({ response: res });
      } catch (e) {
        blocked.push(route.request().url().split('?')[0]);
        await route.abort('connectionfailed').catch(() => {});
      }
    });
  };
  await viaProxy(ctx);
  try {
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push('PAGEERROR ' + String(e).slice(0, 200)));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 200)); });
    page.on('response', (r) => { if (r.status() >= 400 && !r.url().includes('favicon')) errors.push(`HTTP ${r.status()} ${r.url().slice(0, 120)}`); });

    await page.goto(`${ORIGIN}/estimate/`, { waitUntil: 'networkidle' });
    check(!!(await page.$('#rb-pickup')), 'form rendered (design-system Input present)');
    const taps = await page.$$eval('button.rb-chip, .rb-place__map', (els) => els.map((e) => Math.round(e.getBoundingClientRect().height)));
    check(taps.length >= 4 && taps.every((h) => h >= 44), `chips and map buttons are at least 44px tall (${taps.join(', ')})`);
    const hours = await page.$$eval('#rb-pickup-hour option', (os) => os.map((o) => o.textContent));
    const minutes = await page.$$eval('#rb-pickup-minute option', (os) => os.map((o) => o.textContent));
    const shown = [await page.inputValue('#rb-pickup-hour'), await page.inputValue('#rb-pickup-minute')];
    check(hours.length === 24 && hours[0] === '12 AM' && hours[7] === '7 AM' && hours[23] === '11 PM' && minutes.join() === '00,15,30,45' && shown.join(':') === '7:0',
      `pickup time: an hour dropdown (12 AM … 11 PM) and minutes in 15s (${minutes.join(', ')}), 7:00 AM by default`);
    const fields = await page.$$eval('.rb-grid input[type="date"], .rb-time', (els) => els.map((el) => {
      const cs = getComputedStyle(el);
      return `${Math.round(el.getBoundingClientRect().height)} ${cs.backgroundColor} ${cs.borderRadius}`;
    }));
    check(fields.length === 3 && new Set(fields).size === 1 && await page.locator('.rb-time select').count() === 2,
      `pickup time: both dropdowns in one field drawn like the date fields (${[...new Set(fields)].join(' / ')})`);
    const in180 = new Date(Date.now() + (330 + 180 * 1440) * 60000).toISOString().slice(0, 10);
    const maxes = await page.$$eval('input[type="date"]', (els) => els.map((el) => el.max));
    check(maxes.length === 2 && maxes.every((m) => m === in180), `no date past today + 180 (max ${maxes.join(', ')})`);
    check(await page.inputValue('#rb-departure-date') === '' && await page.inputValue('#rb-return-date') === '',
      'M1 (W06): the departure and return dates start empty — no pre-fill (PRD D2)');
    check(await page.locator('footer.rb-footer').count() === 1, 'H03: the estimator wears the shared footer');
    const estH1 = (await page.locator('h1').textContent()).trim();
    check(estH1 === 'Your fare, before you go.', `PD2: the estimator's heading ("${estH1}")`);
    check(await page.getByRole('button', { name: 'Hourly' }).count() === 0 && !(await page.$('#rb-hours')), 'no Hourly on the website: Round Trip and One Way only');
    const hourlyLink = await ctx.newPage();
    await hourlyLink.goto(`${ORIGIN}/estimate/?type=hourly`, { waitUntil: 'networkidle' });
    check(!!(await hourlyLink.waitForSelector('#rb-return-date', { timeout: 15000 }).catch(() => null)), 'an old ?type=hourly link opens a round trip');
    await hourlyLink.close();
    await page.screenshot({ path: path.join(SHOTS, 'estimate-form.png') });

    // One way: Sector 17 -> Shimla. Get Estimate stays disabled, saying what is
    // missing, until every field is valid.
    await page.getByRole('button', { name: 'One Way' }).click();
    const gate = async () => ({ off: await page.getByRole('button', { name: 'Get Estimate' }).isDisabled(), hint: await page.locator('.rb-hint').textContent().catch(() => '') });
    let g = await gate();
    check(g.off && g.hint === 'Choose your pickup from the suggestions or on the map.', `Get Estimate is disabled until there is a pickup ("${g.hint}")`);
    const pick = await pickPlace(page, '#rb-pickup', 'Sector 17');
    g = await gate();
    check(g.off && g.hint === 'Choose your destination from the suggestions or on the map.', `…then a destination ("${g.hint}")`);
    const dest = await pickPlace(page, '#rb-destination', 'Shimla');
    g = await gate();
    check(g.off && g.hint === 'Pick the pickup date.', `…then the date, which starts empty (M1: "${g.hint}")`);
    const tomorrow = istDay(1);
    await page.fill('#rb-pickup-date', tomorrow);
    g = await gate();
    check(!g.off && !(await page.locator('.rb-hint').count()), 'enabled, with no hint, once the trip is complete');
    console.log(`  chose pickup "${pick}", destination "${dest}"`);
    await setTime(page, '09:00');
    // Past 180 days ahead, Get Estimate waits for a nearer date.
    const pickupDate = await page.inputValue('#rb-pickup-date');
    await page.fill('#rb-pickup-date', new Date(Date.parse(in180) + 864e5).toISOString().slice(0, 10));
    g = await gate();
    check(g.off && g.hint === 'Pick a pickup date within the next 180 days.', `a date past today + 180 is refused ("${g.hint}")`);
    await page.fill('#rb-pickup-date', pickupDate);
    // Under 40 km of road one way is refused (D4, audit W04): Sector 17 → Mohali, PRD 14's T13.
    await pickPlace(page, '#rb-destination', 'Mohali');
    await page.getByRole('button', { name: 'Get Estimate' }).click();
    const tooShort = await page.getByText(TOO_SHORT).waitFor({ timeout: 30000 }).then(() => true).catch(() => false);
    const refusals = await page.evaluate(() => (window.dataLayer || []).filter((e) => e.event === 'estimate_refused').map((e) => `${e.reason}/${e.trip}`));
    check(tooShort && !(await page.$('[data-testid="fare-estimate"]')) && refusals.includes('too_short/one'),
      `W04: Sector 17 → Mohali is under 40 km of road: refused in PRD 6.3's words, no fare, estimate_refused too_short (${refusals.join(', ')})`);
    await pickPlace(page, '#rb-destination', 'Shimla');
    // The route lookup failing (the connection, say): its own screen, then Try again or Edit trip details.
    await page.route('**/maps/api/js/DirectionsService.Route*', (r) => r.abort('connectionfailed'));
    await page.getByRole('button', { name: 'Get Estimate' }).click();
    const failed = await page.waitForSelector('.rb-failed', { timeout: 30000 }).then((el) => el.innerText()).catch(() => '');
    check(failed.replace(/\s+/g, ' ').trim() === 'The estimate didn’t load. Check your connection and try again. Try again Edit trip details', `a failed lookup shows the error screen ("${failed.replace(/\s+/g, ' ').trim()}")`);
    await page.screenshot({ path: path.join(SHOTS, 'estimate-error.png') });
    await page.getByRole('button', { name: 'Try again' }).click();
    check(await page.waitForSelector('.rb-failed', { timeout: 30000 }).then(() => true).catch(() => false), '…Try again looks the route up again (still failing here)');
    await page.unroute('**/maps/api/js/DirectionsService.Route*');
    await page.getByRole('button', { name: 'Edit trip details' }).click();
    check(await page.inputValue('#rb-destination') !== '' && !(await page.$('.rb-failed')), '…Edit trip details goes back to the form, the trip still filled in');
    const one = await estimateAndCompare(page, 'one-way');
    await page.waitForSelector('.rb-map__canvas .gm-style', { timeout: 30000 }).then(() => check(true, 'Google map rendered on the result')).catch(() => check(false, 'Google map rendered on the result'));
    const drawn = await page.evaluate(() => !!document.querySelector('.rb-map__canvas path[stroke="#4A5C2F"], .rb-map__canvas path[stroke="#4a5c2f"]'));
    console.log(`  ${drawn ? 'ok ' : 'note'} route polyline ${drawn ? 'drawn on the map' : 'not detectable as SVG here — confirm visually on the live site'}`);
    await page.screenshot({ path: path.join(SHOTS, 'estimate-result.png'), fullPage: true });

    // Tap to expand
    await page.getByRole('button', { name: 'Tap to expand' }).click();
    check(!!(await page.$('.rb-map--full')), 'map expands to fullscreen');
    await page.screenshot({ path: path.join(SHOTS, 'estimate-map-full.png') });
    await page.getByRole('button', { name: 'Close' }).click();
    check(!(await page.$('.rb-map--full')), 'map closes again');

    // Under the map: the trip type, its days, and the distance to the km (§2.4).
    const tiles = await estTiles(page);
    const km = Math.round(one.inputs.distanceKm);
    check(tiles === `Trip type: One Way | Trip duration: 1 day | Est. distance: ${km} km`, `one way: trip type, trip duration and distance under the map (${tiles})`);
    const result = (await page.locator('.rb-result').innerText()).replace(/\s+/g, ' ');
    check(result.includes('Inclusive of all taxes') && !/Extra distance/.test(result) && result.includes('Final fare is calculated when your trip ends.'),
      'the fare says it includes all taxes; no "Extra distance" line; the final-fare line stays');
    const wide = await tilesLook(page);
    check(wide.alike && wide.oneLine && wide.inRow && wide.fareAlone,
      `three sections under the map, side by side and set alike (each an icon, a label like Est. distance's, a value like its km; no "each way" line); the fare panel holds the fare alone (${JSON.stringify(wide)})`);
    // A 360px phone, the narrowest common one: the three one under the other.
    await page.setViewportSize({ width: 360, height: 800 });
    const narrow = await tilesLook(page);
    await page.screenshot({ path: path.join(SHOTS, 'estimate-tiles-360.png'), fullPage: true });
    await page.setViewportSize({ width: 1280, height: 1000 });
    check(narrow.alike && narrow.oneLine && narrow.stacked, `…and on a 360px phone, one under the other, each on one line (${JSON.stringify(narrow)})`);
    const footerPartner = await page.locator('footer [data-rb-apply]').textContent();
    check(footerPartner === BUDDY_COPY.hi.footerLink, `N04: the footer still says "${footerPartner}" with a fare on the page`);
    const oneConds = await conds(page);
    check(JSON.stringify(oneConds) === JSON.stringify(["Includes 12 hours of your driver's time from pickup.", "Includes your driver's food.", ON_THE_ROAD, EXTRA_TIME]),
      `one way, 9 AM: the §2.4 lines (${oneConds.join(' | ')})`);
    check((await page.locator('.rb-disclaimer').textContent()).trim() === DISCLAIMER, 'the disclaimer under the fare');

    // The sign-up under the fare (S01), its consent line linking the legal pages (S03).
    const head = [await page.locator('.rb-waitlist h3').textContent(), await page.locator('.rb-waitlist > div > p').textContent()];
    check(await page.getByText('Book a Buddy').count() === 0 && head.join(' · ') === 'Join the waitlist · Get one message when booking opens.' && await page.locator('.rb-waitlist small').count() === 0,
      `S01: "Join the waitlist" · "Get one message when booking opens.", and no "Book a Buddy" (${head.join(' · ')})`);
    const consentLinks = await page.$$eval('.rb-waitlist .rb-consent a', (as) => as.map((a) => `${a.textContent}=${a.getAttribute('href')} ${a.target}`));
    check(consentLinks.join(', ') === 'Privacy Policy=/privacy/ _blank, Terms of Use=/terms/ _blank', `S03: the consent line links the Privacy Policy and the Terms of Use, in a new tab (${consentLinks.join(', ')})`);
    check(await page.locator('.rb-disclaimer a').getAttribute('href') === '/terms/', 'the fare disclaimer links the Terms of Use');

    // 👍/👎: a 👎 opens an optional comment; Send closes it, no message (R05); fare_feedback once (N10).
    await page.getByRole('button', { name: 'No, this fare doesn’t work for me' }).click();
    await page.fill('#rb-fare-comment', COMMENT);
    await page.locator('.rb-fb').getByRole('button', { name: 'Send' }).click();
    const closed = await page.waitForSelector('.rb-fb', { state: 'detached', timeout: 10000 }).then(() => true).catch(() => false);
    const pressed = await page.getByRole('button', { name: 'No, this fare doesn’t work for me' }).getAttribute('aria-pressed');
    check(closed && pressed === 'true' && await page.getByText('Thank you. Noted.').count() === 0, 'R05: Send closes the comment, 👎 stays selected, and no message follows');
    const votes = await page.evaluate(() => (window.dataLayer || []).filter((e) => e.event === 'fare_feedback'));
    const vote = votes[0] || {};
    check(votes.length === 1 && vote.vote === 'down' && vote.is_change === false && vote.has_comment === false && /^est_/.test(vote.estimate_id || '') && vote.trip === 'one'
      && vote.fare > 0 && vote.km > 0 && vote.days === 1 && ['night', 'stay', 'long_drive', 'drive_through', 'dest_city'].every((k) => k in vote),
      `N10: one fare_feedback for the vote and none for the comment, with PRD 10.2's properties (${JSON.stringify(vote)})`);
    const voteRow = (await download(dev, 'clients')).at(-1) || [];
    check(voteRow[2] === '' && voteRow[7] === '👎' && voteRow[8] === COMMENT, `the vote is saved with no phone (${voteRow.slice(2, 10).join(', ')})`);

    // Joining the waitlist under the estimate: the same row gets the number.
    await page.fill('#rb-waitlist-phone', '98708 7132');
    await page.getByRole('button', { name: 'Join the Waitlist' }).click();
    const waErrs = await page.locator('.rb-waitlist .rb-error-msg').allTextContents();
    check(waErrs.join(' | ') === `${PHONE_ERROR} | ${CONSENT_ERROR}`, `a number a digit short, and no tick, are refused on the page (${waErrs.join(' | ')})`);
    await page.fill('#rb-waitlist-phone', '+91 98708 71324');
    check(await page.inputValue('#rb-waitlist-phone') === '9870871324', 'a pasted +91 number is cut to its 10 digits beside the fixed +91');
    await page.locator('label[for="rb-waitlist-consent"], label:has(#rb-waitlist-consent)').first().click();
    await page.getByRole('button', { name: 'Join the Waitlist' }).click();
    const sentTo = await page.waitForSelector('#rb-waitlist-code', { timeout: 10000 }).then(() => page.locator('.rb-sent').textContent()).catch(() => '');
    check(sentTo.startsWith('Code sent to +91 XXXXX XX324.') && await page.evaluate(() => document.activeElement?.id) === 'rb-waitlist-code',
      `estimate waitlist: a code goes to the number, and the code field takes the focus ("${sentTo}")`);
    check(/^Resend OTP in 0:[23]\d$/.test((await page.locator('.rb-resend').textContent()).trim()), 'estimate waitlist: "Resend OTP" counts down');
    await page.screenshot({ path: path.join(SHOTS, 'estimate-code.png'), fullPage: true });
    await enterCode(page, page.locator('.rb-waitlist'), '#rb-waitlist-code', '+919870871324', true);
    const joined = await page.waitForSelector('.rb-joined', { timeout: 10000 }).then(() => true).catch(() => false);
    check(joined, 'estimate waitlist: joined with the code');
    const joinedText = (await page.locator('.rb-joined').innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
    check(joinedText.startsWith(WAITLIST_JOINED) && joinedText.includes(`${pick} → ${dest}`) && joinedText.includes(`One Way · ${shownDay(tomorrow)}`)
      && await page.locator('.rb-joined').getByRole('button', { name: 'Get Another Estimate' }).count() === 1,
      `S05: the confirmation, the trip saved (route, trip type, date) and Get Another Estimate ("${joinedText}")`);
    await page.screenshot({ path: path.join(SHOTS, 'estimate-joined.png'), fullPage: true });
    const estId = await page.evaluate(() => window.__rbLastEstimate.result.estimate_id);
    const evs = await page.evaluate(() => (window.dataLayer || []).filter((e) => /^(otp_|signup_|estimate_completed|estimator_opened|estimate_started)/.test(e.event)));
    const lastEv = (n) => evs.filter((e) => e.event === n).at(-1) || {};
    const done = lastEv('signup_completed');
    check(done.source === 'estimate' && done.lead_id === 1 && done.is_repeat === false && done.estimate_id === estId && done.days_ahead === 1,
      `W11: signup_completed with lead_id, source estimate, the fare's estimate_id, is_repeat and days ahead (${JSON.stringify(done)})`);
    const sentEv = evs.find((e) => e.event === 'otp_sent') || {};
    check(sentEv.source === 'estimate' && sentEv.estimate_id === estId && sentEv.is_resend === false && !('form' in sentEv),
      `W11: otp_sent carries source, estimate_id and is_resend, not form (${JSON.stringify(sentEv)})`);
    check(lastEv('otp_failed').reason === 'wrong_code' && lastEv('otp_failed').source === 'estimate' && lastEv('otp_verified').source === 'estimate' && lastEv('otp_verified').estimate_id === estId,
      `W11: otp_failed (wrong_code) and otp_verified carry the source (${JSON.stringify(lastEv('otp_failed'))})`);
    const comp = lastEv('estimate_completed');
    check(comp.estimate_id === estId && comp.long_drive === false && comp.drive_through === false && comp.stay === false && comp.date_touched === true && comp.trip === 'one',
      `W11: estimate_completed carries the estimate_id, the long-drive, drive-through and stay flags and date_touched (${JSON.stringify(comp)})`);
    const startedEvs = evs.filter((e) => e.event === 'estimate_started');
    check(evs.find((e) => e.event === 'estimator_opened')?.entry === 'direct' && startedEvs.length === 1 && startedEvs[0].trip === 'one',
      `W11: estimator_opened says how the visitor arrived (direct); estimate_started fires once, with the trip the first tap chose (${startedEvs.map((e) => e.trip).join(', ')})`);
    const clientsNow = await download(dev, 'clients');
    const waRow = clientsNow.at(-1) || [];
    const wantTrip = `One way · ${pick} → ${dest} · `;
    const shownFare = (await page.locator('[data-testid="fare-estimate"]').textContent()).replace(/\D/g, '');
    check(clientsNow.length === 1 && waRow[2] === '+919870871324' && waRow[3] === 'estimate' && waRow[4] === 'Estimate page' && waRow[5]?.startsWith(wantTrip) && waRow[5]?.endsWith('09:00')
      && waRow[6] === shownFare && waRow[7] === '👎' && waRow[8] === COMMENT && waRow[9] === 'Yes' && waRow[10] === 'Yes',
      `estimate waitlist: one row with source estimate, the trip, fare, vote, comment, consent and the verified phone (${waRow.slice(2, 11).join('; ')})`);
    const visitorId = (await ctx.cookies()).find((c) => c.name === 'visitor_id')?.value || '';
    check(/^[a-z0-9]{12,40}$/.test(visitorId) && waRow[12] === visitorId && waRow[19] === '/estimate/' && waRow[20] === '',
      `…with the visitor_id cookie and the landing page of the first touch (${waRow.slice(12, 21).join('; ')})`);

    // Late departure: 16:00 on the Shimla run should not cross midnight; check consistency only.
    await page.getByRole('button', { name: 'Edit trip details' }).click();
    await setTime(page, '20:30');
    const late = await estimateAndCompare(page, 'one-way 20:30 departure');
    check(late.result.night_charge_applied === true && (await conds(page)).includes(NIGHT), 'a 20:30 departure on a 3h+ drive triggers the night charge, and says so');

    // Round trip, 3 days, stay not arranged — back to the form through the header's
    // "Get an Estimate" this time, which keeps the trip and returns to the top.
    await page.locator('header').getByRole('button', { name: 'Get an Estimate' }).click();
    const refilled = await page.waitForSelector('#rb-pickup', { timeout: 5000 }).then(async () => (await page.inputValue('#rb-pickup')).length > 3).catch(() => false);
    const atTop = await page.waitForFunction(() => window.scrollY < 5, null, { timeout: 5000 }).then(() => true).catch(() => false);
    check(refilled && atTop, 'the header\'s "Get an Estimate" brings back the form, trip still filled in, at the top');
    await page.getByRole('button', { name: 'Round Trip' }).click();
    const depart = await page.inputValue('#rb-departure-date');
    const ret = new Date(Date.parse(depart) + 2 * 864e5).toISOString().slice(0, 10);
    await page.fill('#rb-return-date', new Date(Date.parse(depart) - 864e5).toISOString().slice(0, 10));
    g = await gate();
    check(g.off && g.hint === 'The return date is before the departure date.', `a return before the departure disables Get Estimate ("${g.hint}")`);
    await page.fill('#rb-return-date', ret);
    const stayHint = (await page.locator('.rb-stay__hint').textContent()).trim();
    check(stayHint === 'Many hotels give your driver a room at no cost.', `C7: the stay question's hint, as the city pages and the FAQ word it ("${stayHint}")`);
    await setTime(page, '09:00');
    const round = await estimateAndCompare(page, 'round trip 3 days');
    check(round.result.trip_days === 3 && round.result.stay_included === true, 'round trip bills 3 days with the stay included');
    const roundTiles = await estTiles(page);
    const each = Math.round(round.inputs.distanceKm); // the route one way
    check(roundTiles === `Trip type: Round Trip | Trip duration: 3 days | Est. distance: ${(2 * each).toLocaleString('en-IN')} km`,
      `round trip: the type, its 3 days and the whole trip's distance, both ways (${roundTiles})`);
    const roundConds = await conds(page);
    check(roundConds[0] === "Includes 12 hours of your driver's time from pickup." && roundConds.includes("Includes your driver's stay for 2 nights."),
      `round trip: 12 hours from pickup (no "on each of the N days"), and the stay for 2 nights (${roundConds.slice(0, 3).join(' | ')})`);

    // A long drive (§1C): Jaipur and back the same day is about 18 hours of
    // driving. The safety warning, a rest stop by default, and the switch to
    // the drive-through price, each re-priced by the backend.
    await page.getByRole('button', { name: 'Edit trip details' }).click();
    await page.getByRole('button', { name: 'Round Trip' }).click();
    await page.fill('#rb-return-date', await page.inputValue('#rb-departure-date'));
    check(!(await page.$('.rb-stay')), 'a same-day round trip has no stay question');
    await pickPlace(page, '#rb-destination', 'Jaipur');
    await setTime(page, '09:00');
    const jaipur = await estimateAndCompare(page, 'Jaipur and back, same day');
    const warn = (await page.locator('.rb-long__warn').textContent().catch(() => '')).replace(/\s+/g, ' ').trim();
    check(jaipur.result.long_drive && !jaipur.result.drive_through && jaipur.result.trip_days === 2
      && warn === REST_STOP, `long drive: PRD 6.5's rest-stop line, a second Trip Day ("${warn}")`);
    const jaipurTiles = await estTiles(page);
    check(jaipurTiles.startsWith('Trip type: Round Trip | Trip duration: 2 days |'), `a same-day round trip with its rest stop is priced as 2 days, and says so (${jaipurTiles})`);
    const switchLabel = (await page.locator('.rb-switch__label').textContent()).trim();
    check(switchLabel === 'Drive through without a rest stop' && !(await conds(page)).some((c) => /long drive|rest stop/i.test(c)),
      `long drive: the switch reads "${switchLabel}", and the list of lines doesn't repeat the plan`);
    await page.screenshot({ path: path.join(SHOTS, 'estimate-long-drive.png'), fullPage: true });
    const restFare = jaipur.result.total_fare;
    await page.locator('label[for="rb-drive-through"]').click();
    const through = await page.waitForFunction((was) => window.__rbLastEstimate?.result?.drive_through && window.__rbLastEstimate.result.total_fare !== was ? window.__rbLastEstimate : null, restFare, { timeout: 5000 })
      .then((h) => h.jsonValue()).catch(() => null);
    const pyThrough = through ? backendTotal(through.inputs) : null;
    const shownThrough = (await page.locator('[data-testid="fare-estimate"]').textContent()).replace(/\D/g, '');
    check(!!through && through.result.total_fare === pyThrough.total && String(through.result.total_fare) === shownThrough && through.result.total_fare > restFare,
      `drive-through: ₹${through?.result.total_fare} shown, backend ₹${pyThrough?.total}, more than the rest stop's ₹${restFare}`);
    const warnThrough = (await page.locator('.rb-long__warn').textContent()).replace(/\s+/g, ' ').trim();
    check(warnThrough === DRIVE_THROUGH, `drive-through: PRD 6.5's line ("${warnThrough}")`);
    await page.locator('label[for="rb-drive-through"]').click();
    check(await page.waitForFunction((was) => window.__rbLastEstimate?.result?.total_fare === was, restFare, { timeout: 5000 }).then(() => true).catch(() => false),
      'switching back restores the rest-stop fare');

    // The pickup box is restricted to the Tricity: a Delhi landmark may only
    // surface Tricity-local matches (Mohali has businesses named after it),
    // never New Delhi itself. The radius gate on the chosen place is unit-tested
    // at the top of this run.
    await page.getByRole('button', { name: 'Edit trip details' }).click();
    await page.getByRole('button', { name: 'One Way' }).click();
    await page.fill('#rb-pickup', 'Connaught Place');
    await page.waitForSelector('.rb-suggest__item', { timeout: 15000 }).catch(() => {});
    const subs = await page.$$eval('.rb-suggest__item', (els) => els.map((e) => e.textContent));
    const inRegion = /Chandigarh|Mohali|Panchkula|Sahibzada Ajit Singh Nagar|Zirakpur|Kharar|Punjab|Haryana/;
    check(subs.length > 0 && subs.every((t) => inRegion.test(t) && !/New Delhi/.test(t)), `Delhi query only surfaces Tricity-local pickups (${subs.length}, e.g. "${(subs[0] || '').slice(0, 58)}")`);
    check(!!(await page.$('#rb-pickup')) && !errors.some((e) => e.startsWith('PAGEERROR')), 'page still alive after editing a completed estimate (no uncaught errors)');

    // Map picker: drop a pin when the typed address isn't precise enough.
    check(!!(await page.$('.rb-place__map')), 'map button sits on the place fields');
    await page.locator('.rb-place__map').first().click();
    await page.waitForSelector('.rb-picker__sheet', { timeout: 10000 });
    const pickerMap = await page.waitForSelector('.rb-picker__canvas .gm-style', { timeout: 30000 }).then(() => true).catch(() => false);
    check(pickerMap, 'picker opens with a Google map');
    await page.waitForTimeout(2500);
    // Reverse geocoding needs the Geocoding API on the key. Without it the
    // picker still works and captions the pin with its coordinates, so this is
    // reported rather than failed: the address is a label, not an input.
    const caption = async () => ({
      name: (await page.locator('.rb-picker__addr').textContent()).trim(),
      addr: await page.locator('.rb-picker__sub').textContent().catch(() => ''),
      coord: (await page.locator('.rb-picker__coord').textContent()).trim(),
    });
    const first = await caption();
    const geocoded = !!first.addr && !/Finding this place/.test(first.name);
    console.log(`  ${geocoded ? 'ok  ' : 'note'} pin caption: "${first.name.slice(0, 50)}" / "${(first.addr || '').slice(0, 50)}"${geocoded ? '' : ' — coordinates only; Geocoding API is not enabled on the key'}`);
    await page.screenshot({ path: path.join(SHOTS, 'estimate-picker.png') });

    // Dragging the map moves the pin, which re-captions it.
    const box = await (await page.$('.rb-picker__canvas')).boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 - 140, box.y + box.height / 2 - 90, { steps: 12 });
    await page.mouse.up();
    await page.waitForTimeout(2500);
    const moved = await caption();
    check(moved.coord !== first.coord && moved.name !== first.name, `dragging the map moves the pin and re-captions it ("${moved.name.slice(0, 44)}")`);

    await page.getByRole('button', { name: 'Use this location' }).click();
    await page.waitForSelector('.rb-picker__sheet', { state: 'detached', timeout: 10000 });
    const pinned = await page.inputValue('#rb-pickup');
    check(pinned.length > 3, `picked point fills the pickup field ("${pinned.slice(0, 48)}")`);

    // Tapping one of Google's place icons. Hunting for an icon's pixel is
    // unreliable headlessly, so this fires the event Google fires on such a
    // tap — a click carrying a placeId — which exercises the whole handler:
    // fetch the place, name the pin, move the point. That the icons are
    // clickable at all is Google's side of the contract (clickableIcons).
    await page.locator('.rb-place__map').last().click();
    await page.waitForSelector('.rb-picker__sheet', { timeout: 10000 });
    await page.waitForSelector('.rb-picker__canvas .gm-style', { timeout: 30000 });
    await page.waitForTimeout(2000);
    const tapped = await page.evaluate(async () => {
      const m = window.__rbPickerMap;
      if (!m) return null;
      const { AutocompleteSuggestion, AutocompleteSessionToken } = await google.maps.importLibrary('places');
      const { suggestions } = await AutocompleteSuggestion.fetchAutocompleteSuggestions({
        input: 'National Museum New Delhi', includedRegionCodes: ['in'], sessionToken: new AutocompleteSessionToken(),
      });
      const p = suggestions[0]?.placePrediction;
      if (!p) return null;
      google.maps.event.trigger(m, 'click', { placeId: p.placeId, latLng: m.getCenter(), stop() {} });
      return p.text?.text || p.placeId;
    });
    if (!tapped) {
      check(false, 'tapping a place icon selects it by name (could not resolve a place to tap)');
    } else {
      await page.waitForFunction(() => !!window.__rbPickerNamed, null, { timeout: 20000 }).catch(() => {});
      const named = await page.evaluate(() => window.__rbPickerNamed);
      check(!!named, `tapping a place icon selects it (tapped "${tapped.slice(0, 40)}")`);
      const cap = await caption();
      check(!!named && cap.name === named.main_text && /Museum/i.test(cap.name),
        `the pin takes the place's name, not a street address ("${cap.name.slice(0, 44)}")`);
      check(!!named && Math.abs(named.lat - 28.61) < 0.1, `the point moves to the place (${named ? named.lat.toFixed(4) + ', ' + named.lng.toFixed(4) : '—'})`);
      await page.screenshot({ path: path.join(SHOTS, 'estimate-picker-poi.png') });
      // Confirming carries the name and the place id into the field.
      await page.getByRole('button', { name: 'Use this location' }).click();
      await page.waitForSelector('.rb-picker__sheet', { state: 'detached', timeout: 10000 });
      const destText = await page.inputValue('#rb-destination');
      check(/Museum/i.test(destText), `the tapped place fills the destination field ("${destText.slice(0, 50)}")`);
      // Put a routable destination back for the pricing check below.
      await page.fill('#rb-destination', '');
    }

    // A map-picked pickup prices exactly like a searched one.
    await pickPlace(page, '#rb-destination', 'Kasauli');
    await setTime(page, '09:00');
    await estimateAndCompare(page, 'map-picked pickup');

    // Mobile viewport render.
    const mobile = await ctx.newPage(); await mobile.setViewportSize({ width: 390, height: 844 });
    await mobile.goto(`${ORIGIN}/estimate/`, { waitUntil: 'networkidle' });
    await mobile.screenshot({ path: path.join(SHOTS, 'estimate-mobile.png'), fullPage: true });
    await mobile.close();

    // Contact (/contact/), reached by an old /beta/#contact link: the waitlist card
    // takes the number in place, and saves after the code.
    const contact = await ctx.newPage();
    contact.on('pageerror', (e) => errors.push('PAGEERROR /contact ' + String(e).slice(0, 200)));
    contact.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 200)); });
    // An old link redirects twice, /beta/ to Home and Home to the page, before anything loads; the waits below are for the page it lands on.
    await contact.goto(`${ORIGIN}/beta/#contact`, { waitUntil: 'commit' });
    await contact.waitForURL('**/contact/', { timeout: 15000 }).catch(() => {});
    const contactShown = await contact.waitForSelector('#rb-contact-phone', { timeout: 30000 }).then(() => true).catch(() => false);
    check(new URL(contact.url()).pathname === '/contact/' && contactShown, `an old /beta/#contact link opens /contact/ (${new URL(contact.url()).pathname})`);
    const contactText = await contact.evaluate(() => document.body.innerText);
    check(contactText.includes('Get in touch.') && await contact.locator('.rb-email a').getAttribute('href') === 'mailto:support@justdrivers.in'
      && contactText.includes('Verify your mobile number. One message when booking opens. Nothing else.') && !contactText.includes('One message when the app is live')
      && contactText.includes(BUDDY_COPY.hi.bandTitle) && contactText.includes(BUDDY_COPY.hi.contactLine),
      'Contact: "Get in touch.", support@justdrivers.in, the waitlist card with About\'s line (C03), and "Become a partner", in Hindi first (DS04)');
    await contact.screenshot({ path: path.join(SHOTS, 'contact.png'), fullPage: true });
    const contactForm = contact.locator('#rb-contact-waitlist');
    await contact.fill('#rb-contact-phone', '12345');
    await contact.locator('#rb-contact-phone').blur();
    check((await contactForm.locator('[role="alert"]').allTextContents()).join() === PHONE_ERROR, `Contact waitlist: leaving the field with a short number says "${PHONE_ERROR}" at once`);
    await contactForm.getByRole('button', { name: 'Join the Waitlist' }).click();
    const cErrs = await contactForm.locator('[role="alert"]').allTextContents();
    check(cErrs.join(' | ') === `${PHONE_ERROR} | ${CONSENT_ERROR}`, `Contact waitlist: a short number, and no tick, are refused (${cErrs.join(' | ')})`);
    await contact.fill('#rb-contact-phone', '+44 7911 123456');
    check(await contact.inputValue('#rb-contact-phone') === '7911123456', 'the field beside the fixed +91 keeps 10 digits');
    await contact.fill('#rb-contact-phone', '98111 00001');
    await contact.locator('label:has(#rb-contact-consent)').click();
    await contactForm.getByRole('button', { name: 'Join the Waitlist' }).click();
    check(!!(await contact.waitForSelector('#rb-contact-code', { timeout: 10000 }).catch(() => null)) && await contactForm.getByText('Code sent to +91 XXXXX XX001.').count() === 1
      && await contact.evaluate(() => document.activeElement?.id) === 'rb-contact-code', 'Contact waitlist: a code goes to the number, and the code field takes the focus');
    await contact.screenshot({ path: path.join(SHOTS, 'contact-code.png'), fullPage: true });
    await enterCode(contact, contactForm, '#rb-contact-code', '+919811100001');
    check(await contactForm.getByText(WAITLIST_JOINED).waitFor({ timeout: 10000 }).then(() => true).catch(() => false), 'Contact waitlist: joined with the code');
    check(await contactForm.getByRole('link', { name: 'Get Estimate' }).getAttribute('href') === '/estimate/', 'S06: joined without a trip, the card offers Get Estimate → /estimate/');
    const cRow = (await download(dev, 'clients')).at(-1) || [];
    check(cRow[2] === '+919811100001' && cRow[3] === 'hero' && cRow[4] === 'Contact page' && cRow[9] === 'Yes' && cRow[10] === 'Yes',
      `Contact waitlist: row saved as a hero signup from the Contact page, with the consent and the verified phone (${[cRow[2], cRow[3], cRow[4], cRow[9], cRow[10]].join(', ')})`);

    // The header's About leads to /about/, a page of its own.
    const navHref = await contact.locator('header nav a', { hasText: 'About' }).getAttribute('href').catch(() => null);
    check(navHref === '/about/', `the header's About is /about/ (${navHref})`);
    await contact.locator('header nav a', { hasText: 'About' }).click();
    await contact.waitForURL('**/about/', { timeout: 15000 }).catch(() => {});
    const about = contact; // the same tab, now on /about/
    check(!!(await about.waitForSelector('.rb-hero h1', { timeout: 15000 }).catch(() => null)), `clicking About opens it (${new URL(about.url()).pathname})`);
    await about.waitForSelector('header nav', { timeout: 30000 }).catch(() => {});
    await about.evaluate(() => document.fonts.ready);
    await about.screenshot({ path: path.join(SHOTS, 'about.png'), fullPage: true });
    const aboutText = await about.evaluate(() => document.body.innerText);
    check(['Your own car, driven for you.', 'What JustDrivers is'.toUpperCase(), 'What you can do today.', 'When booking opens.', 'Verified.', 'Trained.', 'Rated.', 'Priced upfront.', 'Questions, answered.',
      'Plan the trip now. Book it soon.', 'JustDrivers will connect you with a verified, trained driver', 'You rate your driver after every trip.'].every((t) => aboutText.includes(t))
      && !/police|Buddy|RideBuddy/i.test(aboutText),
      'About: the JustDrivers design\'s sections, closing band included; drivers are "verified", never "police-verified", and never Buddies');
    const faqOpen = () => about.$$eval('.rb-faq details', (ds) => ds.map((d) => d.open));
    let faq = await faqOpen();
    check(faq.length === 8 && faq[0] && faq.slice(1).every((o) => !o), `About FAQ: 8 questions, the first one open (${faq.map(Number).join('')})`);
    await about.locator('.rb-faq summary', { hasText: 'Is this a cab service?' }).click();
    faq = await faqOpen();
    check(!faq[0] && faq[2] && faq.filter(Boolean).length === 1, `…opening another closes it (${faq.map(Number).join('')})`);
    check(await about.locator('.rb-today a', { hasText: 'Get Estimate' }).getAttribute('href') === '/estimate/'
      && await about.locator('.rb-closer a', { hasText: 'Get an Estimate' }).getAttribute('href') === '/estimate/', 'About: "Get Estimate" and "Get an Estimate" lead to /estimate/');

    // Its "Join the Waitlist" opens the site's waitlist pop-up, which saves after the code.
    await about.locator('.rb-today').getByRole('button', { name: 'Join the Waitlist' }).click();
    const awl = about.getByRole('dialog', { name: 'Join the waitlist' });
    check(await awl.waitFor({ timeout: 5000 }).then(() => true).catch(() => false), 'About: "Join the Waitlist" opens the pop-up');
    await about.fill('#rb-wl-phone', '98111 00003');
    await awl.locator('label:has(#rb-wl-consent)').click();
    await awl.getByRole('button', { name: 'Join the Waitlist' }).click();
    check(!!(await about.waitForSelector('#rb-wl-code', { timeout: 10000 }).catch(() => null)) && await awl.getByText('Code sent to +91 XXXXX XX003.').count() === 1
      && await about.evaluate(() => document.activeElement?.id) === 'rb-wl-code', 'About pop-up: a code goes to the number, and the code field takes the focus');
    check(await awl.getByText(/^Resend OTP in 0:[23]\d$/).count() === 1, 'About pop-up: "Resend OTP" counts down');
    await about.screenshot({ path: path.join(SHOTS, 'about-waitlist-code.png') });
    await enterCode(about, awl, '#rb-wl-code', '+919811100003');
    check(await awl.getByText(WAITLIST_JOINED).waitFor({ timeout: 10000 }).then(() => true).catch(() => false), 'About pop-up: joined with the code');
    check(await awl.getByRole('link', { name: 'Get Estimate' }).getAttribute('href') === '/estimate/', 'S06: the pop-up\'s confirmation offers Get Estimate → /estimate/');
    const abRow = (await download(dev, 'clients')).at(-1) || [];
    check(abRow[2] === '+919811100003' && abRow[3] === 'hero' && abRow[4] === 'About page' && abRow[9] === 'Yes' && abRow[10] === 'Yes',
      `About pop-up: row saved as hero with the page it was joined from and the verified phone (${[abRow[2], abRow[3], abRow[4], abRow[9], abRow[10]].join(', ')})`);
    await awl.getByRole('button', { name: 'Close' }).click();
    check(await about.getByRole('dialog').count() === 0, 'its close button closes the pop-up');
    await about.locator('.rb-closer').getByRole('button', { name: 'Join the Waitlist' }).click();
    check(await awl.getByText(WAITLIST_JOINED).waitFor({ timeout: 5000 }).then(() => true).catch(() => false), 'the closing band\'s "Join the Waitlist" opens the same pop-up (still joined)');
    await about.keyboard.press('Escape');
    check(await about.getByRole('dialog').count() === 0, 'Escape closes it');
    await about.goBack();
    await about.waitForURL('**/contact/', { timeout: 15000 }).catch(() => {});
    check(new URL(about.url()).pathname === '/contact/', 'Back returns to the Contact page');
    await about.close();

    // Home (src/home, the JustDrivers design) is the root (W12); /beta/, its address before, and old links into its parts go on to where they live now.
    const beta = await ctx.newPage();
    beta.on('pageerror', (e) => errors.push('PAGEERROR Home ' + String(e).slice(0, 200)));
    beta.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 200)); });
    await beta.goto(`${ORIGIN}/beta/#about`, { waitUntil: 'commit' });
    await beta.waitForURL('**/about/', { timeout: 15000 }).catch(() => {});
    check(new URL(beta.url()).pathname === '/about/', `an old /beta/#about link opens /about/ (${new URL(beta.url()).pathname})`);
    await beta.goto(`${ORIGIN}/beta/`, { waitUntil: 'networkidle' });
    check(!!(await beta.waitForSelector('.rb-hero--home h1', { timeout: 30000 }).catch(() => null)) && beta.url() === `${ORIGIN}/`, `W12: Home is the root, and /beta/ lands on it (${beta.url()})`);
    await beta.waitForSelector('header nav', { timeout: 30000 }).catch(() => {});
    await beta.evaluate(() => document.fonts.ready);
    await beta.screenshot({ path: path.join(SHOTS, 'home.png'), fullPage: true });
    const betaHrefs = await beta.$$eval('header nav a', (as) => as.map((a) => `${a.textContent.trim()}=${a.getAttribute('href')}`).join(' '));
    check(betaHrefs === 'Home=/ About=/about/ Contact=/contact/', `Home's header leads to the pages of their own (${betaHrefs})`);
    const PARTNER = BUDDY_COPY.hi.footerLink;
    const footHrefs = await beta.$$eval('footer a', (as) => Object.fromEntries(as.map((a) => [a.textContent.trim(), a.getAttribute('href')])));
    check(footHrefs.About === '/about/' && footHrefs.Contact === '/contact/' && footHrefs[PARTNER] === '/contact/#apply' && footHrefs.Terms === '/terms/' && footHrefs.Privacy === '/privacy/',
      `…and so does its footer, Terms and Privacy included (W09), "${PARTNER}" in Hindi (About ${footHrefs.About}, Contact ${footHrefs.Contact}, ${PARTNER} ${footHrefs[PARTNER]}, Terms ${footHrefs.Terms}, Privacy ${footHrefs.Privacy})`);
    const betaFoot = (await beta.locator('footer').innerText()).replace(/\s+/g, ' ');
    const colAt = ['PAGES', 'CITIES', 'SERVICES', 'MORE'].map((t) => betaFoot.toUpperCase().indexOf(t));
    check(colAt.every((at, i) => at >= 0 && (i === 0 || at > colAt[i - 1])) && footHrefs.Chandigarh === '/chandigarh/' && footHrefs.Mohali === '/mohali/' && footHrefs.Panchkula === '/panchkula/'
      && !footHrefs.Zirakpur && !footHrefs.Kharar && !footHrefs['New Chandigarh'],
      `DS02 on Home: Pages, Cities, Services, More; the Cities column holds Chandigarh, Mohali and Panchkula only (${betaFoot.slice(0, 160)})`);
    check(betaFoot.includes('JustDrivers') && betaFoot.includes('BOOK. REST. ARRIVE.') && betaFoot.includes('Your car. Your comfort. A driver you can trust.')
      && !/TendWell|Private Limited|LLP|©|@/.test(betaFoot) && betaFoot.trim().endsWith('Privacy') && await beta.locator('footer img[src="/logomark.svg"]').count() === 1,
      `the footer, as the JustDrivers design has it: the logo, the wordmark over "Book. Rest. Arrive." and the line; PD1: no bottom line (${betaFoot.slice(0, 90)} … ${betaFoot.slice(-60)})`);
    check(await beta.locator('header').getByText('beta', { exact: true }).count() === 1 && await beta.locator('header .rb-brand__word').innerText() !== ''
      && (await beta.locator('header .rb-brand').getAttribute('aria-label')) === 'JustDrivers home', 'DS01 on Home: JustDrivers, with the beta tag beside it');
    const homeText = await beta.evaluate(() => document.body.innerText);
    const HOME_COPY = ['Your car. Your comfort. A driver you can trust.', 'Verified, trained drivers for outstation trips from the Chandigarh Tricity, in your own car.',
      'Know your fare before you decide.', 'HOW IT WORKS', "Your car. Our driver. That's it.", 'Estimate your trip.', 'Meet your driver.',
      'Verified and trained. At your door on time. Rated by customers.', 'Your seats. Your music. Your family. Your driver handles the road.', 'Verified. Trained. Rated.',
      'Every driver is verified before their first trip.', 'Every trip is rated. Only trusted drivers stay on the road.', 'One driver. Two ways to travel.',
      'Shimla, Manali, Kasauli and back. Your driver stays with the trip — there for every leg.',
      'Drop & Return — your driver takes you there and heads home. Or Reach & Drive — your driver brings you back.', 'Scheduled bookings — coming soon.', 'Plan the trip now. Book it soon.'];
    const homeMissing = HOME_COPY.filter((t) => !homeText.includes(t));
    check(!homeMissing.length && !/police|Buddy|Buddies/i.test(homeText), `Home: the JustDrivers design's words, never "Buddy" or "police"${homeMissing.length ? ` (missing: ${homeMissing.join(' | ')})` : ''}`);
    check(await beta.locator('.rb-hero--home a', { hasText: 'Get an Estimate' }).getAttribute('href') === '/estimate/'
      && (await beta.locator('.rb-services a').evaluateAll((as) => as.map((a) => a.getAttribute('href')))).join() === '/estimate/?type=round,/estimate/?type=one',
      'Home: "Get an Estimate" leads to /estimate/, and each "Estimate this trip" to the estimator set to its trip type');
    const linkTexts = await beta.$$eval('header a, footer a, a', (as) => as.map((a) => a.textContent.trim()));
    check(!linkTexts.some((t) => /how it works|full journey/i.test(t)) && !homeText.includes('Questions, answered.'),
      'no How It Works page: no link to it in the header, footer or Home, and no FAQ on Home');
    const shipped = await (await fetch(`${dev.base}/`)).text();
    check(shipped.includes('<html lang="en-IN">') && /<title>JustDrivers — [^<]+<\/title>/.test(shipped) && shipped.includes('og:image')
      && shipped.includes('<meta property="og:url" content="https://justdrivers.in/">') && !/noindex|Coming soon\.|\/beta\/?"/.test(shipped) && !/<image-slot|image-slot\.js|support\.js|text\/x-dc|RideBuddy|ridebuddy-logomark/.test(shipped),
      'Home: lang, title, sharing card; N07: open to search engines, no link to /beta/; a page of its own: no design canvas, image slots or in-browser compiling, and no RideBuddy');
    const howTab = await ctx.newPage();
    await howTab.goto(`${ORIGIN}/beta/#how-it-works`, { waitUntil: 'networkidle' });
    check(!!(await howTab.waitForSelector('.rb-hero--home h1', { timeout: 30000 }).catch(() => null)) && new URL(howTab.url()).hash === '',
      `an old /beta/#how-it-works link opens Home at a plain URL (${new URL(howTab.url()).pathname}${new URL(howTab.url()).hash})`);
    await howTab.close();

    // The hero's "Join the Waitlist" opens the waitlist pop-up: phone and tick, then the code.
    check((await beta.getByRole('button', { name: /Book a Buddy/ }).count()) === 0, 'no "Book a Buddy" button on the home page');
    check(await beta.getByText('Plan the trip now. Book it soon.').count() === 1, 'the closing band reads "Plan the trip now. Book it soon."');
    await beta.getByRole('button', { name: 'Join the Waitlist' }).first().click(); // the hero's; the closing band has the other
    const wl = beta.getByRole('dialog', { name: 'Join the waitlist' });
    check(await wl.waitFor({ timeout: 5000 }).then(() => true).catch(() => false), 'the hero\'s "Join the Waitlist" opens the pop-up');
    await beta.fill('#rb-wl-phone', '98111 0000');
    await wl.getByRole('button', { name: 'Join the Waitlist' }).click();
    const wlErrs = await wl.locator('[role="alert"]').allTextContents();
    check(wlErrs.join(' | ') === `${PHONE_ERROR} | ${CONSENT_ERROR}`, `pop-up: a short number, and no tick, are refused (${wlErrs.join(' | ')})`);
    const betaConsent = await wl.locator('label:has(#rb-wl-consent) a').evaluateAll((as) => as.map((a) => `${a.textContent}=${a.getAttribute('href')} ${a.target}`));
    check(betaConsent.join(', ') === 'Privacy Policy=/privacy/ _blank, Terms of Use=/terms/ _blank', `S03 on Home: the pop-up's consent links the legal pages (${betaConsent.join(', ')})`);
    await beta.fill('#rb-wl-phone', '98111 00012');
    await wl.locator('label:has(#rb-wl-consent) input').click();
    await wl.getByRole('button', { name: 'Join the Waitlist' }).click();
    check(!!(await beta.waitForSelector('#rb-wl-code', { timeout: 10000 }).catch(() => null)) && await wl.getByText('Code sent to +91 XXXXX XX012.').count() === 1
      && await beta.evaluate(() => document.activeElement?.id) === 'rb-wl-code', 'pop-up: a code goes to the number, and the code field takes the focus');
    check(await wl.getByText(/^Resend OTP in 0:[23]\d$/).count() === 1, 'pop-up: "Resend OTP" counts down');
    await beta.screenshot({ path: path.join(SHOTS, 'beta-waitlist-code.png') });
    await wl.getByRole('button', { name: 'Change number' }).click();
    check(await beta.inputValue('#rb-wl-phone') === '9811100012', '"Change number" goes back to the number, still filled in');
    await beta.fill('#rb-wl-phone', '98111 00002');
    await wl.getByRole('button', { name: 'Join the Waitlist' }).click();
    check(await wl.getByText('Code sent to +91 XXXXX XX002.').waitFor({ timeout: 10000 }).then(() => true).catch(() => false), '…and a code goes to the new number');
    await enterCode(beta, wl, '#rb-wl-code', '+919811100002');
    check(await wl.getByText(WAITLIST_JOINED).waitFor({ timeout: 10000 }).then(() => true).catch(() => false), 'pop-up: joined with the code');
    await beta.screenshot({ path: path.join(SHOTS, 'beta-waitlist-joined.png') });
    check(await wl.getByRole('link', { name: 'Get Estimate' }).getAttribute('href') === '/estimate/', 'S06 on Home: the confirmation offers Get Estimate → /estimate/');
    const hRow = (await download(dev, 'clients')).at(-1) || [];
    check(hRow[2] === '+919811100002' && hRow[3] === 'hero' && hRow[4] === 'Home page' && hRow[9] === 'Yes' && hRow[10] === 'Yes',
      `pop-up: row saved as hero with the page it was joined from and the verified phone (${[hRow[2], hRow[3], hRow[4], hRow[9], hRow[10]].join(', ')})`);
    await wl.getByRole('button', { name: 'Close' }).click();
    check(await beta.getByRole('dialog').count() === 0, 'its close button closes the pop-up');

    // Every Estimate CTA still leads to /estimate/.
    await beta.getByRole('button', { name: 'Get an Estimate' }).first().click();
    await beta.waitForURL('**/estimate/', { timeout: 15000 }).then(() => check(true, 'Home: "Get an Estimate" navigates to /estimate/')).catch(() => check(false, 'Home: "Get an Estimate" navigates to /estimate/'));

    // /buddy, the short link for drivers (W12), opens the partner application, a campaign's tags kept.
    const buddyTab = await ctx.newPage();
    await buddyTab.goto(`${ORIGIN}/buddy?utm_medium=card`, { waitUntil: 'networkidle' });
    check(await buddyTab.waitForSelector('#apply-name', { timeout: 30000 }).then(() => true).catch(() => false)
      && buddyTab.url().replace(ORIGIN, '') === '/contact/?utm_medium=card#apply', `W12: /buddy opens the partner application (${buddyTab.url().replace(ORIGIN, '')})`);
    await buddyTab.goto('about:blank');
    await buddyTab.close();

    // Apply to Drive (W08/B01, B02/B03, DS04), from an old /beta/#apply link: /contact/#apply opens the form, in Hindi first.
    const HI = BUDDY_COPY.hi;
    const EN = BUDDY_COPY.en;
    await beta.goto(`${ORIGIN}/beta/?utm_medium=group#apply`, { waitUntil: 'commit' });
    await beta.waitForURL('**/contact/**', { timeout: 15000 }).catch(() => {});
    check(await beta.waitForSelector('#apply-name', { timeout: 30000 }).then(() => true).catch(() => false) && beta.url().replace(ORIGIN, '') === '/contact/?utm_medium=group#apply',
      `an old /beta/#apply link opens the partner application on /contact/, a campaign's tags kept (${beta.url().replace(ORIGIN, '')})`);
    const applyDialog = beta.getByRole('dialog');
    const dialogTitle = async () => (await applyDialog.locator('h2').textContent()).trim();
    const langPressed = () => applyDialog.locator('[aria-label="भाषा / Language"] [aria-pressed="true"]').textContent();
    check(await dialogTitle() === HI.titleInd && await applyDialog.getAttribute('lang') === 'hi' && await langPressed() === 'हि'
      && await applyDialog.locator('[aria-pressed="true"]').getAttribute('aria-label') === 'हिंदी'
      && await applyDialog.getByRole('button', { name: HI.getOtp }).isDisabled(),
      `DS04: the form opens in Hindi, हि (हिंदी) selected, ${HI.getOtp} greyed ("${await dialogTitle()}")`);
    await beta.screenshot({ path: path.join(SHOTS, 'contact-apply-hindi.png') });
    // English is a tap away; the band behind follows, and this browser remembers the choice.
    await applyDialog.getByRole('button', { name: 'English' }).click();
    check(await dialogTitle() === EN.titleInd && await applyDialog.getAttribute('lang') === 'en' && await langPressed() === 'EN'
      && (await beta.locator('.rb-buddyband h2').textContent()) === EN.bandTitle && await beta.evaluate(() => localStorage.getItem('rb_buddy_lang')) === 'en'
      && (await beta.locator('footer [data-rb-apply]').textContent()) === HI.footerLink && await beta.locator('footer [data-rb-apply]').getAttribute('lang') === 'hi',
      `…English with one tap; the band follows, the footer's "${HI.footerLink}" stays in Hindi (the design), and the choice is remembered ("${await dialogTitle()}")`);
    const modalText = await applyDialog.textContent();
    check(!/email app/i.test(modalText) && modalText.includes(EN.subInd) && (await applyDialog.locator('.rb-help').textContent()) === EN.verifyNote
      && modalText.includes(`${EN.waFormLead} ${EN.waFormCta}`),
      'the form: the design\'s lines, "Verify your number to submit the application." under Get OTP, and the WhatsApp way to apply');
    // DS04: "Apply on WhatsApp", in the form and on the band, opens a chat with the partner line, the message ready in the language chosen.
    const chat = (T) => `https://wa.me/919056245656?text=${encodeURIComponent(T.wa)}`;
    const waForm = applyDialog.locator('a[data-rb-wa="apply_form"]');
    const waBand = beta.locator('.rb-buddyband a[data-rb-wa="contact_band"]');
    check(await waForm.getAttribute('href') === chat(EN) && await waBand.getAttribute('href') === chat(EN) && await waForm.getAttribute('target') === '_blank'
      && (await waBand.textContent()).trim() === EN.waBtn && await waBand.getAttribute('aria-label') === EN.waAria,
      `DS04: Apply on WhatsApp, in the form and on the band, to +91 90562 45656 ("${decodeURIComponent(new URL(await waForm.getAttribute('href')).search.slice(6))}")`);
    await ctx.route('https://wa.me/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<title>WhatsApp</title>' }));
    const [waTab] = await Promise.all([beta.waitForEvent('popup', { timeout: 10000 }), waForm.click()]);
    check(waTab.url().startsWith('https://wa.me/919056245656?') && await applyDialog.count() === 1, 'DS04: …in a tab of its own, the form still open behind it');
    await waTab.close();
    const getOtp = applyDialog.getByRole('button', { name: EN.getOtp });
    check(await getOtp.isDisabled() && await applyDialog.locator('.rb-error-msg').count() === 0, 'B01: an empty form shows no errors, and Get OTP stays greyed');
    const consentLine = (await applyDialog.locator('label:has(#apply-consent)').textContent()).replace(/\s+/g, ' ').trim();
    const applyLinks = await applyDialog.locator('label:has(#apply-consent) a').evaluateAll((as) => as.map((x) => `${x.textContent}=${x.getAttribute('href')} ${x.target}`));
    check(!(await beta.isChecked('#apply-consent')) && consentLine === 'JustDrivers can contact me by phone, SMS or WhatsApp about my application. I agree to the Privacy Policy and Terms of Use.'
      && applyLinks.join(', ') === 'Privacy Policy=/privacy/ _blank, Terms of Use=/terms/ _blank',
      `W08: the consent box, unticked, its Privacy Policy and Terms of Use opening in a new tab ("${consentLine}")`);
    await beta.fill('#apply-name', 'Voiku Zavadschi');
    await beta.fill('#apply-phone', '987087132');
    await beta.fill('#apply-licence', 'VNS8893');
    check((await applyDialog.locator('.rb-error-msg').allTextContents()).join() === PHONE_ERROR, 'partner application: moving on from a short number flags it at once');
    await beta.fill('#apply-city', 'Mohali');
    await beta.locator('#apply-consent').check();
    check(await getOtp.isDisabled(), '…and Get OTP stays greyed while it is short, ticked or not');
    await beta.fill('#apply-phone', '9870871324');
    await beta.locator('#apply-consent').uncheck();
    check(await getOtp.isDisabled() && await applyDialog.locator('.rb-error-msg').count() === 0, '…and without the consent ticked');
    await beta.locator('#apply-consent').check();
    check(await getOtp.isEnabled(), 'B01: every field right and the consent ticked: Get OTP turns on');
    await beta.screenshot({ path: path.join(SHOTS, 'contact-apply-filled.png') });
    await getOtp.click();
    check(!!(await beta.waitForSelector('#apply-code', { timeout: 10000 }).catch(() => null)) && await applyDialog.getByText('Code sent to +91 XXXXX XX324.').count() === 1
      && await applyDialog.locator('#apply-code.rb-code').count() === 1 && await applyDialog.locator('[class*="rb-otp"]').count() === 0 && await applyDialog.locator('label[for="apply-code"]').textContent() === EN.codeLabel
      && await applyDialog.getByRole('button', { name: EN.verifyInd }).isDisabled(),
      `N05: a code goes to the number; one code box, as on the waitlist ("${EN.codeLabel}"), and ${EN.verifyInd} greyed until it is full`);
    // The box: digits as typed; a code pasted or filled in from the SMS lands whole.
    const inBox = () => beta.inputValue('#apply-code');
    await beta.locator('#apply-code').pressSequentially('12');
    const typed = await inBox();
    // Text arriving all at once at the caret, as a paste or the keyboard's SMS suggestion delivers it — here on the two digits typed.
    await beta.keyboard.insertText('Your JustDrivers code is 482 913');
    const pasted = await inBox();
    // …and with the caret before, or between, the digits typed.
    const pastedAt = async (digits, caret) => {
      await beta.locator('#apply-code').fill(digits);
      await beta.locator('#apply-code').evaluate((el, at) => el.setSelectionRange(at, at), caret);
      await beta.keyboard.insertText('482913');
      return inBox();
    };
    const before = await pastedAt('48', 0);
    const between = await pastedAt('111111', 3);
    await beta.locator('#apply-code').press('Backspace');
    const backspaced = await inBox();
    check(typed === '12' && pasted === '482913' && before === '482913' && between === '482913' && backspaced === '48291' && await beta.getAttribute('#apply-code', 'autocomplete') === 'one-time-code',
      `N05: typed digits go in as they come (${typed}), a code pasted on them lands whole, in their place (${pasted}), wherever the caret was (${before}, ${between}), Backspace takes the last off (${backspaced}); SMS autofill on`);
    await beta.screenshot({ path: path.join(SHOTS, 'contact-apply-code.png') });
    await beta.locator('#apply-code').fill('');
    await enterCode(beta, applyDialog, '#apply-code', '+919870871324', true, EN.verifyInd);
    check(await applyDialog.getByText(EN.sentInd).waitFor({ timeout: 10000 }).then(() => true).catch(() => false), `B03: "${EN.sentInd}"`);
    await beta.screenshot({ path: path.join(SHOTS, 'contact-apply-sent.png') });
    const bRow = (await download(dev, 'buddies')).at(-1) || [];
    check(bRow.slice(2, 10).join('; ') === `Voiku Zavadschi; +919870871324; VNS8893; Mohali; Yes; Yes; ${CONSENT_VERSION}; English`,
      `partner application: saved with the verified phone, the consent, its version (${CONSENT_VERSION}) and the language (${bRow.slice(2, 10).join('; ')})`);
    await beta.getByRole('button', { name: EN.done }).click();
    check(await beta.getByRole('dialog').count() === 0 && new URL(beta.url()).hash === '', 'closing the form leaves a plain /contact/ URL');

    // A driver agency, in Hindi, through the band's own button. The form opens again empty (N9).
    await beta.locator('.rb-buddyband').getByRole('button', { name: 'हिंदी' }).click();
    check((await beta.locator('.rb-buddyband h2').textContent()) === HI.bandTitle && (await beta.locator('footer [data-rb-apply]').textContent()) === HI.footerLink,
      'back to Hindi from the band (its हि button, named हिंदी): the band follows; the footer\'s link was Hindi all along');
    await beta.locator('.rb-buddyband').getByRole('button', { name: new RegExp(HI.applyBtn) }).click();
    check(await dialogTitle() === HI.titleInd && await beta.inputValue('#apply-name') === '' && await beta.inputValue('#apply-phone') === ''
      && await beta.inputValue('#apply-licence') === '' && !(await beta.isChecked('#apply-consent')),
      'N9: after Done, the next application starts empty, consent unticked, in the language chosen');
    await beta.getByRole('radio', { name: new RegExp(HI.agTitle) }).click();
    check(await beta.waitForSelector('#apply-agency', { timeout: 5000 }).then(() => true).catch(() => false) && !(await beta.$('#apply-licence')) && await dialogTitle() === HI.titleAg,
      'choosing the driver agency swaps in the agency fields and its title');
    await beta.fill('#apply-agency', 'Tricity Drivers');
    await beta.fill('#apply-name', 'Gurpreet Kaur');
    await beta.fill('#apply-phone', '9811122233');
    await beta.fill('#apply-city', 'Panchkula');
    await applyDialog.getByText('6–20', { exact: true }).click();
    await beta.fill('#apply-email', 'ops@tricitydrivers.in');
    await beta.fill('#apply-gstin', '03ABCDE1234F1Z');
    await beta.locator('#apply-email').click(); // leaving the GSTIN says what is wrong with it (and moves the form down a line)
    await beta.locator('#apply-consent').check();
    const gErr = await applyDialog.locator('.rb-error-msg').allTextContents();
    check(gErr.join() === HI.err.gstin && await applyDialog.getByRole('button', { name: HI.getOtp }).isDisabled(),
      `agency: a GSTIN a character short is flagged as it is left, in Hindi, and Get OTP stays greyed (${gErr.join(' | ')})`);
    const agConsent = (await applyDialog.locator('label:has(#apply-consent)').textContent()).replace(/\s+/g, ' ').trim();
    check(agConsent === `${HI.consentAg} ${HI.agreeA} ${HI.privacy} ${HI.and} ${HI.terms}${HI.agreeB}`, `the agency's consent, in Hindi ("${agConsent}")`);
    await beta.fill('#apply-gstin', '03ABCDE1234F1Z5');
    await applyDialog.getByRole('button', { name: HI.getOtp }).click();
    check(!!(await beta.waitForSelector('#apply-code', { timeout: 10000 }).catch(() => null)) && await applyDialog.getByText(HI.codeSent('233')).count() === 1
      && await applyDialog.locator('label[for="apply-code"]').textContent() === HI.codeLabel,
      `agency application: a code goes to the number ("${HI.codeSent('233')}"), the code box named in Hindi ("${HI.codeLabel}")`);
    await beta.screenshot({ path: path.join(SHOTS, 'contact-agency-code.png') });
    await enterCode(beta, applyDialog, '#apply-code', '+919811122233', false, HI.verifyAg);
    check(await applyDialog.getByText(HI.sentAg).waitFor({ timeout: 10000 }).then(() => true).catch(() => false), `B03: the agency's own confirmation ("${HI.sentAg}")`);
    await beta.screenshot({ path: path.join(SHOTS, 'contact-agency-sent.png') });
    const aRow = (await download(dev, 'agencies')).at(-1) || [];
    check(aRow.slice(2, 13).join('; ') === `Tricity Drivers; Gurpreet Kaur; +919811122233; Panchkula; 6–20; ops@tricitydrivers.in; 03ABCDE1234F1Z5; Yes; Yes; ${CONSENT_VERSION}; Hindi`,
      `agency application: saved in agencies.csv with the verified phone, the consent, its version and the language (${aRow.slice(2, 13).join('; ')})`);
    await beta.getByRole('button', { name: HI.done }).click();
    // The footer's "पार्टनर बनें" opens the form in place.
    await beta.locator('footer').getByRole('link', { name: HI.footerLink }).click();
    check(await beta.getByRole('dialog').waitFor({ timeout: 5000 }).then(() => true).catch(() => false) && new URL(beta.url()).pathname === '/contact/',
      `the footer's "${HI.footerLink}" opens the form in place`);
    await beta.keyboard.press('Escape');
    // Leaving sends what the page still holds for the analytics (a closed tab never says goodbye).
    await beta.goto('about:blank');
    await beta.close();

    // DS03: the city pages. One layout; each city's own copy, trips, tips and pickups (src/cities/cities.mjs); the trips'
    // distances, drive times and "From" fares from what Google gave the live estimator (routes.json) and the fare engine.
    const measured = measuredRoutes(JSON.parse(readFileSync(path.join(HERE, '..', 'src', 'cities', 'routes.json'), 'utf8')));
    const cityPage = await ctx.newPage();
    cityPage.on('pageerror', (e) => errors.push('PAGEERROR city ' + String(e).slice(0, 200)));
    cityPage.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 200)); });
    const texts = (sel) => cityPage.$$eval(sel, (els) => els.map((e) => e.textContent.replace(/\s+/g, ' ').trim()));
    for (const c of CITIES) {
      const copy = CITY_PAGES[c.slug];
      await cityPage.goto(`${ORIGIN}/${c.slug}/`, { waitUntil: 'networkidle' });
      await cityPage.waitForSelector('header select', { timeout: 30000 });
      const want = cityRoutes(c.slug, measured);
      const cards = await cityPage.$$eval('.rb-route', (as) => as.map((a) => [
        a.querySelector('.rb-route__name').textContent, a.querySelector('.rb-route__type').textContent, a.querySelector('.rb-route__meta').textContent,
        a.querySelector('.rb-route__from').textContent, a.querySelector('.rb-route__line').textContent, a.getAttribute('href'), a.getAttribute('aria-label')].join(' | ')));
      const wantCards = want.map((r) => [r.dest, r.type, r.meta, `From ${r.from}`, r.line, r.href, r.aria].join(' | '));
      check(JSON.stringify(cards) === JSON.stringify(wantCards), `${c.name}: the four trips, measured and priced (${want.map((r) => `${r.dest} ${r.meta.replace(' · ', ', ')} from ${r.from}`).join('; ')})`);
      const tips = await cityPage.$$eval('.rb-tip', (as) => as.map((a) => `${a.querySelector('h3').textContent} | ${a.querySelector('p').textContent} | ${a.getAttribute('href')}`));
      check(JSON.stringify(tips) === JSON.stringify(cityTips(c.slug, measured).map((t) => `${t.title} | ${t.body} | ${t.href}`)), `${c.name}: the tips, their drive times filled in, each linked to its trip`);
      const head = {
        title: await cityPage.title(),
        h1: (await cityPage.locator('h1').textContent()).trim(),
        canonical: await cityPage.getAttribute('link[rel="canonical"]', 'href'),
        crumbs: (await texts('.rb-crumbs li')).join(' '),
        home: await cityPage.getAttribute('.rb-crumbs a', 'href'),
        chips: (await texts('.rb-localities li')).join(','),
        nearby: await cityPage.$$eval('.rb-nearby a', (as) => as.map((a) => a.getAttribute('href')).join(',')),
        city: await cityPage.inputValue('header select'),
        band: (await cityPage.locator('.rb-buddyband h2').textContent()).trim(),
        terms: await cityPage.getAttribute('.rb-farenote a', 'href'),
        estimate: await cityPage.getAttribute('.rb-cityhero__ctas a', 'href'),
        beta: await cityPage.locator('header .rb-beta').count(),
        whatsapp: await cityPage.getAttribute('.rb-buddyband a[data-rb-wa="city_buddy_band"]', 'href'),
      };
      const wantHead = {
        title: cityTitle(c.slug), h1: copy.h1, canonical: `https://justdrivers.in/${c.slug}/`, crumbs: `Home › ${copy.name}`, home: '/',
        chips: copy.localities.join(','), nearby: copy.nearby.map((n) => `/${n}/`).join(','), city: c.slug, band: HI.bandTitle,
        terms: '/terms/', estimate: `/estimate/?city=${c.slug}`, beta: 1, whatsapp: chat(HI),
      };
      const off = Object.keys(wantHead).filter((k) => head[k] !== wantHead[k]);
      check(!off.length, `${c.name}: "${head.title}", its own h1, canonical, breadcrumb, pickups, nearby areas, its name in the city menu, the beta tag, the partner band in Hindi with its WhatsApp button${off.length ? ` — differs in ${off.map((k) => `${k}: ${JSON.stringify(head[k])} vs ${JSON.stringify(wantHead[k])}`).join('; ')}` : ''}`);
      if (c.slug === 'chandigarh') await cityPage.screenshot({ path: path.join(SHOTS, 'city-chandigarh.png'), fullPage: true });
    }
    // Each page's text is its own: no city's page reads like another's (not doorway pages).
    const leads = await Promise.all(CITIES.map(async (c) => (await (await fetch(`${dev.base}/${c.slug}/`)).text()).match(/<p class="rb-cityhero__intro">([^<]+)</)?.[1]));
    check(new Set(leads).size === CITIES.length && leads.every(Boolean), 'each city page has its own intro');
    // The city menu goes to the city chosen, and says so to the analytics.
    await cityPage.goto(`${ORIGIN}/chandigarh/`, { waitUntil: 'networkidle' });
    await cityPage.waitForSelector('header select', { timeout: 30000 });
    await cityPage.selectOption('header select', 'mohali');
    await cityPage.waitForURL('**/mohali/', { timeout: 15000 }).catch(() => {});
    check(new URL(cityPage.url()).pathname === '/mohali/' && await cityPage.inputValue('header select') === 'mohali', `the city menu goes to the city chosen (${new URL(cityPage.url()).pathname})`);
    // Other spellings of an address: the city's page, for good.
    await cityPage.goto(`${ORIGIN}/New-Chandigarh`, { waitUntil: 'load' });
    check(new URL(cityPage.url()).pathname === '/new-chandigarh/' && (await cityPage.locator('h1').textContent()).includes('New Chandigarh'), `/New-Chandigarh opens /new-chandigarh/ (${new URL(cityPage.url()).pathname})`);
    // The footer's Cities: Chandigarh, Mohali and Panchkula; the nearby areas only in the city menu (DS02).
    const cityFoot = await cityPage.$$eval('footer nav[aria-label="Cities"] a', (as) => as.map((a) => `${a.textContent}=${a.getAttribute('href')}`).join(', '));
    check(cityFoot === 'Chandigarh=/chandigarh/, Mohali=/mohali/, Panchkula=/panchkula/', `DS02: the footer's Cities column (${cityFoot})`);
    // A phone: the menu beside the logomark (the wordmark makes room), and no sideways scrolling.
    await cityPage.setViewportSize({ width: 360, height: 800 });
    await cityPage.goto(`${ORIGIN}/new-chandigarh/`, { waitUntil: 'networkidle' });
    await cityPage.waitForSelector('header select', { timeout: 30000 });
    const cityNarrow = await cityPage.evaluate(() => ({
      wide: document.documentElement.scrollWidth,
      word: getComputedStyle(document.querySelector('header .rb-brand__word')).display,
      select: Math.round(document.querySelector('header select').getBoundingClientRect().height),
      text: document.querySelector('header select').selectedOptions[0].textContent,
    }));
    check(cityNarrow.wide <= 360 && cityNarrow.word === "none" && cityNarrow.select >= 44 && cityNarrow.text === "New Chandigarh",
      `at 360px: no sideways scrolling (${cityNarrow.wide}px), the wordmark makes room, the 44px city menu reads "${cityNarrow.text}"`);
    await cityPage.screenshot({ path: path.join(SHOTS, 'city-new-chandigarh-phone.png'), fullPage: true });
    await cityPage.setViewportSize({ width: 1280, height: 1000 });

    // A trip card opens the estimator on that trip: its type, the city's pickup point and the destination, looked up
    // with Google as the visitor's own choice would be; the dates the visitor's to pick. At 9 AM its fare is the card's.
    await cityPage.goto(`${ORIGIN}/chandigarh/`, { waitUntil: 'networkidle' });
    const delhi = cityRoutes('chandigarh', measured).find((r) => r.id === 'delhi');
    await cityPage.locator('.rb-route', { hasText: 'Delhi' }).click();
    await cityPage.waitForURL('**/estimate/**', { timeout: 15000 }).catch(() => {});
    await cityPage.waitForSelector('#rb-destination', { timeout: 30000 });
    await cityPage.waitForFunction(() => !document.querySelector('.rb-place__busy'), null, { timeout: 30000 }).catch(() => {});
    const linked = {
      url: new URL(cityPage.url()).search,
      pickup: await cityPage.inputValue('#rb-pickup'),
      dest: await cityPage.inputValue('#rb-destination'),
      oneWay: await cityPage.getAttribute('[data-rb-trip="one"]', 'aria-pressed'),
      date: await cityPage.inputValue('#rb-pickup-date'),
      hint: await cityPage.locator('.rb-hint').textContent().catch(() => ''),
      off: await cityPage.getByRole('button', { name: 'Get Estimate' }).isDisabled(),
    };
    check(linked.url === delhi.href.slice('/estimate/'.length) && linked.pickup === 'Sector 17, Chandigarh' && /^Delhi/.test(linked.dest) && linked.oneWay === 'true'
      && linked.date === '' && linked.off && linked.hint === 'Pick the pickup date.',
      `a card opens the estimator on its trip: One Way, "${linked.pickup}" → "${linked.dest}", no date yet (${linked.hint})`);
    await cityPage.fill('#rb-pickup-date', istDay(14));
    await setTime(cityPage, '09:00');
    const fromCard = await estimateAndCompare(cityPage, 'Chandigarh → Delhi, from the city page');
    const cardFare = (await cityPage.locator('[data-testid="fare-estimate"]').textContent()).trim();
    check(cardFare === delhi.from, `…and at 9 AM its fare is the card's "From ${delhi.from}" (${cardFare}, ${fromCard.inputs.distanceKm.toFixed(1)} km)`);
    const routeHead = (await cityPage.locator('.rb-result__route').textContent()).trim();
    check(routeHead === 'Sector 17 → Delhi' && await cityPage.locator('.rb-tiles').count() === 1, `DS05: the result's heading is the route only ("${routeHead}"); the trip type and days are the sections under the map`);
    await cityPage.screenshot({ path: path.join(SHOTS, 'city-to-estimate.png'), fullPage: true });
    // Leaving sends what the page still holds for the analytics (a closed tab never says goodbye).
    await cityPage.goto('about:blank');
    await cityPage.close();

    // The standalone pages wear the main site's header: same parts in the same
    // places as Home's, at desktop and phone widths, open menu included; only
    // the current page differs.
    const STANDALONE = ['/estimate/', '/about/', '/contact/'];
    for (const width of [1280, 390]) {
      const pages = {};
      for (const url of ['/', ...STANDALONE]) {
        const p = await ctx.newPage();
        await p.setViewportSize({ width, height: 900 });
        await p.goto(`${ORIGIN}${url}`, { waitUntil: 'networkidle' });
        await p.waitForSelector('header nav', { state: 'attached', timeout: 30000 });
        await p.evaluate(() => document.fonts.ready);
        pages[url] = { p, geo: await p.evaluate(headerGeometry) };
      }
      const b = pages['/'].geo;
      for (const url of STANDALONE) {
        const e = pages[url].geo;
        const diff = Object.keys(b).filter((k) => k !== 'current' && JSON.stringify(b[k]) !== JSON.stringify(e[k]));
        check(!diff.length, `at ${width}px the ${url} header matches Home's${diff.length ? ` — differs in ${diff.map((k) => `${k}: ${JSON.stringify(b[k])} vs ${JSON.stringify(e[k])}`).join('; ')}` : ''}`);
      }
      const est = pages['/estimate/'].p;
      if (width === 1280) {
        const current = ['/', ...STANDALONE].map((u) => pages[u].geo.current);
        check(JSON.stringify(current) === JSON.stringify(['Home', null, 'About', 'Contact']), `…the page shown is underlined: Home, nothing on /estimate/, About, Contact (${current.join(', ')})`);
        for (const url of STANDALONE) {
          const hrefs = await pages[url].p.$$eval('header nav a', (as) => as.map((a) => `${a.textContent.trim()}=${a.getAttribute('href')}`).join(' '));
          check(hrefs === 'Home=/ About=/about/ Contact=/contact/', `${url}: header links lead to the main site, no "Estimate Fare" or How It Works (${hrefs})`);
        }
        await est.screenshot({ path: path.join(SHOTS, 'estimate-header.png'), clip: { x: 0, y: 0, width, height: 90 } });
      } else {
        for (const { p } of Object.values(pages)) {
          await p.locator('header').getByRole('button', { name: 'Menu' }).click();
          // The menu fades up over 250ms; measure where it settles.
          await p.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running'), null, { timeout: 5000 }).catch(() => {});
        }
        const bm = await pages['/'].p.evaluate(menuGeometry);
        for (const url of STANDALONE) {
          const em = await pages[url].p.evaluate(menuGeometry);
          check(!!em && JSON.stringify(bm) === JSON.stringify(em), `${url}: the phone menu matches Home's (${(em || []).map((x) => x.split('@')[0]).join(', ')})`);
        }
        await est.screenshot({ path: path.join(SHOTS, 'estimate-menu.png') });
        await est.keyboard.press('Escape');
        check(!(await est.evaluate(menuGeometry)), 'Escape closes it');
        await est.locator('header').getByRole('button', { name: 'Menu' }).click();
        await est.locator('.rb-menu').getByRole('link', { name: 'About' }).click();
        await est.waitForURL('**/about/', { timeout: 15000 }).catch(() => {});
        check(new URL(est.url()).pathname === '/about/' && !!(await est.waitForSelector('.rb-hero h1', { timeout: 30000 }).catch(() => null)), 'its About link opens /about/');
        await pages['/about/'].p.screenshot({ path: path.join(SHOTS, 'about-menu.png') });
      }
      for (const { p } of Object.values(pages)) await p.close();
    }

    // Phone width: the pages as a visitor on a phone sees them.
    for (const url of ['/', '/about/', '/contact/', '/chandigarh/']) {
      const m = await ctx.newPage();
      await m.setViewportSize({ width: 390, height: 844 });
      await m.goto(`${ORIGIN}${url}`, { waitUntil: 'networkidle' });
      await m.evaluate(() => document.fonts.ready);
      const wide = await m.evaluate(() => document.documentElement.scrollWidth);
      check(wide <= 390, `${url} fits a 390px phone without sideways scrolling (${wide}px)`);
      await m.screenshot({ path: path.join(SHOTS, `${url.replaceAll('/', '') || 'home'}-mobile.png`), fullPage: true });
      await m.close();
    }

    // Analytics: this whole run, as /admin counts it. Pages send beacons as
    // they go and when they close; give the last ones a moment to land.
    await new Promise((r) => setTimeout(r, 3000));
    const adminCtx = await browser.newContext({ viewport: { width: 1280, height: 900 }, httpCredentials: { username: 'admin', password: ADMIN_PASSWORD } });
    try {
      const a = await adminCtx.newPage();
      a.on('pageerror', (e) => errors.push('PAGEERROR /admin ' + String(e).slice(0, 200)));
      a.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 200)); });
      await a.goto(`${dev.base}/admin?days=7`, { waitUntil: 'load' });
      const text = (await a.evaluate(() => document.body.innerText)).replace(/\s+/g, ' ');
      check(/Visitors 1 /.test(text), `the run counts as one visitor (${text.match(/Visitors [^A-Z]*/)?.[0]})`);
      check(new RegExp(`Fares shown ${faresShown} `).test(text), `every fare shown is counted (${faresShown}; ${text.match(/Fares shown [^A-Z]*/)?.[0]})`);
      check(/Waitlist signups 4 /.test(text) && /Driver applications 1 /.test(text) && /Agency applications 1 /.test(text), 'signups and applications, counted from the lists (a vote alone is not a signup)');
      check(text.includes('JustDrivers admin') && await a.title() === 'JustDrivers admin' && !/RideBuddy|Buddy/.test(text), `/admin says JustDrivers, and drivers and partners, never Buddies (${text.match(/[^ ]*Buddy[^ ]*/)?.[0] || 'none'})`);
      check(/👍 The fare works 0 👎 It doesn’t 1/.test(text), `the fare feedback (${text.match(/👍 The fare works.{0,30}/)?.[0]})`);
      check(/Saw a fare \d+% of the step before 1 Joined the waitlist there \d+% of the step before 1 /.test(text), 'the estimator funnel reaches the waitlist');
      check(/Partner recruitment/.test(text) && /Opened the application 1 Sent it 100% of the step before 1 /.test(text), 'Partner recruitment: opened from the shared #apply link, then sent');
      check(/Shimla \d/.test(text) && /Kasauli \d/.test(text), `destinations priced (${text.match(/Destinations .{0,60}/)?.[0]})`);
      const mistyped = storedBeacons(dev.dir).split('\n').filter(Boolean).flatMap((l) => JSON.parse(l)).filter((e) => e.n === 'phone_invalid').map((e) => `${e.p} ${e.d?.form}`);
      check(text.includes('Mistyped phone number (a sign-up form) 3') && text.includes('Mistyped phone number (partner application) 1'),
        `mistyped numbers, per PRD 10.2 form (${text.match(/Mistyped phone number \([^)]*\) \d+/g)?.join(', ')}; stored: ${mistyped.join(', ')})`);
      check(/Get Estimate Estimate · estimate form \d/.test(text) && /place suggestion Estimate · estimate form \d/.test(text), 'clicks by label and place; suggestions counted without their text');
      check(text.includes('One-time code not confirmed (under an estimate: wrong code) 1'), `a wrong code shows under Problems, by source (${text.match(/One-time code not confirmed[^)]*\) \d+/g)?.join(', ')})`);
      check(text.includes('Under 40 km: ') , `the 40 km refusal shows among the refused places (${text.match(/Under 40 km: [^0-9]*\d+/)?.[0]})`);
      await a.hover('#daily .col:last-child');
      const tip = (await a.locator('#daily .tip').textContent()).trim();
      check(/^1 visitor\d+ page views/.test(tip), `hovering a day shows its numbers ("${tip}")`);
      await a.screenshot({ path: path.join(SHOTS, 'admin.png'), fullPage: true });
      await a.setViewportSize({ width: 390, height: 844 });
      await a.screenshot({ path: path.join(SHOTS, 'admin-mobile.png'), fullPage: true });
    } finally {
      await adminCtx.close();
    }
    // Privacy: the analytics hold no phone numbers, names, licences or addresses.
    const stored = storedBeacons(dev.dir);
    const vids = beaconVisitorIds(dev.dir);
    check(vids.length === 1 && /^[a-z0-9]{12,40}$/.test(vids[0]), `every beacon of the run carries the one visitor_id (${vids.join(', ')})`);
    const sessions = beaconColumn(dev.dir, 'session_id');
    check(sessions.length === 1 && /^[a-z0-9]{12,40}$/.test(sessions[0]), `W10: every beacon carries the session, one for this run (${sessions.join(', ')})`);
    const codes = stub.messages.map((m) => m.code).filter(Boolean);
    const leaks = ['98708', '71324', '7911', '98111', '81112', 'Voiku', 'VNS8893', 'Gurpreet', 'Tricity Drivers', 'tricitydrivers', '03ABCDE', 'usually pay', pinned, pinned.split(',').slice(0, 2).join(','), ...codes].filter((x) => x && stored.includes(x));
    check(stored.includes('estimate_completed') && codes.length >= 6 && !leaks.length,
      `analytics store no phone numbers, one-time codes, names, licences, agency details, comments or addresses (${leaks.join(', ') || 'none found'})`);
    // The new moments (website changes v2): the city menu, the partner flow's language, the language an application was sent in, the city page a trip came from.
    const storedEvents = stored.split('\n').filter(Boolean).flatMap((l) => JSON.parse(l));
    const eventsNamed = (n) => storedEvents.filter((e) => e.n === n);
    const buddyLangs = eventsNamed('buddy_language_changed').map((e) => e.d?.language).sort().join();
    const buddySent = eventsNamed('buddy_interest_submitted').map((e) => `${e.d?.type}:${e.d?.language}`).sort().join();
    const citySwitched = eventsNamed('city_switched').map((e) => `${e.d?.from}→${e.d?.to}`).join();
    const openedFrom = eventsNamed('estimator_opened').filter((e) => e.d?.city).map((e) => `${e.d.city}:${e.d.entry}`).join();
    const waClicks = eventsNamed('buddy_whatsapp_clicked').map((e) => `${e.d?.source}:${e.d?.page}:${e.d?.language}`).join();
    check(waClicks === 'apply_form:contact:en' && !stored.includes('9056245656'), `analytics: buddy_whatsapp_clicked says where, and not the number (${waClicks})`);
    check(buddyLangs === 'en,hi' && buddySent === 'agency:hi,individual:en' && citySwitched === 'chandigarh→mohali' && openedFrom === 'chandigarh:one',
      `analytics: buddy_language_changed (${buddyLangs}), buddy_interest_submitted with its language (${buddySent}), city_switched (${citySwitched}), estimator_opened from a city page (${openedFrom})`);

    if (blocked.length) console.log(`  note: ${new Set(blocked).size} host path(s) unreachable from this sandbox and aborted: ${[...new Set(blocked.map((u) => new URL(u).host))].join(', ')}`);
    // Through the sandbox proxy, Google's abuse detection answers some batched
    // tile requests with its "Sorry..." interstitial (403) — the proxy's shared
    // egress IP, not the key: single tiles succeed and real visitors fetch
    // tiles from their own address. Not a finding when replaying via the proxy.
    const tileSorry = (e) => process.env.HTTPS_PROXY && /^HTTP 403 https:\/\/maps\.googleapis\.com\/maps\/vt\?/.test(e);
    const sorries = errors.filter(tileSorry).length;
    if (sorries) console.log(`  note: ${sorries} batched tile request(s) got Google's rate-limit interstitial via the sandbox proxy (ignored)`);
    // Google's own internal Maps RPCs (map viewport/attribution info) now and then
    // answer 5xx through the proxy — Google's side, not the key (which fails 403) or this page.
    const googleRpc = (e) => process.env.HTTPS_PROXY && /^HTTP 5\d\d https:\/\/maps\.googleapis\.com\/\$rpc\//.test(e);
    const rpcs = errors.filter(googleRpc).length;
    if (rpcs) console.log(`  note: ${rpcs} internal Google Maps RPC(s) answered 5xx via the sandbox proxy (ignored)`);
    // The forms' 400s are the refusals this run provokes on purpose (the GSTIN a character short).
    // …and the route lookup cut off on purpose (the error screen), which Google's script logs.
    const provoked = (e) => /^HTTP 400 \S+\/api\/(waitlist|buddy)$/.test(e) || /DIRECTIONS_ROUTE: UNKNOWN_ERROR/.test(e);
    const real = errors.filter((e) => !tileSorry(e) && !googleRpc(e) && !provoked(e) && !/deprecat|google\.maps\.Marker|image-slots\.state\.json|Marker is deprecated|gstatic\.com|fonts\.googleapis|ERR_CONNECTION|Failed to load resource/i.test(e));
    check(real.length === 0, `no console/page/HTTP errors (${real.length})`);
    real.forEach((e) => console.log('     ', e));

    // Every page: Indian English, its own title and description, a canonical address on the bare domain, the sharing image.
    const heads = [];
    for (const url of ['/', '/estimate/', '/about/', '/contact/', ...CITIES.map((c) => `/${c.slug}/`)]) {
      const html = await (await fetch(`${dev.base}${url}`)).text();
      const title = html.match(/<title>([^<]+)<\/title>/)?.[1];
      const desc = html.match(/<meta name="description" content="([^"]+)"/)?.[1];
      check(html.includes('<html lang="en-IN">') && !!title && !!desc && html.includes(`<link rel="canonical" href="https://justdrivers.in${url}">`)
        && html.includes('content="https://justdrivers.in/shared/img/og.jpg"') && !html.includes('ridebuddy.co.in') && html.includes('apple-touch-icon'),
        `${url}: lang en-IN, "${title}", a description, canonical https://justdrivers.in${url}, sharing image and icons, nothing on ridebuddy.co.in`);
      heads.push(title, desc);
    }
    check(new Set(heads).size === heads.length, 'titles and descriptions differ page to page');
    for (const img of ['/shared/img/og.jpg', '/shared/img/favicon-32.png', '/shared/img/apple-touch-icon.png', '/sitemap.xml']) {
      check((await fetch(`${dev.base}${img}`)).status === 200, `${img} is served`);
    }
    // The legal pages (W09): placeholders until Legal's text, out of search results and the sitemap meanwhile.
    const sitemap = await (await fetch(`${dev.base}/sitemap.xml`)).text();
    check(CITIES.every((c) => sitemap.includes(`<loc>https://justdrivers.in/${c.slug}/</loc>`)) && !sitemap.includes('ridebuddy.co.in')
      && (await (await fetch(`${dev.base}/robots.txt`)).text()).includes('Sitemap: https://justdrivers.in/sitemap.xml'),
      'DS03: the six city pages are in the sitemap, every address on justdrivers.in, and robots.txt names it');
    for (const [url, h1] of [['/privacy/', 'Privacy Policy'], ['/terms/', 'Terms of Use'], ['/partner/terms/', 'Partner Terms of Use']]) {
      const res = await fetch(`${dev.base}${url}`);
      const html = await res.text();
      check(res.status === 200 && html.includes(`<h1 class="rb-h1">${h1}</h1>`) && html.includes('<meta name="robots" content="noindex">')
        && html.includes('Version: to come · Effective date: to come') && html.includes('class="rb-footer"') && !sitemap.includes(url)
        && html.includes('mailto:support@justdrivers.in') && !/RideBuddy|Buddy|ridebuddy\.co\.in<\/a>/.test(html.replace(/<!--[\s\S]*?-->/g, '')),
        `W09: ${url} is served (200), "${h1}", with the version and date slots, the footer, support@justdrivers.in, kept out of search results and the sitemap`);
    }
    // The driver terms' address before the rename goes on to the new one, for good.
    for (const old of ['/buddy/terms/', '/buddy/terms', '/Buddy/Terms/?ref=sms']) {
      const res = await fetch(`${dev.base}${old}`, { redirect: 'manual' });
      const to = res.headers.get('location') || '';
      check(res.status === 301 && to === `/partner/terms/${old.includes('?') ? '?ref=sms' : ''}`, `${old} sends a 301 to ${to || '(nothing)'} (/partner/terms/, the query kept)`);
    }
    const appJs = await (await fetch(`${dev.base}/estimate/app.js`)).text();
    check(!/hourly_rate|commission_pct|gst_rate|promo_discount/.test(appJs) && /min_trip_km/.test(appJs), 'P07 (W05): the site\'s code carries no hourly_rate or other app-only rate; min_trip_km is in it');

    // A first visit, from a campaign link: the cookie notice, the attribution cookies, the parameters carried to the next page.
    const fresh = await browser.newContext({ viewport: { width: 390, height: 844 } });
    try {
      const f = await fresh.newPage();
      await f.goto(`${ORIGIN}/about/?utm_source=whatsapp&utm_medium=group&utm_campaign=launch&utm_term=drivers&utm_content=v2`, { waitUntil: 'load' });
      const notice = f.locator('#rb-cookie');
      check(await notice.waitFor({ timeout: 10000 }).then(() => true).catch(() => false) && /cookies/i.test(await notice.textContent()), 'a first visit sees the cookie notice');
      check(await notice.getByRole('link', { name: 'Privacy Policy' }).getAttribute('href') === '/privacy/', 'P06: the notice links the Privacy Policy');
      await f.screenshot({ path: path.join(SHOTS, 'cookie-notice.png') });
      // At the very end of a page, the footer's last links clear the notice (they can be tapped).
      const tappable = async () => f.evaluate(() => {
        window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' });
        const links = [...document.querySelectorAll('footer .rb-footer__col:last-child a')];
        return links.map((a) => { const b = a.getBoundingClientRect(); return a.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)); });
      });
      const under = [];
      for (const [width, height] of [[320, 568], [360, 640], [390, 844]]) {
        await f.setViewportSize({ width, height });
        under.push(...await tappable());
      }
      check(under.length === 9 && under.every(Boolean), `on phones of 320, 360 and 390px the notice covers none of the footer's last links (${under.filter(Boolean).length} of ${under.length} can be tapped)`);
      const jar = async () => Object.fromEntries((await fresh.cookies()).map((c) => [c.name, decodeURIComponent(c.value)]));
      let c = await jar();
      const ft = JSON.parse(c.rb_ft || '{}');
      check(/^[a-z0-9]{12,40}$/.test(c.visitor_id || '') && ft.utm_source === 'whatsapp' && ft.utm_medium === 'group' && ft.utm_campaign === 'launch'
        && ft.utm_term === 'drivers' && ft.utm_content === 'v2' && ft.landing_page === '/about/' && (await fresh.cookies()).find((k) => k.name === 'visitor_id')?.expires > Date.now() / 1000 + 360 * 86400,
        `the visitor_id cookie (12 months) and the first touch: all five utm values and the landing page (${c.rb_ft})`);
      await notice.getByRole('button', { name: 'OK' }).click();
      check(await f.locator('#rb-cookie').count() === 0 && await f.evaluate(() => getComputedStyle(document.querySelector('.rb-footer')).paddingBottom) === '32px', 'OK puts the notice away, and the room the footer kept for it');
      await f.locator('footer').getByRole('link', { name: 'Contact' }).click();
      await f.waitForURL('**/contact/**', { timeout: 15000 }).catch(() => {});
      const next = new URL(f.url());
      check(next.pathname === '/contact/' && next.searchParams.get('utm_source') === 'whatsapp' && next.searchParams.get('utm_content') === 'v2',
        `campaign parameters ride along on an internal link (${next.pathname}${next.search})`);
      check(await f.locator('#rb-cookie').count() === 0, '…and the notice stays away once said OK to');
      await f.goto(`${ORIGIN}/estimate/?internal=1&utm_source=other`, { waitUntil: 'load' });
      c = await jar();
      check(c.rb_internal === '1' && JSON.parse(c.rb_ft || '{}').utm_source === 'whatsapp', '?internal=1 marks the browser as the team\'s own; the first touch stays the first');
    } finally {
      await fresh.close();
    }

    // M7 (audit W10): a visit from a campaign link to a signup under an estimate.
    // The first touch, kept in the cookies from the landing page, is saved on the lead.
    const campaign = await browser.newContext({ viewport: { width: 1280, height: 1000 }, userAgent });
    try {
      await campaign.addCookies([{ name: 'rb_cookie_ok', value: '1', domain: HOST, path: '/' }]);
      await viaProxy(campaign);
      const m7 = await campaign.newPage();
      await m7.goto(`${ORIGIN}/?utm_source=test&utm_campaign=qa`, { waitUntil: 'load' });
      await m7.goto(`${ORIGIN}/estimate/`, { waitUntil: 'networkidle' });
      await m7.getByRole('button', { name: 'One Way' }).click();
      await pickPlace(m7, '#rb-pickup', 'Sector 17');
      await pickPlace(m7, '#rb-destination', 'Kasauli');
      await m7.fill('#rb-pickup-date', istDay(1));
      await m7.getByRole('button', { name: 'Get Estimate' }).click();
      await m7.waitForSelector('[data-testid="fare-estimate"]', { timeout: 30000 });
      await m7.fill('#rb-waitlist-phone', '9811100077');
      await m7.locator('label:has(#rb-waitlist-consent)').first().click();
      await m7.getByRole('button', { name: 'Join the Waitlist' }).click();
      await m7.waitForSelector('#rb-waitlist-code', { timeout: 10000 });
      await enterCode(m7, m7.locator('.rb-waitlist'), '#rb-waitlist-code', '+919811100077');
      await m7.waitForSelector('.rb-joined', { timeout: 10000 }).catch(() => {});
      const lead = (await download(dev, 'clients')).find((r) => r[2] === '+919811100077') || [];
      check(lead[3] === 'estimate' && lead[13] === 'test' && lead[15] === 'qa' && lead[19] === '/',
        `M7: a lead from ?utm_source=test&utm_campaign=qa, landing on /, keeps that first touch through /estimate/ to the signup (${[lead[3], lead[13], lead[15], lead[19]].join(', ')})`);
    } finally {
      await campaign.close();
    }

    // No 2Factor key on the server: no code can be sent, so the form says so and nothing saves.
    await dev.stop();
    const plain = await startDev({ port: PORT, password: ADMIN_PASSWORD });
    try {
      const off = await ctx.newPage();
      await off.goto(`${ORIGIN}/`, { waitUntil: 'networkidle' });
      await off.getByRole('button', { name: 'Join the Waitlist' }).first().click();
      const d = off.getByRole('dialog', { name: 'Join the waitlist' });
      await off.fill('#rb-wl-phone', '9811100031');
      await d.locator('label:has(#rb-wl-consent)').click();
      await d.getByRole('button', { name: 'Join the Waitlist' }).click();
      const said = await d.locator('[role="alert"]').first().textContent({ timeout: 10000 }).catch(() => '');
      check(said === 'Couldn’t send the code. Try again in a minute.' && await d.getByText(WAITLIST_JOINED).count() === 0 && !(await off.$('#rb-wl-code')),
        `no 2Factor key: the pop-up says the code couldn't be sent, and doesn't confirm ("${said}")`);
      const kept = (await download(plain, 'clients')).length;
      check(kept === 0, `no 2Factor key: nothing is saved (${kept} rows)`);
      await off.close();
    } finally {
      await plain.stop();
    }
  } finally {
    await browser.close();
    await dev.stop();
    await stub.close();
  }
  console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
