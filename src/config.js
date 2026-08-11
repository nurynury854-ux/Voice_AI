import { randomBytes } from 'node:crypto';
import { getProvider } from './llm.js';
/**
 * Language + voice configuration.
 *
 * ⚠️ The `phrases` strings below are machine-written starting points.
 * Have a native speaker (i.e. the actual users) read them aloud and correct
 * them before real testing — a clumsy clarification question is worse than none.
 */

export const LANGUAGES = {
  kk: {
    locale: 'kk-KZ',
    englishName: 'Kazakh',
    nativeName: 'Қазақша',
    appName: 'Көмекші',        // home-screen name — review with a native speaker
    voices: {
      female: 'kk-KZ-AigulNeural',
      male: 'kk-KZ-DauletNeural',
    },
    phrases: {
      // Asked when STT confidence is low. {heard} is replaced with the transcript.
      confirm: (heard) => `Сіз «${heard}» деп айттыңыз ба?`,
      // Nothing intelligible was captured at all.
      notHeard: 'Кешіріңіз, мен түсінбедім. Қайталап айтыңызшы.',
      // Something broke (network, API error).
      error: 'Кешіріңіз, қате шықты. Кейінірек қайталап көріңіз.',
    },
  },

  mn: {
    locale: 'mn-MN',
    englishName: 'Mongolian',
    nativeName: 'Монгол',
    appName: 'Туслах',         // home-screen name — review with a native speaker
    voices: {
      female: 'mn-MN-YesuiNeural',
      male: 'mn-MN-BataaNeural',
    },
    phrases: {
      confirm: (heard) => `Та «${heard}» гэж хэлсэн үү?`,
      notHeard: 'Уучлаарай, би ойлгосонгүй. Дахин хэлнэ үү.',
      error: 'Уучлаарай, алдаа гарлаа. Дараа дахин оролдоно уу.',
    },
  },
};

export function getLanguage(key) {
  const lang = LANGUAGES[key];
  if (!lang) {
    const valid = Object.keys(LANGUAGES).join(', ');
    throw new Error(`Unknown language "${key}". Expected one of: ${valid}`);
  }
  return lang;
}

/**
 * Reads and validates environment variables.
 *
 * Only the selected LLM provider's key is required — you do not need an
 * Anthropic key to run on Gemini, or vice versa.
 */
export function loadEnv(overrides = {}) {
  const requireLlm = overrides.requireLlm !== false;
  const provider = overrides.provider || process.env.LLM_PROVIDER || 'gemini';
  const { envKey, label } = getProvider(provider);

  const missing = [];
  const need = (name) => {
    const v = process.env[name];
    if (!v || !v.trim()) missing.push(name);
    return v;
  };

  const env = {
    azureKey: need('AZURE_SPEECH_KEY'),
    azureRegion: need('AZURE_SPEECH_REGION'),
    provider,
    providerLabel: label,
    llmKey: requireLlm ? need(envKey) : process.env[envKey],
    llmModel: process.env.LLM_MODEL || undefined,
    // Access gate. Deliberately has no default: a fallback PIN committed to a
    // repository is a published credential. See src/security.js for why four
    // digits is acceptable here, and what makes it so.
    appPin: need('APP_PIN'),
    sessionSecret: process.env.SESSION_SECRET || null,
    defaultLang: process.env.DEFAULT_LANG || 'kk',
    defaultVoice: process.env.DEFAULT_VOICE || 'female',
    confidenceThreshold: Number(process.env.CONFIDENCE_THRESHOLD ?? 0.6),
  };

  if (!env.sessionSecret) {
    if (process.env.NODE_ENV === 'production') {
      missing.push('SESSION_SECRET');
    } else {
      // Fine locally; on a restart everyone simply re-enters the PIN.
      env.sessionSecret = randomBytes(32).toString('hex');
      env.ephemeralSecret = true;
    }
  }

  if (missing.length) {
    throw new Error(
      `Missing required environment variables: ${missing.join(', ')}\n` +
        `Provider is "${provider}" (set LLM_PROVIDER to change it).\n` +
        `Copy .env.example to .env and fill these in, then re-run.`
    );
  }
  return env;
}
