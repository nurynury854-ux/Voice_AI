/**
 * The full loop: audio in -> transcript -> answer -> audio out.
 *
 * Every stage is timed. Latency is the thing most likely to make this feel
 * broken to a non-technical user, so it is measured from the very first run
 * rather than bolted on later.
 */

import { toSttWav, play, durationSeconds } from './audio.js';
import { transcribe } from './stt.js';
import { answer } from './llm.js';
import { synthesize } from './tts.js';

const now = () => performance.now();
const ms = (start) => Math.round(now() - start);

/**
 * @param {object} opts
 * @param {string} [opts.audioPath]   Input audio (any macOS-decodable format).
 * @param {string} [opts.text]        Skip STT and use this text as the question.
 * @param {object} opts.language      Entry from LANGUAGES.
 * @param {object} opts.env           Result of loadEnv().
 * @param {string} opts.voiceGender   'female' | 'male'
 * @param {string} opts.outDir
 * @param {boolean} opts.autoplay
 * @param {boolean} opts.clarify      Ask "did you say X?" on low confidence.
 * @param {(event: object) => void} [opts.onEvent]  Progress callback.
 */
export async function runPipeline(opts) {
  const {
    audioPath,
    text,
    language,
    env,
    voiceGender = 'female',
    outDir,
    autoplay = true,
    clarify = true,
    effort = 'low',
    onEvent = () => {},
  } = opts;

  const voice = language.voices[voiceGender];
  if (!voice) {
    throw new Error(
      `No "${voiceGender}" voice for ${language.englishName}. Available: ${Object.keys(language.voices).join(', ')}`
    );
  }

  const timings = {};
  const started = now();
  const result = { timings, language: language.locale, voice };

  // --- 1. Speech to text --------------------------------------------------
  let question = text;

  if (!question) {
    if (!audioPath) throw new Error('runPipeline needs either audioPath or text');

    const t0 = now();
    const wavPath = await toSttWav(audioPath, outDir);
    timings.convert = ms(t0);
    result.wavPath = wavPath;
    result.inputSeconds = await durationSeconds(wavPath);
    onEvent({ stage: 'converted', wavPath, seconds: result.inputSeconds });

    const t1 = now();
    const stt = await transcribe({
      wavPath,
      locale: language.locale,
      azureKey: env.azureKey,
      azureRegion: env.azureRegion,
    });
    timings.stt = ms(t1);
    result.stt = stt;
    onEvent({ stage: 'transcribed', stt, elapsedMs: timings.stt });

    if (stt.status !== 'Success' || !stt.text) {
      // Nothing usable was heard — speak the "say that again" prompt instead of guessing.
      result.outcome = 'not-heard';
      result.spokenText = language.phrases.notHeard;
      const tts = await speak(result.spokenText);
      result.audioPath = tts.path;
      timings.total = ms(started);
      return result;
    }

    question = stt.text;

    const conf = stt.confidence;
    const belowThreshold = conf !== null && conf < env.confidenceThreshold;

    if (clarify && belowThreshold) {
      // Low confidence: confirm before answering, rather than confidently
      // answering a question that may have been misheard.
      result.outcome = 'clarify';
      result.spokenText = language.phrases.confirm(stt.text);
      const tts = await speak(result.spokenText);
      result.audioPath = tts.path;
      timings.total = ms(started);
      return result;
    }
  }

  result.question = question;

  // --- 2. Language model --------------------------------------------------
  const t2 = now();
  const llm = await answer({
    transcript: question,
    language,
    apiKey: env.llmKey,
    provider: env.provider,
    model: env.llmModel,
    effort,
  });
  timings.llm = ms(t2);
  result.llm = llm;
  onEvent({ stage: 'answered', llm, elapsedMs: timings.llm });

  if (llm.refused || !llm.text) {
    result.outcome = llm.refused ? 'refused' : 'empty';
    result.spokenText = language.phrases.error;
  } else {
    result.outcome = 'answered';
    result.spokenText = llm.text;
  }

  // --- 3. Text to speech --------------------------------------------------
  const tts = await speak(result.spokenText);
  result.audioPath = tts.path;
  result.audioBytes = tts.bytes;
  result.outputSeconds = await durationSeconds(tts.path);

  timings.total = ms(started);
  return result;

  // ------------------------------------------------------------------------
  async function speak(toSay) {
    const t = now();
    const out = await synthesize({
      text: toSay,
      locale: language.locale,
      voice,
      azureKey: env.azureKey,
      azureRegion: env.azureRegion,
      outDir,
    });
    timings.tts = ms(t);
    onEvent({ stage: 'synthesized', path: out.path, elapsedMs: timings.tts });

    if (autoplay) {
      const tp = now();
      await play(out.path);
      timings.playback = ms(tp);
    }
    return out;
  }
}
