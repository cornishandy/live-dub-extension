// Capture branch for Gemini Live: tab audio (any rate, stereo) -> 16 kHz mono 16-bit PCM, 100 ms chunks.
// Runs on the audio rendering thread. Writes no output, so it can never be heard or fed back.
import { PcmEncoder } from './pcm.js';

const silence = new Float32Array(128); // One render quantum.

class LiveDubCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const { targetRate = 16000, chunkSamples = 1600 } = options?.processorOptions || {};
    this.encoder = new PcmEncoder({ inputRate: sampleRate, outputRate: targetRate, chunkSamples });
    this.port.onmessage = ({ data }) => { if (data === 'stop') this.stopped = true; };
  }
  process(inputs) {
    if (this.stopped) return false;
    // A paused or silent tab can arrive with no channels. Encode that as silence so chunks keep their timing
    // and Gemini never ends the session for inactivity (it closes after 120 s without audio).
    const channels = inputs[0]?.length ? inputs[0] : [silence];
    for (const chunk of this.encoder.push(channels)) this.port.postMessage(chunk, [chunk.buffer]);
    return true;
  }
}
registerProcessor('live-dub-capture', LiveDubCapture);
