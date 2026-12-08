# AGENTS.md: Fact Check Live

Chrome extension (Manifest V3, plain ES modules, no build step) that fact-checks claims in a playing video and shows verdicts with sources in Chrome's side panel. All AI calls go to OpenRouter with the user's own key. There is no backend.

Keep this file in sync when an architectural decision below changes.

## Layout

```
manifest.json            MV3 manifest. Static content scripts on youtube.com only
src/background.js        Service worker: opens the side panel on toolbar click, settings on install
src/content/yt-main.js   YouTube page context (world MAIN): captures caption files, reads player metadata
src/content/content.js   Isolated content script: video state, seek, audio recording, bridge to yt-main
src/sidepanel/           Side panel UI and controller (sidepanel.js). Runs the pipeline
src/options/             Settings page (API key, models, languages, searches per claim)
src/shared/base.css      Design tokens shared by panel and settings
src/lib/                 Pure logic, no chrome.* except settings.js. Unit-tested in Node
  openrouter.js          HTTP client: chat, speech-to-text, key info; retries and error classification
  factcheck.js           The 3 model calls (extract claims, verify claim, transcribe chunk)
  prompts.js             Extraction and verification prompts, JSON schema
  session.js             FactCheckSession: transcript windows, scheduling, queues, cost, errors
  transcript.js          Caption parsing (json3, XML), windowing, time formatting
  claims.js              Claim validation, duplicate detection
  verdict.js             Verdict normalisation and source grounding
  score.js               Video-level tally
  settings.js            chrome.storage.local settings and defaults
tests/                   node:test unit tests (npm test)
icons/                   Placeholder icon (to be replaced)
```

## Data flow

1. The user presses Start in the side panel. The panel targets the active tab (or `?tab=<id>` when opened as a page, used by tests).
2. Transcript source:
   - **Captions (YouTube):** `yt-main.js` hooks `fetch`/XHR at `document_start` and keeps every `/api/timedtext` response the player gets. Direct fetches of caption URLs return empty because YouTube requires a PO token only the player has. Order of attempts: an already captured response; re-fetching a caption URL the player used (from the hook or `performance.getEntriesByType('resource')`, since those URLs carry the token); the plain track URL; telling the player to load the track (`setOption('captions','track',…)`, then `toggleSubtitles`) and waiting for the request. The player's caption on/off state is restored afterwards.
   - **Audio (live streams, no captions, other sites):** `content.js` records `video.captureStream()` audio with `MediaRecorder` (WebM/Opus, 32 kbps). It restarts the recorder every 15 s, so each chunk is a standalone file. It drops chunks spanning a seek or an ad, or with odd timing. Chunks go to the panel via `runtime.sendMessage`, then to OpenRouter `/audio/transcriptions`. Recording stops if the panel stops listening.
3. `FactCheckSession` cuts the transcript into windows (captions: ~60 s, at sentence ends; audio: every ~28 s of speech, or when the video pauses). For each window, the extraction model returns check-worthy claims as standalone English sentences with timestamps. The previous 30 s of transcript is sent as context only.
4. Each claim is verified by the checking model with the `openrouter:web_search` server tool (`max_results` 5, `max_uses` = setting). The user message is short and claim-first because search queries are built from it. Repeated claims (similar wording and the same numbers) are checked once.
5. `normalizeVerdict` grounds the answer: an unknown verdict becomes `unverifiable`; sources not present in the response's `url_citation` annotations are dropped; a non-`unverifiable` verdict with no sources is downgraded to `unverifiable`/low.
6. The panel renders cards newest first, keyed by claim id (cards are rebuilt only when their content changes). All model text is inserted with `textContent`; links must be http(s).

## Scheduling rules (session.js)

- Captions mode checks windows from the playhead up to `LOOKAHEAD` = 90 s ahead, and pauses extraction when 8 claims are queued. Claims stay hidden until `t <= playhead + 1.5 s`. Seeking re-prioritises automatically.
- Extraction runs one window at a time. Verification runs up to 3 at once, ordered by time from the playhead.
- Fatal errors (401 key, 402 credits, 403, model not found) stop the session. 5 consecutive failures also stop it. Other failures mark the window or claim (a claim can be retried). Restarting the same video and mode resumes the session and requeues failed or interrupted work.
- During YouTube ads the playhead is held. A different `videoKey` stops the session.

## Decisions and why

- **Bring your own key, no backend:** a personal tool, with nothing to host. Each user's key stays in `chrome.storage.local`. Publishing for others works the same way (each user brings a key). A hosted key would need a proxy server.
- **OpenRouter only:** one key covers claim finding, web-grounded checking and speech-to-text. Defaults (`google/gemini-3.8-flash` for both chat steps, `elevenlabs/scribe-v2` for STT) were picked from OpenRouter's live model list on 2026-12-08.
- **Server tool over the `web` plugin:** OpenRouter deprecated `plugins: [{id: "web"}]` in favour of `tools: [{type: "openrouter:web_search"}]`, which also lets the model search more than once.
- **Labels, not a per-claim percentage:** model confidence is not calibrated. The only percentage is the video-level share of checkable claims that held up.
- **Pipeline in the side panel page, not the service worker:** MV3 service workers are suspended when idle, and the panel is open while checking anyway.

## Testing

- `npm test`: unit tests for every module in `src/lib/` with mocked fetch/API.
- In-browser verification (done at build time, scripts not kept): Playwright with Chromium loading the unpacked extension, a real YouTube page, OpenRouter mocked with `context.route`. YouTube serves empty caption files to automated browsers, so those runs substituted sample caption responses for the player's own requests. Captions capture against live YouTube captions is therefore only verified in a normal browser by a person.
- Not verified: real OpenRouter responses (no key at build time).
