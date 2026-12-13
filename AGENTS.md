# AGENTS.md: Fact Check Live

Chrome extension (Manifest V3, plain ES modules, no build step) that fact-checks claims in a playing YouTube video and shows verdicts with sources in Chrome's side panel. Users sign in by emailed code and get a monthly allowance of video minutes from their plan (Free, or a paid Razorpay subscription). Every AI call goes through a Supabase Edge Function that holds the OpenRouter key and meters usage. Admins see revenue and usage on a dashboard page inside the extension.

Keep this file in sync when an architectural decision below changes.

## Layout

```
manifest.json            MV3 manifest. Static content scripts on youtube.com only
src/config.js            Supabase URL + publishable key, terms/privacy links. Filled in per deployment
src/background.js        Service worker: opens the side panel on toolbar click, settings on install,
                         removes the old API-key settings on update
src/content/yt-main.js   YouTube page context (world MAIN): captures caption files, reads player metadata
src/content/content.js   Isolated content script: video state, seek, audio recording, bridge to yt-main
src/sidepanel/           Side panel UI and controller (sidepanel.js). Runs the pipeline
src/options/             Settings page: sign-in, plan and minutes, upgrade/cancel, languages
src/admin/               Admin dashboard (admin.html/js/css) and its SVG column chart (chart.js)
src/shared/base.css      Design tokens shared by panel, settings and dashboard
src/lib/                 Pure logic, no chrome.* except settings.js and backend.js. Unit-tested in Node
  backend.js             Supabase client: email-code sign-in, token refresh, Edge Function and RPC calls
  factcheck.js           The 3 checking calls, sent to the factcheck Edge Function
  session.js             FactCheckSession: transcript windows, scheduling, queues, errors
  transcript.js          Caption parsing (json3, XML), windowing, time formatting
  claims.js              Claim validation, duplicate detection
  verdict.js             Verdict names and labels
  score.js               Video-level tally
  settings.js            chrome.storage.local settings and defaults
supabase/
  config.toml            Supabase CLI project config (verify_jwt off for the three functions)
  migrations/            Schema, RLS, grants and all database functions; later files add to the first
                         (20261213: dollar prices, the paid plans, region-aware billing)
  functions/
    factcheck/           Edge Function: sign-in check, metering, OpenRouter calls
    billing/             Edge Function: start or cancel a Razorpay subscription
    razorpay-webhook/    Edge Function: signed Razorpay events -> rzp_apply_event
    _shared/             Plain JS shared by the functions, unit-tested in Node:
                         handlers, openrouter.js, prompts.js, checker.js, grounding.js,
                         razorpay.js, supa.js, http.js, env.js
tests/                   node:test tests (npm test); sql.test.js runs the migration in PGlite
icons/                   Extension icons, 16-128 px (SVG sources in store/images/)
scripts/pack.mjs         npm run pack: zips manifest.json, src/ and icons/ into dist/ for the Chrome Web Store
docs/                    Public website on GitHub Pages (plain HTML, .nojekyll, pricing.js picks ₹ or $): home and pricing, privacy, terms,
                         refunds, delivery, contact. Unfilled text is marked class="fill"
store/                   Store listing text, permission reasons, data-use answers;
                         images/: icon SVG sources (icon-16.svg is the thicker 16 px version), promo tile
```

## Data flow

