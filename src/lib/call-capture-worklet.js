/**
 * Downsamples the microphone to 16 kHz 16-bit PCM for a voice call and posts
 * it in 100 ms chunks, averaging across each decimation window so high-frequency
 * room noise does not alias into the speech band. Plain JavaScript: the audio
 * worklet loads it as is.
 */
const TARGET_RATE = 16000;
const CHUNK_SAMPLES = 1600;

class CallCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / TARGET_RATE;
    this.acc = 0;
    this.weight = 0;
    this.chunk = new Int16Array(CHUNK_SAMPLES);
    this.filled = 0;
  }

  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input) return true;
    for (let index = 0; index < input.length; index++) {
      const value = input[index];
      let remaining = 1;
      while (remaining > 0) {
        const need = this.ratio - this.weight;
        const take = remaining < need ? remaining : need;
        this.acc += value * take;
        this.weight += take;
        remaining -= take;
        if (this.weight >= this.ratio - 1e-9) {
          const sample = Math.max(-1, Math.min(1, this.acc / this.ratio));
          this.chunk[this.filled++] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
          if (this.filled === CHUNK_SAMPLES) {
            this.port.postMessage(this.chunk.buffer, [this.chunk.buffer]);
            this.chunk = new Int16Array(CHUNK_SAMPLES);
            this.filled = 0;
          }
          this.acc = 0;
          this.weight = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor("call-capture", CallCapture);
