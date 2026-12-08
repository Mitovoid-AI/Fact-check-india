// Extension content script (isolated world). Declared for YouTube and injected
// on demand into other pages. It:
// - reports the video's state (time, paused, ad showing) to the side panel,
// - seeks the video when a claim's timestamp is clicked,
// - on YouTube, relays caption requests to yt-main.js (page context),
// - in audio mode, records the video's sound in short chunks and sends them
//   to the side panel for transcription.
(() => {
  const alive = () => {
    try {
      return !!chrome.runtime?.id;
    } catch {
      return false;
    }
  };
  // A copy left behind by a reloaded extension cannot talk to it any more;
  // only skip setup when the existing copy still works.
  if (window.__fclContent && window.__fclContent.alive()) return;
  window.__fclContent = { alive };

  const IS_YT = /(^|\.)youtube\.com$/.test(location.hostname);

  // ---- bridge to yt-main.js ----
  let seq = 0;
  const pending = new Map();
  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.__fcl !== 'response') return;
    const resolve = pending.get(e.data.id);
    if (resolve) {
      pending.delete(e.data.id);
      resolve(e.data.payload);
    }
  });
  function callMain(cmd, args, timeoutMs = 20000) {
    return new Promise((resolve) => {
      const id = `${Date.now()}-${++seq}`;
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve({ error: 'page-helper-timeout' });
      }, timeoutMs);
      pending.set(id, (payload) => {
        clearTimeout(timer);
        resolve(payload);
      });
      window.postMessage({ __fcl: 'request', id, cmd, args }, '*');
    });
  }

  // ---- video discovery ----
  function findVideo() {
    if (IS_YT) {
      const v = document.querySelector('#movie_player video');
      if (v) return v;
    }
    let best = null;
    let bestScore = 0;
    for (const v of document.querySelectorAll('video')) {
      const r = v.getBoundingClientRect();
      const area = r.width * r.height;
      const score = area * (v.paused ? 1 : 3) * (v.readyState > 0 ? 1 : 0.1);
      if (score > bestScore) {
        best = v;
        bestScore = score;
      }
    }
    return best;
  }

  const isAd = () => IS_YT && !!document.querySelector('#movie_player.ad-showing');

  function videoKey() {
    if (IS_YT) {
      const u = new URL(location.href);
      const id = u.searchParams.get('v') || (u.pathname.match(/^\/(?:live|shorts|embed)\/([\w-]{11})/) || [])[1];
      if (id) return `yt:${id}`;
    }
    return location.origin + location.pathname;
  }

  function state() {
    const v = findVideo();
    return {
      hasVideo: !!v,
      url: location.href,
      title: document.title,
      videoKey: videoKey(),
      currentTime: v ? v.currentTime : 0,
      duration: v && Number.isFinite(v.duration) ? v.duration : 0,
      paused: v ? v.paused : true,
      isAd: isAd(),
      isYouTube: IS_YT,
      audio: { running: audio.running, error: audio.error },
    };
  }

  function send(msg) {
    if (!alive()) {
      stopAudio();
      return;
    }
    chrome.runtime.sendMessage(msg).catch(() => {
      // The side panel was closed: nothing is listening, so stop recording.
      stopAudio();
    });
  }

  // ---- audio capture (audio mode) ----
  const audio = { running: false, error: null, chunkSec: 15, recorder: null, stream: null, video: null, timer: null, retry: null, sawSeek: false };

  function onSeeking() {
    audio.sawSeek = true;
  }

  function audioStream(v) {
    const live = audio.stream && audio.video === v && audio.stream.getAudioTracks().some((t) => t.readyState === 'live');
    if (live) return audio.stream;
    const cap = v.captureStream ? v.captureStream() : v.mozCaptureStream?.();
    if (!cap) throw new Error('This browser cannot record a video element.');
    const tracks = cap.getAudioTracks();
    if (!tracks.length) throw new Error('No sound to record yet. Press play on the video.');
    if (audio.video && audio.video !== v) audio.video.removeEventListener('seeking', onSeeking);
    audio.stream = new MediaStream(tracks);
    audio.video = v;
    v.addEventListener('seeking', onSeeking);
    return audio.stream;
  }

  function mime() {
    for (const m of ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus']) {
      if (window.MediaRecorder?.isTypeSupported?.(m)) return m;
    }
    return '';
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).split(',')[1] || '');
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
  }

  function retryLater(message) {
    audio.error = message;
    clearTimeout(audio.retry);
    if (audio.running) audio.retry = setTimeout(recordChunk, 1500);
  }

  function recordChunk() {
    if (!audio.running) return;
    const v = findVideo();
    if (!v) return retryLater('No video found on this page.');
    let stream;
    try {
      stream = audioStream(v);
    } catch (e) {
      const msg = /cross-origin|SecurityError/i.test(`${e.name} ${e.message}`)
        ? 'This video comes from another site and cannot be recorded here. Open the video on its own page.'
        : e.message || String(e);
      return retryLater(msg);
    }
    const type = mime();
    let rec;
    try {
      rec = new MediaRecorder(stream, type ? { mimeType: type, audioBitsPerSecond: 32000 } : undefined);
    } catch (e) {
      audio.error = `Recording failed: ${e.message || e}`;
      audio.running = false;
      return;
    }
    const parts = [];
    const start = v.currentTime;
    let adSeen = isAd();
    audio.sawSeek = false;
    rec.ondataavailable = (e) => {
      if (e.data && e.data.size) parts.push(e.data);
    };
    rec.onstop = async () => {
      const end = v.currentTime;
      adSeen = adSeen || isAd();
      const advanced = end - start;
      // Drop chunks that do not map cleanly onto the video timeline.
      const usable = parts.length && !audio.sawSeek && !adSeen && advanced >= 1.5 && advanced <= audio.chunkSec * 2.5;
      if (usable) {
        try {
          const blob = new Blob(parts, { type: rec.mimeType || 'audio/webm' });
          const base64 = await blobToBase64(blob);
          const format = /ogg/.test(rec.mimeType) ? 'ogg' : 'webm';
          send({ type: 'fcl:audio-chunk', videoKey: videoKey(), base64, format, start, end });
        } catch {
          // skip this chunk
        }
      }
      if (audio.running) recordChunk();
    };
    audio.recorder = rec;
    audio.error = null;
    rec.start();
    clearTimeout(audio.timer);
    audio.timer = setTimeout(() => {
      if (rec.state !== 'inactive') rec.stop();
    }, audio.chunkSec * 1000);
  }

  function startAudio(chunkSec) {
    audio.chunkSec = Math.min(Math.max(Number(chunkSec) || 15, 5), 60);
    if (audio.running) return;
    audio.running = true;
    audio.error = null;
    recordChunk();
  }

  function stopAudio() {
    audio.running = false;
    clearTimeout(audio.timer);
    clearTimeout(audio.retry);
    try {
      if (audio.recorder && audio.recorder.state !== 'inactive') audio.recorder.stop();
    } catch {
      // ignore
    }
    if (audio.stream) for (const t of audio.stream.getTracks()) t.stop();
    if (audio.video) audio.video.removeEventListener('seeking', onSeeking);
    audio.stream = null;
    audio.video = null;
    audio.recorder = null;
  }

  // ---- messages from the side panel ----
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.to !== 'fcl-content') return false;
    switch (msg.type) {
      case 'state':
        sendResponse(state());
        return false;
      case 'info':
        if (IS_YT) {
          callMain('info').then(sendResponse);
          return true;
        }
        sendResponse({ title: document.title, url: location.href, tracks: [] });
        return false;
      case 'captions':
        if (!IS_YT) {
          sendResponse({ error: 'not-youtube' });
          return false;
        }
        callMain('captions', { lang: msg.lang }, 30000).then(sendResponse);
        return true;
      case 'seek': {
        const v = findVideo();
        if (v && Number.isFinite(msg.time)) v.currentTime = Math.max(0, msg.time);
        sendResponse({ ok: !!v });
        return false;
      }
      case 'audio-start':
        startAudio(msg.chunkSec);
        sendResponse({ ok: true });
        return false;
      case 'audio-stop':
        stopAudio();
        sendResponse({ ok: true });
        return false;
      default:
        return false;
    }
  });
})();
