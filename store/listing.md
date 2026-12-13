# Chrome Web Store listing

Text to paste into the Chrome Web Store developer dashboard, field by field. Replace everything in `[square brackets]` first. Check each field against the current dashboard: Google changes field names and limits.

Upload the ZIP that `npm run pack` builds (`dist/fact-check-live-<version>.zip`), not the whole repository.

---

## Store listing tab

### Name

Fact Check Live

(From `manifest.json`. Don't put "YouTube" in the name or the icon: it's Google's trademark.)

### Summary

Comes from `description` in `manifest.json` (132 characters at most):

> Checks the factual claims in a YouTube video while it plays, with a verdict and sources for each.

### Description

```
Fact Check Live checks what is being said in a video while you watch it.

It picks out the factual claims (numbers, records, events, "X did Y"), searches the web for each one, and shows a verdict with its sources in Chrome's side panel, next to the video. Click a claim's timestamp to jump to that moment.

VERDICTS
• True: accurate, nothing important missing
• Mostly true: right in substance, but a figure is slightly off or it needs clarification
• Misleading: some truth, but cherry-picked, missing context or a wrong comparison
• False: contradicted by reliable evidence
• Can't verify: no reliable evidence either way, or it is opinion

Every verdict lists the sources it relied on. A verdict without sources is shown as "Can't verify". The box at the top scores the video so far: the share of checkable claims that held up. It is a score of what was said, not of the speaker.

HOW IT WORKS
• YouTube videos with captions: it reads the captions and checks about 90 seconds ahead of where you are watching, so verdicts are usually ready when the claim is spoken.
• Live streams and videos without captions: it listens to the video's sound and transcribes it. Verdicts arrive 30 to 60 seconds after the claim.
• Choose the language explanations are written in. Setting the spoken language (for example Hindi) improves transcription.

PLANS
Sign in with your email: you get a 6-digit code, no password. The Free plan includes 15 minutes of video a month. Paid monthly plans add more minutes: Starter (2 hours) ₹499, Pro (6 hours) ₹1,499 and Max (15 hours) ₹3,749 a month in India; $9.49, $27.99 and $69.99 elsewhere. Payments are handled by Razorpay. Cancel any time; your plan stays until the end of the month you paid for.

PLEASE NOTE
AI verdicts can be wrong. The checker prefers primary sources and answers "Can't verify" when it is unsure, but read the sources before repeating a verdict.

Fact Check Live is not affiliated with YouTube or Google.

Privacy policy: https://mitovoid-ai.github.io/Fact-check-india/privacy.html
Support: mitovoid.contact@gmail.com
```

### Category and language

- Category: pick the closest from the dashboard's list (News & Weather, or a Tools category).
- Language: English.

### Images

| Image | Size | Status |
| --- | --- | --- |
| Store icon | 128×128 PNG, artwork 96×96 with transparent padding | Ready: `icons/icon128.png` |
| Screenshots | 1280×800 (or 640×400), 1 to 5 | Needed: take them once the backend is live |
| Small promo tile | 440×280 | Ready: `store/images/promo-440x280.png` (Google's pages disagree on whether it's required) |
| Marquee tile | 1400×560 | Optional |

Screenshot ideas: the side panel next to a speech with True and False cards open; the sources list of one card; the settings page with the plan and minutes.

### Links

- Homepage: `https://mitovoid-ai.github.io/Fact-check-india/`
- Support: `https://mitovoid-ai.github.io/Fact-check-india/contact.html`

---

## Privacy practices tab

### Single purpose

```
Fact-check the factual claims spoken in the video playing in the current tab, and show a verdict with sources for each claim in Chrome's side panel.
```

### Permission justifications

**sidePanel**
```
The extension's whole interface (the claims, verdicts and sources) is shown in Chrome's side panel next to the video.
```

**storage**
```
Stores the user's sign-in session and two settings (spoken language and the language explanations are written in) in chrome.storage.local on the user's device.
```

**scripting**
```
When the user presses "Start checking", the extension injects its content script into the current tab to find the playing video, read its playback time and record its audio for transcription. This is needed for YouTube tabs that were already open before the extension was installed. The extension only runs on youtube.com.
```

**Host permission justification** (covers both entries)
```
https://www.youtube.com/*: content scripts read the video's title, channel and playback position, and keep the caption file YouTube's own player downloads, so claims can be matched to the moment they are spoken. Nothing leaves the browser until the user presses "Start checking".

https://*.supabase.co/*: the extension's own server (sign-in, plan and minutes, and the fact-checking requests).
```

### Remote code

```
No, I am not using remote code.
```

All JavaScript ships in the package. The server only returns data (JSON).

### Data usage

Tick these. The first three are clear; the last three are judgment calls, explained below. Under-declaring can get the item taken down, so I'd tick all six.

| Category | Tick | Why |
| --- | --- | --- |
| Personally identifiable information | Yes | The account email |
| Authentication information | Yes | Sign-in session tokens stored on the device and sent to the server |
| Website content | Yes | Caption text and recorded audio of the video being checked, sent to the server and to AI providers |
| Web history | Yes (judgment call) | The URL, title and channel of each video being checked are sent with each request |
| Financial and payment information | Yes (judgment call) | The server keeps each user's payment history from Razorpay (amount, method, date). Card and UPI details never reach the extension or the server |
| Location | Yes (judgment call) | Supabase keeps IP addresses in its sign-in and request logs |
| Health information | No | |
| Personal communications | No | |
| User activity | No | No clicks, keystrokes or scrolling are recorded |

Then tick all three certifications (no selling data, no use unrelated to the single purpose, no use for credit decisions). They are true for this code as written.

### Privacy policy URL

`https://mitovoid-ai.github.io/Fact-check-india/privacy.html` (the source is `docs/privacy.html`).

---

## Distribution tab

- Visibility: start with **Unlisted** (only people with the link can install it) until payments and sign-in have worked for real users, then switch to Public.
- Regions: all regions. Customers in India pay in rupees and everyone else in US dollars (Razorpay international payments must be turned on for dollars).

---

## Test instructions for the reviewer

```
1. Open the extension's settings page (it opens on install). Enter any email address you can read, press "Email me a code", and type the 6-digit code from the email.
2. The Free plan includes 15 minutes of video a month, enough to try it.
3. Open a YouTube video with captions, for example a political speech or interview. Click the extension icon to open the side panel and press "Start checking". Claims appear as cards as the video reaches them; open "Why, and N sources" on a card to see the sources.
4. Paid plans open Razorpay's payment page; they are not needed to test checking.
```

Before submitting: the sign-in email must reach any address, so set up your own SMTP sender in Supabase (its built-in sender only mails your own team).
