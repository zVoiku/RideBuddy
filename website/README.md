# justdrivers.in — the JustDrivers website

The site of **JustDrivers** (renamed from RideBuddy in December 2026). The
Worker, the database and the code's own names stay `ridebuddy`, `rb-`, `buddy`.
Every page follows the JustDrivers Phase 1 design.

| URL | What | Source |
|---|---|---|
| `/` | Home (`/beta/`, its address until December 2026, is sent on); every page's logo and "Home" lead here | `src/home/`, `src/shared/` |
| `/estimate/` | The fare estimator — the customer app's estimate flow, on the web | `src/estimate/` |
| `/about/` | About — the Phase 1 design's, as a page of its own | `src/about/`, `src/shared/` |
| `/contact/` | Contact — "Get in touch.", the waitlist card, and Apply to Drive (`/contact/#apply` opens it, and so does `/buddy`, the short link for drivers) | `src/contact/`, `src/shared/` |
| `/chandigarh/`, `/mohali/`, `/panchkula/`, `/zirakpur/`, `/kharar/`, `/new-chandigarh/` | The city pages: outstation trips from each city, its popular trips priced, tips for the drive, its pickups (other spellings, `/Chandigarh`, `/new_chandigarh`, are sent on) | `src/cities/`, built by `build.mjs` |
| `/privacy/`, `/terms/`, `/partner/terms/` | The legal pages, placeholders until Legal's text (`/buddy/terms/`, their old address for drivers, is sent on) | `src/privacy/`, `src/terms/`, `src/partner/terms/` |
| `/api/waitlist`, `/api/feedback`, `/api/buddy` | Where the site's forms and the fare 👍/👎 save — the phone forms only after a one-time code (2Factor) | `worker/forms.js`, `worker/otp.js` → D1 |
| `/site.js`, `/api/e` | The site's own analytics: the script on every page, and where it reports | `src/site.js`, `worker/analytics.js` → D1 |
| `/admin` | The three lists as CSV downloads and the analytics dashboard, behind a password | `worker/admin.js`, `worker/dashboard.js` |

From the repo root, `npm run build` installs this folder's dependencies and
writes `website/dist` — the directory Cloudflare uploads. From here,
`npm run preview` builds and serves the site *and* the Worker on :8099 with
`wrangler dev` (local D1 under `../.wrangler/`; put `ADMIN_PASSWORD=…` in a
git-ignored `../.dev.vars` to open the local `/admin`).

## The estimator

`/estimate/` mirrors the app: the form in `frontend/app/home.tsx` and the
result in `frontend/app/booking/summary.tsx`.

- **Header** — the main site's header, element for element: logo with its
  "beta" tag (DS01), Home · About · Contact, "Get an
  Estimate", and the full-screen menu
  below 1120px (`SiteHeader` in `src/shared/header.jsx`, shared with every
  page; styles in `src/shared/site.css`, CTA from the same design-system
  `Button`). There is no "Estimate Fare" link — "Get an Estimate" goes to the
  same page — so nothing is underlined here; on this page "Get an Estimate"
  brings back the form, trip kept, instead of reloading. Home is `/`
  through one constant, `HOME` in `build.mjs`. `verify.mjs` measures this header against Home's (and both phone
  menus) and fails if they drift apart.
- **Heading** — "Your fare, before you go." (PRD Section 12), over the card's
  "Know your fare. Before anything else."
- **Form** — trip type (Round Trip / One Way), pickup and destination from
  Google Places, pickup date and time, return date and the stay question for
  round trips. The dates start empty: the visitor picks them (PRD D2), so the
  fare is always for a date they chose. No Hourly on the website (the app
  still offers it); an old `?type=hourly` link opens a round trip. No
  booking: the result leads to the waitlist.
- **Links that open a trip** — `/estimate/?type=round|one&from=…&to=…&city=…`,
  as the city pages' trip cards and tips send them: the trip type chosen, and
  the pickup and destination named in words ("Sector 17, Chandigarh",
  "Shimla"), each looked up as the page opens and taken as the visitor's own
  choice would be — Google's first suggestion for the words, inside the
  service area (`findPlace` in `maps.js`). A field shows its spinner and Get
  Estimate waits while they load; a place that can't be found stays as words
  in its field, with the suggestions to pick from. The dates stay empty, the
  visitor's to pick. `city` names the page the visitor came from, for
  `estimator_opened`.
- **Map picker** — each place field carries a map button that opens a modal
  map. **Tap one of Google's places and it is selected by name** ("National
  Museum, New Delhi"), which is what a customer means when they point at a
  landmark; anywhere else, drag the map under the fixed centre pin to place an
  arbitrary point. Then "Use this location". For an address autocomplete can't
  pin precisely — a house, a gate, a spot on a highway. The point is what
  routing and the fare use; the name is only a caption, so the picker still
  works (captioned with coordinates) if the Geocoding API is ever removed from
  the key. A tapped place keeps its own name rather than being re-captioned
  with the street address its coordinates reverse-geocode to. The service
  radius gates a pinned point exactly as it gates a searched one.
- **Route** — Directions gives the one-way distance and drive time, exactly as
  the app's `getDirections()` does. Both feed the fare engine.
- **Fare** — Rate Table v1.10. `src/estimate/fare-engine.js` is a
  line-for-line port of `fare_breakdown` in `backend/server.py`: Trip Days of
  12 hours' duty, the one-way return charge, the long-drive rule (rest stop or
  drive-through) and the night charge on more than 15 minutes of duty between
  10 PM and 6 AM IST, summed exactly from whole metres and seconds and rounded
  once, halves up. One way and round trips only: Hourly is the backend's alone. The rates themselves
  are `../rates.json` (see "The rates" below). `npm test` runs over 10,000
  trips through both engines and fails on the first differing field, and
  prices all sixteen of the rate table's worked examples through both.
- **Get Estimate** stays disabled until the trip is complete, with one line
  under it saying what is still missing (a pickup chosen from the suggestions
  or the map, a destination, a date that hasn't passed and is at most 180 days
  ahead, a return on or after the departure, a time). Pickup time is one
  field drawn like the date fields beside it, holding two dropdowns: the hour
  (12 AM … 11 PM) and the minutes (00, 15, 30, 45), 7:00 AM to start.
