/**
 * Screen flow and the whole interaction.
 *
 *   lock ──correct PIN──► pick ──choose once──► main
 *                           (skipped if already chosen)
 *
 * On the main screen:
 *
 *   idle ──press──► listening ──release──► thinking ──audio──► speaking ──► idle
 *     ▲                  │  (too short)         │ (failure)        │
 *     └──────────────────┴──────────────────────┴──────────────────┘
 *
 * "speaking" accepts a press (barge-in). "thinking" does not: a request is in
 * flight, and cancelling mid-way is worse than waiting.
 */

import { Recorder, silentWavDataUri } from './recorder.js';

const app = document.getElementById('app');
const talk = document.getElementById('talk');
const replay = document.getElementById('replay');
const player = document.getElementById('player');
const answerEl = document.getElementById('answer');
const openLink = document.getElementById('open-link');
const openLabel = document.getElementById('open-label');
const pinDots = document.getElementById('pin-dots');
const keypad = document.getElementById('keypad');

const MIN_RECORDING_SECONDS = 0.4;
const MAX_RECORDING_MS = 55_000;
/** Generous: the model plus an optional link lookup can legitimately take a while. */
const REQUEST_TIMEOUT_MS = 60_000;
const ERROR_DISPLAY_MS = 2600;
const PIN_LENGTH = 4;

const recorder = new Recorder();

let state = 'idle';
let lang = localStorage.getItem('voice-ai.lang') || null;
let languages = [];
let lastAudioUrl = null;
let maxLengthTimer = null;
let errorTimer = null;
let audioUnlocked = false;
let pinBuffer = '';

function setState(next) {
  state = next;
  app.dataset.state = next;
}

function setScreen(name) {
  app.dataset.screen = name;
}

// ---------------------------------------------------------------------------
// Boot: locked? language chosen?
// ---------------------------------------------------------------------------

async function boot() {
  try {
    const [session, langs] = await Promise.all([
      fetch('./api/session').then((r) => r.json()),
      fetch('./api/languages').then((r) => r.json()),
    ]);
    languages = langs.languages || [];
    setScreen(session.unlocked ? (lang ? 'main' : 'pick') : 'lock');
  } catch {
    // Offline and never unlocked — the PIN screen is the safe place to land.
    setScreen(lang ? 'main' : 'lock');
  }
  if (lang) applyLanguage(lang);
}

/** Point the manifest and the iOS home-screen title at the chosen language. */
function applyLanguage(key) {
  lang = key;
  localStorage.setItem('voice-ai.lang', key);
  document.documentElement.lang = key;

  const meta = languages.find((l) => l.key === key);
  if (meta?.appName) {
    document.title = meta.appName;
    document.getElementById('apple-title')?.setAttribute('content', meta.appName);
  }
  document.getElementById('manifest-link')?.setAttribute('href', `./manifest.webmanifest?lang=${key}`);
}

// ---------------------------------------------------------------------------
// PIN gate
// ---------------------------------------------------------------------------

function renderPin() {
  [...pinDots.children].forEach((dot, i) => dot.classList.toggle('filled', i < pinBuffer.length));
}

function rejectPin() {
  pinBuffer = '';
  renderPin();
  pinDots.classList.add('wrong');
  setTimeout(() => pinDots.classList.remove('wrong'), 420);
}

async function submitPin() {
  try {
    const res = await fetch('./api/unlock', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: pinBuffer }),
    });

    if (res.ok) {
      pinBuffer = '';
      renderPin();
      setScreen(lang ? 'main' : 'pick');
      return;
    }

    if (res.status === 429) {
      // Locked out. Nothing to explain in words — the pad simply stops responding.
      const { retryAfter = 900 } = await res.json().catch(() => ({}));
      keypad.classList.add('disabled');
      setTimeout(() => keypad.classList.remove('disabled'), Math.min(retryAfter, 900) * 1000);
    }
    rejectPin();
  } catch {
    rejectPin();
  }
}

keypad.addEventListener('click', (e) => {
  const key = e.target.closest('button')?.dataset.key;
  if (!key) return;

  if (key === 'del') {
    pinBuffer = pinBuffer.slice(0, -1);
  } else if (pinBuffer.length < PIN_LENGTH) {
    pinBuffer += key;
  }
  renderPin();

  if (pinBuffer.length === PIN_LENGTH) submitPin();
});

// ---------------------------------------------------------------------------
// Language picker — shown once, then never again
// ---------------------------------------------------------------------------

for (const button of document.querySelectorAll('.lang')) {
  button.addEventListener('click', () => {
    applyLanguage(button.dataset.lang);
    setScreen('main');
  });
}

// ---------------------------------------------------------------------------
// iOS refuses audio not started by a gesture, and our audio arrives ~8s after
// the press. Playing silence through the element during the press unlocks it
// for later programmatic playback.
// ---------------------------------------------------------------------------
function unlockAudio() {
  if (audioUnlocked) return;
  audioUnlocked = true;
  player.src = silentWavDataUri();
  player.play().catch(() => {});
}

// ---------------------------------------------------------------------------
// Recording
// ---------------------------------------------------------------------------

