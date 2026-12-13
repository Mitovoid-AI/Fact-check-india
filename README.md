# Fact Check Live

A Chrome extension that fact-checks a video while you watch it. It reads what is being said, picks out the factual claims (numbers, records, events, "X did Y"), checks each one against the web, and shows a verdict with sources in Chrome's side panel, next to the video.

It works on YouTube, including Shorts. When a video has no captions, or is a live stream, it records the video's sound and transcribes it.

Users sign in with an emailed code. Each plan includes a number of minutes of video a month: a small free allowance, then paid monthly plans through Razorpay. The AI calls run on your server (Supabase), with your OpenRouter key, so users never need a key of their own. Admins get a dashboard with revenue, subscriptions, usage and AI cost.

Before anyone can use it, the server has to be set up once: see [Set up the backend](#set-up-the-backend).

## Install

1. Get the code: `git clone https://github.com/Mitovoid-AI/Fact-check-india.git` (or download the ZIP from GitHub and unzip it).
2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose the `Fact-check-india` folder (the one containing `manifest.json`).
4. The settings page opens. Enter your email, press **Email me a code**, and type the 6-digit code from the email.
5. Pin the extension (puzzle-piece icon in the toolbar, then the pin next to Fact Check Live).

Chrome 116 or newer is required.

## Use

1. Open a YouTube video.
2. Click the extension icon. The side panel opens.
3. Press **Start checking**.

Each claim appears as a card when the video reaches it:

| Label | Meaning |
| --- | --- |
| **True** | Accurate, nothing important missing |
| **Mostly true** | Right in substance, but a figure is slightly off or it needs clarification |
| **Misleading** | Some truth, but cherry-picked, missing context, or a wrong comparison |
| **False** | Contradicted by reliable evidence |
| **Can't verify** | No reliable evidence either way, or it is opinion. Used whenever the checker is unsure |

Each card has a confidence level (high, medium or low), a one-line summary, the correct figure when the claim got it wrong, and **Why, and N sources**, which opens the explanation and links. Click the timestamp on a card to jump the video to that moment.

The box at the top scores the video so far: the share of checkable claims that held up (True + Mostly true). "Can't verify" results are listed but left out of the percentage, because no evidence is not the same as false. There is no per-claim "accuracy percentage": the model's confidence is not a calibrated probability, so the extension does not pretend it is.

### Captions or Audio

- **Captions** (YouTube only, the default when a video has captions): the extension reads the whole caption track, then checks it about 90 seconds ahead of where you are watching. Verdicts are usually ready by the time the claim is spoken. Nothing past that window is checked, so only the minutes you watch are counted.
- **Audio** (live streams and videos without captions): the extension records the video's sound in 15-second pieces and sends them to a speech-to-text model. Verdicts arrive about 30 to 60 seconds after the claim is spoken.
- **Shorts** work in both modes. A Short plays again when it ends; in Audio mode the extension stops listening at that point and checks what it heard, so a replay isn't transcribed or counted again. Swiping to the next Short stops checking; press Start checking to check the new one.

Other sites aren't supported: the extension has no permission to read them.

## Plans and minutes

The settings page shows the current plan, the minutes used this month, the date they reset, and the plans on offer. Prices show in rupees in India and in US dollars elsewhere (picked from the computer's time zone). **Choose** opens Razorpay's payment page in a new tab; the plan changes as soon as Razorpay confirms the first payment. **Cancel subscription** keeps the paid plan until the end of the month already paid for, then moves the account to Free.

- A month is a calendar month in India time. Unused minutes don't carry over.
- Captions mode counts the minutes of video checked (each window is about a minute). Audio mode counts the minutes recorded. Claim checks don't use minutes, but are limited to about 6 per minute checked so one account can't run up the bill.
- When the minutes run out, checking stops with a message and a **See plans** button. Nothing is ever charged beyond the plan price.
- The last window can go up to 2 minutes over the limit, because a window is counted when it starts.

## Costs (for the operator)

You pay OpenRouter for every user's checks; users pay you through their plan. Set plan prices so the minutes they include cover the AI cost, Razorpay's fee (about 2% plus GST on the fee for Indian cards and UPI) and your own tax. The admin dashboard shows the real AI cost per minute once people use it; use that number, not the estimate below.

Rough estimates with the default models, from OpenRouter's price list on 8 December 2026:

| Step | Model | Estimate |
| --- | --- | --- |
| Finding claims | `google/gemini-3.8-flash` ($0.825 per million input tokens, $4.125 per million output) | about $0.0025 per minute of video, about $0.15 per hour |
| Checking one claim | same model, plus web search ($0.014 per search on 13 December 2026, up to 3 searches) | about $0.017 to $0.05 per claim |
| Audio transcription | `elevenlabs/scribe-v2` | listed at $0.0000611 per unit; if that unit is a second of audio, about $0.22 per hour |

How many claims a video has varies a lot. The first real test (13 December 2026: 15 minutes of a Hindi speech from captions, 8 claims checked) cost $0.19, about $0.013 per minute.

The plans are priced on $0.03 (₹2.70 at 90 rupees to the dollar) per minute of video, about 2.4 times that test, to allow for talk-heavy videos and Audio mode. India: that cost plus 50%, plus Razorpay's fee (2.36%). Outside India: plus 150%, plus the fee for international cards (3.54%). Rounded up:

| Plan | Video a month | India | Outside India |
| --- | --- | --- | --- |
| Free | 15 minutes | ₹0 | $0 |
| Starter | 2 hours | ₹499 | $9.49 |
| Pro | 6 hours | ₹1,499 | $27.99 |
| Max | 15 hours | ₹3,749 | $69.99 |

A user can check up to 6 claims per minute of video. Someone who always does that costs you far more than $0.03 a minute, so watch the dashboard's heaviest users. Fixed costs (Supabase Pro once you need it, $25 a month) are not in these prices.

To spend less: lower `MAX_SEARCHES` (web searches per claim). To get better verdicts: set a stronger `VERIFY_MODEL` (for example `anthropic/claude-sonnet-5.5`), which costs more per claim. Both are server settings, below.

## Settings

Users can set:

| Setting | Default | Notes |
| --- | --- | --- |
| Spoken language | Detect automatically | Setting it (for example Hindi) helps transcription, and a video without captions in that language is transcribed from its audio |
| Write explanations in | English | |

The models and the number of web searches are set on the server (see [Server settings](#server-settings)), the same for everyone.

## Set up the backend

You need a [Supabase](https://supabase.com) project, a [Razorpay](https://razorpay.com) account with Subscriptions enabled, an [OpenRouter](https://openrouter.ai) key with credits, and the [Supabase CLI](https://supabase.com/docs/guides/local-development/cli/getting-started).

### 1. Database and functions

From the project folder:

```
supabase login
supabase link --project-ref <your-project-ref>
supabase db push
supabase secrets set OPENROUTER_API_KEY=<key> RAZORPAY_KEY_ID=<key id> RAZORPAY_KEY_SECRET=<key secret> RAZORPAY_WEBHOOK_SECRET=<a long random string>
supabase functions deploy
```

`db push` runs `supabase/migrations/`, which creates the tables, the Free plan (15 minutes a month) and every database function. `functions deploy` needs Docker running; without Docker, add `--use-api`. Supabase gives the functions `SUPABASE_URL` and the service key on its own.

### 2. Sign-in emails

In the Supabase dashboard, **Authentication > Emails > Templates**: in both **Magic link** and **Confirm sign up**, put the code in the email, for example `Your code is {{ .Token }}`. The extension asks for the 6-digit code; it doesn't use links.

Supabase's built-in email sender only sends a couple of emails an hour, and only to your own team's addresses. Before real users sign up, set up your own SMTP server under **Authentication > Emails > SMTP Settings** (any transactional email service works).

### 3. Plans in Razorpay

1. In Razorpay, finish KYC and ask for **Subscriptions** to be enabled. Test mode works without KYC: use the test keys and test plans first.
2. The database already has the plans (Starter, Pro, Max, above). In Razorpay, **Subscriptions > Plans > Create plan** six times, monthly: each plan once in INR and once in USD, at the prices above. USD plans need **International payments** turned on for your account. Copy each `plan_...` id.
3. Put the ids in the Supabase **SQL editor**:

   ```sql
   update public.plans set razorpay_plan_id = 'plan_INR_STARTER', razorpay_plan_id_usd = 'plan_USD_STARTER' where id = 'starter';
   update public.plans set razorpay_plan_id = 'plan_INR_PRO', razorpay_plan_id_usd = 'plan_USD_PRO' where id = 'pro';
   update public.plans set razorpay_plan_id = 'plan_INR_MAX', razorpay_plan_id_usd = 'plan_USD_MAX' where id = 'max';
   ```

   Until a plan has an id, the settings page shows it with **Opens soon**. `price_paise` and `price_usd_cents` are only what the extension shows (₹499 = 49900, $9.49 = 949); Razorpay charges the price on its plan, so keep them the same, and update the website's pricing table (`docs/index.html`) too when you change them. Change the free allowance with `update public.plans set minutes_per_month = 15 where id = 'free';`. To stop selling a plan, set `active = false` (people already on it keep it).
4. **Account & Settings > Webhooks > Add new webhook**:
   - URL: `https://<your-project-ref>.supabase.co/functions/v1/razorpay-webhook`
   - Secret: the same `RAZORPAY_WEBHOOK_SECRET` you set above
   - Events: all `subscription.*` events, and `refund.processed`

Each subscription is set to renew for up to 120 months (`RAZORPAY_TOTAL_COUNT`), and stops sooner if the user cancels.

### 4. Point the extension at your server

Fill in `src/config.js`:

```js
export const CONFIG = Object.freeze({
  supabaseUrl: 'https://<your-project-ref>.supabase.co',
  supabaseKey: '<publishable key, sb_publishable_... (or the legacy anon key)>',
  termsUrl: 'https://your-site/terms',
  privacyUrl: 'https://your-site/privacy',
});
```

The publishable key is meant to be public; the secret key never goes in the extension. If you use a custom Supabase domain, add it to `host_permissions` in `manifest.json`.

Razorpay asks for a website with terms, privacy, refund and contact pages before it approves an account, so you'll need those pages anyway; the sign-in form links the first two.

### 5. Make yourself an admin

Sign in once from the extension's settings page, then in the SQL editor:

```sql
update public.profiles set is_admin = true where email = 'you@example.com';
```

Reload the settings page: an **Admin dashboard** link appears.

### Server settings

Set with `supabase secrets set NAME=value`, then redeploy the functions.

| Name | Default | Notes |
| --- | --- | --- |
| `OPENROUTER_API_KEY` | (required) | Your OpenRouter key |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` | (required) | From Razorpay's API Keys page. Test keys start with `rzp_test_` |
| `RAZORPAY_WEBHOOK_SECRET` | (required) | The webhook's secret |
| `EXTRACT_MODEL` | `google/gemini-3.8-flash` | Finds the claims. Any OpenRouter chat model |
| `VERIFY_MODEL` | `google/gemini-3.8-flash` | Checks each claim. Must support tool calling (it uses OpenRouter's `openrouter:web_search` tool) |
| `STT_MODEL` | `elevenlabs/scribe-v2` | Transcribes audio. Any OpenRouter speech-to-text model |
| `MAX_SEARCHES` | 3 | Web searches per claim, 1 to 5 |
| `RAZORPAY_TOTAL_COUNT` | 120 | Most monthly charges in one subscription |

The rupee rate used for AI cost on the dashboard is in the `app_config` table (`usd_inr`, 90 to start): `update public.app_config set value = '88' where key = 'usd_inr';`.

## Admin dashboard

Open it from the link at the bottom of Settings (admins only). Pick 7 days, 30 days, 90 days or 12 months. All dates are India time.

- **Net revenue**: what Razorpay charged, minus refunds and Razorpay's fees. GST you owe on your own sales is not deducted.
- **Monthly recurring revenue**, paying users and the share of accounts that pay, new accounts, minutes checked, AI cost (OpenRouter's reported cost in rupees) and margin (net revenue minus AI cost).
- Charts of revenue, sign-ups, minutes and AI cost per day (per week or month for longer ranges). Hover or use the arrow keys for values; each chart has a table view.
- Verdict counts, revenue by plan, subscriptions by status, and the accounts with the highest AI cost, to spot anyone costing more than they pay.

The dashboard only reads from your database. Refunds, plan changes and cancellations for other users are done in the Razorpay dashboard; the webhook brings the result back.

## Publish to the Chrome Web Store

1. Set up the backend and fill in `src/config.js` (above). Reviewers sign in and try the extension, so it has to work.
2. Raise `version` in `manifest.json`. The icons are in `icons/`; their SVG sources and the store's promo tile are in `store/images/`.
3. Publish the website. It's in `docs/` (home with pricing, privacy, terms, cancellation and refunds, delivery, contact) and is served by GitHub Pages from `main` at https://mitovoid-ai.github.io/Fact-check-india/. Replace every highlighted `[bracketed]` part first (`grep -c 'class="fill"' docs/*.html` should print 0 for each page) and have the policies checked by a lawyer or CA.
4. Run `npm run pack`. It builds `dist/fact-check-live-<version>.zip` with only `manifest.json`, `src/` and `icons/`, and stops if `src/config.js` is empty.
5. In the Chrome Web Store developer dashboard, upload the ZIP and fill in each tab from `store/listing.md` (description, permission reasons, data-use answers, reviewer instructions).

## Limitations

- **AI verdicts can be wrong.** The checker is told to prefer primary sources and to answer "Can't verify" when unsure. A verdict with no sources is changed to "Can't verify" automatically, and links the model cites that did not come from its web search are removed. Read the sources before repeating a verdict.
- **Not yet run against the real services.** OpenRouter, Supabase and Razorpay were built from their documentation (December 2026) and tested with mocked responses: the database rules ran in a real Postgres (PGlite), and the extension was driven in a browser against a simulated server. Nothing has been deployed, no real email or payment has gone through, and the Edge Functions have not run on Supabase's Deno runtime. Test the whole flow with Razorpay test keys before taking real money. If a model misbehaves, change it in the server settings.
- **Payments and tax are your responsibility.** Check with a CA whether you need GST registration (at ₹20 lakh turnover, or earlier in some cases) and what your refund policy must say. Razorpay decides whether to enable Subscriptions and UPI Autopay for your account.
- **YouTube captions depend on YouTube's player internals.** The extension captures the caption file YouTube's own player downloads (fetching it directly is blocked by a token only the player has). This is not a public API and can break when YouTube changes its player. When it fails, the panel offers to switch to Audio. Shorts rely on the Shorts player's internals in the same way; they were tested on a stand-in page, not yet on real Shorts.
- **No speaker separation.** Captions don't say who is talking, so a claim quoted by an interviewer looks the same as one made by the politician. The extension names a speaker only when the title, description or transcript makes it clear.
- **Transcription errors can produce wrong checks.** Auto-generated captions often get numbers and names wrong. The checker is told to answer "Can't verify" rather than "False" when the number looks misheard, but it won't always catch it.
- **YouTube only.** Other video sites aren't supported in this version (it would need permission to read every site, which makes the Chrome Web Store review slower and stricter).
- **Audio mode can't record every video.** DRM-protected videos cannot be recorded. YouTube ads are skipped. Pieces recorded while you seek, or above 2.5× playback speed, are dropped.
- **Keep the side panel open.** Checking runs in the panel. Closing it stops checking, and results are not saved (the minutes used stay used).

## Development

```
npm test
```

This runs the unit tests (Node 20+). Run `npm install` first to also run the database tests, which load the migration into PGlite, an in-process Postgres. See `AGENTS.md` for how the extension and server are put together. The prompts live in `supabase/functions/_shared/prompts.js`; redeploy the functions after changing them.

After editing, click the reload button on the extension's card in `chrome://extensions`, then reload any open YouTube tabs.