- **Trips it refuses**, each in PRD 6.3's words, as a line under the field
  (`REFUSAL` in `src/estimate/maps.js`): a pickup outside the Tricity
  ("Pickups are within the Chandigarh Tricity."), a destination too far
  ("Destinations within 600 km of Chandigarh."), a trip under 40 km of road
  one way ("JustDrivers is for outstation trips. Pick a destination 40 km or
  more away." — checked once Directions gives the distance), and no driving
  route ("No driving route found. Try a nearby place."). Maps not loading
  says "Maps are down. Try again in a few minutes."
- **A route lookup that fails** shows its own screen — "The estimate didn’t
  load." — with **Try again** and **Edit trip details**. Its second line
  depends on the cause: "Check your connection and try again." when the
  request got no answer, "Couldn’t calculate that route. Try again." when
  Google refused it.
- **Result** — the route as its heading ("Sector 17 → Shimla": the trip type
  and days are below, not repeated beside it), the route on an interactive map
  with tap-to-expand, and under it three sections set alike, each an icon, a label and a value: TRIP TYPE
  ("Round Trip" or "One Way"), TRIP DURATION (the days the fare covers, a rest
  stop's included: "2 days") and EST. DISTANCE (the whole trip's, both ways on
  a round trip, to the km as §2.4 says; the fare uses the exact distance). The
  drive time isn't shown; the fare still uses it. Below 640px the three sit
  one under the other: a 360px phone has room for two side by side only with
  their words wrapped.
  Past 12 hours of driving, a box with the plan in PRD 6.5's words — "This
  trip needs more than 12 hours of driving. Your driver needs rest for a safe
  trip. The fare includes a rest stop.", or with the switch on, "Driving
  through without a rest stop. You and your driver both agree before the trip."
  — and the switch, "Drive through without a rest stop — only if you and your
  driver both agree", that re-prices the same route on the drive-through plan
  as a new estimate. Then one number, "Inclusive of
  all taxes", and 👍/👎 beside it ("Does this fare work for you?"): a 👎 opens
  an optional comment (280 characters, Send); the choice stays pressed, and
  no message follows. The
  PRD 6.5 lines follow — "Includes 12 hours of your driver's time from pickup."
  (no "on each of the N days"), food, the stay, and the night charge when it
  applies ("Includes a night charge. Your trip runs between 10 PM and 6 AM.");
  "Fuel, tolls and parking are paid by you on the road."; "Extra time is ₹1.99
  a minute, added to the final fare." (the rate from `rates.json`). The app's
  summary screen still words these as before,
  then "Final fare is calculated when your trip ends." and the disclaimer
  ("Indicative fare for the route, date and time you entered, … Terms of Use
  apply.", the Terms linked). Then "Edit trip details" and the waitlist —
  "Join the waitlist", "Get one message when booking opens.", the +91 field
  and the consent tick (its Privacy Policy and Terms of Use open in a new
  tab), then the one-time code. Joined, it says "You're on the waitlist. One
  message when booking opens.", the trip saved (route, trip type, date) and
  **Get Another Estimate**, which goes back to the form with the trip still
  in it (PRD S8). No "Book a driver" until booking opens; no deposit line, no
  itemisation (§2.4). A vote and a signup made on the same fare land on the
  same row of the clients list (see below).

**The stay question** ("Will you arrange your driver's overnight stay?") shows
only on round trips over more than one day (§5.2); a same-day round trip long
enough for a rest stop includes its stay. Its hint, "Many hotels give your
driver a room at no cost.", is the one the city pages and About's FAQ give.

**The rates.** Every rate is in `rates.json` at the repo root — Rate Table
v1.10 §3.4, plus the deposit, the service area and the app's legacy hourly
rate (the website has no Hourly). The backend reads it
at startup; `build.mjs` compiles it into `/estimate/` and the city pages.
The website's pages get it
without the rates only the app uses — `hourly_rate`, the commission, promo
and GST rates (`APP_ONLY` in `build.mjs`) — or the `_` notes. To change a rate: edit
`rates.json`, run `npm test` (parity) and the backend tests, restart the
backend, and merge to main so Cloudflare rebuilds the site. Money is in rupees
with at most two decimals; the backend refuses anything finer.

**Service area.** Pickups within 25 km of Chandigarh (the Tricity);
destinations within 600 km (Delhi, Amritsar, Manali, Dharamshala, Rishikesh,
Jaipur); at least 40 km of road one way. Autocomplete is restricted to a box
of that size and the chosen place is checked against the radius. The three
numbers are `pickup_radius_km`, `destination_radius_km` and `min_trip_km` in
`rates.json` (PRD 6.2–6.4); the website applies them, the backend doesn't.

**Time is IST.** Pickup date and time are Indian wall-clock time whatever the
visitor's browser zone, because the night window and the round trip's return
day are IST rules. The backend applies the same conversion.

**Google APIs it actually calls:** Maps JavaScript API, Places API (New),
Directions API, and Geocoding API (reverse geocoding for the map picker — the
browser `Geocoder`, not the web service, so the referrer-restricted key works).
`staticMapUrl()` exists for parity with the app but is unused, so Maps Static
API is optional on the key.

**Design.** The design system's tokens and components (`../Webpage/_ds`): `_ds/` is copied to
`dist/_ds/` and `Button`, `Input`, `Chip` come from the design-system
bundle, with plain fallbacks so a bundle hiccup degrades to unstyled inputs
rather than a blank page.

## Home, About and Contact

Home (`/`), `/about/` and `/contact/` are the JustDrivers Phase 1
design's pages, each a page of its own like the estimator. The content is
plain HTML (`src/home/index.html`, `src/about/index.html`,
`src/contact/index.html`), so it shows before any script runs and search
engines read it; `build.mjs` fills in the closing band and the footer, which
every page shares (`src/shared/closer.html`, `src/shared/footer.html`), and
adds `/site.js`. One small script, `src/shared/pages.jsx` (built to
`/shared/pages.js`), adds what needs one: the site header, the forms and the
pop-ups. The stylesheet the pages share is `src/shared/site.css`.

- **Home** (`/`; `HOME` in `build.mjs`) — the
  hero over the mountain-road photo (WebP at 800 and 1376 px wide): "Your
  car. Your comfort. A driver you can trust.", **Get an Estimate**
  (`/estimate/`) and **Join the Waitlist** (the pop-up), "Know your fare
  before you decide."; "How it works · Your car. Our driver. That's it." in
  three steps; "Verified. Trained. Rated." beside the driver's photo; "One
  driver. Two ways to travel." — Round trips and One-way trips, each with
  **Estimate this trip** (`/estimate/?type=round|one`) — and "Scheduled
  bookings — coming soon." Its styles are `site.css`'s "Home" (the hero is
  About's, taller; the trust block is the city pages'). Until December 2026
  Home was at `/beta/`, kept from search engines, and the root said "Coming
  soon"; the Worker sends that address here for good (`MOVED` in
  `worker/index.js`, the query kept). Home used to be the design canvas itself, compiled in the browser and patched on the way
  (`artboard-patches.mjs`); since the JustDrivers design it is a page like
  the others, and the canvas is no longer published.

- **About** — "Your own car, driven for you." over the family photo (WebP at
  800 and 1360 px wide, so a phone loads the small one); what JustDrivers is;
  "What you can do today." — **Get Estimate** goes to `/estimate/`, **Join the
  Waitlist** opens the site's waitlist pop-up; "When booking opens." with the
  four standards (Verified, Trained, Rated, Priced upfront); and "Questions,
  answered.", eight questions with one answer open at a time (`<details>`
  sharing a name, so it works without a script).
