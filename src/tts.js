/**
 * Text-to-speech via Azure's REST endpoint.
 *
 * Returns MP3 bytes. We build SSML by hand rather than posting plain text so
 * the voice and locale are explicit, and so speaking rate is tunable later
 * (older listeners often want it slowed down).
 */

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ensureDir } from './audio.js';
import { explainAzureError } from './stt.js';

const OUTPUT_FORMAT = 'audio-24khz-48kbitrate-mono-mp3';

/** Escapes the five XML entities so user/model text cannot break the SSML document. */
function escapeXml(text) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function buildSsml({ text, locale, voice, rate = '0%' }) {
  return (
    `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${locale}">` +
    `<voice name="${voice}">` +
    `<prosody rate="${rate}">${escapeXml(text)}</prosody>` +
    `</voice></speak>`
  );
}

/**
 * Synthesize `text` and write it to disk.
 * @returns {Promise<{path: string, bytes: number}>}
 */
export async function synthesize({
  text,
  locale,
  voice,
  azureKey,
  azureRegion,
  outDir,
  filename = `tts-${Date.now()}.mp3`,
  rate = '0%',
}) {
  const bytes = await synthesizeBytes({ text, locale, voice, azureKey, azureRegion, rate });
  await ensureDir(outDir);
  const outPath = join(outDir, filename);
  await writeFile(outPath, bytes);
  return { path: outPath, bytes: bytes.length };
}

/**
 * Same as synthesize(), but returns the MP3 bytes instead of writing a file.
 * The server uses this — it streams audio back to the browser directly.
 *
 * @returns {Promise<Buffer>}
 */
export async function synthesizeBytes({ text, locale, voice, azureKey, azureRegion, rate = '0%' }) {
  if (!text || !text.trim()) {
    throw new Error('synthesize() called with empty text');
  }

  const url = `https://${azureRegion}.tts.speech.microsoft.com/cognitiveservices/v1`;

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Ocp-Apim-Subscription-Key': azureKey,
      'Content-Type': 'application/ssml+xml',
      'X-Microsoft-OutputFormat': OUTPUT_FORMAT,
      'User-Agent': 'voice-ai-pipeline',
    },
    body: buildSsml({ text, locale, voice, rate }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    let msg = explainAzureError('Text-to-speech', res.status, body, azureRegion);
    if (res.status === 400) {
      msg =
        `Text-to-speech failed: 400 Bad Request.\n` +
        `Usually means the voice name "${voice}" is not available in region "${azureRegion}".\n` +
        `Response: ${body.slice(0, 500)}`;
    }
    throw new Error(msg);
  }

  return Buffer.from(await res.arrayBuffer());
}

/** Lists the neural voices Azure actually offers in this region — useful for verifying availability. */
export async function listVoices({ azureKey, azureRegion, localePrefix }) {
  const url = `https://${azureRegion}.tts.speech.microsoft.com/cognitiveservices/voices/list`;
  const res = await fetch(url, {
    headers: { 'Ocp-Apim-Subscription-Key': azureKey },
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(explainAzureError('Voice list', res.status, body, azureRegion));
  }

  const voices = await res.json();
  return localePrefix
    ? voices.filter((v) => v.Locale?.startsWith(localePrefix))
    : voices;
}
