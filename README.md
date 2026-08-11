# Voice-AI — pipeline prototype

Stage 1 of a voice-only assistant for two Kazakh- and Mongolian-speaking users.

**This stage has no interface on purpose.** The biggest technical risk in the
project is whether Azure's speech recognition is good enough on real Kazakh and
Mongolian speech — not scripted test phrases, but the way the actual users
speak. That question has to be answered before any UI work is worth doing, so
this is a bare CLI that runs the whole loop and reports what happened at each
stage.

```
audio file ──► Azure STT ──►  Gemini  ──► Azure TTS ──► speaker
   (kk-KZ / mn-MN)   │       (or Claude)              │
                     └── confidence score ───────────────┘
                         drives the "did you say X?" fallback
```

## Setup

See **[SETUP.md](SETUP.md)** for the account walkthrough. Short version:

```bash
cp .env.example .env   # then paste in your keys
npm install
npm run selftest       # verifies both keys, plays a test sentence
```

Requires Node 20.6+ (you have 24). No other installs — recording, conversion and
playback all use binaries that ship with macOS.

## Getting test audio in

**Recommended: record on a phone.** Open Voice Memos, record the question,
AirDrop it to the Mac, then point at the file. This is both easier and a more
honest test than a laptop mic, because it captures the users' real speech.

```bash
npm start -- --lang kk --file ~/Downloads/question.m4a
```

`.m4a`, `.wav`, `.mp3`, `.caf` all work — anything macOS can decode is converted
to the 16 kHz mono WAV that Azure requires, automatically.

**Other inputs:**

```bash
# Skip speech recognition entirely — test only the model and the voice
npm start -- --lang mn --text "Дэлхийн хамгийн өндөр уул юу вэ?"

# Record from this Mac (needs `brew install sox`; optional)
npm start -- --lang kk --mic 6
```

## Reading the output

```
  Қазақша  (kk-KZ)   voice: kk-KZ-AigulNeural
  region: eastus   confidence threshold: 0.6
  ------------------------------------------------------------------
  audio      4.2s
  heard      "Ертең ауа райы қандай болады?"
  status     Success   confidence 0.87

  answer     "Ертең күн ашық болады деп күтілуде..."

  audio out  out/tts-1754880000000.mp3  (6.1s)

  timings (ms)
    convert           41
    speech→text      612
    model           1840
    text→speech      431
    ────────────────────
    to first sound  2924
```

The two numbers that matter:

- **confidence** — this is the whole reason the pipeline exists. Collect these
  across many real recordings. If Kazakh routinely comes back at 0.5–0.6 on
  ordinary questions, that shapes the entire product design.
- **to first sound** — how long the user waits after releasing the button.
  Above roughly 3 seconds starts to feel broken to someone who doesn't know a
  computer is thinking.

## The low-confidence fallback

When STT confidence falls below `CONFIDENCE_THRESHOLD` (default 0.6), the
assistant does **not** answer. It speaks a confirmation in the user's own
language — "Did you say X?" — rather than confidently answering a question it
may have misheard.

Tune the threshold once you have real data:

```bash
npm start -- --lang kk --file q.m4a --threshold 0.75   # stricter
npm start -- --lang kk --file q.m4a --no-clarify       # always answer
```

## Other commands

```bash
npm start -- voices --lang kk    # what voices your Azure region actually serves
npm start -- models              # what LLM models your key can reach
npm start -- --help
npm start -- --lang kk --file q.m4a --json    # full result, incl. raw Azure response
```

## Swapping the model provider

Gemini (`gemini-3.6-flash`) is the default. Claude is wired up as an
alternative, and both keys can sit in `.env` at once:

```bash
npm start -- --provider anthropic --lang kk --file q.m4a
npm start -- --model gemini-3.5-flash --lang kk --file q.m4a
```

Running the same recording through both is worth doing early — how well each
model handles Kazakh and Mongolian is a real open question, and cheap to test
once the pipeline exists.

## Files

