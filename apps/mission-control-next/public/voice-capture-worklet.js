/* global AudioWorkletProcessor, registerProcessor, sampleRate -- built-ins of the AudioWorklet scope */
// Talk-mode microphone capture for Chat. Served same-origin because the shell CSP allows scripts only from 'self'.
// Averages the device's audio down to 16 kHz and posts frames of 1,280 samples (80 ms) to the page.
const TARGET_RATE = 16000;
const FRAME_SAMPLES = 1280;

class GoatCitadelVoiceCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / TARGET_RATE;
    this.untilNext = this.ratio;
    this.sum = 0;
    this.count = 0;
    this.frame = new Float32Array(FRAME_SAMPLES);
    this.filled = 0;
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel) return true;
    for (let index = 0; index < channel.length; index += 1) {
      this.sum += channel[index];
      this.count += 1;
      this.untilNext -= 1;
      if (this.untilNext > 1e-9) continue;
      this.frame[this.filled] = this.sum / this.count;
      this.filled += 1;
      this.sum = 0;
      this.count = 0;
      this.untilNext += this.ratio;
      if (this.filled === FRAME_SAMPLES) {
        this.port.postMessage(this.frame);
        this.frame = new Float32Array(FRAME_SAMPLES);
        this.filled = 0;
      }
    }
    return true;
  }
}

registerProcessor("goatcitadel-voice-capture", GoatCitadelVoiceCapture);
