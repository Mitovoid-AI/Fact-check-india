// Side panel: finds the video in the current tab, runs a FactCheckSession for
// it and renders the results. All model output is inserted as text, never HTML.
import { loadSettings, onSettingsChanged } from '../lib/settings.js';
import { CONFIG } from '../config.js';
import { createBackend, chromeSessionStore, SESSION_KEY } from '../lib/backend.js';
import { createApi } from '../lib/factcheck.js';
import { FactCheckSession } from '../lib/session.js';
import { parseJson3, parseTimedTextXml, formatClock, hasCaptionsIn } from '../lib/transcript.js';
import { scoreClaims } from '../lib/score.js';
import { VERDICTS, VERDICT_LABEL } from '../lib/verdict.js';

const AUDIO_CHUNK_SECONDS = 15;
const POLL_MS = 1000;

// ?tab=<id> pins the panel to one tab (used when the panel is opened as a page, and by tests).
const params = new URLSearchParams(location.search);
const pinnedTab = params.has('tab') ? Number(params.get('tab')) : null;

const backend = createBackend({ url: CONFIG.supabaseUrl, key: CONFIG.supabaseKey, store: chromeSessionStore() });
let settings = await loadSettings();
// Kept in sync (no await needed) because start() must request the page
// permission before awaiting anything.
let signedIn = !!(await backend.getSession());
let account = null; // plan and minutes used, as the server last reported them
onSettingsChanged(async (changes) => {
  settings = await loadSettings();
  if (changes[SESSION_KEY]) {
    signedIn = !!changes[SESSION_KEY].newValue;
    account = null;
    refreshAccount();
  }
  scheduleRender();
});
const api = createApi({
  backend,
  getSettings: () => settings,
  onAccount: (a) => {
    account = { ...account, ...a };
    scheduleRender();
  },
});

async function refreshAccount() {
  if (!backend.configured || !signedIn) return;
  try {
    account = await backend.account();
  } catch {
    // Shown again on the next successful call; the server enforces the limits anyway.
  }
  scheduleRender();
}
refreshAccount();

const outOfMinutes = () => !!account && account.seconds_used >= account.seconds_limit;
const openSettings = () => chrome.runtime.openOptionsPage();
const signInAction = { label: 'Sign in', run: openSettings };
const plansAction = { label: 'See plans', run: openSettings };

const $ = (id) => document.getElementById(id);
const ui = {
  settingsBtn: $('settingsBtn'),
  videoTitle: $('videoTitle'),
  videoMeta: $('videoMeta'),
  sourcePick: $('sourcePick'),
  startBtn: $('startBtn'),
  stopBtn: $('stopBtn'),
  sourceHint: $('sourceHint'),
  statusLine: $('statusLine'),
  banner: $('banner'),
  bannerText: $('bannerText'),
  bannerAction: $('bannerAction'),
  bannerClose: $('bannerClose'),
  scoreBox: $('scoreBox'),
  scoreMain: $('scoreMain'),
  scoreBar: $('scoreBar'),
  scoreLegend: $('scoreLegend'),
  scoreSub: $('scoreSub'),
  claimList: $('claimList'),
  emptyState: $('emptyState'),
  costLine: $('costLine'),
};

const view = {
  tabId: null,
  tabUrl: '',
  frameId: 0,
  state: null, // last state reported by the content script
  info: null, // YouTube metadata for state.videoKey
  infoKey: null,
  source: null, // user's choice of 'captions' | 'audio'
  starting: false,
  startStep: '',
  banner: null, // { text, kind, action }
  session: null,
  sessionTab: null,
  sessionFrame: 0,
  sessionKey: null,
  captionTrack: null,
  audioError: null,
};

class UserError extends Error {
  constructor(message, action) {
    super(message);
    this.action = action;
  }
}

// ---------- talking to the page ----------

function sendToTab(tabId, msg, frameId = 0) {
  if (tabId == null) return Promise.resolve(null);
  return chrome.tabs.sendMessage(tabId, { to: 'fcl-content', ...msg }, { frameId }).catch(() => null);
}

