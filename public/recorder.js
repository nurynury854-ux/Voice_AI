/**
 * Microphone capture that produces exactly what Azure's speech API accepts:
 * 16 kHz, mono, 16-bit PCM WAV.
 *
 * Deliberately NOT MediaRecorder. MediaRecorder gives WebM/Opus on Chrome and
 * MP4/AAC on iOS Safari, and Azure's short-audio REST endpoint accepts neither
 * (only WAV/PCM and OGG/Opus). Capturing raw samples and encoding the WAV here
 * sidesteps the whole format problem and works identically on every browser.
 *
 * Capturing at 16 kHz also makes the upload ~6x smaller than raw 48 kHz stereo,
 * which matters on a slow phone connection.
 */

const TARGET_RATE = 16000;

export class Recorder {
  constructor() {
    this.ctx = null;
    this.stream = null;
    this.node = null;
    this.source = null;
    this.chunks = [];
    this.recording = false;
  }

  /** Ask for mic permission and set up the graph. Safe to call repeatedly. */
  async prepare() {
    if (this.ctx) return;

    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });

    this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    this.source = this.ctx.createMediaStreamSource(this.stream);

    // AudioWorklet keeps sample collection off the main thread. ScriptProcessor
    // is the fallback for older Safari — deprecated, but still universally present.
    let usedWorklet = false;
    if (this.ctx.audioWorklet) {
      try {
        await this.ctx.audioWorklet.addModule('./pcm-worklet.js');
        this.node = new AudioWorkletNode(this.ctx, 'pcm-collector');
        this.node.port.onmessage = (e) => {
          if (this.recording) this.chunks.push(e.data);
        };
        usedWorklet = true;
      } catch {
        // fall through to ScriptProcessor
      }
    }

    if (!usedWorklet) {
      this.node = this.ctx.createScriptProcessor(4096, 1, 1);
      this.node.onaudioprocess = (e) => {
        if (this.recording) this.chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
      };
    }

    this.source.connect(this.node);
    // ScriptProcessor only fires while connected to a destination. A zero-gain
    // node keeps the graph alive without the user hearing themselves.
    const mute = this.ctx.createGain();
    mute.gain.value = 0;
    this.node.connect(mute);
    mute.connect(this.ctx.destination);
  }

  async start() {
    await this.prepare();
    if (this.ctx.state === 'suspended') await this.ctx.resume();
    this.chunks = [];
    this.recording = true;
  }

  /** @returns {{blob: Blob, seconds: number}} */
  stop() {
    this.recording = false;

    const sourceRate = this.ctx ? this.ctx.sampleRate : TARGET_RATE;
    const samples = flatten(this.chunks);
    this.chunks = [];

    const downsampled = downsample(samples, sourceRate, TARGET_RATE);
    return {
      blob: new Blob([encodeWav(downsampled, TARGET_RATE)], { type: 'audio/wav' }),
      seconds: downsampled.length / TARGET_RATE,
    };
  }

  /** Release the mic so the phone stops showing the recording indicator. */
  release() {
    this.recording = false;
    try {
      this.stream?.getTracks().forEach((t) => t.stop());
      this.source?.disconnect();
      this.node?.disconnect();
      this.ctx?.close();
    } catch {
      /* nothing useful to do if teardown fails */
    }
    this.ctx = this.stream = this.node = this.source = null;
  }
}

function flatten(chunks) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Float32Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

/**
 * Rate-convert by averaging each source window rather than picking one sample.
 * The averaging acts as a crude low-pass filter, which avoids the aliasing
 * artefacts that make naive decimation sound harsh to a recogniser.
 */
function downsample(samples, fromRate, toRate) {
  if (fromRate === toRate) return samples;
  const ratio = fromRate / toRate;
  const outLength = Math.floor(samples.length / ratio);
  const out = new Float32Array(outLength);

  for (let i = 0; i < outLength; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(Math.floor((i + 1) * ratio), samples.length);
    let sum = 0;
    for (let j = start; j < end; j++) sum += samples[j];
    out[i] = end > start ? sum / (end - start) : 0;
  }
  return out;
}

/** Standard 44-byte RIFF header followed by signed 16-bit little-endian samples. */
export function encodeWav(samples, sampleRate) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);

  const writeString = (offset, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };

  writeString(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true);        // fmt chunk size
  view.setUint16(20, 1, true);         // PCM
  view.setUint16(22, 1, true);         // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true);         // block align
  view.setUint16(34, 16, true);        // bits per sample
  writeString(36, 'data');
  view.setUint32(40, samples.length * 2, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++, offset += 2) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return buffer;
}

/** A short silent WAV, used to unlock audio playback on iOS during a tap. */
export function silentWavDataUri() {
  const wav = encodeWav(new Float32Array(1600), TARGET_RATE); // 0.1s of silence
  let binary = '';
  const bytes = new Uint8Array(wav);
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return 'data:audio/wav;base64,' + btoa(binary);
}
