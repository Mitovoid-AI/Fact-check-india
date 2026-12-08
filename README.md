# Fact Check Live

A Chrome extension that fact-checks a video while you watch it. It reads what is being said, picks out the factual claims (numbers, records, events, "X did Y"), checks each one against the web, and shows a verdict with sources in Chrome's side panel, next to the video.

It works best on YouTube. On other sites it records the video's sound and transcribes it.

## Install

1. Get the code: `git clone https://github.com/Mitovoid-AI/Fact-check-india.git` (or download the ZIP from GitHub and unzip it).
2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose the `Fact-check-india` folder (the one containing `manifest.json`).
4. The settings page opens. Paste an OpenRouter API key (create one at [openrouter.ai/settings/keys](https://openrouter.ai/settings/keys)), press **Check key**, then **Save settings**.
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

- **Captions** (YouTube only, the default when a video has captions): the extension reads the whole caption track, then checks it about 90 seconds ahead of where you are watching. Verdicts are usually ready by the time the claim is spoken. Nothing past that window is checked, so you only pay for what you watch.
- **Audio** (live streams, videos without captions, any other site): the extension records the video's sound in 15-second pieces and sends them to a speech-to-text model. Verdicts arrive about 30 to 60 seconds after the claim is spoken.

On sites other than YouTube, Chrome asks once for permission to read pages. The extension only reads a page after you press Start checking on it.

## Costs

You pay OpenRouter directly. The panel's footer shows what this session cost, as OpenRouter reports it for each call.

Rough estimates with the default models, from OpenRouter's price list on 8 December 2026:

| Step | Model | Estimate |
| --- | --- | --- |
| Finding claims | `google/gemini-3.8-flash` ($0.825 per million input tokens, $4.125 per million output) | about $0.0025 per minute of video, about $0.15 per hour |
| Checking one claim | same model, plus web search ($0.007 per search, up to 3 searches) | about $0.015 to $0.035 per claim |
| Audio transcription | `elevenlabs/scribe-v2` | listed at $0.0000611 per unit; if that unit is a second of audio, about $0.22 per hour |

How many claims a video has varies a lot. A dense speech can have a few dozen per hour, so expect roughly $0.50 to $2 per hour of video. These are estimates, not measurements: the per-session cost in the panel is the real number.

To spend less: allow fewer web searches per claim in Settings. To get better verdicts: pick a stronger checking model (for example `anthropic/claude-sonnet-5.5`), which costs more per claim.

## Settings

| Setting | Default | Notes |
| --- | --- | --- |
| Finds the claims | `google/gemini-3.8-flash` | Any OpenRouter chat model |
| Checks each claim | `google/gemini-3.8-flash` | Must support tool calling (it uses OpenRouter's `openrouter:web_search` tool) |
| Transcribes audio | `elevenlabs/scribe-v2` | Any model from OpenRouter's speech-to-text list |
| Spoken language | Detect automatically | Setting it (for example Hindi) helps transcription |
| Write explanations in | English | |
| Web searches per claim | 3 | 1 to 5 |

The key is stored in `chrome.storage.local`, on this computer only, and is sent only to `openrouter.ai`.

## Limitations

- **AI verdicts can be wrong.** The checker is told to prefer primary sources and to answer "Can't verify" when unsure. A verdict with no sources is changed to "Can't verify" automatically, and links the model cites that did not come from its web search are removed. Read the sources before repeating a verdict.
- **Not yet run against the real OpenRouter API.** It was built from OpenRouter's documentation (December 2026) and tested end to end with mocked API responses, because there was no key at build time. The first real run is the first test of the prompts and of how the chosen models answer. If a model misbehaves, change it in Settings.
- **YouTube captions depend on YouTube's player internals.** The extension captures the caption file YouTube's own player downloads (fetching it directly is blocked by a token only the player has). This is not a public API and can break when YouTube changes its player. When it fails, the panel offers to switch to Audio.
- **No speaker separation.** Captions don't say who is talking, so a claim quoted by an interviewer looks the same as one made by the politician. The extension names a speaker only when the title, description or transcript makes it clear.
- **Transcription errors can produce wrong checks.** Auto-generated captions often get numbers and names wrong. The checker is told to answer "Can't verify" rather than "False" when the number looks misheard, but it won't always catch it.
- **Audio mode can't record every video.** Videos embedded from another site inside an iframe, and DRM-protected videos, cannot be recorded. YouTube ads are skipped. Pieces recorded while you seek, or above 2.5× playback speed, are dropped.
- **Keep the side panel open.** Checking runs in the panel. Closing it stops checking, and results are not saved.
- **The icon is a placeholder.** Replace the files in `icons/` with a real logo.

## Development

```
npm test
```

This runs the unit tests (Node 20+, no dependencies). See `AGENTS.md` for how the extension is put together. The prompts live in `src/lib/prompts.js`.

After editing, click the reload button on the extension's card in `chrome://extensions`, then reload any open YouTube tabs.