| Path | What it does |
|---|---|
| `cli.js` | Argument parsing, output formatting, `selftest` |
| `src/config.js` | Locales, voice names, spoken fallback phrases |
| `src/audio.js` | Format conversion, mic capture, playback (macOS built-ins) |
| `src/stt.js` | Azure speech-to-text, with confidence + alternatives |
| `src/llm.js` | Provider dispatch + the spoken-output system prompt |
| `src/llm-gemini.js` | Gemini provider (default) |
| `src/llm-anthropic.js` | Claude provider (alternative) |
| `src/tts.js` | Azure text-to-speech (SSML), voice listing |
| `src/pipeline.js` | The end-to-end loop and its timings |

---

# Stage 2 — the phone app

A PWA with one button. `server.js` wraps the pipeline so API keys never reach
the browser; `public/` is the interface.

## Running it

```bash
npm run serve          # http://localhost:3000  — works on this Mac only
npm run cert           # one-time, self-signed certificate
npm run serve:https    # https://<lan-ip>:3443  — needed for phones
```

**The microphone only works on a secure page.** `localhost` counts as secure; a
phone reaching this Mac by IP does not. That is the only reason the HTTPS mode
exists. The phone will warn about the certificate — accept it, it is your own
machine.

To install to the home screen: open the HTTPS URL in Safari (iOS) or Chrome
(Android) → Share → **Add to Home Screen**. It then launches fullscreen with no
browser chrome.

## The interaction

```
idle ──press──► listening ──release──► thinking ──audio──► speaking ──► idle
  ▲                 │  (too short)          │ (failure)       │
  └─────────────────┴───────────────────────┴─────────────────┘
```

| State | Look |
|---|---|
| idle | blue, microphone |
| listening | red, microphone, expanding rings |
| thinking | amber, large rotating arc, button breathes |
| speaking | green, speaker with animated waves |
| error | dark red, exclamation, clears after 2.6s |

No text anywhere. Colour and motion carry the whole status story.

Pressing during **speaking** interrupts and starts a new question. Pressing
during **thinking** is ignored — a request is already in flight.

## Design decisions worth knowing

**The thinking animation is load-bearing.** The round trip measures ~8s. A
static screen for that long reads as broken to someone who does not know a
computer is working, so the thinking state has two independent motions (a
rotating arc and a breathing button) — it can never look frozen.

**Recording does not use MediaRecorder.** MediaRecorder produces WebM/Opus on
Chrome and MP4/AAC on iOS Safari. Azure's short-audio endpoint accepts only
WAV/PCM and OGG/Opus, so neither would work. `public/recorder.js` captures raw
samples via Web Audio, downsamples to 16 kHz mono, and encodes the WAV in the
browser — identical output on every platform, and a ~6x smaller upload.

**Audio is unlocked on the first press.** iOS refuses to play audio not started
by a user gesture, and the response arrives ~8s after the press. Playing a
silent clip through the `<audio>` element during the press unlocks it for later
programmatic playback. Without this, "auto-play with no extra tap" is impossible
on iPhone.

**The service worker is stale-while-revalidate.** The shell is served instantly
from cache, then refreshed in the background. Plain cache-first would mean edits
never reach an installed phone. `/api/` is never cached.

## Files

| Path | What it does |
|---|---|
| `server.js` | Express: serves the PWA, exposes `/api/ask` and `/api/languages` |
| `public/index.html` | The entire interface — one button plus play-again |
| `public/app.js` | State machine, recording, playback, iOS audio unlock |
| `public/recorder.js` | Web Audio capture → 16 kHz mono WAV |
| `public/pcm-worklet.js` | Sample collection off the main thread |
| `public/styles.css` | The four visual states |
| `public/sw.js` | Offline shell cache |
| `scripts/make-icons.mjs` | Generates PWA icons as PNGs (no image library needed) |
| `scripts/make-cert.sh` | Self-signed certificate for HTTPS testing |

## Not built yet

- **Language picker.** The app follows the server's `DEFAULT_LANG` and stores
  nothing. The two-button first-run screen is the next piece.
- **Low-confidence clarification.** The server has the branch for "nothing
  heard", but the sub-0.6 "did you mean...?" path is not wired in — it is
  blocked on corrected phrases (see below).
