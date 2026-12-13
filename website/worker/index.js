/**
 * justdrivers.in — the Worker behind the static site.
 *
 * Cloudflare serves website/dist first; only requests no file matches reach
 * this code:
 *
 *   POST /api/waitlist   client waitlist (every page, /estimate/)    forms.js
 *   POST /api/feedback   👍/👎 on a fare at /estimate/                forms.js
 *   POST /api/buddy      "Apply to Drive": drivers and agencies       forms.js
 *                        (both phone forms save only after a         otp.js
 *                        one-time code, sent through 2Factor)
 *   POST /api/e          the site's own analytics (src/site.js)      analytics.js
 *   GET  /admin …        lists, analytics, downloads, behind a password  admin.js
 *   GET  /Chandigarh …   a city page's address spelt another way: 301 to its page
 *                        (/chandigarh/; src/cities/list.mjs)
 *   GET  /beta/          Home's address before it moved to /: 301 there (MOVED)
 *   GET  /buddy          the link for drivers: 301 to the partner application,
 *                        /contact/#apply (MOVED)
 *   GET  /buddy/terms/   the driver terms' address before the rename to
 *                        JustDrivers: 301 to /partner/terms/ (MOVED)
 *
 * Nothing is emailed: the lists and the analytics live in D1 (binding DB).
 * The tables create themselves on first use. See website/README.md.
 */
import { cityFromPath } from '../src/cities/list.mjs';
import { handleAdmin } from './admin.js';
import { ingest } from './analytics.js';
import { handleForm } from './forms.js';
import { json, plain } from './http.js';

const SAVE_FAILED = 'We couldn’t save that just now. Please try again.';

/** Pages that moved, by their old path (no trailing slash, lower case): where they live now, and the #part of the page to open. */
const MOVED = { '/beta': ['/'], '/buddy': ['/contact/', '#apply'], '/buddy/terms': ['/partner/terms/'] };

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    try {
      if (path === '/api/waitlist') return await handleForm(request, env, 'waitlist');
      if (path === '/api/feedback') return await handleForm(request, env, 'feedback');
      if (path === '/api/buddy') return await handleForm(request, env, 'buddy');
      if (path === '/api/e') return await ingest(request, env, ctx);
      if (path.startsWith('/api/')) return json(404, { ok: false, error: 'Not found.' });
      if (path === '/admin' || path.startsWith('/admin/')) return await handleAdmin(request, env, url, path);
    } catch (e) {
      console.error('worker error', e?.stack || e);
      return path.startsWith('/api/') ? json(500, { ok: false, error: SAVE_FAILED }) : plain(500, 'Something went wrong.');
    }
    const reading = request.method === 'GET' || request.method === 'HEAD';
    // A page that moved: to its new address, for good, the query along.
    const moved = reading && MOVED[path.toLowerCase()];
    if (moved) {
      const [to, part = ''] = moved;
      return new Response(null, { status: 301, headers: { Location: `${to}${url.search}${part}`, 'Cache-Control': 'public, max-age=3600' } });
    }
    // /Chandigarh, /new_chandigarh, /NewChandigarh/ …: the city page, for good. The query (a campaign's tags) goes along.
    const city = reading && cityFromPath(url.pathname);
    if (city && url.pathname !== `/${city}/`) {
      return new Response(null, { status: 301, headers: { Location: `/${city}/${url.search}`, 'Cache-Control': 'public, max-age=3600' } });
    }
    return env.ASSETS.fetch(request);
  },
};