async function currentTabId() {
  if (pinnedTab != null) return pinnedTab;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.id ?? null;
}

async function tabUrl(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    return tab?.url || '';
  } catch {
    return '';
  }
}

// YouTube only: the extension has no permission to read other sites.
const isYouTubeUrl = (url) => /^https:\/\/(www\.)?youtube\.com\//.test(url || '');

async function injectYouTube(tabId) {
  await chrome.scripting.executeScript({ target: { tabId }, files: ['src/content/yt-main.js'], world: 'MAIN' });
  await chrome.scripting.executeScript({ target: { tabId }, files: ['src/content/content.js'] });
}

// ---------- polling the video ----------

let polling = false;
async function poll() {
  if (polling) return;
  polling = true;
  try {
    const s = view.session;
    const following = s && s.running ? view.sessionTab : await currentTabId();
    if (following !== view.tabId) {
      view.tabId = following;
      view.frameId = s && s.running ? view.sessionFrame : 0;
      view.state = null;
      view.info = null;
      view.infoKey = null;
      view.source = null;
    }
    if (view.tabId == null) return;
    view.tabUrl = await tabUrl(view.tabId);

    let st = await sendToTab(view.tabId, { type: 'state' }, view.frameId);
    // YouTube tabs opened before the extension was installed have no content script yet.
    if (!st && isYouTubeUrl(view.tabUrl)) {
      try {
        await injectYouTube(view.tabId);
        st = await sendToTab(view.tabId, { type: 'state' }, 0);
      } catch {
        st = null;
      }
    }
    view.state = st;

    if (st?.isYouTube && st.hasVideo && view.infoKey !== st.videoKey) {
      const info = await sendToTab(view.tabId, { type: 'info' }, 0);
      if (info && !info.error) {
        view.info = info;
        view.infoKey = st.videoKey;
      }
    }

    if (s && s.running && view.sessionTab === view.tabId && st) {
      if (st.videoKey !== view.sessionKey) {
        stopSession();
        showBanner('The video changed, so checking stopped. Press Start checking to check this one.', 'warn');
      } else {
        // During an ad the timeline belongs to the ad: hold the last position.
        s.setPlayhead(st.isAd ? s.playhead : st.currentTime, st.paused || st.isAd);
        view.audioError = s.mode === 'audio' ? st.audio?.error || null : null;
        if (s.mode === 'audio' && !st.audio?.running && !st.audio?.error && !st.audio?.finished) {
          // The content script stopped recording (e.g. it lost contact): restart it.
          // It stops on purpose at the end of a Short (`finished`).
          sendToTab(view.sessionTab, { type: 'audio-start', chunkSec: AUDIO_CHUNK_SECONDS }, view.sessionFrame);
        }
      }
    }
  } finally {
    polling = false;
    scheduleRender();
  }
}

// ---------- starting and stopping ----------

// False when the user set a spoken language and the video has no captions in it.
function captionsInSpokenLanguage() {
  return hasCaptionsIn(view.info?.tracks, settings.audioLanguage);
}

function languageName(code) {
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) || code;
  } catch {
    return code;
  }
}

function defaultSource() {
  const tracks = view.info?.tracks || [];
  if (view.state?.isYouTube && tracks.length && !view.info?.isLive && captionsInSpokenLanguage()) return 'captions';
  return 'audio';
}

function chosenSource() {
  return view.source || defaultSource();
}

function captionsAvailable() {
  return !!(view.state?.isYouTube && (view.info?.tracks || []).length);
}

function videoMeta(st, info) {
  return {
    title: info?.title || st?.title || 'Untitled video',
    channel: info?.channel || '',
    publishDate: info?.publishDate || null,
    isLive: !!info?.isLive,
    description: info?.description || '',
    url: st?.url || '',
  };
}