- **Per-language app name.** `manifest.webmanifest` is fixed to Kazakh; it
  should be served per-language once the picker exists.

---

# Stage 3 — readable answers, links, and access control

## Optional text and link

Speech stays the primary output. Once the answer has finished playing, the same
short answer appears as text underneath the button in the user's own script —
a safety net for a missed word, not something to read instead of listening.

When the answer is genuinely actionable, one large "open" button appears below
it. Most answers get no button at all.

### How the link is produced (and why it is not one call)

Two things were measured rather than assumed, and both shaped the design:

**`responseSchema` silently disables search.** Setting a JSON schema alongside
the `googleSearch` tool returns HTTP 200 with no error — and zero
`groundingChunks`, zero `webSearchQueries`. The model then answers from memory
and invents URLs. So the model's reply is parsed from three tagged lines
(`SPOKEN` / `DISPLAY` / `LOOKUP`) rather than a schema.

**Grounding the answer call does not reliably trigger a search.** Asked "where
can I book a hotel in Ulaanbaatar", the model answers from memory because it
believes it already knows. So the link comes from a *second* call whose only job
is to search — that one grounds reliably, and is fast and cheap on
`gemini-3.5-flash-lite`.

The result: the model never writes a URL. It only says *what to look for*; the
address always comes from real search-result metadata, and is then followed
once server-side to confirm it resolves and to get a real domain for the button
label.

```
answer call (no tools, fast)  ──►  SPOKEN / DISPLAY / LOOKUP
                                        │
                          LOOKUP = NONE ─┴─ LOOKUP = "phrase"
                                │                  │
                             no button      grounded search call
                                                   │
                                            real URL + domain
```

Cost: questions needing no link are unaffected (~6-7s end to end). Questions
that do need one pay roughly twice that.

## Access control

Everything is behind a 4-digit PIN. The gate protects a *metered spend*, not
secrets — once the URL is public, anyone who finds it can burn Azure and Gemini
quota.

| Layer | What it does |
|---|---|
| PIN screen | Digits only, no words to translate. Set via `APP_PIN` (required) |
| Session | HMAC-signed, HttpOnly, SameSite=Lax cookie, 30 days |
| PIN lockout | 5 attempts per 15 min per IP — this is what makes 4 digits viable |
| Ask limit | 60 pipeline runs per hour per IP |
| Headers | CSP, HSTS, nosniff, no-referrer, frame-deny, mic-only permissions |

A 4-digit PIN is 10,000 combinations, which is weak on its own. The lockout is
what makes it adequate: exhausting the space takes weeks, and the URL is
unguessable. **Set `SESSION_SECRET` in production** — it is required there, and
without it the server refuses to start.

## Language picker

First run shows two large buttons, each labelled only in its own script. The
choice is stored locally and never asked again. It also rewrites the manifest
link and the iOS home-screen title, so an installed app shows `Көмекші` or
`Туслах` rather than a fixed Kazakh name.

## Deploying to Vercel

```bash
vercel
```

`api/index.js` exports the Express app; `vercel.json` routes `/api/*` and
`/manifest.webmanifest` to it while everything in `public/` is served from the
CDN. Vercel provides HTTPS, so `npm run cert` is only needed for local phone
testing.

Set in Project Settings → Environment Variables: `AZURE_SPEECH_KEY`,
`AZURE_SPEECH_REGION`, `GEMINI_API_KEY`, `APP_PIN`, `SESSION_SECRET`
(and `ANTHROPIC_API_KEY` only if you switch provider).

> **Rate limiting is per instance.** Counters live in memory, so a serverless
> deployment enforces them per warm instance rather than globally. For a
> handful of users that is fine; it still blocks a single attacker hammering
> one instance. A shared store would be needed if this ever grew.


## Known gaps at this stage

- **The fallback phrases in `src/config.js` are still machine-written**, and the
  low-confidence "did you mean...?" path is therefore still not wired. The
  server has the "nothing heard" branch, but nothing speaks a confirmation.
- The two `appName` values (`Көмекші`, `Туслах`) are also unreviewed.
- No conversation memory; each question is independent.
- Requires an internet connection, by design for now.
