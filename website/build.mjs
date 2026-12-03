/**
 * Assembles dist/ — the directory Cloudflare serves.
 *
 *   dist/index.html      holding page, "Coming soon" (from src/)
 *   dist/beta/           Home (src/home): the site's home page while the root
 *                        says "Coming soon" — every page's logo and "Home" lead here
 *   dist/estimate/       the fare estimator: React page precompiled with esbuild
 *   dist/about/          About and Contact: static pages (src/about, src/contact),
 *   dist/contact/          with the closing band and footer filled in from src/shared
 *   dist/chandigarh/ …   the six city pages (src/cities): one layout, each city's own
 *                        copy, trips with measured distances and "From" fares
 *   dist/privacy/ …      the legal pages: /privacy/, /terms/, /partner/terms/
 *   dist/shared/         what those pages share: site.css, pages.js (their header,
 *                        pop-ups and forms), img/
 *   dist/_ds/            the design system (tokens + component bundle), shared
 *   dist/vendor/         React / ReactDOM, shared
 *
 * Every page is built from the JustDrivers Phase 1 design with the site's own
 * stylesheet and scripts. ../Webpage supplies the design system and the
 * photos; it is never modified. (Home used to be the design canvas itself,
 * compiled in the browser and patched on the way through; it is a static page
 * like the others now.)
 *
 * The fare rates come from rates.json at the repo root — the file the backend
 * reads — compiled into /estimate/ and the city pages, so a rate changes in one
 * place for every platform.
 *
 * Every page — holding page, Home, estimator, About, Contact, the city and
 * legal pages — also gets the site's own analytics, src/site.js, served as
 * /site.js.
 *
 * The scripts and stylesheet built here (VERSIONED) are asked for by their
 * content, "/site.js?v=<hash>": pages are checked with Cloudflare on every
 * visit and those files are kept a year (src/_headers), so a page always
 * arrives with the files built with it — never a cached page with a newer
 * script, or the other way round.
 *
 * The Google Maps browser key comes from GOOGLE_MAPS_BROWSER_KEY — a
 * git-ignored website/.env locally, a build variable on Cloudflare.
 */
import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { build as esbuild, transform } from 'esbuild';
import sharp from 'sharp';
import { bandHtml } from './src/shared/buddy.mjs';

const require = createRequire(import.meta.url);
const HERE = path.dirname(new URL(import.meta.url).pathname);
const SRC = path.join(HERE, 'src');
// The design system (_ds) and the photos (assets/).
const CANVAS = path.join(HERE, '..', 'Webpage');
const OUT = path.join(HERE, 'dist');
const BETA = path.join(OUT, 'beta');

// Where Home lives (src/home), until it moves to the root. Every page's logo,
// header and footer link here (__HOME__).
const HOME = '/beta/';
// The static pages built from src/<name>/index.html, beside the estimator.
const PAGES = ['about', 'contact', 'privacy', 'terms', 'partner/terms'];
// Source folders that are not copied as they are: each is built below.
const BUILT = ['home', 'estimate', 'shared', 'cities', ...PAGES];

// `exports` maps stop these packages resolving deep subpaths directly, so
// locate each package root via its package.json and join from there.
const pkgFile = (pkg, rel) =>
  path.join(path.dirname(require.resolve(`${pkg}/package.json`)), rel);

const REACT = pkgFile('react', 'umd/react.production.min.js');
const REACT_DOM = pkgFile('react-dom', 'umd/react-dom.production.min.js');

/** Every page loads the site's own analytics (src/site.js, served as /site.js). */
const SITE_SCRIPT = '<script src="/site.js" defer></script>';
function withSiteScript(html, what) {
  if (html.includes(SITE_SCRIPT)) return html;
  const out = html.replace(/<\/head>/i, `${SITE_SCRIPT}\n</head>`);
  if (out === html) throw new Error(`could not add /site.js to ${what}: no </head>`);
  return out;
}

// What the pages load that this build makes, by its path in dist/.
const VERSIONED = ['estimate/app.js', 'shared/pages.js', 'shared/site.css', 'site.js'];