function captionErrorText(code) {
  switch (code) {
    case 'no-captions':
      return 'This video has no captions. Switch to Audio to transcribe it instead.';
    case 'capture-failed':
      return "YouTube didn't hand over the captions. Switch to Audio, or reload the page and try again.";
    case 'not-ready':
      return 'This video is still loading. Try again in a moment.';
    case 'page-helper-timeout':
    case 'no-player':
      return 'The YouTube player is not ready. Reload the page, then press Start checking again.';
    default:
      return `Could not load captions (${code || 'no response'}). Switch to Audio to transcribe instead.`;
  }
}

const useAudioAction = { label: 'Use audio instead', run: () => { view.source = 'audio'; start(); } };

async function start() {
  hideBanner();
  if (!backend.configured) {
    showBanner('This copy of the extension is not connected to a server yet. See "Set up the backend" in the README.', 'error');
    return;
  }
  if (!signedIn) {
    showBanner('Sign in with your email to start checking.', 'error', signInAction);
    return;
  }
  if (outOfMinutes()) {
    showBanner(quotaText(), 'error', plansAction);
    return;
  }
  const tabId = view.tabId;
  if (tabId == null) return;
  if (!isYouTubeUrl(view.tabUrl) && !view.state?.isYouTube) {
    showBanner('Fact Check Live works on YouTube. Open a video on youtube.com, then press Start checking.', 'error');
    return;
  }
  view.starting = true;
  view.startStep = 'Looking for the video…';
  scheduleRender();
  try {
    try {
      if (!(await sendToTab(tabId, { type: 'state' }, 0))) await injectYouTube(tabId);
      view.frameId = 0;
    } catch (e) {
      throw new UserError(`Could not read this page: ${e.message}`);
    }

    const st = await sendToTab(tabId, { type: 'state' }, view.frameId);
    if (!st?.hasVideo) throw new UserError('No video found on this page. Start playing the video, then try again.');
    const info = st.isYouTube ? await sendToTab(tabId, { type: 'info' }, 0) : null;
    // Just after a swipe to the next Short the player can still hold the last one.
    if (info?.error === 'not-ready') throw new UserError(captionErrorText('not-ready'));
    if (info && !info.error) {
      view.info = info;
      view.infoKey = st.videoKey;
    }
    const mode = st.isYouTube ? chosenSource() : 'audio';

    // Same video and source as the stopped session: carry on where it left off.
    const prev = view.session;
    if (prev && !prev.running && view.sessionKey === st.videoKey && prev.mode === mode && view.sessionTab === tabId) {
      prev.start();
      prev.setPlayhead(st.currentTime, st.paused);
      if (mode === 'audio') await sendToTab(tabId, { type: 'audio-start', chunkSec: AUDIO_CHUNK_SECONDS }, view.frameId);
      return;
    }

    const session = new FactCheckSession({ api, video: videoMeta(st, view.info), mode, onUpdate: scheduleRender });
    if (mode === 'captions') {
      view.startStep = 'Loading captions…';
      scheduleRender();
      const cap = await sendToTab(tabId, { type: 'captions', lang: settings.audioLanguage || undefined }, 0);
      if (!cap || cap.error) throw new UserError(captionErrorText(cap?.error), useAudioAction);
      const segments = cap.json ? parseJson3(cap.json) : parseTimedTextXml(cap.xml || '');
      if (!segments.length) throw new UserError('The captions for this video are empty.', useAudioAction);
      session.loadSegments(segments);
      view.captionTrack = cap.track;
    } else {
      view.captionTrack = null;
      const ok = await sendToTab(tabId, { type: 'audio-start', chunkSec: AUDIO_CHUNK_SECONDS }, view.frameId);
      if (!ok) throw new UserError('Could not start recording the video sound. Reload the page and try again.');
    }

    if (view.session?.running) view.session.stop();
    view.session = session;
    view.sessionTab = tabId;
    view.sessionFrame = view.frameId;
    view.sessionKey = st.videoKey;
    view.audioError = null;
    session.start();
    session.setPlayhead(st.currentTime, st.paused);
  } catch (e) {
    showBanner(e.message || String(e), 'error', e.action);
  } finally {
    view.starting = false;
    view.startStep = '';
    scheduleRender();
  }
}

