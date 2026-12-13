// One fact-checking session for one video. Owns the transcript, the windows
// cut from it, the claims found in each window and their verification.
//
// Captions mode: the whole transcript is known up front. Windows are checked
// only up to LOOKAHEAD seconds past the playhead, so you pay for what is
// watched, and verdicts are usually ready by the time the claim is spoken.
// Audio mode: transcript arrives in chunks as the video plays; every
// AUDIO_WINDOW seconds of new speech becomes a window.
//
// The session never touches chrome.* APIs; `api` is injected so tests can mock it.
import { buildWindows, formatLines, contextStartIndex, segEnd } from './transcript.js';
import { normalizeClaims, findDuplicate } from './claims.js';

export const LOOKAHEAD = 90;
export const VERIFY_CONCURRENCY = 3;
export const AUDIO_WINDOW = 28;
export const MAX_CLAIMS_PER_WINDOW = 5;
export const MAX_QUEUED_BEFORE_PAUSE = 8;
export const MAX_CONSECUTIVE_FAILURES = 5;

const HALLUCINATED_FILLER = /^(thank you( for watching)?|thanks for watching|subtitles by .*|you|\.+|\[?music\]?|\[?applause\]?)\.?$/i;

export class FactCheckSession {
  constructor({ api, video, mode, onUpdate = () => {} }) {
    this.api = api;
    this.video = video;
    this.mode = mode; // 'captions' | 'audio'
    this.onUpdate = onUpdate;
    this.segments = [];
    this.windows = [];
    this.claims = [];
    this.playhead = 0;
    this.paused = true;
    this.status = 'idle'; // idle | running | stopped | error
    this.error = null;
    this.errorKind = null;
    this.warning = null;
    this.cost = 0;
    this.extracting = 0;
    this.verifying = 0;
    this.transcribing = 0;
    this.audioFrom = 0;
    this.audioEnded = false; // audio mode: the recording finished (a Short played to its end)
    this.seq = 0;
    this.failures = 0;
    this.audioQueue = Promise.resolve();
    this.controller = new AbortController();
  }

  get running() {
    return this.status === 'running';
  }

  loadSegments(segments) {
    this.segments = segments.slice();
    this.windows = buildWindows(this.segments).map((w) => ({ ...w, status: 'pending' }));
  }

  start() {
    if (this.controller.signal.aborted) this.controller = new AbortController();
    this.status = 'running';
    this.audioEnded = false;
    this.error = null;
    this.errorKind = null;
    this.failures = 0;
    // Work interrupted by a previous stop, or that failed (for example on a bad
    // key that has since been fixed), goes back in the queue.
    for (const w of this.windows) {
      if (w.status === 'extracting' || w.status === 'error') {
        w.status = 'pending';
        w.error = null;
      }
    }
    for (const c of this.claims) {
      if (c.status === 'checking' || c.status === 'error') {
        c.status = 'queued';
        c.error = null;
      }
    }
    this._emit();
    this._pump();
  }

  stop() {
    if (this.status === 'running') this.status = 'stopped';
    this.controller.abort();
    this._emit();
  }

  setPlayhead(time, paused) {
    if (!Number.isFinite(time)) return;
    this.playhead = time;
    this.paused = !!paused;
    // Audio mode: when the video pauses, check what was said so far instead
    // of waiting for a full window.
    if (this.mode === 'audio' && this.paused && this.running && this.transcribing === 0) this._cutAudioWindow(true);
    this._pump();
  }

  // Audio mode: one recorded chunk of the video's audio.
  addAudioChunk(chunk) {
    this.audioQueue = this.audioQueue.then(() => this._transcribe(chunk)).catch(() => {});
    return this.audioQueue;
  }

  // Audio mode: the recording has finished (a Short reached its end). What was
  // said since the last window is checked now, after the chunks already sent;
  // a chunk that arrives later is checked straight away too.
  endAudio() {
    this.audioQueue = this.audioQueue
      .then(() => {
        this.audioEnded = true;
        if (!this.running) return;
        this._cutAudioWindow(true);
        this._pump();
      })
      .catch(() => {});
    return this.audioQueue;
  }

  async _transcribe({ base64, format, start, end }) {
    if (!this.running) return;
    this.transcribing++;
    this._emit();
    try {
      const { text, cost } = await this.api.transcribe({ base64, format, seconds: Math.max(0, end - start), signal: this.controller.signal });
      this.cost += cost || 0;
      const clean = String(text || '').replace(/\s+/g, ' ').trim();
      if (clean && !HALLUCINATED_FILLER.test(clean)) {
        this.segments.push({ start, dur: Math.max(0, end - start), text: clean });
        this._cutAudioWindow(this.audioEnded);
      }
      this.failures = 0;
    } catch (e) {
      this._handleError(e, 'Transcription');
    } finally {
      this.transcribing--;
      this._emit();
      this._pump();
    }
  }

  _cutAudioWindow(force) {
    const from = this.audioFrom;
    if (from >= this.segments.length) return;
    const first = this.segments[from];
    const last = this.segments[this.segments.length - 1];
    if (force || segEnd(last) - first.start >= AUDIO_WINDOW) {
      this.windows.push({
        id: this.windows.length,
        start: first.start,
        end: segEnd(last),
        from,
        to: this.segments.length - 1,
        status: 'pending',
      });
      this.audioFrom = this.segments.length;
    }
  }