1. The user presses Start in the side panel. It refuses before doing anything if the extension isn't configured, the user isn't signed in, or the month's minutes are used up. The panel targets the active tab (or `?tab=<id>` when opened as a page, used by tests).
2. Transcript source:
   - **Shorts:** on `/shorts/<id>` pages the video id comes from the path and both scripts use the Shorts player (`#shorts-player`), not `#movie_player`, which a watch page visited earlier leaves in the page. When the player still holds the previous video (just after a swipe or a navigation), `info` answers `not-ready`: the panel asks again on its next poll, and Start says the video is still loading.
   - **Captions (YouTube):** `yt-main.js` hooks `fetch`/XHR at `document_start` and keeps every `/api/timedtext` response the player gets. Direct fetches of caption URLs return empty because YouTube requires a PO token only the player has. Order of attempts: an already captured response; re-fetching a caption URL the player used (from the hook or `performance.getEntriesByType('resource')`, since those URLs carry the token); the plain track URL; telling the player to load the track (`setOption('captions','track',…)`, then `toggleSubtitles`) and waiting for the request. The player's caption on/off state is restored afterwards.
   - **Audio (YouTube live streams and videos without captions):** `content.js` records `video.captureStream()` audio with `MediaRecorder` (WebM/Opus, 32 kbps). It restarts the recorder every 15 s, so each chunk is a standalone file. It drops chunks spanning a seek or an ad, or with odd timing. Chunks go to the panel via `runtime.sendMessage`, then to the factcheck function (`task: 'transcribe'`), which calls OpenRouter `/audio/transcriptions`. Recording stops if the panel stops listening. On a Short, a jump from the last 1.5 s back to the start is the Short looping: the chunk is cut at the end, recording stops (`audio.finished`, which the panel does not restart), the panel calls `session.endAudio()` so the last words are checked at once, and the status reads "Heard the whole Short". Replays are not transcribed or charged again.
   - **Spoken language (Settings):** when set, captions in that language are picked first, and a video with no caption track in it defaults to Audio, because YouTube sometimes labels its auto captions with the wrong language (a Hindi speech captioned as Bangla). The user can still choose Captions by hand.
