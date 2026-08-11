/**
 * Audio helpers — all built on macOS system binaries so there is nothing to install.
 *
 *   afconvert  (built in)  — convert any supported audio to the WAV format Azure STT wants
 *   afplay     (built in)  — play the TTS response
 *   sox / rec  (optional)  — live mic capture; only needed for `--mic`
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, stat } from 'node:fs/promises';
import { join, basename, extname } from 'node:path';

const run = promisify(execFile);

/** Azure's short-audio STT endpoint expects 16 kHz, 16-bit, mono PCM. */
export const STT_SAMPLE_RATE = 16000;

export async function ensureDir(dir) {
  await mkdir(dir, { recursive: true });
  return dir;
}

/**
 * Convert any macOS-decodable audio file (.m4a from Voice Memos, .mp3, .caf,
 * .wav at the wrong rate...) into 16 kHz mono 16-bit WAV.
 *
 * Uses the built-in `afconvert`, so iPhone Voice Memos recordings work directly.
 */
export async function toSttWav(inputPath, outDir) {
  await stat(inputPath).catch(() => {
    throw new Error(`Audio file not found: ${inputPath}`);
  });

  await ensureDir(outDir);
  const stem = basename(inputPath, extname(inputPath));
  const outPath = join(outDir, `${stem}.stt.wav`);

  try {
    await run('afconvert', [
      inputPath,
      outPath,
      '-f', 'WAVE',          // container
      '-d', `LEI16@${STT_SAMPLE_RATE}`, // little-endian 16-bit PCM at 16 kHz
      '-c', '1',             // mono
    ]);
  } catch (err) {
    throw new Error(
      `afconvert failed on ${inputPath}.\n` +
        `macOS could not decode this file. Try re-exporting it as .m4a or .wav.\n` +
        `Original error: ${err.stderr || err.message}`
    );
  }

  return outPath;
}

/** True if sox's `rec` is on PATH (needed only for live mic capture). */
export async function hasMicRecorder() {
  try {
    await run('sh', ['-c', 'command -v rec']);
    return true;
  } catch {
    return false;
  }
}

/**
 * Record from the default input device for `seconds`, straight into STT-ready WAV.
 * Requires sox. Falls back with an actionable message if it is not installed.
 */
export async function recordFromMic(seconds, outDir) {
  if (!(await hasMicRecorder())) {
    throw new Error(
      'Live mic recording needs sox, which is not installed.\n\n' +
        'Either install it:\n' +
        '  brew install sox\n\n' +
        'Or skip it entirely — record on your phone with Voice Memos, AirDrop the\n' +
        'file to your Mac, and run:\n' +
        '  npm start -- --lang kk --file ~/Downloads/recording.m4a'
    );
  }

  await ensureDir(outDir);
  const outPath = join(outDir, `mic-${Date.now()}.wav`);

  await run('rec', [
    '-q',
    '-r', String(STT_SAMPLE_RATE),
    '-c', '1',
    '-b', '16',
    '-e', 'signed-integer',
    outPath,
    'trim', '0', String(seconds),
  ]);

  return outPath;
}

/** Play an audio file through the default output device. */
export async function play(path) {
  await run('afplay', [path]);
}

/** Duration in seconds, via afinfo. Returns null if it cannot be determined. */
export async function durationSeconds(path) {
  try {
    const { stdout } = await run('afinfo', [path]);
    const match = stdout.match(/estimated duration:\s*([\d.]+)\s*sec/i);
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}
