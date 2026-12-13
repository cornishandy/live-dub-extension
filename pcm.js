// Pure audio helpers shared by the capture worklet, its ScriptProcessor fallback and Gemini playback.
// No browser globals are touched at load time, so AudioWorkletGlobalScope can import this module.

// RBJ biquad low-pass, transposed direct form II.
function lowpass(rate, cutoff, q) {
  const w = 2 * Math.PI * cutoff / rate, cos = Math.cos(w), alpha = Math.sin(w) / (2 * q), a0 = 1 + alpha;
  return { b0: (1 - cos) / 2 / a0, b1: (1 - cos) / a0, b2: (1 - cos) / 2 / a0, a1: -2 * cos / a0, a2: (1 - alpha) / a0, z1: 0, z2: 0 };
}
function filter(f, x) {
  const y = f.b0 * x + f.z1;
  f.z1 = f.b1 * x - f.a1 * y + f.z2;
  f.z2 = f.b2 * x - f.a2 * y;
  return y;
}
export function toInt16(value) {
  const s = Math.max(-1, Math.min(1, value || 0));
  return s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
}

// Streaming mono 16-bit encoder: down-mix, anti-alias (6th-order Butterworth), resample, chunk.
export class PcmEncoder {
  constructor({ inputRate = 48000, outputRate = 16000, chunkSamples = 1600 } = {}) {
    this.ratio = inputRate / outputRate;
    const cutoff = Math.min(outputRate, inputRate) * 0.45;
    this.filters = this.ratio > 1 ? [0.5176, 0.7071, 1.9319].map(q => lowpass(inputRate, cutoff, q)) : [];
    this.position = 0; // Next output position in input samples; -1 means `previous`.
    this.previous = 0;
    this.size = chunkSamples;
    this.chunk = new Int16Array(chunkSamples);
    this.filled = 0;
  }
  push(channels) {
    const list = ArrayBuffer.isView(channels) ? [channels] : (channels || []).filter(Boolean);
    const length = list[0]?.length || 0;
    const ready = [];
    if (!length) return ready;
    const mono = new Float32Array(length);
    for (let i = 0; i < length; i++) {
      let sum = 0;
      for (const channel of list) sum += channel[i] || 0;
      let value = sum / list.length;
      for (const f of this.filters) value = filter(f, value);
      mono[i] = value;
    }
    let t = this.position;
    while (t <= length - 1) {
      const i = Math.floor(t), frac = t - i;
      const a = i < 0 ? this.previous : mono[i];
      if (frac === 0) this.emit(a, ready);
      else if (i + 1 < length) this.emit(a + (mono[i + 1] - a) * frac, ready);
      else break;
      t += this.ratio;
    }
    this.position = t - length;
    this.previous = mono[length - 1];
    return ready;
  }
  emit(value, ready) {
    this.chunk[this.filled++] = toInt16(value);
    if (this.filled === this.size) {
      ready.push(this.chunk);
      this.chunk = new Int16Array(this.size);
      this.filled = 0;
    }
  }
}

// Little-endian byte order is explicit, whatever the platform.
export function pcm16ToBytes(samples) {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) view.setInt16(i * 2, samples[i], true);
  return bytes;
}
export function bytesToFloat32(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Float32Array(bytes.byteLength >> 1);
  for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true) / 32768;
  return out;
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const LOOKUP = new Uint8Array(128).fill(255);
for (let i = 0; i < ALPHABET.length; i++) LOOKUP[ALPHABET.charCodeAt(i)] = i;
export function bytesToBase64(bytes) {
  const out = [];
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out.push(ALPHABET[n >> 18], ALPHABET[(n >> 12) & 63], ALPHABET[(n >> 6) & 63], ALPHABET[n & 63]);
  }
  if (i < bytes.length) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] || 0) << 8);
    out.push(ALPHABET[n >> 18], ALPHABET[(n >> 12) & 63], i + 1 < bytes.length ? ALPHABET[(n >> 6) & 63] : '=', '=');
  }
  return out.join('');
}
export function base64ToBytes(text) {
  const clean = String(text).replace(/[^A-Za-z0-9+/]/g, '');
  const bytes = new Uint8Array(Math.floor(clean.length * 3 / 4));
  let bits = 0, value = 0, j = 0;
  for (let i = 0; i < clean.length; i++) {
    value = ((value << 6) | LOOKUP[clean.charCodeAt(i)]) & 0xffffff;
    bits += 6;
    if (bits >= 8) { bits -= 8; bytes[j++] = (value >> bits) & 255; }
  }
  return bytes.subarray(0, j);
}
export const encodeAudioChunk = samples => bytesToBase64(pcm16ToBytes(samples));
export const decodeAudioChunk = base64 => bytesToFloat32(base64ToBytes(base64));
export function sampleRateOf(mimeType, fallback = 24000) {
  const match = /rate=(\d+)/i.exec(mimeType || '');
  return match ? Number(match[1]) : fallback;
}

// Gapless scheduling of received speech into one destination (the English volume gain).
export class PlaybackQueue {
  constructor(context, destination, lead = 0.04) {
    Object.assign(this, { context, destination, lead, end: 0, sources: new Map() });
  }
  play(samples, rate, tag) {
    if (!samples?.length) return null;
    const buffer = this.context.createBuffer(1, samples.length, rate);
    buffer.getChannelData(0).set(samples);
    const node = this.context.createBufferSource();
    node.buffer = buffer;
    node.connect(this.destination);
    const at = Math.max(this.context.currentTime + this.lead, this.end);
    const end = at + samples.length / rate;
    node.onended = () => this.sources.delete(node);
    node.start(at);
    this.end = end;
    this.sources.set(node, { tag, end });
    return at;
  }
  clear(tag) {
    for (const [node, meta] of this.sources) {
      if (tag !== undefined && meta.tag !== tag) continue;
      try { node.stop(); } catch {}
      try { node.disconnect(); } catch {}
      this.sources.delete(node);
    }
    this.end = Math.max(0, ...[...this.sources.values()].map(meta => meta.end));
  }
}
