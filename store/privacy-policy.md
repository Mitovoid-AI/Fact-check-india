<!--
DRAFT, not legal advice. Have a lawyer or CA review it before publishing.
Replace everything in [square brackets]. It describes the code as written on
2026-12-08 with the default server settings; update it if you change the AI
models, add analytics, or store more data.
-->

# Privacy Policy

Last updated: [date]

This policy explains what the Fact Check Live browser extension and its server collect, why, and who else handles it. Fact Check Live is run by [legal business name], [registered address] ("we").

## What we collect

**Your account.** Your email address, which you use to sign in. We send you a one-time code; there is no password.

**Sign-in session.** After you sign in, a session token is stored in your browser (Chrome's extension storage) so you stay signed in. Your settings (spoken language and the language explanations are written in) are stored there too.

**What you check.** When you press "Start checking" on a video, the extension sends to our server:
- the caption text of the part of the video being checked, or a recording of its sound when captions aren't available;
- the video's title, channel, web address, publish date and the start of its description, to give the checker context;
- the claims found in it, to check them.

On YouTube, the extension's script runs on every YouTube page so it can read captions, but nothing leaves your browser until you press "Start checking". The extension does not run on other websites.

We do not store the captions, audio, claims or verdicts after the check. They are shown in your browser and gone when you close the side panel.

**Usage.** For each account and day we keep how many minutes of video were checked, how many claims, how many of each verdict, how many checks failed, and what the AI processing cost us. We use this to enforce your plan's minutes and to run the service.

**Payments.** If you buy a plan, Razorpay collects your payment details on its own page. We never see your card or UPI details. Razorpay tells us your subscription's status and each payment's amount, fee, method (for example "upi" or "card") and date, which we keep with your account.

**Technical logs.** Our hosting provider keeps standard logs of requests to our server, which include IP addresses and times.

## What we don't do

- We don't sell your data or share it for advertising.
- We don't track the websites you visit. The extension only runs on YouTube, and only sends the video you choose to check.
- We don't use your data for anything other than running and improving Fact Check Live, billing you, and meeting legal obligations.

The use of information received from Chrome APIs adheres to the [Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/), including the Limited Use requirements.

## Who else handles your data

We use these service providers. They may process data outside India.

| Provider | What for | What they receive |
| --- | --- | --- |
| Supabase | Hosting, database, sign-in | Everything listed above that reaches our server |
| OpenRouter, and the AI model providers it sends requests to (by default Google for finding and checking claims, ElevenLabs for transcribing audio) | Finding claims, transcribing audio, checking claims | Caption text or audio, video details, claims |
| The web search provider OpenRouter uses | Searching the web for evidence | Search queries built from the claims |
| Razorpay | Payments | Your payment details, email, subscription |
| [Email provider] | Sending sign-in codes | Your email address |

Each provider handles data under its own privacy policy. [Optional: link each provider's policy.]

## How long we keep it

- Account, usage and subscription records: while your account exists.
- When you delete your account, we delete your email, usage and subscription records. Payment records are kept without your email for [8] years, as required for tax and accounting.
- Server logs: as long as our hosting provider keeps them, [usually a few days].

## Your choices and rights

- **Delete your account:** email [privacy@your-site] from your account's email address and we will delete it within [30] days.
- **Access or correct your data:** email the same address.
- **Stop using the extension:** remove it from Chrome. This deletes the session and settings stored in your browser. Cancel any paid plan first from the extension's settings page.

[If you serve users in India: add the contact details of the person who answers questions about personal data under the Digital Personal Data Protection Act, 2023.]

## Children

Fact Check Live is not meant for anyone under [18]. We don't knowingly collect data from children.

## Security

Data is sent over HTTPS. Access to our database is limited to the server and the people who run the service.

## Changes

If we change this policy, we will update the date at the top and, for important changes, tell signed-in users in the extension.

## Contact

[legal business name], [registered address], [privacy@your-site]