- **Contact** — "Get in touch." and support@justdrivers.in; the waitlist
  card, taking the number right there ("Verify your mobile number. One
  message when booking opens. Nothing else.", fixed `+91`, the consent tick,
  then the one-time code); the Become a partner band, Hindi first ("Become a
  partner, Hindi first" below), whose button opens the partner application
  pop-up. `/contact/#apply`
  opens that pop-up straight away — the link to share with drivers — and
  closing it leaves a plain `/contact/`.
- **All of them** end with the closing band ("Plan the trip now. Book it
  soon." — Get an Estimate, Join the Waitlist) and the footer — the logo
  beside "JustDrivers" over "Book. Rest. Arrive.", "Your car. Your comfort.
  A driver you can trust.", then Pages, Cities (Chandigarh, Mohali,
  Panchkula: DS02; the nearby areas are in the city pages' menu only),
  Services, More — whose "पार्टनर बनें" (in Hindi whatever the visitor's
  language: the design, founder's call of 14 Nov) opens the application in
  place. There is no line under them in Phase 1: no legal name, city, support
  email or © (PRD L9). Any `data-rb-waitlist` or `data-rb-apply` element opens
  the pop-up it names. The footer's Terms and Privacy link the
  legal pages (below); `/estimate/` ends with the same footer.
- **Joined without a trip** (the pop-up, the Contact card): "You're on the
  waitlist. One message when booking opens." and **Get Estimate**, to
  `/estimate/` (PRD S8). The partner application, once sent: "Application
  received. One call or message when onboarding opens." (an agency's:
  "Application received. JustDrivers will call to discuss terms and driver
  onboarding."); after Done, it starts empty.
- **The legal pages** — `/privacy/`, `/terms/` and `/partner/terms/`
  (`src/privacy`, `src/terms`, `src/partner/terms`; the Partner Terms of Use
  were the Buddy Terms of Use at `/buddy/terms/`, which the Worker sends on
  with a 301) are placeholders until Legal's text: the title, slots for the
  version and effective date, and a line pointing to support@justdrivers.in. Each consent line links the
  first two in a new tab, as do the cookie notice and the fare disclaimer.
  They're `noindex` and left out of `sitemap.xml` until the real text is in;
  then drop the `noindex` meta and add them to the sitemap.
- **Old links** — `/beta/#about`, `/beta/#contact` and `/beta/#apply` go on
  to `/about/`, `/contact/` and `/contact/#apply`, a campaign's tags with them,
  before anything else loads: the Worker sends `/beta/` to `/`, the browser
  brings the `#part` along, and a line of script in Home's head does the rest.
  `/beta/#how-it-works` opens Home.

The forms are the ones the site already had, now shared React components:
the pop-up and the Contact card in `src/shared/waitlist.jsx`, the partner
application in `src/shared/apply.jsx`, and the phone-form parts and the code
step every phone form goes through in `src/shared/ui.jsx` (the estimator's
waitlist uses them too).

## City pages

Six landing pages, one per place the drivers start from (DS03): the cities
`/chandigarh/`, `/mohali/` and `/panchkula/`, and the nearby areas
`/zirakpur/`, `/kharar/` and `/new-chandigarh/`. One layout, as the Phase 1
design draws it (`src/cities/page.mjs`, styles in `site.css`'s "City pages"),
built as plain HTML for search engines; each page's copy is its own, word for
word from the design (`src/cities/cities.mjs`), so none reads as a copy of
another:

- the header's **city menu** beside the logo (on a phone the wordmark makes
  room for it), grouped Cities / Nearby areas, which goes to the page chosen;
- the **hero**: breadcrumb, "Outstation trips from …", "A driver for your own
  car in ….", Get an Estimate (`/estimate/?city=…`) and Join the Waitlist (the
  pop-up; the signup's page is the city's, "Chandigarh page" in the list);
- **Popular trips**: four cards, each a link into the estimator on that trip
  (below), with its distance and drive time and its "From" fare;
- How it works, What your fare covers, Verified. Trained. Rated.;
- **Pickups**: the localities (names, not links), the acting-driver line, and
  links to the nearby areas;
- **Plan the drive**: four tips, each linked to the same trip;
- the **Become a partner** band, Hindi first, with the offer line ("No joining
  fee. Allowances paid in full to you. Insurance from your first trip.");
  then the closing band and the footer.

Each page has its own title ("Driver for your own car in Mohali · JustDrivers"),
description (its lead line), canonical address and place in `sitemap.xml`.
The photos are the Home hero and the driver's portrait, until each city's shot
is approved (WebP, two widths each). Other spellings of an address —
`/Chandigarh`, `/MOHALI/`, `/new_chandigarh`, `/NewChandigarh` — are sent to
the page for good (301, query kept) by the Worker (`cityFromPath` in
`src/cities/list.mjs`).

**The trips' numbers come from Google, not the copy.** The design measured
them by hand; here `test/measure-routes.mjs` opens each card's own link in
the live estimator (so the pickup and destination are exactly what a visitor's
tap gives), prices it for a 9 AM pickup, and writes what Google gave —
metres, seconds and the places the words were taken as — to
`src/cities/routes.json`. The build turns that into each card's "245 km ·
about 4 h 30 min" (to the nearest 5 km and 15 minutes), each tip's opening
("About 5 h 45 min via …"; the Amritsar day trip's "Start back by" is 6 PM
less the drive), and each "From" fare, priced by the estimator's own engine
for that trip at 9 AM with the driver's stay included: ₹1,499 for a same-day
round trip, ₹3,497 for two days, ₹5,495 for three, and a one-way Delhi trip
by its distance. The build fails if a trip would price as more days than its
card says. To refresh the numbers (new trips, a new pickup point, or before
a launch), build, run the script, rebuild:

```bash
npm --prefix website run build
NODE_PATH=/opt/node22/lib/node_modules PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers \
  node website/test/measure-routes.mjs
```

A city's `pickup` is the words its links send; where the design's words find
the wrong place first, other words are used (New Chandigarh's "Mullanpur
Garibdass" — "Mullanpur, New Chandigarh" finds the cricket stadium). To add a
city: its entry in `src/cities/list.mjs` and `cities.mjs`, a measurement,
`/<slug>/` in `src/_headers` (no-cache) and `src/sitemap.xml`.

## Become a partner, Hindi first

Drivers who apply are **partners** (they were Buddies before the rename; the
code, the endpoint `/api/buddy`, the `buddies` table and the `buddy_*`
events keep that name). Everything a driver reads is in Hindi first, with
English a tap away (DS04, W08/B01, B02/B03): the Become a partner band on
Contact and on every city page, and the application pop-up; the footer's
link, "पार्टनर बनें", is in Hindi whatever the language. The copy is the
JustDrivers Phase 1 design's (`src/shared/buddy.mjs`, `BUDDY_COPY`); its
Hindi is a draft until a
native speaker reviews it and Legal approves the Hindi consent (CL-03) and
the band's offer line (CL-05). A few Hindi lines the design didn't have — the
Worker's limits and failures (wait before a new code, too many codes, a save
or connection failing) — are drafted there in the same voice for that review.

- **हि | EN** (named हिंदी and English for screen readers; 32px pills, each a
  44px target to tap), on the band and in the pop-up, switches all of them at
  once; the choice is kept in this browser (`localStorage`, `rb_buddy_lang`),
  so the next page opens in it. Hindi text uses the brand fonts for Latin and
  the phone's own Devanagari font (Noto Sans Devanagari on Android), with no
  web font to download. The bands are built into the pages in Hindi
  (`bandHtml`), and the pages' scripts switch any `[data-rb-t]` text to the
  chosen language.
- **The application**: the language switch, "Prefer WhatsApp? Apply in a chat
  instead.", Individual driver or Driver agency, the
  fields, and the consent box, unticked and required: "JustDrivers can contact
  me by phone, SMS or WhatsApp about my application. I agree to the Privacy
  Policy and Terms of Use." (an agency's adds email), both linked, opening in
  a new tab. **Get OTP** stays greyed until every field is right — a full
  name of 3 characters or more, a valid mobile, a licence of 6 or more, a
  city or base of 2 or more; for an agency its name and contact person, and
  a valid email and GSTIN if given — and the consent is ticked; a field left
  wrong says why as it is left. Under it: "Verify your number to submit the
  application." The code goes in the one code box the waitlist uses
  (`CodeField`, named in the form's language; a code pasted or filled in from
  the SMS lands whole; one box on every form is the PRD's rule), then **Verify & Submit
  Application** (**Verify & Submit Agency Application**), and the
  confirmation for that kind of applicant. The Worker applies the same rules.
- **Saved with it**: the consent (Yes), the version of the wording the
  applicant read (`CONSENT_VERSION`: `draft-2026-12-03 (pending CL-03)` since
  the wording says JustDrivers; `draft-2026-10-10` said RideBuddy), and the
  language (Hindi or English), in the drivers and agencies downloads.
- **Apply on WhatsApp** — on the bands and in the pop-up — opens a chat with
  the partner sign-up line, +91 90562 45656 (`WHATSAPP_NUMBER` in
  `src/shared/buddy.mjs`: country code and number, digits only; in Phase 1 for
  partners only), with "नमस्ते JustDrivers, मुझे पार्टनर (ड्राइवर) बनने के लिए
  आवेदन करना है।" (or the English) ready to send. An empty number hides them
  all. Someone who applies there is in that chat, not in the drivers list.

## Forms, the lists and `/admin`

The site's forms email nothing: they post JSON to the Worker
(`worker/index.js`), which validates, stores a row in Cloudflare D1 and
answers `{ ok: true }` — or an error the page shows under the field, so a
failed save is never shown as a success. Every form
that carries a phone number confirms it with a one-time code first (below).

| Form | Where | Endpoint | D1 table |
|---|---|---|---|
| Join the Waitlist pop-up | Home's hero, About's "What you can do today.", a city page's hero, and the closing band on every page | `POST /api/waitlist` (`source: hero`, `page: home \| about \| contact \| chandigarh …`, the page it was opened on) | `waitlist` |
| Join the waitlist | the `/contact/` card | `POST /api/waitlist` (`source: hero`, `page: contact`) | `waitlist` |
| Join the waitlist | under an `/estimate/` result | `POST /api/waitlist` (`source: estimate`, the trip and its `estimate_id`) | `waitlist` |
| 👍/👎 on a fare, and a 👎's comment | an `/estimate/` result | `POST /api/feedback` (`estimate_id`, `vote: up \| down`, optional `comment`, the trip) | `waitlist` |
| Apply to Drive — Individual driver | the Become a partner band (Contact, the city pages), the footer's "पार्टनर बनें", or a `/contact/#apply` link | `POST /api/buddy` (`type: individual`, `consent`, `consent_version`, `language`) | `buddies` |
| Apply to Drive — Driver agency | the same form, "Driver agency" chosen | `POST /api/buddy` (`type: agency`, the same three) | `agencies` |

- **Phone numbers** (`normalizePhone` in `worker/lib.js`): Indian mobiles only.
  Every form shows a fixed `+91` beside a 10-digit field; whatever is typed or
  pasted must come to 10 digits once a `+91` / `0091` / `91` / `0` prefix is
  gone, starting 6–9 as mobiles do, and is stored as `+91XXXXXXXXXX`. Any other
  country code, and any landline, is refused: a code can't reach them. The
  message is "Enter a valid mobile number.", shown as soon as the field is
  left with a number that can't be right, and again by the Worker.
- **Sources** are PRD 10.2's two: `estimate` (a signup under a fare) and
  `hero` (one without a trip), with the page it was made on kept apart, in
  the Page column. A page cached from before sends its page as the source
  (`home`, `about`, `contact`, `how`), which is saved as `hero` from that
  page; rows saved that way before the change were moved over once (schema
  5 in `worker/db.js`).
- **Consent.** Every waitlist form has the tick "Send me an SMS or WhatsApp
  when booking opens. I agree to the Privacy Policy and Terms of Use." (both
  linked, opening in a new tab) and can't be sent without it; the row's
  Consent column says Yes. A page cached
  from before the tick sends no `consent` at all: that signup is kept with
  Consent blank. The partner form has a tick of its own (W08/B01, "Become a
  partner, Hindi first"), saved with its wording's version and the language;
  an application from a page cached before it is kept with the three blank.
- **Partner applications.** Individual driver: full name (3 characters or more),
  mobile, driving licence number (6 or more), city or base (2 or more) — all
  required, free text. Agency: agency name (2 or more), contact person (3 or
  more), mobile and city or base (required); drivers you can supply (1–5,
  6–20, 21–50, 50+), work email and GSTIN (optional; an email must look like
  one, a GSTIN must be 15 characters in the GST pattern). The form turns Get
  OTP on only when they are met. A page cached from before the city field is
  still accepted without it.
- **Votes on fares.** `/estimate/` gives each fare it shows a random
  `estimate_id`. The first 👍/👎 on that fare adds a waitlist row with Phone
  blank; changing it updates the row (the latest vote wins, a comment stays).
  Joining the waitlist from the same fare fills in that row's phone, so vote
  and number sit on one line; a vote cast after joining lands on the signup's
  row. A 👎 comment from someone who never joins stays on its row with no
  phone. A comment that is only a link is refused. Votes are never counted as
  signups.
- **The trip** of an estimate-page row is worded by the Worker, not the page:
  `Round trip · Sector 17 → Shimla · 12–14 Oct, 09:00`, with the fare in its
  own column. Rows saved before that column existed carry the fare at the end
  of the trip; the download splits it off.
- **Every submission is kept.** The downloads mark a phone number already on
  the same list as `(repeat)`; nothing is merged or dropped.
- **Spam:** a hidden `website` field only bots fill in (the Worker answers 200
  and keeps nothing), same-origin JSON only, and at most 20 form submissions
  per network per hour across the forms, plus 60 votes and 60 code entries
  (IPv6 counted per /64): past them, "Too many tries from your network. Try
  again in an hour." The network is stored as a salted hash and forgotten
  after an hour. If junk still gets through, Cloudflare Turnstile is the next
  step.
- **One-time codes** (`worker/otp.js`), as in the Phase 1 design, always
  required: nothing with a phone number saves without one. Without the 2Factor
  key (below) no code can be sent, so every phone form answers "Couldn’t send
  the code. Try again in a minute." and saves nothing; `/admin` says whether
  the Worker has the key. A phone form's first POST is validated and answered `202` with a 6-digit code sent
  by SMS to the number ("Code sent to +91 XXXXX XX324." on the page, with
  "Change number"); the same POST again with `code` saves it, marked Phone
  verified. Codes last 5 minutes and 3 tries; a new one can be asked for after
  30 seconds ("Resend OTP in 0:30", then "Sending a new code…" while it goes);
  at most 3 codes to a number and 10 to a network an hour (PRD S5), and
  `OTP_DAILY_CAP` (default 300) codes a day site-wide, so a flood can't run up
  the SMS bill. The limits count codes actually sent: a request refused, or
  one 2Factor fails to deliver, uses none. D1 keeps only a salted hash of the
  latest code per number, never the code. Messages: "That code doesn’t match.
  Try again." · "This code has expired. Get a new OTP." · "Too many attempts.
  Get a new OTP." · "Too many codes for this number. Try again in an hour." ·
  "Too many codes from your network. Try again in an hour." · "Couldn’t send
  the code. Try again in a minute." The 👍/👎 needs no code.
- **Tables create themselves** on first use (`CREATE TABLE IF NOT EXISTS`), so
  the database needed no setup step. Columns added since are added to an older
  database in place the first time the Worker opens it (`ADDED_COLUMNS` in
  `worker/db.js`); existing rows keep their data, with the new columns blank.

**`/admin`** (username `admin`, password the `ADMIN_PASSWORD` secret) shows
each list's count and a **Download CSV** button:

| File | Columns |
|---|---|
| `justdrivers-clients-YYYY-MM-DD.csv` | ID, Submitted (IST), Phone, Source (`estimate` or `hero`), Page, Trip, Fare (₹), 👍/👎, Comment, Consent, Phone verified, Repeat, *attribution* |
| `justdrivers-drivers-YYYY-MM-DD.csv` (from `/admin/buddies.csv`) | ID, Submitted (IST), Name, Phone, Licence, City or base, Phone verified, Consent, Consent version, Language, Repeat, *attribution* |
| `justdrivers-agencies-YYYY-MM-DD.csv` | ID, Submitted (IST), Agency name, Contact person, Phone, City or base, Drivers, Work email, GSTIN, Phone verified, Consent, Consent version, Language, Repeat, *attribution* |

*Attribution* is the same nine columns on every list: Visitor ID, UTM source,
UTM medium, UTM campaign, UTM term, UTM content, Referrer, Landing page and
Internal — where the visitor first came from, read from the cookies
`src/site.js` sets (see "Analytics"). Blank on rows saved before them, or
from a browser that blocks cookies. Internal is Yes for the team's own
browsers (`?internal=1`), so test signups can be filtered out.

Phone verified is Yes where the number was confirmed with a one-time code
(blank on rows saved before the codes). In the clients
list, Phone is blank on a vote from someone who didn't join;
Comment is only ever a 👎's. The CSVs are UTF-8 with a byte-order mark so Excel
shows ₹ and non-Latin names correctly, and a cell starting `=`, `+`, `-` or `@`
is prefixed with `'` so it opens as text (phone numbers excepted). Note that
Excel and Google Sheets display `+919870871324` as a number unless the column
is imported as text.

- With **no `ADMIN_PASSWORD`, `/admin` is locked** (503), never open: the lists
  hold phone and licence numbers. Set it under **Workers & Pages → ridebuddy →
  Settings → Variables and secrets → Add → Secret**. (The dashboard refuses
  secrets on an assets-only Worker; this one has a script now.)
- Ten wrong passwords lock that network out of `/admin` for an hour. Plain
  HTTP redirects to HTTPS first, since Basic auth sends the password each time.
- To delete a row: Cloudflare → **Storage & databases → D1 → ridebuddy →
  Console**, then `DELETE FROM waitlist WHERE id = 17;` (or `buddies`,
  `agencies`), using the ID column of the download.

### Setting up the one-time codes (2Factor)

The Worker makes each code and checks it itself (limits, expiry, tries);
2Factor's SMS OTP API only delivers it: `GET
https://2factor.in/API/V1/{key}/SMS/{10-digit number}/{code}[/{template}]`.

1. **The API key** — Cloudflare → Workers & Pages → ridebuddy → Settings →
   Variables and secrets → Add → type **Secret**, name `TWOFACTOR_API_KEY`,
   value the key from 2Factor's dashboard. Saving deploys, and from then on
   every phone form sends the code. It must be this runtime setting, near the
   top of Settings — not the "Variables and secrets" card under **Build**
   (beside `GOOGLE_MAPS_BROWSER_KEY`, just above Deploy Hooks): a build
   variable is handed to the build only, never to the running Worker. `/admin` shows "One-time codes: on" once it's
   right, and the Worker's logs name the missing secret otherwise. Never put
   the key in the repository: it is public.
2. **Credits** — 2Factor is prepaid: keep SMS credits on the account (dashboard,
   or `https://2factor.in/API/V1/{key}/BAL/SMS` for the balance). An empty
   balance means "Couldn’t send the code. Try again in a minute." for everyone.
3. **The message.** Every SMS to an Indian number must match a template
   approved on TRAI's DLT system. Without `TWOFACTOR_TEMPLATE`, 2Factor sends
   the code in its own default, pre-approved OTP template and sender ID, which
   works at once but doesn't say JustDrivers. For a JustDrivers message:
   register the company behind JustDrivers, by its legal name as the Master
   Index gives it, on a DLT portal (Jio, Airtel, Vi or BSNL) as a Principal
   Entity, with a 6-letter sender ID (e.g. `JSTDRV`) and a service-implicit
   template such as
   `Your JustDrivers code is {#var#}. It expires in 5 minutes. Do not share it with anyone.`;
   a template already approved in RideBuddy's name keeps working, but says
   RideBuddy until it is replaced;
   add the sender ID and template, with their DLT IDs, in 2Factor's dashboard;
   then add a Cloudflare variable `TWOFACTOR_TEMPLATE` with the template's name
   there. Codes last 5 minutes here, so the template should say 5 minutes or
   no time at all.
4. Optional: `OTP_DAILY_CAP` (default 300) changes the site-wide daily cap.

If 2Factor refuses an SMS, its reason shows in the Worker's logs (numbers
masked; the URL, which holds the key, is never logged); the visitor sees
"Couldn’t send the code. Try again in a minute." and nothing is kept.

## Analytics

The site counts its own visits: no Google Analytics, nothing sent anywhere
but this Worker. `build.mjs` adds `/site.js` (from `src/site.js`, minified,
~2.5 KB gzipped) to every page; it batches events and posts them to
`POST /api/e`, and `/admin` shows the numbers.

**Attribution (QA audit W10).** `site.js` keeps three first-party cookies, which the
Worker reads with every beacon and every form (`attribution()` in
`worker/lib.js`):

| Cookie | What | Kept |
|---|---|---|
| `visitor_id` | a random id for this browser | 12 months |
| `rb_ft` | the first touch: `utm_source`, `utm_medium`, `utm_campaign`, `utm_term`, `utm_content`, the referring site, the landing page — written on the first page view and never overwritten | 12 months |
| `rb_internal` | `1` once any page is opened with `?internal=1` (`?internal=0` clears it): the team's own browser | 12 months |
| `rb_sid` | the session: a random id, renewed with every event sent, so it ends after 30 minutes with nothing sent (PRD 10.1) | 30 minutes |

Each beacon is stored with the visitor_id, first touch and session
(`beacons.visitor_id`, `beacons.touch`, `beacons.session_id`), and each list
row with the visitor_id and first touch (the CSVs' attribution columns). A browser marked internal isn't counted in the analytics at all, and
its signups say Internal: Yes. Campaign parameters (and `?internal`) are
carried onto every same-site link as it is clicked, and through
`window.rbCarry()` for the pages' scripted navigation, so the next page still
has them. A notice at the foot of the page says the site uses cookies, with
a link to the Privacy Policy, until its OK is pressed (`rb_cookie_ok`); its
wording is a placeholder until Product supplies CL-01 (`NOTICE` in
`src/site.js`).

**What is recorded**

| Event | When | Details kept |
|---|---|---|
| `page_view` | every page (the path, with a `#hash` such as `/contact/#apply`) | the page; on arrival, the referring site and any `utm_*` |
| `click` | any link or button | its own label, the page, the part of the page (header, footer, the page's section, the estimate form…), a link's target page |
| named events | the pages' existing `dataLayer` pushes | e.g. `estimate_completed` with trip type, pickup area and city, destination city, distance, fare, days ahead, weekday, hour |
| `perf` | when a page is left | largest-paint time, load time, connection type |
| `js_error` | a script error | the message (first 120 characters) |

Named events, as PRD 10.2 names them:

- `estimator_opened` (`entry`: `direct`, or `round` / `one` from a
  `?type=` link; `city`, the city page a trip link came from), `estimate_started` (the first touch of the form, once, with
  the trip type it chose), `estimate_completed` (`estimate_id`, trip type,
  pickup area and city, destination city, distance, fare, days ahead, weekday,
  hour, `night`, `long_drive`, `drive_through`, `stay`, `date_touched`).
- `estimate_refused` — `reason`: `pickup_out_of_area`, `destination_too_far`,
  `too_short`, `route_not_found`, `route_failed` (with `cause`: `connection`,
  or Google's status), `maps_failed`; with the trip type, and for a place the
  area and city only (and `km` for `too_short`).
- `fare_feedback` — once per vote or change of vote, not for the comment:
  `estimate_id`, `vote: up | down`, `is_change`, `has_comment` (whether a
  comment was ever sent — never its text), and the trip it was on (type, km,
  fare, days, night, stay, long drive, drive-through, destination city).
- `otp_sent` (`source`: `estimate`, `hero` or `buddy`; `estimate_id` or null;
  `is_resend`), `otp_verified` (`source`, `estimate_id`), `otp_failed`
  (`source`, `estimate_id`, `reason`: `wrong_code`, `expired`,
  `too_many_attempts` or `send_failed`, a send refused with its `cause`:
  `resend_wait`, `number_limit`, `network_limit`, `daily_cap`… — shown under
  Problems; never the code).
- `signup_completed` (`lead_id`, `source: estimate | hero`, `estimate_id`,
  `is_repeat`, and `days_ahead` for a signup under a fare),
  `buddy_interest_submitted` (`buddy_interest_id`, `type: individual |
  agency`, `language: hi | en`), `phone_invalid` and `save_failed` (`form: signup | buddy`;
  `save_failed` also `feedback`, a 👍/👎 that didn't save),
  `form_invalid`.
- Outside PRD 10.2, kept as before: `waitlist_opened` (the pop-up, and the
  page it was opened on), `buddy_application_opened` (`via: link` when a
  `/contact/#apply` link opened it), `map_point_picked`, `long_drive_plan`.
- From the website changes v2, as the Phase 1 design names them:
  `city_switched` (`from`, `to`: the city menu), `buddy_language_changed`
  (`language`), `buddy_whatsapp_clicked` (`source: contact_band |
  city_buddy_band | apply_form`, `page`, `language`).
  A click on a city page's trip card or tip is a `click` like any other, its
  label naming the trip ("Get Estimate: Shimla"), on that city's page.

The dashboard reads older beacons under their old names too (`pageview`,
`waitlist_joined`, `place_refused`, `route_failed`…), so days before the
change still count. Page views and clicks of `/beta/` stay under "Home (at
/beta/, before it moved)"; `/` is "Home", though on days before the move its
views, clicks and speed were the "Coming soon" page's (the Pages card says so
while the days shown include any).

**Never recorded:** anything typed into a form — phone numbers, names,
licences, agency details, comments — and no street addresses: places are reduced to their area and city
("Sector 17", "Chandigarh") from Google's address parts in `maps.js`, and
suggestion lists are marked `data-rb-private`, so a click on one counts as
"place suggestion" without its text. `verify.mjs` reads the stored events back
after a full run and fails if a phone number, name, licence, agency detail,
comment or address appears.

**Counting visitors, without IPs.** The dashboard's visitor is a hash of the day's random
salt, their network (IPv4 address, or IPv6 /64) and their browser's user agent.
The salt changes daily and old ones are deleted, so visitors are counted per
day the same way with or without cookies; no IP is stored. The visitor_id is
for tracing a lead back to how it arrived, not for the counts.
Crawlers (by user agent), automated browsers (`navigator.webdriver`) and
browsers marked "Don't count this browser" on `/admin` (an `rb_exclude` cookie
set only there, for `justdrivers.in` and its `www`) and browsers marked by
`?internal=1` aren't counted. Script blockers hide visits, as with any analytics.

**Storage.** One D1 row per beacon (`beacons`), kept 13 months. Finished days
are summed into `daily_totals` — kept for good — the first time `/admin` is
opened after them, newest first and at most eight days per page load (Workers'
free plan allows ~50 D1 calls a request); the page says so while older days
are still waiting. D1 does the adding up (`DAY_SQL` in `worker/stats.js`), so
the Worker's CPU stays small however busy a day was. Analytics stop writing
for the day at 30,000 beacons, well inside D1's free 100,000 rows written a
day, so a spike or a flood can never leave the forms unable to save.

**The dashboard** (`/admin?days=1|7|30|90`): headline numbers against the
previous period (signups, driver and agency applications counted from the lists
themselves), the 👍/👎 on fares (the latest vote on each fare, and how many
came with a comment),
visitors per day (hover a day; a table twin below), the estimator step by step
(opened → started → saw a fare → joined the waitlist) and partner recruitment
(opened → sent) in people, where visitors came from and who signed up from
where, pages, campaign links, devices, cities, what people price (destinations,
pickup areas, trip types, how far ahead, fares, travel day, pickup time,
refused places), clicks, problems (mistyped numbers per form, failed saves,
map and route failures, script errors) and page speed (by page and
connection). Below: the campaign-link maker, "Don't count this browser", and
`/admin/daily.csv` — one row a day since the first visit (visitors, page
views, fares shown, waitlist signups, driver applications, agency applications)
— and `/admin/events.csv?days=N` (W10): every event stored on the last N
days, today included (1 to 31; 7 when not given, the dashboard's period up to
31 from its button), one row each, oldest first: the time (IST), the event,
its page, a click's label, place and link, its details (a page view's: whether
the visit landed there, the site it came from, its campaign), the session and
visitor IDs, the device, city and country, and how that visitor first arrived
(the five UTM values, the referring site, the landing page). At most 20,000
rows: past that, ask for fewer days.

**Campaign links.** The link maker on `/admin` adds `utm_source`,
`utm_medium`, `utm_campaign` to a page's address (before any `#`). Visits
through such a link show under the source you named ("WhatsApp") and in the
campaign table with the details.

## The Google Maps key

`src/estimate/maps.js` reads `GOOGLE_MAPS_BROWSER_KEY`, which `build.mjs`
compiles into `dist/estimate/app.js`. A browser key is public by design; its
protection is the HTTP-referrer restriction and the short list of APIs enabled
on it. It is **never committed**:

- locally, put `GOOGLE_MAPS_BROWSER_KEY=…` in `website/.env` (git-ignored);
- on Cloudflare, add it under **Workers → Settings → Build → Variables**.

It is compiled in, so a changed variable takes effect only with the next build
— a push to `main` starts one.

The build **fails** in CI when the variable is missing, rather than deploying
an estimator whose map cannot load. Locally it warns and builds without it.

The app's key cannot be reused here: mobile apps send no referrer, so that key
has no referrer restriction. Keep the two separate.

## The design, and `../Webpage`

Every page follows the JustDrivers Phase 1 design (a Claude Design project,
"JustDrivers Website Phase 1"). The site doesn't publish the design canvas:
each page is built from the design with the site's own HTML, `site.css` and
scripts, its words copied over exactly, so a change to the design means a
change to the page here. Never edit anything under `dist/`: it is rebuilt
every time.

`../Webpage` supplies what the pages take from the design as files: the
design system (`_ds/`, tokens and the component bundle, copied to
`dist/_ds/`) and the photos (`assets/*.png`, re-encoded to WebP at the sizes
each page needs). The logo is `src/logomark.svg` (the design's
`justdrivers-logomark.svg`, mark v1.2: one file for light and dark
backgrounds), from which the build makes the PNG icons. `Webpage/` also
still holds the first canvas draft, `RideBuddy Website.dc.html`, which
nothing builds any more.

Until the JustDrivers redesign (December 2026), Home was that canvas itself:
compiled in the browser on `/beta/` (where Home then was), with `artboard-patches.mjs` sending its
links to the real pages, its waitlist through the Worker and cutting its dead
code. Both went when Home became a page like the others (git history has
them).

## Tests

```bash
npm test                 # fare parity vs backend/server.py and the rate table's
                         # worked examples (needs backend/.venv)
npm run build && npm run test:worker
                         # the Worker: helpers, then every endpoint under
                         # `wrangler dev` with a throwaway local D1
NODE_PATH=/opt/node22/lib/node_modules PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers \
  node test/verify.mjs   # end to end in a browser against real Google APIs
# Not a test: re-measures the city pages' trips into src/cities/routes.json ("City pages").
NODE_PATH=/opt/node22/lib/node_modules PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers \
  node test/measure-routes.mjs
```

The suites about the forms' fields and lists run with `OTP_OFF=1`, which
saves without a code and works only beside `RB_TEST=1` on test servers; the
codes have a suite of their own, and the no-key refusal is checked too.

`test:worker` covers phone formats (foreign numbers and landlines refused), the trip
wording and its fare, comments (links alone refused), email and GSTIN checks,
CSV quoting and formula neutralising, the dashboard's lists and votes, the analytics' event cleaning, devices, sources and bands, and a
day's totals computed by running `DAY_SQL` on Node's own SQLite; then over
HTTP: the locked `/admin` without a password, saving and refusing (field
messages, the consent tick, every waitlist source, wrong origin, non-JSON,
oversize, honeypot), votes saved without a phone and joined to the signup made
from the same fare (either order, the latest vote winning, the comment kept),
individual and agency applications, `(repeat)` marking, all three CSV layouts,
Basic auth and its lockout, the HTTPS redirect, the flood cap; one-time codes
against `test/twofactor-stub.mjs` (what 2Factor is asked to send, wrong and
used-up codes, the 30-second wait, expiry after 5 minutes, the limits per
number, per network and per day, 2Factor refusing, honeypot and invalid forms
sending nothing, all three forms saving only with the code, marked Phone
verified); an older
database (the columns and rows production had before votes, consent, cities
and agencies) upgraded in place with its rows intact —
and, with a test clock (`RB_TEST=1` plus an `X-RB-Now` header, test servers
only), analytics across days: what is and isn't counted (crawlers, excluded
browsers, other sites' pages), yesterday summed plus today live, every
dashboard section, a label sent to inject HTML shown escaped, the daily CSV,
"Don't count this browser", the campaign link maker, totals outliving 13
months, and a backlog summed eight days at a time. And for the website
changes v2: every way of typing a city page's address (a 301 to the page, the
query kept; a near miss still not found), Home at the root and open to search
engines, `/beta/` and `/buddy` sent on (the query kept), a signup made on a city page named
after it, an application's consent refused when unticked and saved with its
version and language (an unknown language left blank, an overlong version
cut), the applications' minimum lengths, and `events.csv`: its columns, one
row per stored event with its details, session, visitor and first touch, and
its days held to 1–31.

`verify.mjs` serves `dist/` and the Worker with `wrangler dev`, checks each
page's caching (sent `no-cache`, its scripts asked for by the hash of what is
served and kept a year), drives the pages headless — no Hourly (an old `?type=hourly` link opens a round trip),
one way, a late departure, a three-day round trip, a same-day Jaipur round trip long enough for the long-drive rule (warning, rest
stop, then the drive-through switch and back), an out-of-area pickup, the map
picker (open, drag, re-caption, tap a place, confirm, then price the pinned
point), fullscreen map, mobile viewport — and re-prices every estimate with
the backend's `fare_breakdown` on the exact inputs the page used — with Get
Estimate disabled and its hint until the trip is complete (the dates start
empty), a trip under 40 km refused in PRD 6.3's words, the error screen when
the route lookup fails, the pickup time
drawn like the date fields, the three sections under the map (trip type,
trip duration and distance, set alike, each on one line; on a 360px phone one
under the other), the fare on its own, "Inclusive of all taxes", the §2.4
lines, and the disclaimers. Then the forms: a 👎 with a comment (no
message, one `fare_feedback`),
then joining the waitlist under the same estimate (one row with the vote,
the confirmation with the trip and Get Another Estimate, and PRD 10.2's
events with their properties: `signup_completed`, `otp_*`,
`estimate_completed`, `estimator_opened`, `estimate_started`), the
`/contact/` waitlist card, About's Join the Waitlist pop-up, Home's hero's,
an individual driver's application from an old `/beta/#apply` link and a driver
agency's from Contact's own button, each refused once (a short number, no
tick, a short GSTIN), then confirmed with the one-time code the stand-in
2Factor received (a wrong code refused, "Change number", the resend
countdown, focus on the code field) and read back from the admin download,
Phone verified, with its source (`estimate` or `hero`) and the page each
signup came from; the consent lines' links to the legal pages, Get Estimate
on the confirmations without a trip, and the partner form empty when opened
again. About's sections, its
FAQ (the first answer open, one at a time) and its links to `/estimate/`;
Contact's "Get in touch." and support@justdrivers.in; old `/beta/#about`,
`#contact` and `#apply` links landing on their pages, `/buddy` on the partner
application; Home (`/`, where `/beta/` lands): the
JustDrivers design's words (never "Buddy" or "police"), its links to
`/estimate/` and the two trip types, its header and footer (the logo, "Book.
Rest. Arrive.", "पार्टनर बनें", no line under the columns) and an
HTML page of its own — no design canvas, image slots or in-browser
compiling, no `noindex`; no How It Works (an old link opens Home), the closing
band, the CTA redirect, and Home, About, Contact and a city page fitting a 390px phone. Last of all, a server without the 2Factor key: the pop-up says
the code couldn't be sent, confirms nothing, and nothing is saved. The
headers of `/estimate/`, `/about/` and `/contact/` are each measured against
Home's at 1280px and 390px — every part's box, font and colour, and the
open phone menu — and must match except for the page underlined. Last, `/admin` must count the run
exactly (one visitor, every fare shown, signups and both kinds of
application, the 👎, the funnels, destinations, mistyped numbers per form,
clicks, the wrong code under Problems, the 40 km refusal), its chart must
show a day on hover, every beacon must carry the run's one visitor_id and
one session, and the stored events must hold no phone number, one-time code,
name, licence, agency detail, comment or address; it says JustDrivers, and
never Buddy. Then the legal pages (served, `noindex`, out of the sitemap,
support@justdrivers.in) and `/buddy/terms/` sent on to `/partner/terms/`, the site's code without the
app-only rates, the cookie notice's Privacy Policy link, and M7: a visit
from `/?utm_source=test&utm_campaign=qa` that signs up under an estimate
keeps that first touch on its row.

For the website changes v2, `verify.mjs` also opens all six city pages and
checks each against `src/cities/cities.mjs` and `routes.json`: the four trip
cards (distance, drive time, "From" fare, link and label), the tips with their
drive times, the title, h1, canonical, breadcrumb, pickups, nearby areas, the
city menu, the beta tag and the band in Hindi with its WhatsApp button; each page's own intro; the city
menu going to the city chosen; `/New-Chandigarh` landing on its page; the
footer's Cities column; a 360px phone (no sideways scrolling, the wordmark
making room for the 44px menu). Then a card's link into the estimator: One
Way, Sector 17 → Delhi looked up and chosen, no date yet; priced at 9 AM it
must show the card's "From" fare, re-priced by the backend too, under the
route-only heading (DS05). The partner application runs in both languages:
Hindi first (हि, named हिंदी), English with one tap (the band and the
remembered choice following, the footer's "पार्टनर बनें" staying Hindi), no errors and Get OTP greyed on an empty form, the consent line
and its links, Get OTP turning on only with every field right and the box
ticked, Apply on WhatsApp (the number, the message in the language chosen, a
tab of its own), the one code box (typed digits, a code pasted on them, Backspace, SMS
autofill), Verify & Submit Application, then an agency in Hindi (a short GSTIN
flagged in Hindi, its consent, Verify & Submit Agency Application, its own
confirmation), each saved with the consent, its version and the language.
The beta tag on Home is measured with the rest of its header against the
other pages', and the stored events must show the language switches,
both applications with their languages, the city switch, and the estimator
opened from a city page.

Tapping a place icon is exercised by firing the click Google fires for one (a
click carrying a `placeId`) rather than hunting for the icon's pixel, which is
unreliable headlessly: that tests this page's handler, and leaves "are the
icons clickable" to Google's side of the contract.

By default it serves the build as **`www.justdrivers.in` on port 80**, resolved
to 127.0.0.1 inside Chromium, so the browser sends the production referrer —
the one the key actually allows. Google's referrer patterns take no wildcard
port (`localhost:*/*` matches nothing); if your key allows an explicit
`localhost:8098/*`, run with `VERIFY_HOST=localhost VERIFY_PORT=8098`. When
`HTTPS_PROXY` is set (the Claude Code sandbox), every Google request is replayed
from Node through the proxy and fulfilled into the page, because Chromium's own
tunnels through that proxy fail; elsewhere the browser fetches directly. A
replay gives up after 15 seconds, so a hung one (the Google Fonts stylesheet,
which the pages' scripts wait for) can't use up a whole navigation's wait.

The test browser is counted like a visitor: `site.js` is told to count it
(`window.__rbCountAutomation`), and its user agent drops "Headless" — set for
the whole browser at launch, because a per-page override misses the beacon a
page sends as it is left, which the Worker would then drop as a bot.

## Deploying (Cloudflare Workers Builds)

One Worker: the static files in `./website/dist` plus the script
`./website/worker/index.js`, bound to the D1 database `ridebuddy`.
`wrangler.jsonc` lives at the **repository root** because Workers Builds runs
from there. Static files are served before the script runs, so the script only
sees `/api/*`, `/admin` and addresses no page has (a city spelt another way,
`/beta/`, `/buddy`).

| Field | Value |
|---|---|
| Repository | `zVoiku/RideBuddy` |
| Project name | `ridebuddy` (must match `name` in `wrangler.jsonc`) |
| Build command | `npm run build` |
| Deploy command | `npx wrangler deploy` |
| Build variable | `GOOGLE_MAPS_BROWSER_KEY` |
| Secret (runtime) | `ADMIN_PASSWORD` — Settings → Variables and secrets |
| D1 binding | `DB` → `ridebuddy` (`database_id` in `wrangler.jsonc`) |

Preview builds of other branches (`wrangler versions upload`) bind the same
database, so test submissions from a preview land in the real lists.

Validate config changes locally with `npx wrangler deploy --dry-run`.

**Caching** (`src/_headers`). The pages — `/`, `/estimate/`, `/about/`,
`/contact/`, `/privacy/`, `/terms/`, `/partner/terms/` and the city pages — are sent `no-cache`: a browser checks each with
Cloudflare on every visit (a quick 304 when nothing changed), so a deploy
shows at once. The scripts and stylesheet `build.mjs` makes
(`/estimate/app.js`, `/shared/pages.js`, `/shared/site.css`, `/site.js`) are
asked for by content, `?v=<hash>`, and kept a year; a build that changes one
gives it a new address. So a page always arrives with the files built with it,
never an old page with a new script. Pictures keep a 5-minute cache. A new page needs its own `no-cache` line in `_headers`;
the build versions its scripts by itself.

**Search engines.** `/`, `/estimate/`, `/about/`, `/contact/` and the city
pages are listed in `src/sitemap.xml`, which `src/robots.txt` points to; the
legal pages stay out until their text is final (`noindex`). The site's own `robots.txt` blocks no AI
crawlers: lines that do, at the top of the live file, are Cloudflare's
managed robots.txt, which it puts before ours. To stop that: the
`justdrivers.in` zone → Security → Settings → Bot traffic → "Instruct AI
bot traffic with robots.txt" off (older dashboards: Security → Bots,
"Manage your robots.txt" → "Disable robots.txt configuration"). "Block AI
bots" on the same page blocks them at the edge whatever `robots.txt` says,
so set it to allow too if AI search should read the site. Then check
`https://justdrivers.in/robots.txt`. In Google Search Console, add
`justdrivers.in` and submit its sitemap. Every page is `lang="en-IN"`, with its
own title and description, a canonical link on the bare domain, and the
shared icons and sharing card from `src/shared/head.html` (the logomark as
32px and 180px PNGs, and `/shared/img/og.jpg`, the Home hero at 1200×630 —
both made by `build.mjs`; swap in the favicon pack from Drive when it's final).

### The addresses

The site's address is `justdrivers.in`. It is set up in Cloudflare's
dashboard and at the registrar, not in `wrangler.jsonc` (which has no
`routes`, so a deploy leaves all of this alone):

1. **The zone** — `justdrivers.in` is a Cloudflare site (Free plan), its
   nameservers at the registrar (GoDaddy) set to the two Cloudflare gives it.
2. **The custom domain** — Workers & Pages → ridebuddy → **Domains** → **Add
   Domain**: `justdrivers.in`. Adding it creates its DNS record and
   certificate; it fails if the name already has an A, AAAA or CNAME record,
   so delete that record (DNS → Records) first — never the MX or TXT records
   email needs. Use a custom domain, not a route: a route only runs the Worker
   for a name that already has a DNS record, and creates none.
3. **www → root** — `www.justdrivers.in` only redirects, so it isn't on the
   Worker: a proxied DNS record `AAAA www 100::` (Cloudflare's placeholder for
   a name that only redirects) and the zone's Redirect Rule, template
   "Redirect from WWW to root" (`https://www.*` → `https://${1}`, 301, query
   string kept). SSL/TLS → Edge Certificates → **Always Use HTTPS** is on, so
   `http://` addresses reach that rule too.
4. **tendwell.in**, the company's domain, forwards to `https://justdrivers.in`
   (domain forwarding at the registrar, 301).
5. **Email** — support@justdrivers.in needs a mailbox or a forward; Cloudflare
   Email Routing (the `justdrivers.in` zone → Email → Email Routing) can
   forward it to an existing inbox, adding its own MX and TXT records.

The pages' canonical links, `og:url` and `og:image` use `justdrivers.in`.
The Maps key's referrers must allow `justdrivers.in/*` and
`www.justdrivers.in/*`: `test/verify.mjs` serves the build as
`www.justdrivers.in` (`VERIFY_HOST`).

## Known limitations

- **One shared admin password**, no per-person accounts or audit trail. If
  more people need the lists, put `/admin` behind Cloudflare Access instead.
- **Analytics are a floor, not a census**: script blockers and browsers that
  never ran `/site.js` aren't counted, and WhatsApp and other apps usually
  hide where a visit came from ("Direct or an app") — campaign links fix that.
  Cities come from the visitor's connection, so mobile data often shows a big
  city nearby.
- **Free-plan headroom.** The dashboard's work per load is bounded (eight days
  summed, D1 doing the adding up) and analytics cap their own writes, but a
  very busy site is better served by Workers Paid ($5/month): 30 s CPU, 1,000
  D1 calls a request, 50M rows written a month.
- **The legal pages are placeholders.** `/privacy/`, `/terms/` and
  `/partner/terms/` exist, and every consent line, the disclaimer, the cookie
  notice and the footer link them, but each says its text is to come. Put
  Legal's text, version and effective date in `src/privacy/index.html`,
  `src/terms/index.html` and `src/partner/terms/index.html`, then drop their
  `noindex` and add them to `src/sitemap.xml`.
- **No Hourly on the website.** The app still offers it, priced by the
  backend at the legacy ₹249/h, outside Rate Table v1.10
  (`uncovered_by_rate_table`).
- **One-time codes cost money, and the forms depend on them.** Without the
  2Factor key, or with no SMS credit left, no phone form can save. The SMS
  says JustDrivers only once a DLT template in that name is approved and named (see
  "Setting up the one-time codes"). A
  visitor who confirms a number gets no lasting "remembered" state: joining
  again from another form asks for a new code.
- **Drive-through is estimate-only.** The website shows its price behind the
  switch (§1C, Phase 1); a booking is always the rest stop, since the
  drive-through needs both Terms of Use to allow it first (compliance item 4).
  The app shows the warning and the rest-stop fare only.
- **Home's first step** still says "A specific fare in seconds — right here on
  this page.", as the design does, though the estimator is a page of its own.
- The map uses the classic `google.maps.Marker`; moving to Advanced Markers
  needs a Map ID from the Cloud console.
- Routing uses `google.maps.DirectionsService`, the browser twin of the
  Directions web service the app calls. Google marked it deprecated in
  February 2026 in favour of `google.maps.routes.Route.computeRoutes` (not
  scheduled for shutdown). Switching means enabling the Routes API on the key
  and migrating the app's `getDirections()` at the same time, so both sides
  keep pricing on the same route.
- Live routing puts Sector 17 → Shimla at ~114 km and 3 h 14 min, so the
  calculator reads ₹1,612 against the rate table's illustrative ₹1,613 at
  115 km. Expected: §2.3's distances are illustrative, and the pass rule is the
  formula applied to Google's values.