/**
 * Every page in dist/ asks for VERSIONED by content: src="/site.js" becomes
 * src="/site.js?v=<hash of the file>". _headers keeps those files a year, so a
 * page that would still ask for one by its bare name fails the build.
 */
async function versionAssets() {
  const hashes = new Map();
  for (const file of VERSIONED) {
    hashes.set(`/${file}`, createHash('sha256').update(await readFile(path.join(OUT, file))).digest('hex').slice(0, 12));
  }
  for (const page of await htmlFiles(OUT)) {
    const file = path.join(OUT, page);
    const html = await readFile(file, 'utf8');
    const out = html.replace(/(src|href)="([^"?#]+)([^"]*)"/g, (all, attr, url, rest) => {
      if (!hashes.has(url)) return all;
      if (rest) throw new Error(`${page} asks for ${url}${rest}: build.mjs versions ${url} itself (versionAssets)`);
      return `${attr}="${url}?v=${hashes.get(url)}"`;
    });
    const bare = [...hashes.keys()].find((url) => out.includes(`${url}"`) || out.includes(`${url}'`));
    if (bare) throw new Error(`${page} asks for ${bare} where build.mjs can't version it (versionAssets)`);
    if (out !== html) await writeFile(file, out);
  }
}

/** Every .html file under `dir`, as paths relative to it. */
async function htmlFiles(dir, rel = '') {
  const found = [];
  for (const entry of await readdir(path.join(dir, rel), { withFileTypes: true })) {
    const name = path.join(rel, entry.name);
    if (entry.isDirectory()) found.push(...(await htmlFiles(dir, name)));
    else if (name.endsWith('.html')) found.push(name);
  }
  return found;
}

/**
 * A standalone page's HTML as served: the design system's folder and Home's
 * path filled in, each <!-- partial:name --> replaced by src/shared/name.html
 * (the closing band, the footer), the Contact page's partner band
 * (<!-- buddyband:contact -->, shared/buddy.mjs), and the analytics added.
 */
async function standalone(html, what, dsDir) {
  const filled = (await fillPartials(html.replaceAll('__DS_DIR__', `/_ds/${dsDir}`)))
    .replace('<!-- buddyband:contact -->', () => bandHtml('contact', 'Contact — Become a partner').replace(/\n/g, '\n  '));
  const out = withSiteScript(filled.replaceAll('__HOME__', HOME), what);
  if (/__[A-Z_]+__|<!-- (partial|buddyband):/.test(out)) throw new Error(`${what} has a placeholder build.mjs does not fill`);
  return out;
}

/** Each <!-- partial:name --> replaced by src/shared/name.html: the head's icons and sharing card, the closing band, the footer. */
async function fillPartials(html) {
  let out = html;
  for (const [marker, name] of [...out.matchAll(/<!-- partial:([a-z-]+) -->/g)]) {
    const part = (await readFile(path.join(SRC, 'shared', `${name}.html`), 'utf8')).trimEnd();
    out = out.replace(marker, () => part);
  }
  return out;
}

/**
 * The city pages' modules (src/cities: their copy and layout, priced by the
 * fare engine from rates.json), loaded through esbuild, which bundles the JSON
 * in. Imported straight, they would need a Node that reads JSON modules
 * (`with { type: 'json' }`: 18.20 / 20.10 and up), and Cloudflare's build
 * image may run an older one.
 */
