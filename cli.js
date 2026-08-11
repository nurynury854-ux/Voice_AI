#!/usr/bin/env node
/**
 * Voice-AI pipeline prototype — CLI.
 *
 * Deliberately has no UI. The point of this stage is to find out how good
 * Kazakh and Mongolian speech recognition and synthesis actually are on real
 * speech, before any interface work is worth doing.
 *
 *   npm run selftest
 *   npm start -- --lang kk --file ~/Downloads/question.m4a
 *   npm start -- --lang mn --text "Ертөнцийн хамгийн өндөр уул юу вэ?"
 *   npm start -- --lang kk --mic 6
 */

import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { getLanguage, loadEnv } from './src/config.js';
import { runPipeline } from './src/pipeline.js';
import { recordFromMic, hasMicRecorder, play } from './src/audio.js';
import { synthesize, listVoices } from './src/tts.js';
import { answer } from './src/llm.js';

const DEFAULT_OUT = resolve('out');

const HELP = `
Voice-AI pipeline prototype

USAGE
  npm start -- [options]
  npm run selftest
  npm start -- voices --lang kk

INPUT (choose one)
  --file <path>     Audio file: .m4a (iPhone Voice Memos), .wav, .mp3, .caf...
  --mic <seconds>   Record from the Mac's microphone (requires sox)
  --text "<text>"   Skip speech recognition; test the model + voice only

OPTIONS
  --lang <kk|mn>    kk = Kazakh, mn = Mongolian        (default: from .env)
  --voice <f|m>     female or male neural voice        (default: from .env)
  --provider <p>    gemini | anthropic                  (default: from .env)
  --model <id>      Override the provider's default model
  --effort <level>  low | medium | high                (default: low)
  --threshold <n>   Confidence below which it asks "did you say X?"  (default: 0.6)
  --out <dir>       Where to write audio artifacts     (default: ./out)
  --no-play         Do not auto-play the response
  --no-clarify      Answer even when confidence is low
  --json            Print the full result as JSON
  --help            Show this message

COMMANDS
  selftest          Verify both API keys work, end to end
  voices            List the neural voices your Azure region actually offers
  models            List the LLM models your API key can reach
`.trim();

const options = {
  lang: { type: 'string' },
  file: { type: 'string' },
  mic: { type: 'string' },
  text: { type: 'string' },
  voice: { type: 'string' },
  effort: { type: 'string' },
  provider: { type: 'string' },
  model: { type: 'string' },
  threshold: { type: 'string' },
  out: { type: 'string' },
  'no-play': { type: 'boolean', default: false },
  'no-clarify': { type: 'boolean', default: false },
  json: { type: 'boolean', default: false },
  help: { type: 'boolean', default: false, short: 'h' },
};

function normalizeVoice(v) {
  if (!v) return undefined;
  const s = v.toLowerCase();
  if (s === 'f' || s === 'female') return 'female';
  if (s === 'm' || s === 'male') return 'male';
  throw new Error(`--voice must be "female" or "male" (got "${v}")`);
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({ options, allowPositionals: true, args: process.argv.slice(2) });
  } catch (err) {
    fail(`${err.message}\n\nRun with --help for usage.`);
  }

  const { values: flags, positionals } = parsed;
  const command = positionals[0];

  if (flags.help) {
    console.log(HELP);
    return;
  }

  const needsLlm = positionals[0] !== 'voices';
  const env = loadEnv({ provider: flags.provider, requireLlm: needsLlm });
  if (flags.model) env.llmModel = flags.model;
  if (flags.threshold !== undefined) {
    const t = Number(flags.threshold);
    if (Number.isNaN(t) || t < 0 || t > 1) fail('--threshold must be a number between 0 and 1');
    env.confidenceThreshold = t;
  }

  const langKey = flags.lang || env.defaultLang;
  const language = getLanguage(langKey);
  const voiceGender = normalizeVoice(flags.voice) || env.defaultVoice;
  const outDir = flags.out ? resolve(flags.out) : DEFAULT_OUT;

  if (command === 'voices') return cmdVoices({ env, language });
  if (command === 'models') return cmdModels({ env });
  if (command === 'selftest') return cmdSelftest({ env, language, voiceGender, outDir });
  if (command) fail(`Unknown command "${command}". Run with --help for usage.`);

  // --- Resolve the audio input -------------------------------------------
  let audioPath = flags.file ? resolve(flags.file) : undefined;

  if (flags.mic !== undefined) {
    const seconds = Number(flags.mic || 5);
    if (Number.isNaN(seconds) || seconds <= 0) fail('--mic needs a positive number of seconds');
    console.log(`\n  Recording ${seconds}s — speak now...`);
    audioPath = await recordFromMic(seconds, outDir);
    console.log(`  Recorded: ${audioPath}`);
  }

  if (!audioPath && !flags.text) {
    const micNote = (await hasMicRecorder())
      ? '  --mic 6                       (record from this Mac)\n'
      : '';
    fail(
      'No input given. Pick one:\n\n' +
        '  --file ~/Downloads/question.m4a   (recommended: record on a phone)\n' +
        micNote +
        '  --text "your question"            (skip speech recognition)\n'
    );
  }

  // --- Run ----------------------------------------------------------------
  header(language, voiceGender, env);

  const result = await runPipeline({
    audioPath,
    text: flags.text,
    language,
    env,
    voiceGender,
    outDir,
    autoplay: !flags['no-play'],
    clarify: !flags['no-clarify'],
    effort: flags.effort || 'low',
    onEvent: (e) => {
      if (e.stage === 'converted' && e.seconds) {
        console.log(`  audio      ${e.seconds.toFixed(1)}s`);
      }
    },
  });

  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  report(result, env);
}