function stopSession() {
  const s = view.session;
  if (!s) return;
  s.stop();
  if (s.mode === 'audio') sendToTab(view.sessionTab, { type: 'audio-stop' }, view.sessionFrame);
  scheduleRender();
}

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type !== 'fcl:audio-chunk' && msg?.type !== 'fcl:audio-end') return;
  const s = view.session;
  if (!s || !s.running || s.mode !== 'audio') return;
  if (sender.tab?.id !== view.sessionTab || msg.videoKey !== view.sessionKey) return;
  if (msg.type === 'fcl:audio-end') s.endAudio();
  else s.addAudioChunk({ base64: msg.base64, format: msg.format, start: msg.start, end: msg.end });
});

// ---------- banner ----------

function showBanner(text, kind = 'error', action = null) {
  view.banner = { text, kind, action };
  scheduleRender();
}

function hideBanner() {
  view.banner = null;
  scheduleRender();
}

// ---------- rendering ----------

let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    render();
  });
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) node.append(c);
  return node;
}

const wholeMinutes = (seconds) => Math.floor(Math.max(0, seconds) / 60);

function quotaText() {
  const plan = account?.plan?.name ? `${account.plan.name} plan` : 'plan';
  const resets = account?.resets_on ? ` It resets on ${new Date(`${account.resets_on}T00:00:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'long' })}.` : '';
  return `You've used this month's ${wholeMinutes(account?.seconds_limit || 0)} minutes on the ${plan}. Upgrade for more.${resets}`;
}

function accountLine() {
  if (!backend.configured) return 'Not connected to a server';
  if (!signedIn) return 'Not signed in';
  if (!account?.plan) return '';
  const left = wholeMinutes(account.seconds_limit - account.seconds_used);
  return `${account.plan.name} plan · ${left} of ${wholeMinutes(account.seconds_limit)} min left this month`;
}

function render() {
  const s = view.session;
  const sessionHere = s && view.sessionTab === view.tabId;
  const running = !!(s && s.running);
  const st = view.state;

  // Video header
  const title = sessionHere ? s.video.title : view.info?.title || (st?.hasVideo ? st.title : null);
  ui.videoTitle.textContent = title || (st ? 'No video on this page' : 'Open a video to check it');
  const meta = [];
  const v = sessionHere ? s.video : view.info;
  if (v?.channel) meta.push(v.channel);
  if (v?.publishDate) meta.push(v.publishDate);
  if (v?.isLive) meta.push('Live');
  ui.videoMeta.textContent = meta.join(' · ');

  // Source picker
  const capOk = captionsAvailable();
  const source = running ? s.mode : st?.isYouTube ? chosenSource() : 'audio';
  for (const input of ui.sourcePick.querySelectorAll('input')) {
    input.checked = input.value === source;
    input.disabled = running || view.starting || (input.value === 'captions' && !capOk);
  }
  if (running) ui.sourceHint.textContent = '';
  else if (st?.isYouTube && !capOk && view.info) ui.sourceHint.textContent = view.info.isLive ? 'Live stream: audio is transcribed as it plays.' : 'No captions on this video: audio will be transcribed.';
  else if (source === 'audio' && capOk && !captionsInSpokenLanguage()) ui.sourceHint.textContent = `This video has no ${languageName(settings.audioLanguage)} captions, so its audio will be transcribed. Choose Captions to use its captions anyway.`;
  else if (source === 'audio' && capOk) ui.sourceHint.textContent = 'Audio costs a little more than captions but can be more accurate.';
  else ui.sourceHint.textContent = '';

  // Buttons
  ui.startBtn.hidden = running;
  ui.stopBtn.hidden = !running;
  ui.startBtn.disabled = view.starting || view.tabId == null || !(isYouTubeUrl(view.tabUrl) || st?.isYouTube);
  const resumable = s && !running && view.sessionKey === st?.videoKey && sessionHere;
  ui.startBtn.textContent = view.starting ? 'Starting…' : resumable ? 'Resume checking' : 'Start checking';

  renderStatus(s, sessionHere, running);
  renderBanner(s, sessionHere);
  renderScore(s, sessionHere);
  renderClaims(s, sessionHere);
  renderEmpty(s, sessionHere, running);

  ui.costLine.textContent = accountLine();
}

function renderStatus(s, sessionHere, running) {
  ui.statusLine.replaceChildren();
  if (view.starting) {
    ui.statusLine.append(el('span', { class: 'spinner', 'aria-hidden': 'true' }), view.startStep);
    return;
  }
  if (!sessionHere || !s) return;
  if (s.status === 'error') {
    ui.statusLine.append(s.errorKind === 'quota' ? "Stopped: this month's minutes are used up." : 'Stopped because of an error.');
    return;
  }
  if (!running) {
    ui.statusLine.append('Stopped.');
    return;
  }
  const parts = [];
  if (s.mode === 'captions') {
    const t = view.captionTrack;
    parts.push(t ? `Reading captions: ${t.name}${t.kind === 'asr' && !/auto/i.test(t.name) ? ' (auto-generated)' : ''}` : 'Reading captions');
  } else {
    parts.push(s.transcribing ? 'Transcribing audio' : view.state?.audio?.finished ? 'Heard the whole Short' : 'Listening to the audio');
  }
  if (s.verifying) parts.push(`checking ${s.verifying} claim${s.verifying > 1 ? 's' : ''}`);
  else if (s.extracting) parts.push('finding claims');
  if (view.state?.isAd) parts.push('paused for the ad');
  else if (view.state?.paused) parts.push('video paused');
  if (s.busy) ui.statusLine.append(el('span', { class: 'spinner', 'aria-hidden': 'true' }));
  ui.statusLine.append(parts.join(' · '));
}

function renderBanner(s, sessionHere) {
  let b = view.banner;
  if (!b && sessionHere && s?.status === 'error' && s.error) {
    b = { text: s.error, kind: 'error', action: s.errorKind === 'quota' ? plansAction : s.errorKind === 'auth' ? signInAction : null };
  } else if (!b && sessionHere && s?.running && view.audioError) {
    b = { text: view.audioError, kind: 'warn' };
  } else if (!b && sessionHere && s?.running && s.warning) {
    b = { text: s.warning, kind: 'warn', dismissWarning: true };
  }
  ui.banner.hidden = !b;
  if (!b) return;
  ui.banner.className = `banner${b.kind === 'warn' ? ' warn' : ''}`;
  ui.bannerText.textContent = b.text;
  ui.bannerAction.hidden = !b.action;
  if (b.action) {
    ui.bannerAction.textContent = b.action.label;
    ui.bannerAction.onclick = () => {
      hideBanner();
      b.action.run();
    };
  }
  ui.bannerClose.onclick = () => {
    if (b.dismissWarning && s) s.warning = null;
    hideBanner();
  };
}

function renderScore(s, sessionHere) {
  const visible = sessionHere && s ? s.visibleClaims() : [];
  const score = scoreClaims(visible);
  ui.scoreBox.hidden = score.total === 0;
  if (score.total === 0) return;

  ui.scoreMain.replaceChildren();
  if (score.checkable) {
    ui.scoreMain.append(
      el('strong', { text: `${score.pct}%` }),
      ` of checkable claims held up (${score.heldUp} of ${score.checkable})`
    );
  } else {
    ui.scoreMain.append(`None of the ${score.total} claim${score.total > 1 ? 's' : ''} so far could be verified either way.`);
  }

  ui.scoreBar.replaceChildren(
    ...VERDICTS.filter((v) => score.counts[v]).map((v) => el('span', { class: `b-${v}`, style: `width:${(score.counts[v] / score.total) * 100}%` }))
  );
  ui.scoreBar.setAttribute('aria-label', VERDICTS.filter((v) => score.counts[v]).map((v) => `${VERDICT_LABEL[v]}: ${score.counts[v]}`).join(', '));
  ui.scoreLegend.replaceChildren(
    ...VERDICTS.filter((v) => score.counts[v]).map((v) =>
      el('li', {}, el('i', { class: `b-${v}`, 'aria-hidden': 'true', style: `background:var(--${barVar(v)})` }), `${VERDICT_LABEL[v]} `, el('b', { text: String(score.counts[v]) }))
    )
  );
  const sub = [];
  if (score.unverifiable && score.checkable) sub.push(`${score.unverifiable} couldn't be verified and ${score.unverifiable > 1 ? 'are' : 'is'} not in the percentage.`);
  sub.push(`Up to ${formatClock(s.playhead)} in the video. A score of what was said, not of the speaker.`);
  ui.scoreSub.textContent = sub.join(' ');
}