  _nextWindow() {
    const pending = this.windows.filter((w) => w.status === 'pending');
    if (!pending.length) return null;
    if (this.mode === 'audio') return pending[0];
    const queued = this.claims.filter((c) => c.status === 'queued').length;
    if (queued >= MAX_QUEUED_BEFORE_PAUSE) return null;
    const eligible = pending
      .filter((w) => w.end > this.playhead - 2 && w.start <= this.playhead + LOOKAHEAD)
      .sort((a, b) => a.start - b.start);
    return eligible[0] || null;
  }

  _nextClaim() {
    const queued = this.claims.filter((c) => c.status === 'queued');
    if (!queued.length) return null;
    const upcoming = queued.filter((c) => c.t >= this.playhead - 20).sort((a, b) => a.t - b.t);
    if (upcoming.length) return upcoming[0];
    return queued.sort((a, b) => b.t - a.t)[0];
  }

  _pump() {
    if (!this.running) return;
    if (this.extracting === 0) {
      const w = this._nextWindow();
      if (w) this._extract(w);
    }
    while (this.verifying < VERIFY_CONCURRENCY) {
      const c = this._nextClaim();
      if (!c) break;
      this._verify(c);
    }
  }

  async _extract(w) {
    w.status = 'extracting';
    this.extracting++;
    this._emit();
    try {
      const ctxFrom = contextStartIndex(this.segments, w.from, 30);
      const { claims, cost } = await this.api.extractClaims({
        video: this.video,
        contextLines: ctxFrom < w.from ? formatLines(this.segments, ctxFrom, w.from - 1) : '',
        newLines: formatLines(this.segments, w.from, w.to),
        seconds: Math.max(0, w.end - w.start), // what the window counts against the plan
        maxClaims: MAX_CLAIMS_PER_WINDOW,
        signal: this.controller.signal,
      });
      this.cost += cost || 0;
      for (const c of normalizeClaims(claims, w, { max: MAX_CLAIMS_PER_WINDOW })) this._addClaim(c, w);
      w.status = 'done';
      this.failures = 0;
    } catch (e) {
      if (this.controller.signal.aborted) {
        w.status = 'pending';
      } else {
        w.status = 'error';
        w.error = e.message;
        this._handleError(e, 'Finding claims');
      }
    } finally {
      this.extracting--;
      this._emit();
      this._pump();
    }
  }

  _addClaim(c, w) {
    const originals = this.claims.filter((x) => !x.dupOf);
    const dup = findDuplicate(originals, c);
    this.claims.push({
      id: `c${++this.seq}`,
      ...c,
      windowId: w.id,
      status: dup ? 'duplicate' : 'queued',
      dupOf: dup ? dup.id : null,
      result: null,
      error: null,
    });
  }

  async _verify(c) {
    c.status = 'checking';
    this.verifying++;
    this._emit();
    try {
      const { result, cost } = await this.api.verifyClaim({ claim: c, video: this.video, signal: this.controller.signal });
      this.cost += cost || 0;
      c.result = result;
      c.status = 'done';
      this.failures = 0;
    } catch (e) {
      this.cost += e?.cost || 0;
      if (this.controller.signal.aborted) {
        c.status = 'queued';
      } else {
        c.status = 'error';
        c.error = e.message;
        this._handleError(e, 'Checking');
      }
    } finally {
      this.verifying--;
      this._emit();
      this._pump();
    }
  }

  _handleError(e, stage) {
    if (e?.name === 'AbortError') return;
    this.failures++;
    if (e?.fatal) {
      this.error = e.message;
      this.errorKind = e.kind || null; // e.g. 'quota' or 'auth': lets the panel offer the right action
      this.status = 'error';
      this.controller.abort();
    } else if (this.failures >= MAX_CONSECUTIVE_FAILURES) {
      this.error = `Stopped after ${this.failures} failures in a row. Last error: ${e?.message || e}`;
      this.status = 'error';
      this.controller.abort();
    } else {
      this.warning = `${stage} failed: ${e?.message || e}`;
    }
  }

  // Retry a claim whose check failed.
  retryClaim(id) {
    const c = this.claims.find((x) => x.id === id);
    if (!c || c.status !== 'error') return;
    c.status = 'queued';
    c.error = null;
    this._emit();
    this._pump();
  }

  get busy() {
    return this.extracting + this.verifying + this.transcribing > 0;
  }

  claimResult(c) {
    if (!c.dupOf) return c;
    return this.claims.find((x) => x.id === c.dupOf) || c;
  }

  // Claims the viewer has reached. In captions mode, claims checked ahead of
  // the playhead stay hidden until the video gets there.
  visibleClaims() {
    if (this.mode === 'audio') return this.claims.slice();
    return this.claims.filter((c) => c.t <= this.playhead + 1.5);
  }

  pendingAhead() {
    if (this.mode === 'audio') return 0;
    return this.claims.filter((c) => c.t > this.playhead + 1.5).length;
  }

  _emit() {
    try {
      this.onUpdate(this);
    } catch (e) {
      console.error('onUpdate failed', e);
    }
  }
}