// ---------------------------------------------------------------------------

function header(language, voiceGender, env) {
  console.log('');
  console.log(`  ${language.nativeName}  (${language.locale})   voice: ${language.voices[voiceGender]}`);
  console.log(`  region: ${env.azureRegion}   model: ${env.providerLabel}${env.llmModel ? ' (' + env.llmModel + ')' : ''}   threshold: ${env.confidenceThreshold}`);
  console.log('  ' + '-'.repeat(66));
}

function report(r, env) {
  const t = r.timings;

  if (r.stt) {
    const conf = r.stt.confidence;
    const confStr = conf === null ? 'n/a' : conf.toFixed(2);
    const lowFlag = conf !== null && conf < env.confidenceThreshold ? '  ← LOW' : '';
    console.log(`  heard      "${r.stt.text || '(nothing)'}"`);
    console.log(`  status     ${r.stt.status}   confidence ${confStr}${lowFlag}`);
    if (r.stt.alternatives.length) {
      console.log(`  also considered:`);
      for (const alt of r.stt.alternatives.slice(0, 3)) {
        console.log(`             "${alt.text}"`);
      }
    }
  } else if (r.question) {
    console.log(`  question   "${r.question}"`);
  }

  console.log('');
  switch (r.outcome) {
    case 'answered':
      console.log(`  answer     "${r.spokenText}"`);
      break;
    case 'clarify':
      console.log(`  ⚠ confidence below threshold — asking for confirmation instead of answering`);
      console.log(`  spoke      "${r.spokenText}"`);
      break;
    case 'not-heard':
      console.log(`  ⚠ nothing intelligible recognised`);
      console.log(`  spoke      "${r.spokenText}"`);
      break;
    case 'refused':
      console.log(`  ⚠ model declined this request (stop_reason: refusal)`);
      if (r.llm?.stopDetails?.category) console.log(`             category: ${r.llm.stopDetails.category}`);
      console.log(`  spoke      "${r.spokenText}"`);
      break;
    default:
      console.log(`  ⚠ ${r.outcome}`);
      console.log(`  spoke      "${r.spokenText}"`);
  }

  console.log('');
  console.log(`  audio out  ${r.audioPath}` + (r.outputSeconds ? `  (${r.outputSeconds.toFixed(1)}s)` : ''));

  console.log('');
  console.log('  timings (ms)');
  const rows = [
    ['convert', t.convert],
    ['speech→text', t.stt],
    ['model', t.llm],
    ['text→speech', t.tts],
    ['playback', t.playback],
  ].filter(([, v]) => v !== undefined);
  for (const [label, v] of rows) console.log(`    ${label.padEnd(14)}${String(v).padStart(6)}`);

  const responsive = t.total - (t.playback ?? 0);
  console.log(`    ${'—'.repeat(20)}`);
  console.log(`    ${'to first sound'.padEnd(14)}${String(responsive).padStart(6)}`);
  if (r.llm?.usage) {
    const u = r.llm.usage;
    console.log('');
    console.log(`  tokens     in ${u.input_tokens}  out ${u.output_tokens}   served by ${r.llm.servedBy}`);
  }
  console.log('');
}

// ---------------------------------------------------------------------------

