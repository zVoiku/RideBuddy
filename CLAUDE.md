# RideBuddy — developer guide

Cross-platform app for car owners to hire drivers to drive their own car.
The brand is now **JustDrivers** (renamed from RideBuddy, December 2026): the
website says JustDrivers and calls drivers "drivers" ("partners" when they
apply); the apps, the backend and this repository still say RideBuddy / Buddy.

- **Frontend:** React Native + Expo (Expo Router, SDK 54) in `frontend/` — the
  customer app (car owners booking a driver)
- **Partner app:** React Native + Expo (SDK 54) in `RideBuddy-partner/` — the
  driver-facing app ("Buddies"), talking to the same backend via `/api/driver/*`
- **Backend:** FastAPI + MongoDB (Motor) in `backend/` — serves both apps
- **Mocked for MVP:** OTP (real Twilio optional), payments, maps/driver matching
- Active development branch: `claude/epic-johnson-fo6eu5`

## Layout

```
backend/
  server.py            FastAPI app (auth, garage, bookings, driver auto-assign)
  requirements.txt     Full Emergent env (NOT all installable on public PyPI)
  requirements-dev.txt Lean, runnable subset actually used by server.py
  tests/test_ridebuddy.py  Integration tests (hit a running server)
  tests/test_driver.py     Integration tests for the /api/driver/* surface
frontend/
  app/                 Expo Router screens (login, otp, onboarding, home, booking/*)
  src/                 api client, theme, maps helpers, LiveMap (native) + LiveMap.web
RideBuddy-partner/     Driver app — self-contained Expo project, own package.json
  app/                 login, otp, (tabs)/*, trip/[id], nav/[id]
  src/                 api client, theme tokens, TripMap (native) + TripMap.web
  README.md            Lifecycle, privacy rules, and on-device run instructions
website/               the JustDrivers site at justdrivers.in (ridebuddy.co.in redirects there), on Cloudflare Workers (see website/README.md)
  build.mjs            builds dist/: holding page, Home (/beta/), /estimate/, /about/, /contact/, the city pages, the legal pages
  src/home, src/about, src/contact  static pages from the JustDrivers design; src/shared/ holds what they and
                       /estimate/ share (header, waitlist pop-up, partner form, code step, site.css, footer)
  src/shared/buddy.mjs the Hindi-first partner (driver) copy, language switch and band; WHATSAPP_NUMBER ('' hides WhatsApp)
  src/cities/          the six city pages (/chandigarh/ … /new-chandigarh/): copy, layout, routes.json
                       (Google's distances and times, re-measured by test/measure-routes.mjs)
  src/privacy, src/terms, src/partner/terms  legal placeholders (noindex) until Legal's text (/buddy/terms/ 301s to /partner/terms/)
  src/site.js          the site's own analytics, attribution cookies and cookie notice (added to every page)
  worker/              Worker script: forms (+ one-time codes) and analytics -> D1, /admin lists + dashboard
rates.json             Every fare rate (Rate Table v1.10) and the website's service area: read by the
                       backend and the website build (which leaves out the app-only rates)
scripts/capture.js     Playwright script: screenshots the whole flow (web build)
.claude/               SessionStart hook that installs deps + scaffolds .env
```

The partner app is a separate npm project: run `npm install` inside
`RideBuddy-partner/` (the SessionStart hook only installs `frontend/` + `backend/`).

## Fares

