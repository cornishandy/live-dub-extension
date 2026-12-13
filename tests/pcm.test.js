import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { PcmEncoder, PlaybackQueue, toInt16, pcm16ToBytes, bytesToFloat32, bytesToBase64, base64ToBytes, encodeAudioChunk, decodeAudioChunk, sampleRateOf } from '../pcm.js';

const tone = (frequency, rate, seconds, amplitude = 0.5) => Float32Array.from({ length: Math.round(rate * seconds) }, (_, i) => amplitude * Math.sin(2 * Math.PI * frequency * i / rate));
function feed(encoder, channels, block = 128) {
  const chunks = [];
  for (let i = 0; i < channels[0].length; i += block) chunks.push(...encoder.push(channels.map(c => c.subarray(i, i + block))));
  return chunks;
}
const join = chunks => Int16Array.from(chunks.flatMap(c => [...c]));
const crossings = samples => samples.reduce((n, v, i) => n + (i && (samples[i - 1] < 0) !== (v < 0) ? 1 : 0), 0);
const rms = samples => Math.sqrt(samples.reduce((sum, v) => sum + v * v, 0) / samples.length);

test('48 kHz stereo tab audio becomes 16 kHz mono 16-bit PCM in exact 100 ms chunks', () => {
  const signal = tone(440, 48000, 1);
  const chunks = feed(new PcmEncoder({ inputRate: 48000, outputRate: 16000, chunkSamples: 1600 }), [signal, signal]);
  assert.equal(chunks.length, 10);
  for (const chunk of chunks) { assert.ok(chunk instanceof Int16Array); assert.equal(chunk.length, 1600); }
  const out = join(chunks);
  assert.ok(Math.abs(crossings(out) - 880) <= 4, `440 Hz preserved (${crossings(out)} crossings)`);
  const peak = Math.max(...out.subarray(400));
  assert.ok(Math.abs(peak - 0.5 * 32767) < 0.03 * 32767, `level preserved (${peak})`);
});

test('anti-alias filter removes content above 8 kHz instead of folding it into the speech band', () => {
  const hiss = tone(12000, 48000, 0.5);
  const out = join(feed(new PcmEncoder({ inputRate: 48000 }), [hiss])).subarray(200);
  assert.ok(rms(out) / (0.5 / Math.SQRT2 * 32768) < 0.1, `12 kHz attenuated (${(rms(out) / (0.5 / Math.SQRT2 * 32768)).toFixed(3)})`);
});

test('44.1 kHz input resamples to 16 kHz with pitch intact, across uneven render blocks', () => {
  const chunks = feed(new PcmEncoder({ inputRate: 44100 }), [tone(1000, 44100, 1)], 127);
  const out = join(chunks);
  assert.equal(out.length, 16000);
  assert.ok(Math.abs(crossings(out) - 2000) <= 6, `1 kHz preserved (${crossings(out)} crossings)`);
});

test('stereo is down-mixed to mono and a single Float32Array is accepted', () => {
  const left = tone(300, 48000, 0.2), right = left.map(v => -v);
  assert.ok(join(feed(new PcmEncoder({ chunkSamples: 320 }), [left, right])).every(v => Math.abs(v) <= 1));
  const mono = new PcmEncoder({ chunkSamples: 320 });
  assert.equal(mono.push(left).length, 10);
  assert.deepEqual(mono.push([]), []);
});

test('PCM16 is little-endian and clipped; base64 matches Node Buffer both ways', () => {
  assert.deepEqual([toInt16(1.5), toInt16(-2), toInt16(0.5), toInt16(NaN)], [32767, -32768, 16384, 0]);
  assert.deepEqual([...pcm16ToBytes(Int16Array.of(0x1234, -2))], [0x34, 0x12, 0xfe, 0xff]);
  for (const length of [0, 1, 2, 3, 4, 5, 31, 3200]) {
    const bytes = Uint8Array.from({ length }, (_, i) => (i * 73 + length) & 255);
    const encoded = bytesToBase64(bytes);
    assert.equal(encoded, Buffer.from(bytes).toString('base64'));
    assert.deepEqual([...base64ToBytes(encoded)], [...bytes]);
  }
  const chunk = Int16Array.from({ length: 1600 }, (_, i) => (i * 41) - 30000);
  const expected = Buffer.alloc(3200);
  chunk.forEach((v, i) => expected.writeInt16LE(v, i * 2));
  assert.equal(encodeAudioChunk(chunk), expected.toString('base64'));
  assert.equal(encodeAudioChunk(chunk).length, 4268); // 100 ms at 16 kHz.
});

