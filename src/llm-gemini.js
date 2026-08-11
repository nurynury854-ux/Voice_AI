/**
 * Gemini provider, with Google Search grounding.
 *
 * Two things here are non-obvious, and both were measured rather than assumed.
 *
 * 1. Output is parsed from tagged text, not `responseSchema`.
 *    Setting `responseSchema` alongside the `googleSearch` tool is accepted
 *    without error but *silently disables the search* — zero groundingChunks,
 *    zero webSearchQueries. The model then answers from memory and invents
 *    URLs, which is exactly what must not ship.
 *
 * 2. The link comes from a second, dedicated lookup call.
 *    Enabling googleSearch on the main answer call does not reliably trigger a
 *    search: asked "where can I book a hotel in Ulaanbaatar" the model answers
 *    from memory, because it believes it already knows. A separate call whose
 *    only job is to search does ground reliably, is fast on flash-lite
 *    (~1.5-3.5s), and is cheaper.
 *
 * Either way the model never supplies a URL. It only says *what to look for*;
 * the address always comes from real search-result metadata.
 */

import { GoogleGenAI } from '@google/genai';

export const DEFAULT_MODEL = 'gemini-3.6-flash';

const THINKING_LEVEL = { low: 'MINIMAL', medium: 'LOW', high: 'MEDIUM' };

const BLOCKED = new Set([
  'SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY',
]);

/** How long we will wait to turn a grounding redirect into a real URL. */
const LINK_RESOLVE_TIMEOUT_MS = 2500;

/** Small, fast model for the link lookup — it only needs to run a search. */
const LOOKUP_MODEL = 'gemini-3.5-flash-lite';

const LOOKUP_SYSTEM =
  'You are a web search assistant. Use Google Search to find the single most useful ' +
  'page for the request, then reply with only that page title. Always search before ' +
  'replying — never answer from memory.';

export async function generate({
  systemPrompt, transcript, apiKey, effort = 'low', model = DEFAULT_MODEL,
}) {
  const thinkingLevel = THINKING_LEVEL[effort];
  if (!thinkingLevel) throw new Error(`--effort must be low, medium or high (got "${effort}")`);

  const ai = new GoogleGenAI({ apiKey });

  let response;
  try {
    response = await ai.models.generateContent({
      model,
      contents: transcript,
      config: {
        systemInstruction: systemPrompt,
        maxOutputTokens: 2000,
        thinkingConfig: { thinkingLevel },
        // No tools here: this call must stay fast, and grounding it does not
        // reliably trigger a search anyway (see the note at the top).
      },
    });
  } catch (err) {
    throw new Error(explainGeminiError(err, model));
  }

  const candidate = response.candidates?.[0];
  const finishReason = candidate?.finishReason ?? 'UNSPECIFIED';
  const promptBlock = response.promptFeedback?.blockReason;
  const usage = response.usageMetadata ?? {};

  const parsed = parseTaggedOutput(response.text ?? '');

  // Only when the answer is genuinely actionable do we pay for a second call.
  let link = null;
  if (parsed.lookup) {
    link = await findLink({ query: parsed.lookup, apiKey });
  }

  return {
    text: parsed.spoken,
    displayText: parsed.display || parsed.spoken,
    link,
    grounded: Boolean(link),
    refused: Boolean(promptBlock) || BLOCKED.has(finishReason),
    stopReason: promptBlock ? `prompt_blocked:${promptBlock}` : finishReason,
    stopDetails:
      promptBlock ? { category: promptBlock }
      : BLOCKED.has(finishReason) ? { category: finishReason }
      : null,
    servedBy: response.modelVersion || model,
    usage: {
      input_tokens: usage.promptTokenCount ?? 0,
      output_tokens: usage.candidatesTokenCount ?? 0,
      thinking_tokens: usage.thoughtsTokenCount ?? 0,
    },
  };
}

// ---------------------------------------------------------------------------
// Output parsing
// ---------------------------------------------------------------------------

/** Any URL the model wrote into speech would be read aloud character by character. */
const URL_IN_TEXT = /\bhttps?:\/\/\S+/gi;

function stripUrls(text) {
  return text.replace(URL_IN_TEXT, '').replace(/\s{2,}/g, ' ').trim();
}

/**
 * Parses the tagged reply. Deliberately forgiving: if the model ignores the
 * format entirely we still get a usable spoken answer, because a missing link
 * is a small loss but a missing answer is a broken product.
 */
