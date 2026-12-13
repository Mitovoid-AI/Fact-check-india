// Runs in YouTube's own page context (world: MAIN).
//
// YouTube's caption URLs need a token that only its player has, so fetching
// them without it returns nothing. Instead this script watches the player's
// own caption requests (fetch and XHR to /api/timedtext) and keeps the
// responses. When asked for captions it tries, in order: a response already
// seen; fetching again a caption URL the player used (it carries the token);
// the plain track URL; and finally telling the player to load the track and
// waiting for that request. The result goes to the extension's content script.
(() => {
  if (window.__fclMain) return;
  window.__fclMain = true;

  const captured = new Map(); // `${videoId}|${lang}|${kind}|${tlang}` -> { json, xml }
  const seenUrls = new Set(); // every caption URL the player requested, even with an empty answer
  const waiters = new Set();

  function remember(url, text) {
    try {
      const u = new URL(url, location.href);
      const v = u.searchParams.get('v');
      if (v) seenUrls.add(u.toString());
      if (!v || !text || !text.trim()) return;
      const lang = u.searchParams.get('lang') || '';
      const kind = u.searchParams.get('kind') || '';
      const tlang = u.searchParams.get('tlang') || '';
      let json = null;
      const trimmed = text.trim();
      if (trimmed.startsWith('{')) json = JSON.parse(trimmed);
      const entry = { v, lang, kind, tlang, json, xml: json ? null : trimmed, at: Date.now() };
      captured.set(`${v}|${lang}|${kind}|${tlang}`, entry);
      for (const w of waiters) w(entry);
    } catch {
      // not a caption payload we understand
    }
  }

  const isCaptionUrl = (url) => typeof url === 'string' && url.includes('/api/timedtext');

  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    const p = origFetch.apply(window, arguments);
    try {
      const url = typeof input === 'string' ? input : input?.url || String(input);
      if (isCaptionUrl(url)) {
        p.then((res) => res.clone().text().then((t) => remember(url, t))).catch(() => {});
      }
    } catch {
      // never break the page's own fetch
    }
    return p;
  };

  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    try {
      this.__fclUrl = String(url);
    } catch {
      this.__fclUrl = '';
    }
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    if (isCaptionUrl(this.__fclUrl)) {
      this.addEventListener('load', () => {
        try {
          let t = '';
          if (this.responseType === '' || this.responseType === 'text') t = this.responseText;
          else if (typeof this.response === 'string') t = this.response;
          else if (this.response && this.responseType === 'json') t = JSON.stringify(this.response);
          remember(this.__fclUrl, t);
        } catch {
          // ignore
        }
      });
    }
    return origSend.apply(this, arguments);
  };

  // Shorts have their own player (#shorts-player) and their address carries
  // the video id in the path (/shorts/<id>), not in ?v=. A watch page visited
  // earlier leaves its player (#movie_player) in the page, so on a Short it
  // must not be used.
  const onShorts = () => location.pathname.startsWith('/shorts/');
  const player = () => document.getElementById(onShorts() ? 'shorts-player' : 'movie_player');

  function currentVideoId() {
    try {
      const u = new URL(location.href);
      const short = (u.pathname.match(/^\/shorts\/([\w-]{11})/) || [])[1];
      return u.searchParams.get('v') || short || player()?.getVideoData?.()?.video_id || null;
    } catch {
      return null;
    }
  }

  // The player's response for the current video. Right after moving to another
  // video, or swiping to the next Short, the player can still hold the previous
  // one; then `stale` is set and the response is not used.
  function responses() {
    let pr = null;
    try {
      pr = player()?.getPlayerResponse?.() || null;
    } catch {
      pr = null;
    }
    const vid = currentVideoId();
    const stale = !!(pr && vid && pr.videoDetails?.videoId && pr.videoDetails.videoId !== vid);
    if (!pr || stale) {
      const initial = window.ytInitialPlayerResponse;
      if (initial && (!vid || initial.videoDetails?.videoId === vid)) return { pr: initial, stale: false };
      if (stale) return { pr: null, stale: true };
    }
    return { pr, stale: false };
  }

  function trackName(t) {
    return t.name?.simpleText || (t.name?.runs || []).map((r) => r.text).join('') || t.languageCode;
  }

  function info() {
    const p = player();
    const got = responses();
    // The panel asks again on its next poll.
    if (got.stale) return { error: 'not-ready' };
    const pr = got.pr || {};
    const d = pr.videoDetails || {};
    const micro = pr.microformat?.playerMicroformatRenderer || {};
    let vd = {};
    try {
      vd = p?.getVideoData?.() || {};
    } catch {
      vd = {};
    }
    const tracks = pr.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
    return {
      videoId: d.videoId || vd.video_id || currentVideoId(),
      title: d.title || vd.title || document.title.replace(/ - YouTube$/, ''),
      channel: d.author || vd.author || '',
      publishDate: (micro.publishDate || micro.uploadDate || '').slice(0, 10) || null,
      isLive: !!(d.isLive || vd.isLive || micro.liveBroadcastDetails?.isLiveNow),
      duration: Number(d.lengthSeconds) || 0,
      description: (d.shortDescription || '').slice(0, 600),
      tracks: tracks.map((t) => ({
        languageCode: t.languageCode,
        kind: t.kind || '',
        name: trackName(t),
        baseUrl: t.baseUrl,
      })),
    };
  }

  // Prefer human captions in the spoken language, then auto-generated ones.
  function pickTrack(tracks, preferLang) {
    if (!tracks.length) return null;
    const base = (code) => String(code || '').split('-')[0].toLowerCase();
    const asr = tracks.find((t) => t.kind === 'asr');
    const manual = tracks.filter((t) => t.kind !== 'asr');
    if (preferLang) {
      const hit = manual.find((t) => base(t.languageCode) === base(preferLang)) || tracks.find((t) => base(t.languageCode) === base(preferLang));
      if (hit) return hit;
    }
    if (asr) return manual.find((t) => base(t.languageCode) === base(asr.languageCode)) || asr;
    return manual[0] || tracks[0];
  }

  function findCaptured(videoId, track) {
    for (const e of captured.values()) {
      if (e.v === videoId && e.lang === track.languageCode && e.kind === track.kind && !e.tlang) return e;
    }
    return null;
  }

  function waitForCapture(videoId, track, timeoutMs) {
    return new Promise((resolve) => {
      const existing = findCaptured(videoId, track);
      if (existing) return resolve(existing);
      const done = (entry) => {
        if (entry.v === videoId && entry.lang === track.languageCode && entry.kind === track.kind && !entry.tlang) {
          waiters.delete(done);
          clearTimeout(timer);
          resolve(entry);
        }
      };
      const timer = setTimeout(() => {
        waiters.delete(done);
        resolve(null);
      }, timeoutMs);
      waiters.add(done);
    });
  }

  // Fetch one caption URL ourselves; null when it returns nothing usable.
  async function fetchCaptionUrl(url) {
    try {
      const u = new URL(url, location.href);
      u.searchParams.set('fmt', 'json3');
      const res = await origFetch.call(window, u.toString(), { credentials: 'include' });
      if (!res.ok) return null;
      const text = (await res.text()).trim();
      if (text.startsWith('{')) {
        const json = JSON.parse(text);
        return Array.isArray(json.events) && json.events.length ? { json } : null;
      }
      return text.startsWith('<') ? { xml: text } : null;
    } catch {
      return null;
    }
  }

  // Caption URLs the player requested for this video, including requests made
  // before this script was running (the browser's resource timing list keeps
  // them). They carry the player's token, so they can be fetched again even
  // when the player itself will not re-request a track it already has.
  function playerCaptionUrls(videoId, track) {
    const urls = new Set(seenUrls);
    try {
      for (const e of performance.getEntriesByType('resource')) if (isCaptionUrl(e.name)) urls.add(e.name);
    } catch {
      // resource timing unavailable
    }
    const score = (u) => {
      const p = new URL(u, location.href).searchParams;
      return (p.get('lang') === track.languageCode ? 4 : 0) + ((p.get('kind') || '') === track.kind ? 2 : 0) + (p.get('tlang') ? 0 : 1);
    };
    return [...urls]
      .filter((u) => {
        try {
          const p = new URL(u, location.href).searchParams;
          return p.get('v') === videoId && (p.has('pot') || p.has('c'));
        } catch {
          return false;
        }
      })
      .sort((a, b) => score(b) - score(a))
      .slice(0, 3);
  }

  async function replay(videoId, track) {
    for (const url of playerCaptionUrls(videoId, track)) {
      const u = new URL(url, location.href);
      u.searchParams.delete('tlang'); // the original language, not a translation
      const got = await fetchCaptionUrl(u.toString());
      if (got) return got;
    }
    return null;
  }

  async function captions(preferLang) {
    const meta = info();
    if (meta.error) return { error: meta.error };
    const videoId = meta.videoId;
    if (!videoId) return { error: 'no-video' };
    const track = pickTrack(meta.tracks, preferLang);
    if (!track) return { error: 'no-captions', meta };
    const out = (entry, how) => ({
      ok: true,
      how,
      track: { languageCode: track.languageCode, kind: track.kind, name: track.name },
      json: entry.json || null,
      xml: entry.xml || null,
    });

    const already = findCaptured(videoId, track);
    if (already) return out(already, 'captured');

    const replayed = await replay(videoId, track);
    if (replayed) return out(replayed, 'replayed');

    // Works when YouTube does not require a token for this video.
    const direct = track.baseUrl ? await fetchCaptionUrl(track.baseUrl) : null;
    if (direct) return out(direct, 'direct');

    // Ask the player to load this caption track; its request carries the token.
    const p = player();
    if (!p?.setOption) return { error: 'no-player', meta };
    let wasOn = false;
    try {
      wasOn = !!p.isSubtitlesOn?.();
    } catch {
      wasOn = false;
    }
    try {
      p.loadModule?.('captions');
      const list = p.getOption?.('captions', 'tracklist') || [];
      const match = list.find((t) => t.languageCode === track.languageCode && (t.kind || '') === track.kind);
      p.setOption('captions', 'track', match || { languageCode: track.languageCode, kind: track.kind || undefined });
    } catch {
      // fall through to the toggle below
    }
    let entry = await waitForCapture(videoId, track, 6000);
    if (!entry && !wasOn) {
      try {
        p.toggleSubtitles?.();
      } catch {
        // ignore
      }
      entry = await waitForCapture(videoId, track, 6000);
    }
    // Leave the viewer's caption setting as it was.
    try {
      if (!wasOn && p.isSubtitlesOn?.()) p.toggleSubtitles?.();
      else if (!wasOn) p.unloadModule?.('captions');
    } catch {
      // ignore
    }
    if (entry) return out(entry, 'player');
    // The player may have requested the track without us seeing the body.
    const late = await replay(videoId, track);
    if (late) return out(late, 'replayed');
    // Any track captured for this video beats nothing (e.g. the player picked another language).
    for (const e of captured.values()) if (e.v === videoId && !e.tlang) entry = e;
    return entry ? out(entry, 'player-other') : { error: 'capture-failed', meta };
  }

  window.addEventListener('message', async (e) => {
    if (e.source !== window || !e.data || e.data.__fcl !== 'request') return;
    const { id, cmd, args } = e.data;
    let payload;
    try {
      if (cmd === 'info') payload = info();
      else if (cmd === 'captions') payload = await captions(args?.lang);
      else payload = { error: 'unknown-command' };
    } catch (err) {
      payload = { error: String(err?.message || err) };
    }
    window.postMessage({ __fcl: 'response', id, payload }, '*');
  });

})();