test('24 kHz PCM from Gemini decodes to float samples at the advertised rate', () => {
  const values = [-32768, -16384, 0, 16384, 32767];
  const bytes = Buffer.alloc(values.length * 2);
  values.forEach((v, i) => bytes.writeInt16LE(v, i * 2));
  assert.deepEqual([...decodeAudioChunk(bytes.toString('base64'))], values.map(v => Math.fround(v / 32768)));
  assert.deepEqual([...bytesToFloat32(new Uint8Array([0, 0x40]))], [0.5]);
  assert.equal(sampleRateOf('audio/pcm;rate=24000'), 24000);
  assert.equal(sampleRateOf('audio/pcm'), 24000);
  assert.equal(sampleRateOf(undefined, 16000), 16000);
});

test('capture worklet posts transferable 100 ms chunks, keeps time through silence and stops on request', async () => {
  const source = (await readFile(new URL('../audio-worklet.js', import.meta.url), 'utf8')).replace(/^import .*\n/gm, '');
  let Processor, posts = [];
  class AudioWorkletProcessor { constructor() { this.port = { postMessage: (data, transfer) => posts.push({ data, transfer }), onmessage: null }; } }
  vm.runInNewContext(source, { AudioWorkletProcessor, PcmEncoder, sampleRate: 48000, registerProcessor: (name, cls) => { assert.equal(name, 'live-dub-capture'); Processor = cls; } });
  const node = new Processor({ processorOptions: { targetRate: 16000, chunkSamples: 1600 } });
  const signal = tone(440, 48000, 1);
  for (let i = 0; i < signal.length; i += 128) assert.equal(node.process([[signal.subarray(i, i + 128), signal.subarray(i, i + 128)]], [[new Float32Array(128)]]), true);
  assert.equal(posts.length, 10);
  for (const { data, transfer } of posts) { assert.equal(data.length, 1600); assert.equal(transfer.length, 1); assert.equal(transfer[0], data.buffer, 'the chunk buffer itself is transferred'); }
  for (let i = 0; i < 38; i++) assert.equal(node.process(i % 2 ? [[]] : []), true); // Paused tab: no channels.
  assert.equal(posts.length, 11, 'silence keeps 100 ms chunks flowing, so Gemini never times out');
  assert.ok(posts[10].data.slice(800).every(value => Math.abs(value) <= 1));
  node.port.onmessage({ data: 'stop' });
  assert.equal(node.process([[signal.subarray(0, 128)]]), false);
});

function fakeAudio() {
  const context = {
    currentTime: 1, destination: { name: 'speakers' }, sources: [],
    createBuffer: (channels, length, sampleRate) => { const data = new Float32Array(length); return { channels, length, sampleRate, getChannelData: () => data }; },
    createBufferSource() { const node = { connect(to) { node.to = to; }, start(at) { node.at = at; }, stop() { node.stopped = true; }, disconnect() { node.to = null; } }; context.sources.push(node); return node; },
  };
  return context;
}
test('playback queue schedules 24 kHz speech gaplessly into the English gain only', () => {
  const context = fakeAudio(), english = { name: 'English gain' };
  const queue = new PlaybackQueue(context, english);
  assert.equal(queue.play(new Float32Array(0), 24000, 1), null);
  const first = queue.play(new Float32Array(2400).fill(0.25), 24000, 1);
  const second = queue.play(new Float32Array(1200), 24000, 1);
  const other = queue.play(new Float32Array(2400), 24000, 2);
  assert.equal(first, 1.04);
  assert.ok(Math.abs(second - 1.14) < 1e-9 && Math.abs(other - 1.19) < 1e-9, 'back-to-back, no gaps or overlap');
  assert.equal(context.sources[0].buffer.sampleRate, 24000);
  assert.equal(context.sources[0].buffer.getChannelData(0)[0], 0.25);
  assert.ok(context.sources.every(node => node.to === english && node.to !== context.destination));
  queue.clear(1); // An interruption on one session clears only that session's speech.
  assert.deepEqual(context.sources.map(node => Boolean(node.stopped)), [true, true, false]);
  assert.ok(Math.abs(queue.end - 1.29) < 1e-9);
  context.currentTime = 5; // After an underrun, speech restarts promptly instead of in the past.
  assert.equal(queue.play(new Float32Array(240), 24000, 3), 5.04);
  queue.clear();
  assert.equal(queue.sources.size, 0);
});