One engine, one rates file. `rates.json` holds every rate; `fare_breakdown` in
`backend/server.py` prices both apps' trips from it, and
`website/src/estimate/fare-engine.js` is its line-for-line port for the
website, built from the same file. To change a rate, edit `rates.json`, run
`npm --prefix website test` (parity, plus the rate table's worked examples) and
the backend tests, then restart the backend and redeploy the site. A rule change
goes into both engines; the parity test fails until they agree.

## Environment variables

Not committed (git-ignored). The SessionStart hook scaffolds safe defaults.

`backend/.env`
- `MONGO_URL`, `DB_NAME` — Mongo connection (used when `USE_INMEMORY_DB` is off)
- `USE_INMEMORY_DB=true` — use the in-memory `mongomock-motor` store (no mongod needed)
- `TWILIO_*` — optional; blank ⇒ mock OTP (any 6-digit code logs in). When set,
  real SMS is sent only to numbers in `TWILIO_VERIFIED_NUMBERS` (trial-safe), mock otherwise.

`frontend/.env`
- `EXPO_PUBLIC_BACKEND_URL` — backend base URL (default `http://localhost:8001`)
- `EXPO_PUBLIC_GOOGLE_MAPS_KEY` — the apps' Google Maps key, shared with the partner app:
  the native map, plus the Places (New), Routes and Geocoding calls in `src/maps.ts`

`RideBuddy-partner/.env` (template committed as `.env.example`)
- `EXPO_PUBLIC_BACKEND_URL` — must be a LAN IP, not `localhost`, when running on a phone
- `EXPO_PUBLIC_GOOGLE_MAPS_KEY` — optional; blank ⇒ the map renders blank on device

`website/.env`
- `GOOGLE_MAPS_BROWSER_KEY` — the site's own key, restricted to its web addresses;
  on Cloudflare it is a build variable (see `website/README.md`)

Cloudflare (the `ridebuddy` Worker's variables and secrets, not a file)
- `ADMIN_PASSWORD` — opens `/admin`; without it `/admin` stays locked
- `TWOFACTOR_API_KEY` (secret, runtime — not a Build variable) — 2factor.in; sends the
  one-time codes every phone form on the site requires (`website/worker/otp.js`).
  Without it no phone form can save; `/admin` shows whether the Worker has it. `TWOFACTOR_TEMPLATE` (optional)
  names RideBuddy's own DLT-approved template in 2Factor; without it 2Factor's default is used

Never commit a Google key: the repo is public. The apps' key is built into the
native app, so after changing it run `npx expo prebuild --clean` and rebuild.

## Run locally

Each app is its own npm project, so Expo commands must run **inside** the app
folder — `npx expo start` at the repo root fails with `ConfigError: The
expected package.json path .../RideBuddy/package.json does not exist`. The root
`package.json` holds convenience scripts that cd for you:

```bash
npm run backend       # uvicorn on 0.0.0.0:8001
npm run partner       # RideBuddy-partner, dev client, cache cleared
npm run client        # frontend on port 8083
npm run partner:ios   # device build (macOS + Xcode)
npm test              # backend suite — needs `npm run backend` already running
npm run ip            # the LAN IP to put in each app's .env
```

It is deliberately **not** an npm workspace: hoisting Expo's native deps out of
the app folders breaks Metro resolution.

Run them directly if you prefer:

```bash
backend/.venv/bin/uvicorn --app-dir backend server:app --host 0.0.0.0 --port 8001

# Frontend — web preview (works headless; maps use the SVG fallback)
cd frontend && BROWSER=none npx expo start --web --offline --port 8081
```

`EXPO_PUBLIC_*` values are baked in when Metro starts, so after changing a
`.env` (a new Wi-Fi network, say) restart with `--clear`.

Test login: any 10-digit phone + any 6-digit OTP (e.g. `123456`).

## Visual preview (Claude Code on the web)

This is a headless Linux sandbox: no iOS/Android emulator. The **Expo web** build
runs here and `scripts/capture.js` screenshots every screen at phone size:

```bash
NODE_PATH=/opt/node22/lib/node_modules PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers \
  node scripts/capture.js          # -> /tmp/ridebuddy-shots/*.png
```

`react-native-maps` renders real Google Maps only in a native build / Expo Go;
on web `LiveMap.web.tsx` shows a placeholder (by design).

## Tests & lint

```bash
# Backend integration tests need a running server (covers both apps' surfaces):
EXPO_PUBLIC_BACKEND_URL=http://localhost:8001 backend/.venv/bin/pytest backend/tests -q
# Frontend lint:
cd frontend && npx expo lint
# Partner app typecheck:
cd RideBuddy-partner && npx tsc --noEmit
```

## Sandbox network notes

This environment uses an allowlist: PyPI, npm, and GitHub are reachable, but
`mongodb.org` (Mongo binaries) and Expo's servers/tunnel infra are blocked.
Consequences: we run an in-memory Mongo (`USE_INMEMORY_DB=true`) and rely on the
web preview + screenshots; live Expo Go tunneling to a phone is not reachable
from here (use a local machine or EAS for on-device testing).
