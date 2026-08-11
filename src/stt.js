/**
 * Speech-to-text via Azure's short-audio REST endpoint.
 *
 * Handles audio up to ~60 seconds, which is right for a press-and-hold button.
 * We request `format=detailed` specifically to get a confidence score back —
 * that score drives the "did you say X?" clarification behaviour.
 */

import { readFile } from 'node:fs/promises';
import { STT_SAMPLE_RATE } from './audio.js';

/**
 * @returns {Promise<{
 *   status: string,
 *   text: string,
 *   confidence: number|null,
 *   alternatives: Array<{text: string, confidence: number}>,
 *   raw: object
 * }>}
 */
export async function transcribe({ wavPath, locale, azureKey, azureRegion }) {
  const audio = await readFile(wavPath);
  return transcribeBuffer({ audio, locale, azureKey, azureRegion });
}

/**
 * Same as transcribe(), but takes the WAV bytes directly.
 * The server uses this — audio arrives over HTTP and never touches disk.
 *
 * @param {Buffer|Uint8Array} audio  16 kHz mono 16-bit PCM WAV
 */
export async function transcribeBuffer({ audio, locale, azureKey, azureRegion }) {
  const url =
    `https://${azureRegion}.stt.speech.microsoft.com` +
    `/speech/recognition/conversation/cognitiveservices/v1` +
    `?language=${encodeURIComponent(locale)}&format=detailed&profanity=raw`;

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Ocp-Apim-Subscription-Key': azureKey,
      'Content-Type': `audio/wav; codecs=audio/pcm; samplerate=${STT_SAMPLE_RATE}`,
      Accept: 'application/json',
    },
    body: audio,
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(explainAzureError('Speech-to-text', res.status, body, azureRegion));
  }

  const json = await res.json();

  // RecognitionStatus: Success | NoMatch | InitialSilenceTimeout | BabbleTimeout | Error
  const nbest = Array.isArray(json.NBest) ? json.NBest : [];
  const best = nbest[0];

  return {
    status: json.RecognitionStatus ?? 'Unknown',
    text: (best?.Display ?? json.DisplayText ?? '').trim(),
    confidence: typeof best?.Confidence === 'number' ? best.Confidence : null,
    alternatives: nbest.slice(1).map((a) => ({
      text: (a.Display ?? a.Lexical ?? '').trim(),
      confidence: a.Confidence ?? null,
    })),
    raw: json,
  };
}

/** Turns Azure's terse HTTP errors into something actionable. */
export function explainAzureError(what, status, body, region) {
  const detail = body ? `\nResponse: ${body.slice(0, 500)}` : '';
  switch (status) {
    case 401:
      return `${what} failed: 401 Unauthorized.\nAZURE_SPEECH_KEY is wrong, or it belongs to a different region than AZURE_SPEECH_REGION (currently "${region}").${detail}`;
    case 403:
      return `${what} failed: 403 Forbidden.\nThe key is valid but not permitted for this resource — check the Speech resource is active and not suspended for billing.${detail}`;
    case 404:
      return `${what} failed: 404 Not Found.\nAZURE_SPEECH_REGION "${region}" is probably wrong. Use the region slug (e.g. "eastus"), not the display name ("East US").${detail}`;
    case 415:
      return `${what} failed: 415 Unsupported Media Type.\nThe audio is not 16 kHz mono 16-bit WAV. Run it through toSttWav() first.${detail}`;
    case 429:
      return `${what} failed: 429 Too Many Requests.\nYou hit the rate limit for your tier. Wait a moment and retry — the free (F0) tier is heavily throttled.${detail}`;
    default:
      return `${what} failed: HTTP ${status}.${detail}`;
  }
}