function barVar(v) {
  return { true: 'v-true', mostly_true: 'v-mostly', misleading: 'v-misleading', false: 'v-false', unverifiable: 'v-unverifiable' }[v];
}

const cardCache = new Map(); // claim id -> { sig, node }

function renderClaims(s, sessionHere) {
  const list = sessionHere && s ? s.visibleClaims().sort((a, b) => b.t - a.t) : [];
  const keep = new Set();
  let prev = null;
  for (const c of list) {
    const base = s.claimResult(c);
    const sig = JSON.stringify([c.status, c.error, base.status, base.result?.verdict, base.result?.summary, c.dupOf]);
    let entry = cardCache.get(c.id);
    if (!entry || entry.sig !== sig) {
      const node = buildCard(s, c, base);
      if (entry) entry.node.replaceWith(node);
      entry = { sig, node };
      cardCache.set(c.id, entry);
    }
    keep.add(c.id);
    // Keep DOM order = newest first without moving nodes that are already in place.
    const want = prev ? prev.nextSibling : ui.claimList.firstChild;
    if (want !== entry.node) ui.claimList.insertBefore(entry.node, want);
    prev = entry.node;
  }
  for (const [id, entry] of cardCache) {
    if (!keep.has(id)) {
      entry.node.remove();
      cardCache.delete(id);
    }
  }
}

