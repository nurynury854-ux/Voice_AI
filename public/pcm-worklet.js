/**
 * Collects raw mono samples and ships them to the main thread.
 * Runs on the audio thread, so it must stay allocation-light and fast.
 */
class PcmCollector extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (input && input[0] && input[0].length) {
      // Copy: the underlying buffer is reused by the audio engine after this returns.
      this.port.postMessage(new Float32Array(input[0]));
    }
    return true;
  }
}

registerProcessor('pcm-collector', PcmCollector);