async function cmdVoices({ env, language }) {
  const prefix = language.locale.split('-')[0];
  const voices = await listVoices({
    azureKey: env.azureKey,
    azureRegion: env.azureRegion,
    localePrefix: prefix,
  });

  console.log(`\n  Neural voices for "${prefix}" in region ${env.azureRegion}:\n`);
  if (!voices.length) {
    console.log(`  (none — this region may not serve ${language.englishName} voices)\n`);
    return;
  }
  for (const v of voices) {
    console.log(`    ${v.ShortName.padEnd(24)} ${String(v.Gender).padEnd(8)} ${v.LocaleName ?? v.Locale}`);
  }
  console.log('');
}

async function cmdModels({ env }) {
  if (env.provider !== 'gemini') {
    fail(`The "models" command currently only supports gemini (provider is "${env.provider}").`);
  }

  const { listModels, DEFAULT_MODEL } = await import('./src/llm-gemini.js');
  const models = await listModels({ apiKey: env.llmKey });
  const target = env.llmModel || DEFAULT_MODEL;

  console.log(`\n  Models reachable with this key (${models.length}):\n`);
  for (const m of models) {
    const marker = m.name === target ? '   <-- configured' : '';
    console.log(`    ${m.name.padEnd(34)}${marker}`);
  }

  const found = models.some((m) => m.name === target);
  console.log(
    found
      ? `\n  Configured model "${target}" is available.\n`
      : `\n  ⚠ Configured model "${target}" was NOT found.\n` +
        `    Pick one from the list above and set LLM_MODEL in .env.\n`
  );
}

async function cmdSelftest({ env, language, voiceGender, outDir }) {
  console.log(`\n  Self-test — Azure Speech + ${env.providerLabel}.\n`);
  let failed = false;

  // 1. Azure: can we reach the region and see the expected voices?
  process.stdout.write('  [1/3] Azure Speech reachable, voices available ... ');
  try {
    const prefix = language.locale.split('-')[0];
    const voices = await listVoices({
      azureKey: env.azureKey,
      azureRegion: env.azureRegion,
      localePrefix: prefix,
    });
    const want = language.voices[voiceGender];
    const found = voices.some((v) => v.ShortName === want);
    if (!found) {
      console.log('FAIL');
      console.log(`        Region ${env.azureRegion} does not offer ${want}.`);
      console.log(`        Available for "${prefix}": ${voices.map((v) => v.ShortName).join(', ') || '(none)'}`);
      failed = true;
    } else {
      console.log(`ok  (${voices.length} ${prefix} voice(s), ${want} present)`);
    }
  } catch (err) {
    console.log('FAIL');
    console.log(indent(err.message));
    failed = true;
  }

  // 2. Azure TTS: actually synthesize something and play it.
  process.stdout.write('  [2/3] Azure text-to-speech synthesis ......... ');
  try {
    const out = await synthesize({
      text: language.phrases.notHeard,
      locale: language.locale,
      voice: language.voices[voiceGender],
      azureKey: env.azureKey,
      azureRegion: env.azureRegion,
      outDir,
      filename: 'selftest.mp3',
    });
    console.log(`ok  (${(out.bytes / 1024).toFixed(0)} KB)`);
    console.log(`        Playing it back — you should hear ${language.englishName}.`);
    await play(out.path);
  } catch (err) {
    console.log('FAIL');
    console.log(indent(err.message));
    failed = true;
  }

  // 3. Anthropic: one small round trip.
  process.stdout.write(('  [3/3] ' + env.providerLabel + ' API ').padEnd(48, '.') + ' ');
  try {
    const res = await answer({
      transcript: 'Сәлеметсіз бе',
      language,
      apiKey: env.llmKey,
      provider: env.provider,
      model: env.llmModel,
      effort: 'low',
    });
    if (!res.text) throw new Error(`Model returned no text (stop_reason: ${res.stopReason})`);
    console.log(`ok  (${res.servedBy})`);
    console.log(`        Replied: "${res.text.slice(0, 70)}${res.text.length > 70 ? '…' : ''}"`);
  } catch (err) {
    console.log('FAIL');
    console.log(indent(err.message));
    failed = true;
  }

  console.log('');
  if (failed) {
    console.log('  Some checks failed — see above. Fix those before real testing.\n');
    process.exitCode = 1;
  } else {
    console.log('  All good. Try a real recording next:');
    console.log('    npm start -- --lang kk --file ~/Downloads/question.m4a\n');
  }
}

function indent(text) {
  return text.split('\n').map((l) => `        ${l}`).join('\n');
}

function fail(message) {
  console.error(`\n  ${message}\n`);
  process.exit(1);
}

main().catch((err) => {
  console.error(`\n  Error: ${err.message}\n`);
  if (process.env.DEBUG) console.error(err.stack);
  process.exit(1);
});