function seek(t) {
  if (view.sessionTab == null) return;
  sendToTab(view.sessionTab, { type: 'seek', time: Math.max(0, t - 2) }, view.sessionFrame);
}

function safeHref(url) {
  return /^https?:\/\//i.test(url) ? url : null;
}

function buildCard(s, c, base) {
  const r = base.result;
  const head = el('div', { class: 'claim-head' }, el('button', { class: 'time', type: 'button', 'aria-label': `Jump to ${formatClock(c.t)} in the video`, onclick: () => seek(c.t), text: formatClock(c.t) }));

  const status = base.status;
  if (status === 'done' && r) {
    head.append(el('span', { class: `stamp v-${r.verdict}`, text: VERDICT_LABEL[r.verdict] }));
    head.append(el('span', { class: 'conf', text: `${r.confidence[0].toUpperCase()}${r.confidence.slice(1)} confidence` }));
  } else if (status === 'error') {
    head.append(el('span', { class: 'checking', text: 'Check failed' }));
  } else {
    head.append(el('span', { class: 'checking' }, el('span', { class: 'spinner', 'aria-hidden': 'true' }), status === 'queued' || status === 'duplicate' ? 'Waiting to check' : 'Checking sources'));
  }

  const card = el('li', { class: 'claim', 'data-id': c.id }, head, el('p', { class: 'claim-text', text: c.claim }));
  if (c.quote) {
    card.append(el('p', { class: 'quote' }, el('q', { text: c.quote }), c.speaker ? ` · ${c.speaker}` : ''));
  }
  if (c.dupOf) {
    card.append(el('p', { class: 'note', text: `Repeated claim, first made at ${formatClock(base.t)}.` }));
  }

  if (status === 'done' && r) {
    if (r.summary) card.append(el('p', { class: 'summary', text: r.summary }));
    if (r.correction && (r.verdict === 'false' || r.verdict === 'misleading' || r.verdict === 'mostly_true')) {
      card.append(el('p', { class: 'correction' }, el('b', { text: 'What the evidence says: ' }), r.correction));
    }
    const details = el('details', { class: 'more' }, el('summary', { text: `Why, and ${r.sources.length} source${r.sources.length === 1 ? '' : 's'}` }));
    if (r.explanation) details.append(el('p', { class: 'explanation', text: r.explanation }));
    if (r.sources.length) {
      details.append(
        el(
          'ol',
          { class: 'sources' },
          r.sources.map((src) =>
            el(
              'li',
              { value: String(src.n) },
              safeHref(src.url) ? el('a', { href: safeHref(src.url), target: '_blank', rel: 'noopener noreferrer', text: src.title || src.publisher || src.url }) : src.title,
              src.publisher ? el('span', { class: 'pub', text: ` · ${src.publisher}` }) : ''
            )
          )
        )
      );
    }
    if (r.unconfirmedSources) details.append(el('p', { class: 'note', text: 'The search did not report which pages it used, so these links come from the model and were not confirmed.' }));
    for (const n of r.notes || []) details.append(el('p', { class: 'note', text: n }));
    card.append(details);
  } else if (status === 'error') {
    card.append(
      el(
        'div',
        { class: 'claim-error' },
        el('span', { text: base.error || 'Something went wrong.' }),
        el('button', { class: 'secondary small', type: 'button', onclick: () => s.retryClaim(base.id), text: 'Try again' })
      )
    );
  }
  return card;
}