export function parseTaggedOutput(raw) {
  const text = (raw || '').trim();
  if (!text) return { spoken: '', display: '', lookup: null };

  const grab = (tag) => {
    const m = text.match(new RegExp(`^\\s*${tag}\\s*:\\s*(.+?)\\s*$`, 'im'));
    return m ? m[1].trim() : '';
  };

  const spoken = grab('SPOKEN');
  const display = grab('DISPLAY');
  const lookupRaw = grab('LOOKUP');

  let lookup = null;
  if (lookupRaw && !/^none$/i.test(lookupRaw) && lookupRaw.length <= 160) {
    lookup = stripUrls(lookupRaw) || null;
  }

  // No tags at all — treat the whole reply as the spoken answer.
  if (!spoken && !display) {
    return { spoken: stripUrls(text), display: stripUrls(text), lookup: null };
  }

  return {
    spoken: stripUrls(spoken || display),
    display: stripUrls(display || spoken),
    lookup,
  };
}

// ---------------------------------------------------------------------------
// Grounding sources
// ---------------------------------------------------------------------------

/**
 * Runs one search and returns the top real result, or null.
 * A failure here is never fatal: no link simply means no button.
 */
async function findLink({ query, apiKey }) {
  try {
    const ai = new GoogleGenAI({ apiKey });
    const res = await ai.models.generateContent({
      model: LOOKUP_MODEL,
      contents: query,
      config: {
        systemInstruction: LOOKUP_SYSTEM,
        maxOutputTokens: 500,
        thinkingConfig: { thinkingLevel: 'MINIMAL' },
        tools: [{ googleSearch: {} }],
      },
    });

    const sources = extractSources(res.candidates?.[0]?.groundingMetadata);
    if (!sources.length) return null;   // it declined to search; show no button
    return await resolveLink(sources[0]);
  } catch (err) {
    console.warn('[link lookup] failed, continuing without a link:', err.message?.slice(0, 120));
    return null;
  }
}

function extractSources(groundingMetadata) {
  const chunks = groundingMetadata?.groundingChunks ?? [];
  return chunks
    .map((c) => c.web)
    .filter((w) => w && w.uri)
    .map((w) => ({ uri: w.uri, title: w.title || '', domain: w.domain || '' }));
}

/**
 * Grounding URIs are Google redirect links. Following the redirect gives the
 * real destination, which lets the button show a recognisable domain and — more
 * importantly — proves the link is actually live rather than a dead result.
 * If anything goes wrong we keep the redirect, which still works.
 */
async function resolveLink(source) {
  // On failure we keep the redirect (it still works in a browser) but do NOT
  // claim a domain we haven't confirmed — the UI falls back to the page title.
  const fallback = {
    url: source.uri,
    domain: source.domain || '',
    title: source.title || '',
    verified: false,
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LINK_RESOLVE_TIMEOUT_MS);

  try {
    const res = await fetch(source.uri, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; voice-ai/1.0)' },
    });
    if (!res.ok) return fallback;

    const finalUrl = res.url || source.uri;
    let domain = source.domain;
    try {
      domain = new URL(finalUrl).hostname.replace(/^www\./, '');
    } catch {
      /* keep whatever we had */
    }
    return { url: finalUrl, domain, title: source.title || '', verified: true };
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------

export async function listModels({ apiKey }) {
  const ai = new GoogleGenAI({ apiKey });

  let pager;
  try {
    pager = await ai.models.list({ config: { queryBase: true, pageSize: 100 } });
  } catch (err) {
    throw new Error(explainGeminiError(err, '(model list)'));
  }

  const models = [];
  for await (const m of pager) {
    const name = (m.name || '').replace(/^models\//, '');
    if (!m.supportedActions || m.supportedActions.includes('generateContent')) {
      models.push({ name, displayName: m.displayName, inputTokenLimit: m.inputTokenLimit });
    }
  }
  return models;
}

/** Turns Google's deeply-nested error JSON into one actionable line. */
export function explainGeminiError(err, model) {
  const raw = err?.message ?? String(err);
  let status, message;
  try {
    const parsed = JSON.parse(raw);
    status = parsed?.error?.code;
    message = parsed?.error?.message;
  } catch {
    message = raw;
  }

  switch (status) {
    case 400:
      if (/API key not valid/i.test(message)) {
        return 'Gemini rejected the API key.\nCheck GEMINI_API_KEY in .env — get one at https://aistudio.google.com/apikey';
      }
      return `Gemini rejected the request: ${message}`;
    case 403:
      return `Gemini denied access: ${message}\nThe key may lack permission, or the API may not be enabled for this project.`;
    case 404:
      return (
        `Gemini has no model called "${model}".\n` +
        `Run "npm start -- models" to list the models your key can reach, then set LLM_MODEL in .env.`
      );
    case 429:
      return `Gemini rate limit hit: ${message}\nWait a moment, or check your quota in Google AI Studio.`;
    case 500:
    case 503:
      return `Gemini is temporarily unavailable (${status}). Retry in a moment.`;
    default:
      return `Gemini request failed: ${message}`;
  }
}
