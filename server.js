#!/usr/bin/env node
/**
 * Backend for the voice PWA.
 *
 * Two jobs: keep API keys off the browser, and keep strangers off the meter.
 *
 *   npm run serve         http://localhost:3000   (mic works on localhost)
 *   npm run serve:https   https://<lan-ip>:3443   (needed to test on a phone)
 */

import express from 'express';
import { readFileSync, existsSync } from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { networkInterfaces } from 'node:os';

import { LANGUAGES, getLanguage, loadEnv } from './src/config.js';
import { transcribeBuffer } from './src/stt.js';
import { synthesizeBytes } from './src/tts.js';
import { answer } from './src/llm.js';
import {
  SESSION_COOKIE, createToken, verifyToken, pinMatches,
  parseCookies, createRateLimiter, clientKey, securityHeaders,
} from './src/security.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(HERE, 'public');

const env = loadEnv();
export const app = express();

app.disable('x-powered-by');
app.set('trust proxy', 1);          // Vercel terminates TLS in front of us
app.use(securityHeaders);

// Audio arrives as a raw WAV body. 60s of 16 kHz mono 16-bit PCM is ~1.9 MB;
// 8 MB leaves headroom without inviting abuse.
app.use('/api/ask', express.raw({ type: 'audio/wav', limit: '8mb' }));
app.use('/api/unlock', express.json({ limit: '1kb' }));

// ---------------------------------------------------------------------------
// Rate limits
// ---------------------------------------------------------------------------

// Brute-forcing a 4-digit PIN is the main attack. This is what makes it slow.
const unlockLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 5 });
// Spend protection: each pipeline run costs Azure + Gemini quota.
const askLimiter = createRateLimiter({ windowMs: 60 * 60 * 1000, max: 60 });

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

function isUnlocked(req) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  return verifyToken(token, env.sessionSecret);
}

function requireUnlocked(req, res, next) {
  if (isUnlocked(req)) return next();
  res.status(401).json({ error: 'locked' });
}

app.get('/api/session', (req, res) => {
  res.json({ unlocked: isUnlocked(req) });
});

app.post('/api/unlock', (req, res) => {
  const gate = unlockLimiter(clientKey(req));
  if (!gate.allowed) {
    res.setHeader('Retry-After', String(gate.retryAfter));
    return res.status(429).json({ error: 'too_many_attempts', retryAfter: gate.retryAfter });
  }

  const pin = typeof req.body?.pin === 'string' ? req.body.pin : '';
  if (!pinMatches(pin, env.appPin)) {
    // Deliberately vague: never reveal length or which digits were wrong.
    return res.status(401).json({ error: 'wrong_pin', remaining: gate.remaining });
  }

  res.setHeader('Set-Cookie', [
    `${SESSION_COOKIE}=${createToken(env.sessionSecret)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${30 * 24 * 60 * 60}`,
    ...(req.secure ? ['Secure'] : []),
  ].join('; '));

  res.json({ unlocked: true });
});

// ---------------------------------------------------------------------------
// App API
// ---------------------------------------------------------------------------

/** Language labels for the picker. No secrets, so it stays outside the gate. */
app.get('/api/languages', (_req, res) => {
  res.json({
    defaultLang: env.defaultLang,
    languages: Object.entries(LANGUAGES).map(([key, l]) => ({
      key, locale: l.locale, nativeName: l.nativeName,
      englishName: l.englishName, appName: l.appName,
    })),
  });
});