function renderEmpty(s, sessionHere, running) {
  ui.emptyState.replaceChildren();
  const hasCards = ui.claimList.children.length > 0;
  if (hasCards) return;
  const st = view.state;
  const add = (...nodes) => ui.emptyState.append(...nodes);

  if (!backend.configured) {
    add(el('p', { text: 'This copy of the extension is not connected to a server yet. Whoever set it up needs to follow "Set up the backend" in the README.' }));
    return;
  }
  if (!signedIn) {
    add(
      el('p', { text: 'Sign in with your email to start checking. Each month includes free minutes of video.' }),
      el('button', { class: 'primary small', type: 'button', onclick: openSettings, text: 'Sign in' })
    );
    return;
  }
  if (outOfMinutes() && !(running && sessionHere)) {
    add(el('p', { text: quotaText() }), el('button', { class: 'primary small', type: 'button', onclick: openSettings, text: 'See plans' }));
    return;
  }
  if (running && sessionHere) {
    add(el('p', { text: 'Listening for factual claims. Opinions, promises and jokes are skipped, so quiet stretches are normal.' }));
    const ahead = s.pendingAhead();
    if (ahead) add(el('p', { text: `${ahead} claim${ahead > 1 ? 's are' : ' is'} checked and will appear when the video reaches ${ahead > 1 ? 'them' : 'it'}.` }));
    return;
  }
  if (sessionHere && s) {
    add(el('p', { text: 'No claims checked yet.' }));
    return;
  }
  if (st?.hasVideo) {
    add(el('p', { text: 'Press Start checking. Each claim appears here when the video reaches it, with a verdict and the sources behind it.' }));
    return;
  }
  if (st && st.isYouTube) {
    add(el('p', { text: 'Open a YouTube video to check it.' }));
    return;
  }
  add(el('p', { text: 'Fact Check Live works on YouTube. Open a video on youtube.com to check it.' }));
}

// ---------- wiring ----------

ui.settingsBtn.addEventListener('click', () => chrome.runtime.openOptionsPage());
ui.startBtn.addEventListener('click', start);
ui.stopBtn.addEventListener('click', stopSession);
ui.sourcePick.addEventListener('change', (e) => {
  if (e.target?.name === 'source') {
    view.source = e.target.value;
    scheduleRender();
  }
});

chrome.tabs.onActivated.addListener(() => poll());
chrome.tabs.onUpdated.addListener((id, change) => {
  if (id === view.tabId && (change.status === 'complete' || change.url)) poll();
});
setInterval(poll, POLL_MS);
poll();