async function startListening() {
  clearTimeout(errorTimer);
  unlockAudio();
  stopPlayback();
  clearAnswer();

  try {
    await recorder.start();
  } catch (err) {
    console.error('mic unavailable:', err);
    showError();
    return;
  }

  setState('listening');
  maxLengthTimer = setTimeout(() => {
    if (state === 'listening') finishListening();
  }, MAX_RECORDING_MS);
}

async function finishListening() {
  clearTimeout(maxLengthTimer);
  if (state !== 'listening') return;

  const { blob, seconds } = recorder.stop();
  if (seconds < MIN_RECORDING_SECONDS) {
    setState('idle'); // a tap, not a question
    return;
  }

  setState('thinking');
  await ask(blob);
}

// ---------------------------------------------------------------------------
// Backend round trip
// ---------------------------------------------------------------------------

let pending = null;

async function ask(wavBlob) {
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS);

  try {
    const res = await fetch(`./api/ask?lang=${encodeURIComponent(lang || '')}`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: wavBlob,
      signal: abort.signal,
    });

    if (res.status === 401) {
      // Session expired — back to the PIN screen rather than a confusing failure.
      setState('idle');
      setScreen('lock');
      return;
    }
    if (!res.ok) throw new Error(`server responded ${res.status}`);

    const data = await res.json();
    if (!data.audio) throw new Error('response contained no audio');

    console.info('[ask]', {
      outcome: data.outcome, transcript: data.transcript,
      confidence: data.confidence, link: data.link?.domain ?? null, timings: data.timings,
    });

    pending = { text: data.displayText || data.spokenText || '', link: data.link || null };
    playResponse(data.audio, data.audioType || 'audio/mpeg');
  } catch (err) {
    console.error('[ask] failed:', err.message);
    showError();
  } finally {
    clearTimeout(timeout);
  }
}

// ---------------------------------------------------------------------------
// Playback, then the readable answer
// ---------------------------------------------------------------------------

function playResponse(base64, mimeType) {
  releaseAudioUrl();

  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  lastAudioUrl = URL.createObjectURL(new Blob([bytes], { type: mimeType }));

  setState('speaking');
  replay.hidden = false;

  player.src = lastAudioUrl;
  player.play().catch((err) => {
    // Autoplay refused: show the answer immediately so nothing is lost, and
    // leave "play again" as the one tap that recovers the audio.
    console.warn('autoplay blocked:', err.message);
    setState('idle');
    revealAnswer();
  });
}

/**
 * Speech stays the primary output, so the text appears only once the answer has
 * been spoken — it is a safety net for a missed word, not something to read
 * instead of listening.
 */
function revealAnswer() {
  if (!pending) return;

  if (pending.text) {
    answerEl.textContent = pending.text;
    answerEl.lang = lang || 'kk';
    answerEl.hidden = false;
    app.dataset.answer = 'yes';
  }

  if (pending.link?.url) {
    openLink.href = pending.link.url;
    // Prefer a confirmed domain; fall back to the page title when the redirect
    // could not be resolved, so the button never claims something unverified.
    openLabel.textContent = pending.link.domain || pending.link.title || '';
    openLink.hidden = false;
  }
}

function clearAnswer() {
  pending = null;
  answerEl.hidden = true;
  answerEl.textContent = '';
  openLink.hidden = true;
  openLink.removeAttribute('href');
  replay.hidden = true;
  delete app.dataset.answer;
}

function stopPlayback() {
  if (!player.paused) {
    player.pause();
    player.currentTime = 0;
  }
}

function releaseAudioUrl() {
  if (lastAudioUrl) {
    URL.revokeObjectURL(lastAudioUrl);
    lastAudioUrl = null;
  }
}

function showError() {
  setState('error');
  clearTimeout(errorTimer);
  errorTimer = setTimeout(() => setState('idle'), ERROR_DISPLAY_MS);
}

player.addEventListener('ended', () => {
  if (state === 'speaking') {
    setState('idle');
    revealAnswer();
  }
});

player.addEventListener('error', () => {
  if (state === 'speaking') showError();
});

// ---------------------------------------------------------------------------
// Input — press and hold
// ---------------------------------------------------------------------------

talk.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  if (state === 'thinking') return;
  try { talk.setPointerCapture(e.pointerId); } catch { /* not fatal */ }
  startListening();
});

for (const evt of ['pointerup', 'pointercancel']) {
  talk.addEventListener(evt, (e) => {
    e.preventDefault();
    if (state === 'listening') finishListening();
  });
}

window.addEventListener('blur', () => {
  if (state === 'listening') finishListening();
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden && state === 'listening') finishListening();
});

replay.addEventListener('click', (e) => {
  e.preventDefault();
  if (!lastAudioUrl) return;
  unlockAudio();
  setState('speaking');
  player.currentTime = 0;
  player.play().catch(() => setState('idle'));
});

document.addEventListener('contextmenu', (e) => e.preventDefault());
document.addEventListener('gesturestart', (e) => e.preventDefault());

// ---------------------------------------------------------------------------

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}

renderPin();
setState('idle');
boot();