/** Per-language manifest, so the home-screen name matches the chosen language. */
app.get('/manifest.webmanifest', (req, res) => {
  const key = LANGUAGES[String(req.query.lang)] ? String(req.query.lang) : env.defaultLang;
  const l = LANGUAGES[key];
  res.type('application/manifest+json').json({
    name: l.appName,
    short_name: l.appName,
    description: l.englishName + ' voice assistant',
    start_url: `./?lang=${key}`,
    scope: './',
    display: 'standalone',
    orientation: 'portrait',
    background_color: '#F5F3EF',
    theme_color: '#F5F3EF',
    lang: l.locale,
    icons: [
      { src: './icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: './icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: './icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  });
});

app.post('/api/ask', requireUnlocked, async (req, res) => {
  const started = Date.now();

  const gate = askLimiter(clientKey(req));
  if (!gate.allowed) {
    res.setHeader('Retry-After', String(gate.retryAfter));
    return res.status(429).json({ error: 'rate_limited', retryAfter: gate.retryAfter });
  }

  try {
    const langKey = String(req.query.lang || env.defaultLang);
    const language = getLanguage(langKey);
    const voice = language.voices[env.defaultVoice] || language.voices.female;

    if (!req.body || !req.body.length) {
      return res.status(400).json({ error: 'no_audio' });
    }

    const timings = {};
    const speak = (text) => synthesizeBytes({
      text, locale: language.locale, voice,
      azureKey: env.azureKey, azureRegion: env.azureRegion,
    });

    // --- speech to text ---
    let t = Date.now();
    const stt = await transcribeBuffer({
      audio: req.body, locale: language.locale,
      azureKey: env.azureKey, azureRegion: env.azureRegion,
    });
    timings.stt = Date.now() - t;

    if (stt.status !== 'Success' || !stt.text) {
      const audio = await speak(language.phrases.notHeard);
      return res.json({
        outcome: 'not-heard',
        transcript: '', confidence: stt.confidence,
        spokenText: language.phrases.notHeard,
        displayText: language.phrases.notHeard,
        link: null,
        audio: audio.toString('base64'), audioType: 'audio/mpeg',
        timings: { ...timings, total: Date.now() - started },
      });
    }

    // --- model (+ link lookup when the answer is actionable) ---
    t = Date.now();
    const llm = await answer({
      transcript: stt.text, language,
      apiKey: env.llmKey, provider: env.provider, model: env.llmModel, effort: 'low',
    });
    timings.llm = Date.now() - t;

    const ok = !llm.refused && llm.text;
    const spokenText = ok ? llm.text : language.phrases.error;

    // --- text to speech ---
    t = Date.now();
    const audio = await speak(spokenText);
    timings.tts = Date.now() - t;

    res.json({
      outcome: ok ? 'answered' : 'refused',
      transcript: stt.text,
      confidence: stt.confidence,
      spokenText,
      displayText: ok ? llm.displayText || spokenText : spokenText,
      link: ok ? llm.link : null,
      audio: audio.toString('base64'),
      audioType: 'audio/mpeg',
      timings: { ...timings, total: Date.now() - started },
    });
  } catch (err) {
    // Never echo upstream error text to the client — it can carry key hints.
    console.error('[/api/ask]', err.message);
    res.status(502).json({ error: 'pipeline_failed' });
  }
});

app.use(express.static(PUBLIC_DIR, { maxAge: '1h', index: 'index.html' }));

// ---------------------------------------------------------------------------

const PORT = Number(process.env.PORT || 3000);
const HTTPS_PORT = Number(process.env.HTTPS_PORT || 3443);
const useHttps = process.argv.includes('--https');

function lanAddress() {
  for (const list of Object.values(networkInterfaces())) {
    for (const net of list || []) {
      if (net.family === 'IPv4' && !net.internal) return net.address;
    }
  }
  return 'localhost';
}

function banner(scheme, port) {
  console.log('');
  console.log(`  Voice-AI server — ${env.providerLabel} + Azure (${env.azureRegion})`);
  console.log(`  language: ${env.defaultLang}   voice: ${env.defaultVoice}   PIN gate: on`);
  if (env.ephemeralSecret) {
    console.log('  note: SESSION_SECRET unset — sessions reset on restart (fine locally)');
  }
  console.log('');
  console.log(`  on this Mac:  ${scheme}://localhost:${port}`);
  if (scheme === 'https') {
    console.log(`  on a phone:   ${scheme}://${lanAddress()}:${port}`);
    console.log('\n  The phone will warn about the certificate — accept it to continue.');
  } else {
    console.log('  on a phone:   not possible over http (the mic needs a secure page)');
    console.log('                run "npm run serve:https" instead');
  }
  console.log('');
}

// Vercel imports `app`; only start a listener when run directly.
if (process.env.VERCEL !== '1') {
  if (useHttps) {
    const key = join(HERE, 'certs', 'key.pem');
    const cert = join(HERE, 'certs', 'cert.pem');
    if (!existsSync(key) || !existsSync(cert)) {
      console.error('\n  No certificate found. Generate one first:\n    npm run cert\n');
      process.exit(1);
    }
    createHttpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, app)
      .listen(HTTPS_PORT, () => banner('https', HTTPS_PORT));
  } else {
    app.listen(PORT, () => banner('http', PORT));
  }
}

export default app;