3. `FactCheckSession` cuts the transcript into windows (captions: ~60 s, at sentence ends; audio: every ~28 s of speech, or when the video pauses). For each window, the panel calls the factcheck function (`task: 'extract'`, with the window's length in seconds) and the extraction model returns check-worthy claims as standalone English sentences with timestamps. The previous 30 s of transcript is sent as context only.
4. Each claim is verified (`task: 'verify'`) by the checking model with the `openrouter:web_search` server tool (`max_results` 5, `max_uses` = setting). The user message is short and claim-first because search queries are built from it. Repeated claims (similar wording and the same numbers) are checked once.
5. `normalizeVerdict` (server side, `_shared/grounding.js`) grounds the answer: an unknown verdict becomes `unverifiable`; sources not present in the response's `url_citation` annotations are dropped; a non-`unverifiable` verdict with no sources is downgraded to `unverifiable`/low.
6. The panel renders cards newest first, keyed by claim id (cards are rebuilt only when their content changes). All model text is inserted with `textContent`; links must be http(s).

## Scheduling rules (session.js)

- Captions mode checks windows from the playhead up to `LOOKAHEAD` = 90 s ahead, and pauses extraction when 8 claims are queued. Claims stay hidden until `t <= playhead + 1.5 s`. Seeking re-prioritises automatically.
- Extraction runs one window at a time. Verification runs up to 3 at once, ordered by time from the playhead.
- Fatal errors stop the session: 401 (signed out), 402 (minutes used up; the banner offers See plans), 503 (the server's OpenRouter key, credits or model is broken; logged in the function, shown to users as an outage). 5 consecutive failures also stop it. Other failures mark the window or claim (a claim can be retried). Restarting the same video and mode resumes the session and requeues failed or interrupted work.
- During YouTube ads the playhead is held. A different `videoKey` stops the session.

## Accounts, plans and metering

- Sign-in is Supabase Auth email OTP (a 6-digit code, no password). The session lives in `chrome.storage.local` (`fclSession`) and is refreshed within 60 s of expiry.
- A trigger creates a `profiles` row (plan `free`) for each new auth user. `plans` holds each plan's rupee price (`price_paise`), dollar price (`price_usd_cents`), `minutes_per_month` and `popular`; paid rows carry a Razorpay plan id per currency (`razorpay_plan_id` for INR, `razorpay_plan_id_usd`). Plans without an id are shown but not sold ("Opens soon").
- Customers in India pay in rupees, everyone else in US dollars. The settings page and the website pick the currency from the time zone alone (Asia/Kolkata = India), with no switch, at the owner's request. The server trusts the currency the client sends.
- Both show the plans as a comparison table in a teal accent (the only hue besides the verdict colours, used only for plans and upgrading): ticks and crosses for what each plan's minutes cover, worked out from `minutes`, and the buy buttons repeated under the table.
- Usage is counted per calendar month in India time (`fc_period`). The factcheck function reserves usage with `fc_consume` before calling OpenRouter, then `fc_record` stores the cost and verdict in `usage_daily`. If the call fails, `fc_refund` gives the reservation back.
- What counts: extract and transcribe calls count the seconds of video they cover (extract clamped to 10-120 s, audio to 1-20 s). Verify calls count as claims, not minutes. A user is stopped once `seconds_used` reaches the limit, so the last window can go up to 2 minutes over.
- Abuse limits (429 `limit`): at most 6 claim checks per minute used plus 10, and audio seconds at most 180 s ahead of minutes used. Input sizes are capped in `factcheck-handler.js` (`LIMITS`).

## Billing (Razorpay)

- `billing` function, `subscribe` (`plan`, `currency`): refuses if the user already has a live subscription, reuses an unpaid checkout link for the same plan and currency (less than a day old), otherwise creates a Razorpay subscription with `notes.user_id` and returns its `short_url`, which the settings page opens in a new tab.
- `billing`, `cancel`: an active or pending subscription is cancelled at the end of the paid cycle; anything else is cancelled at once.
- The plan only changes from the webhook. `razorpay-webhook` checks `X-Razorpay-Signature` (HMAC-SHA256 of the raw body) and passes the event to `rzp_apply_event`, which is idempotent on `x-razorpay-event-id`, ignores events older than the stored one, never reopens a cancelled, completed or expired subscription, records captured or refunded payments (with Razorpay's fee and tax) and `refund.processed` refunds, then sets `profiles.plan_id` from the subscriptions that are still live. Either Razorpay plan id maps to the plan, and sets `subscriptions.currency`. A payment in another currency is stored at Razorpay's `base_amount` in rupees when the event has it. A database error returns 500 so Razorpay retries.

## Admin dashboard

- `src/admin/admin.html`, linked from Settings when `is_admin` is true. It makes one call, `admin_stats(from, to)`, which raises 42501 unless the caller's profile has `is_admin`. Admins are made by SQL (`update public.profiles set is_admin = true where email = ...`).
- It shows net revenue (charged minus refunds and Razorpay fees), MRR (dollar subscriptions converted at `app_config.usd_inr`), paying users and conversion, sign-ups, minutes checked, AI cost in rupees (OpenRouter USD times `app_config.usd_inr`), margin, verdict counts, revenue by plan, subscriptions by status and the heaviest users by AI cost. Ranges: 7, 30, 90 days or 12 months; charts bucket by day (up to 31 days), week (up to 120) or month.
- Charts follow the dataviz rules: one series hue, hover and keyboard tooltips, a table view for each chart, no dual axes.

## Decisions and why

- **Paid plans, server-held key (replaced bring-your-own-key on 2026-12-08):** to charge users, the OpenRouter key must not be in the extension, so every model call goes through the factcheck function. There is no own-key option.
- **Supabase:** Auth, Postgres and Edge Functions in one service, so the backend is one migration and three small functions. All business rules live in SQL functions that run as `security definer`; the Edge Functions only check the caller and call them.
- **Explicit grants:** the migration revokes execute on every function from public/anon/authenticated, grants only what each role needs, and grants table access explicitly, because new Supabase projects no longer expose new objects to the API roles by default.
- **`verify_jwt = false` on all three functions:** the webhook has no Supabase JWT at all, and the other two verify the token themselves with `/auth/v1/user`, which works with both the legacy JWT keys and the new `sb_` keys.
- **Razorpay Subscriptions:** works for an Indian business with PAN and Udyam registration (no GST needed to sign up), takes UPI Autopay and cards, and renews by itself. The operator still has to check GST and e-mandate rules for their own case.
- **Minutes of video, per India-time calendar month:** a unit users understand, and close to what drives cost (extraction cost scales with minutes; claim checks are rate-limited per minute).
- **OpenRouter only:** one key covers claim finding, web-grounded checking and speech-to-text. Defaults (`google/gemini-3.8-flash` for both chat steps, `elevenlabs/scribe-v2` for STT) were picked from OpenRouter's live model list on 2026-12-08.
- **Server tool over the `web` plugin:** OpenRouter deprecated `plugins: [{id: "web"}]` in favour of `tools: [{type: "openrouter:web_search"}]`, which also lets the model search more than once.
- **Pricing (2026-12-13):** plans are priced on an AI cost of $0.03 per minute of video (the first real test measured $0.013; the margin of safety covers talk-heavy videos and Audio mode): India = cost + 50% + Razorpay's 2.36% fee, abroad = cost + 150% + 3.54%, rounded up. Free 15 min; Starter 2 h ₹499/$9.49; Pro 6 h ₹1,499/$27.99 (popular); Max 15 h ₹3,749/$69.99. Prices live in the `plans` table and, as static text, in `docs/index.html` and `store/listing.md`.
- **Labels, not a per-claim percentage:** model confidence is not calibrated. The only percentage is the video-level share of checkable claims that held up.
- **YouTube only (2026-12-10):** for the first Chrome Web Store release, the optional `<all_urls>` permission and the panel's other-sites path (asking for the permission, injecting into all frames, picking the frame with the biggest video) were removed, because broad host permissions mean a slower, stricter review. `content.js` still copes with non-YouTube pages but is never injected into them. The removed code is in commit b2762cc.
- **Pipeline in the side panel page, not the service worker:** MV3 service workers are suspended when idle, and the panel is open while checking anyway.

## Testing

- `npm test`: unit tests for every module in `src/lib/` and `supabase/functions/_shared/` with mocked fetch/API, plus `sql.test.js`, which runs the real migrations in PGlite (Postgres in WASM, with a stub `auth` schema and the Supabase roles) to test quotas, RLS, grants, webhook idempotency and ordering, and `admin_stats`. It is skipped if `@electric-sql/pglite` isn't installed (`npm install`).
- Backend in the browser (done at build time, scripts not kept): Playwright driving Edge with the unpacked extension, against a simulator that ran the real migration in PGlite and the real handlers, with OpenRouter and Razorpay mocked. Covered sign-in, running out of free minutes, upgrading through a simulated webhook, cancelling, the dashboard numbers against `admin_stats`, chart tooltips, narrow windows and sign-out.
- In-browser verification (done at build time, scripts not kept): Playwright with Chromium loading the unpacked extension, a real YouTube page, OpenRouter mocked with `context.route`. YouTube serves empty caption files to automated browsers, so those runs substituted sample caption responses for the player's own requests. Captions capture against live YouTube captions is therefore only verified in a normal browser by a person.
- Shorts (2026-12-13, scripts not kept): Playwright with Edge and the unpacked extension against a stand-in page served at `www.youtube.com/shorts/...`, with a leftover hidden `#movie_player`, a `#shorts-player` with Hindi captions, a swipe whose player switches 2.5 s late, and a 12 s looping clip; the backend mocked for every tab (the Settings tab opened on install would otherwise send the fake sign-in to the real server and sign out). A normal watch page was checked the same way. Real Shorts on youtube.com are not verified: YouTube's Shorts player markup is assumed, not observed.
- Not verified: real OpenRouter responses; real Supabase Auth emails, Edge Function deploys on Deno, and Razorpay's live API and webhooks (no accounts at build time).