async function loadCities() {
  const out = await esbuild({
    stdin: { contents: "export * from './cities.mjs';\nexport * from './page.mjs';\n", resolveDir: path.join(SRC, 'cities'), sourcefile: 'cities.entry.mjs', loader: 'js' },
    bundle: true, platform: 'node', format: 'esm', target: ['node16'], write: false, legalComments: 'none', logLevel: 'warning', plugins: [websiteRates],
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}

/** website/.env — KEY=VALUE lines. The process environment wins. */
async function loadEnv() {
  const file = path.join(HERE, '.env');
  if (!existsSync(file)) return;
  for (const line of (await readFile(file, 'utf8')).split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

function mapsKey() {
  const key = process.env.GOOGLE_MAPS_BROWSER_KEY || '';
  const ci = process.env.WORKERS_CI || process.env.CI;
  if (!key && ci) {
    throw new Error('GOOGLE_MAPS_BROWSER_KEY is not set. Add it under Workers → Settings → Build → Variables; the estimator cannot ship without it.');
  }
  if (!key) console.warn('  ! GOOGLE_MAPS_BROWSER_KEY not set — /estimate/ will build but Maps will not load (fine for the holding page).');
  return key;
}

/**
 * rates.json as the pages see it: the notes (keys starting "_") and the rates
 * only the backend uses — the app's Hourly rate, the commission, promo and GST
 * (rates.json `_app_only`) — are left out of the bundles. The engine never
 * reads them; test/parity.mjs, under Node, still sees the whole file.
 */
const APP_ONLY = ['hourly_rate', 'standard_commission_pct', 'promo_discount_pct', 'gst_rate_pct'];
const websiteRates = {
  name: 'website-rates',
  setup(b) {
    b.onLoad({ filter: /[\\/]rates\.json$/ }, async (args) => {
      const all = JSON.parse(await readFile(args.path, 'utf8'));
      const kept = Object.fromEntries(Object.entries(all).filter(([k]) => !k.startsWith('_') && !APP_ONLY.includes(k)));
      return { contents: JSON.stringify(kept), loader: 'json' };
    });
  },
};

async function main() {
  await loadEnv();
  const key = mapsKey();
  const { CITY_IMAGES, CITY_PAGES, cityPage, cityRoutes, cityTips, measuredRoutes } = await loadCities();

  await rm(OUT, { recursive: true, force: true });
  await mkdir(BETA, { recursive: true });

  // 1. Holding page, _headers, robots.txt, sitemap.xml, site.js.
  const built = BUILT.map((d) => path.join(SRC, d));
  await cp(SRC, OUT, { recursive: true, filter: (s) => !built.some((d) => s === d || s.startsWith(d + path.sep)) });
  const holding = path.join(OUT, 'index.html');
  await writeFile(holding, withSiteScript(await fillPartials(await readFile(holding, 'utf8')), 'the holding page'));
  const site = await transform(await readFile(path.join(SRC, 'site.js'), 'utf8'), { minify: true, target: 'es2019', legalComments: 'none' });
  await writeFile(path.join(OUT, 'site.js'), site.code);

  // 2. Shared React and the design system.
  await mkdir(path.join(OUT, 'vendor'), { recursive: true });
  await cp(REACT, path.join(OUT, 'vendor', path.basename(REACT)));
  await cp(REACT_DOM, path.join(OUT, 'vendor', path.basename(REACT_DOM)));
  await cp(path.join(CANVAS, '_ds'), path.join(OUT, '_ds'), { recursive: true });
  const dsDir = (await readdir(path.join(CANVAS, '_ds'))).find((d) => !d.startsWith('.'));
  if (!dsDir) throw new Error('no design system folder in ../Webpage/_ds');

  // 3. The estimator: HTML shell + esbuild bundle with the key compiled in.
  const jsx = {
    bundle: true, minify: true, format: 'iife', target: ['es2020'],
    jsx: 'transform', jsxFactory: 'React.createElement', jsxFragment: 'React.Fragment',
    define: { __HOME__: JSON.stringify(HOME) },
    legalComments: 'none', logLevel: 'warning', plugins: [websiteRates],
  };
  await mkdir(path.join(OUT, 'estimate'), { recursive: true });
  const shell = await standalone(await readFile(path.join(SRC, 'estimate', 'index.html'), 'utf8'), 'the estimator', dsDir);
  await writeFile(path.join(OUT, 'estimate', 'index.html'), shell);
  await esbuild({
    ...jsx,
    entryPoints: [path.join(SRC, 'estimate', 'app.jsx')],
    outfile: path.join(OUT, 'estimate', 'app.js'),
    define: { ...jsx.define, __GOOGLE_MAPS_BROWSER_KEY__: JSON.stringify(key) },
  });

  // 3a. Home (src/home), at /beta/ while the root says "Coming soon".
  await writeFile(path.join(BETA, 'index.html'), await standalone(await readFile(path.join(SRC, 'home', 'index.html'), 'utf8'), 'Home', dsDir));

  // 3b. About, Contact and the legal pages: static pages, and the script for
  //     their header, pop-ups and forms; the stylesheet they all share; the
  //     heroes in two sizes (most of our traffic is Indian mobile).
  for (const page of PAGES) {
    await mkdir(path.join(OUT, page), { recursive: true });
    const html = await standalone(await readFile(path.join(SRC, page, 'index.html'), 'utf8'), `the ${page} page`, dsDir);
    await writeFile(path.join(OUT, page, 'index.html'), html);
  }

  // 3c. The city pages (src/cities): their trips priced from routes.json, what
  //     Google measured from each city's pickup point (test/measure-routes.mjs).
  const measured = measuredRoutes(JSON.parse(await readFile(path.join(SRC, 'cities', 'routes.json'), 'utf8')));
  for (const slug of Object.keys(CITY_PAGES)) {
    const html = cityPage(slug, { routes: cityRoutes(slug, measured), tips: cityTips(slug, measured) });
    await mkdir(path.join(OUT, slug), { recursive: true });
    await writeFile(path.join(OUT, slug, 'index.html'), await standalone(html, `the ${slug} page`, dsDir));
  }
  const SHARED = path.join(OUT, 'shared');
  await mkdir(path.join(SHARED, 'img'), { recursive: true });
  await esbuild({ ...jsx, entryPoints: [path.join(SRC, 'shared', 'pages.jsx')], outfile: path.join(SHARED, 'pages.js') });
  const css = await transform(await readFile(path.join(SRC, 'shared', 'site.css'), 'utf8'), { loader: 'css', minify: true, legalComments: 'none' });
  await writeFile(path.join(SHARED, 'site.css'), css.code);
  for (const width of [800, 1360]) {
    await sharp(path.join(CANVAS, 'assets', 'family-departure.png')).resize({ width, withoutEnlargement: true })
      .webp({ quality: 80 }).toFile(path.join(SHARED, 'img', `family-departure-${width}.webp`));
  }
  for (const width of [800, 1376]) {
    await sharp(path.join(CANVAS, 'assets', 'hero-mountain-road.png')).resize({ width, withoutEnlargement: true })
      .webp({ quality: 80 }).toFile(path.join(SHARED, 'img', `home-hero-${width}.webp`));
  }
  // The city pages' photos (Home's trust photo too): the Home hero (16:10) and the driver (4:5), two widths each.
  for (const [img, ratio] of [[CITY_IMAGES.hero, 10 / 16], [CITY_IMAGES.trust, 5 / 4]]) {
    for (const width of img.widths) {
      await sharp(path.join(CANVAS, 'assets', img.file)).resize(width, Math.round(width * ratio), { fit: 'cover' })
        .webp({ quality: 80 }).toFile(path.join(SHARED, 'img', `${img.name}-${width}.webp`));
    }
  }
  // Every page's icons and sharing card (src/shared/head.html): the logomark as
  // PNGs for browsers that take no SVG icon, and the Home hero cropped to 1200×630.
  // The mark is a Trail Green box: the home-screen icon fills its square with
  // that green, and the phone rounds the corners itself.
  const mark = path.join(SRC, 'logomark.svg');
  await sharp(mark, { density: 300 }).resize(32, 32).png().toFile(path.join(SHARED, 'img', 'favicon-32.png'));
  await sharp(mark, { density: 300 }).resize(180, 180).flatten({ background: '#4A5C2F' })
    .png().toFile(path.join(SHARED, 'img', 'apple-touch-icon.png'));
  await sharp(path.join(CANVAS, 'assets', 'hero-mountain-road.png')).resize(1200, 630, { fit: 'cover' }).jpeg({ quality: 82 })
    .toFile(path.join(SHARED, 'img', 'og.jpg'));

  // 4. Every page asks for the scripts and stylesheet built with it, by content.
  await versionAssets();

  console.log(`Built dist/ (Maps key ${key ? 'present' : 'MISSING'})`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
