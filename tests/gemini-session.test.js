import test from 'node:test';
import assert from 'node:assert/strict';
import { createGeminiSession, parseDuration, parseMessage } from '../gemini-session.js';

// Hard guard: nothing in this file may reach a real network.
globalThis.fetch = () => { throw new Error('Tests must not use the network (and must never fall back to OpenAI).'); };
globalThis.WebSocket = class { constructor() { throw new Error('Tests must not open real sockets.'); } };
const tick = () => new Promise(resolve => setImmediate(resolve));
const chunk = (size = 1600) => new Int16Array(size);
const MINUTE = 60000;

function makeClock() {
  let seq = 0;
  const pending = new Map();
  const clock = {
    time: 0,
    setTimeout(fn, ms = 0) { const id = ++seq; pending.set(id, { at: clock.time + Math.max(0, ms), fn }); return id; },
    clearTimeout(id) { pending.delete(id); },
    get pending() { return pending.size; },
    advance(ms) {
      const target = clock.time + ms;
      for (;;) {
        let due;
        for (const [id, timer] of pending) if (timer.at <= target && (!due || timer.at < due.at)) due = { id, ...timer };
        if (!due) break;
        pending.delete(due.id);
        clock.time = due.at;
        due.fn();
      }
      clock.time = target;
    },
  };
  return clock;
}
function harness({ rotation = {}, worklet = true, auto = false, tokens = [] } = {}) {
  const clock = makeClock();
  const sockets = [];
  let maxOpen = 0;
  class FakeSocket {
    constructor(url) {
      Object.assign(this, { url, readyState: 0, sent: [] });
      sockets.push(this);
      if (auto) queueMicrotask(() => { this.accept(); this.reply({ setupComplete: {} }); });
    }
    send(text) { assert.equal(this.readyState, 1, 'only send on an open socket'); this.sent.push(JSON.parse(text)); }
    close(code, reason) { if (this.readyState === 3) return; this.readyState = 3; this.closed = { code, reason }; this.onclose?.({ code, reason }); }
    accept() { this.readyState = 1; maxOpen = Math.max(maxOpen, sockets.filter(s => s.readyState === 1).length); this.onopen?.(); }
    reply(message, text = false) { const json = JSON.stringify(message); this.onmessage?.({ data: text ? json : new TextEncoder().encode(json).buffer }); }
    drop(code, reason = '') { this.readyState = 3; this.onclose?.({ code, reason }); }
    get audio() { return this.sent.filter(m => m.realtimeInput?.audio); }
  }
  const nodes = [];
  const context = {
    sampleRate: 48000, currentTime: 0, destination: { name: 'speakers' }, sources: [], modules: [],
    audioWorklet: { addModule: async url => { context.modules.push(url); } },
    createGain: () => ({ gain: { value: 1 }, connect(to) { this.to = to; }, disconnect() {} }),
    createBuffer: (channels, length, sampleRate) => { const data = new Float32Array(length); return { length, sampleRate, getChannelData: () => data }; },
    createBufferSource() { const node = { connect(to) { node.to = to; }, start(at) { node.at = at; }, stop() { node.stopped = true; }, disconnect() {} }; context.sources.push(node); return node; },
    createScriptProcessor(size, inputs, outputs) { const node = { size, inputs, outputs, connect(to) { node.to = to; }, disconnect() { node.disconnected = true; } }; nodes.push(node); return node; },
  };
  class WorkletNode {
    constructor(ctx, name, options) {
      Object.assign(this, { ctx, name, options, port: { messages: [], onmessage: null, postMessage(m) { this.messages.push(m); } } });
      nodes.push(this);
    }
    connect(to) { this.to = to; }
    disconnect() { this.disconnected = true; }
  }
  const source = { connected: [], connect(node) { this.connected.push(node); return node; }, disconnect(node) { this.connected = this.connected.filter(n => n !== node); } };
  const english = { name: 'English gain' };
  const requests = [];
  let issued = 1;
  const events = { live: [], info: [], transcript: [], turns: 0, errors: [] };
  const session = createGeminiSession({
    context, source, destination: english,
    token: 'auth_tokens/t1', setup: { model: 'models/gemini-4-live-translate', n: 1 },
    rotation: { enabled: true, intervalMs: 4 * MINUTE, forceMs: 20000, quietMs: 1000, ...rotation },
    requestToken: recap => {
      requests.push(recap);
      const planned = tokens.shift();
      if (planned instanceof Error) return Promise.reject(planned);
      if (planned) return planned;
      issued += 1;
      return Promise.resolve({ ok: true, token: `auth_tokens/t${issued}`, setup: { model: 'models/gemini-4-live-translate', n: issued } });
    },
    WebSocketImpl: FakeSocket, AudioWorkletNodeImpl: worklet ? WorkletNode : undefined,
    clock, now: () => clock.time,
    events: { live: i => events.live.push(i), info: i => events.info.push(i), transcript: x => events.transcript.push(x), turn: () => { events.turns += 1; }, error: m => events.errors.push(m) },
  });
  const live = async () => { await session.start(); sockets[0].accept(); sockets[0].reply({ setupComplete: {} }); };
  // Play `ms` of tab audio in 100 ms chunks; optionally keep the given socket "talking".
  const play = async (ms, { talking } = {}) => {
    for (let elapsed = 0; elapsed < ms; elapsed += 100) {
      clock.advance(100);
      if (talking && talking.readyState === 1) talking.reply({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AAAAAA==' } }] } } });
      session.onChunk(chunk(16));
      if (session.debug.next?.pending) await tick(); // Let an in-flight token request settle.
      if (auto) await Promise.resolve();
    }
  };
  return { session, clock, sockets, context, nodes, source, english, requests, events, live, play, maxOpen: () => maxOpen };
}

test('opens the constrained socket with only the single-use token, sends setup first, then 16 kHz PCM', async () => {
  const h = harness();
  await h.session.start();
  const [socket] = h.sockets;
  assert.equal(socket.url, 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained?access_token=auth_tokens%2Ft1');
  assert.equal(socket.binaryType, 'arraybuffer');
  assert.deepEqual(h.context.modules, ['audio-worklet.js']);
  const [node] = h.nodes;
  assert.equal(node.name, 'live-dub-capture');
  assert.deepEqual(node.options.processorOptions, { targetRate: 16000, chunkSamples: 1600 });
  assert.deepEqual(h.source.connected, [node]); // Raw capture branch: independent of the original-volume gain.
  for (let i = 0; i < 3; i++) node.port.onmessage({ data: chunk() });
  socket.accept();
  assert.deepEqual(socket.sent, [{ setup: { model: 'models/gemini-4-live-translate', n: 1 } }]); // Audio waits for setupComplete.
  socket.reply({ setupComplete: {} });
  assert.equal(h.events.live.length, 1);
  assert.deepEqual(h.events.live[0], { provider: 'gemini', number: 1, rotate: true, minutes: 4 });
  assert.equal(socket.audio.length, 3); // Buffered chunks flushed in order.
  node.port.onmessage({ data: chunk().buffer }); // Raw buffers are accepted too.
  assert.equal(socket.audio.length, 4);
  for (const message of socket.audio) {
    assert.deepEqual(Object.keys(message.realtimeInput), ['audio']); // Current field; deprecated mediaChunks unused.
    assert.equal(message.realtimeInput.audio.mimeType, 'audio/pcm;rate=16000');
    assert.equal(message.realtimeInput.audio.data, 'A'.repeat(4264) + 'AAA=');
  }
  h.session.close();
});

test('plays 24 kHz English through the English gain, streams transcript and honours interruptions', async () => {
  const h = harness();
  await h.live();
  const socket = h.sockets[0];
  socket.reply({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: Buffer.alloc(4800).toString('base64') } }, { inlineData: { mimeType: 'image/png', data: 'AAAA' } }] }, outputTranscription: { text: 'Where are ' } } });
  socket.reply({ serverContent: { outputTranscription: { text: 'you going?' }, turnComplete: true } }, true); // Text frames parse too.
  assert.equal(h.context.sources.length, 1);
  assert.equal(h.context.sources[0].buffer.sampleRate, 24000);
  assert.equal(h.context.sources[0].buffer.length, 2400);
  assert.equal(h.context.sources[0].to, h.english);
  assert.deepEqual(h.events.transcript, ['Where are ', 'you going?']);
  assert.equal(h.events.turns, 1);
  socket.reply({ serverContent: { interrupted: true } });
  assert.equal(h.context.sources[0].stopped, true);
  socket.reply('not json');
  assert.equal(parseMessage('{bad'), null);
  assert.equal(h.events.errors.length, 0);
  h.session.close();
});

test('rotates at the next natural pause after the interval, with a short recap and make-before-break', async () => {
  const h = harness();
  await h.live();
  const [first] = h.sockets;
  first.reply({ serverContent: { outputTranscription: { text: 'First line. Second line. Third line.' } } });
  await h.play(4 * MINUTE - 100);
  assert.equal(h.requests.length, 0);
  await h.play(200);
  assert.deepEqual(h.requests, ['Second line. Third line.']);
  const second = h.sockets[1];
  assert.match(second.url, /access_token=auth_tokens%2Ft2$/);
  second.accept();
  assert.deepEqual(second.sent, [{ setup: { model: 'models/gemini-4-live-translate', n: 2 } }]);
  first.reply({ serverContent: { outputTranscription: { text: ' And' } } }); // Mid-sentence when the next session is ready.
  second.reply({ setupComplete: {} });
  await h.play(5000, { talking: first }); // Keep feeding the current session until a pause.
  assert.equal(second.audio.length, 0);
  const firstCount = first.audio.length;
  await h.play(1100); // The translator goes quiet: hand off.
  assert.ok(second.audio.length > 0);
  assert.ok(first.audio.length <= firstCount + 11);
  assert.deepEqual(first.sent.at(-1), { realtimeInput: { audioStreamEnd: true } });
  assert.deepEqual(h.events.info.at(-1), { provider: 'gemini', number: 2, rotate: true, minutes: 4 });
  assert.equal(first.readyState, 1); // Still draining its last words...
  first.reply({ serverContent: { outputTranscription: { text: ' Bye.' } } });
  await h.play(2600);
  assert.deepEqual(first.closed, { code: 1000, reason: 'rotated' }); // ...then closed.
  assert.equal(h.maxOpen(), 2);
  assert.equal(h.events.errors.length, 0);
  h.session.close();
});

test('hands off within the forced window when dialogue never pauses', async () => {
  const h = harness();
  await h.live();
  await h.play(4 * MINUTE + 100, { talking: h.sockets[0] });
  const second = h.sockets[1];
  second.accept(); second.reply({ setupComplete: {} });
  await h.play(19500, { talking: h.sockets[0] });
  assert.equal(second.audio.length, 0);
  await h.play(600, { talking: h.sockets[0] });
  assert.ok(second.audio.length > 0);
  assert.equal(h.session.debug.number, 2);
  h.session.close();
});

test('a two-hour film stays bounded: short sessions, at most two sockets, nothing ever goes to OpenAI', async () => {
  const h = harness({ auto: true });
  await h.session.start();
  await tick();
  await h.play(120 * MINUTE);
  const { number, legs } = h.session.debug;
  assert.ok(number >= 28 && number <= 31, `${number} sessions`);
  assert.equal(h.requests.length, number - 1);
  assert.ok(h.maxOpen() <= 2, `max open sockets ${h.maxOpen()}`);
  assert.ok(legs.length <= 2);
  const limit = (4 * MINUTE + 20000 + 1000) / 100;
  for (const socket of h.sockets) assert.ok(socket.audio.length <= limit, `session audio bounded (${socket.audio.length} chunks)`);
  assert.equal(h.events.errors.length, 0);
  h.session.close();
});

test('rotation switched off: no timed refresh, but GoAway still hands off seamlessly', async () => {
  const h = harness({ rotation: { enabled: false } });
  await h.live();
  await h.play(10 * MINUTE);
  assert.equal(h.requests.length, 0);
  assert.equal(parseDuration('50s'), 50000);
  assert.equal(parseDuration('1.5s'), 1500);
  assert.equal(parseDuration('soon'), null);
  h.sockets[0].reply({ goAway: { timeLeft: '50s' } });
  await tick(); await tick();
  assert.equal(h.requests.length, 1);
  h.sockets[1].accept(); h.sockets[1].reply({ setupComplete: {} });
  await h.play(200);
  assert.equal(h.session.debug.number, 2);
  assert.ok(h.sockets[1].audio.length > 0);
  assert.deepEqual(h.events.info.at(-1), { provider: 'gemini', number: 2, rotate: false, minutes: 4 });
  h.session.close();
});

test('GoAway with a slow refresh: audio waits in a bounded buffer, then flows to the new session', async () => {
  let release;
  const h = harness({ tokens: [new Promise(resolve => { release = resolve; })] });
  await h.live();
  h.sockets[0].reply({ goAway: { timeLeft: '1s' } });
  await h.play(1000);
  h.sockets[0].drop(1011, 'DEADLINE_EXCEEDED'); // The server ends it on schedule.
  await h.play(8000);
  assert.equal(h.events.errors.length, 0);
  assert.equal(h.session.debug.buffered, 50); // Capped at five seconds.
  release({ ok: true, token: 'auth_tokens/late', setup: { model: 'models/gemini-4-live-translate' } });
  await tick();
  h.sockets[1].accept(); h.sockets[1].reply({ setupComplete: {} });
  assert.equal(h.sockets[1].audio.length, 50);
  assert.equal(h.session.debug.number, 2);
  h.session.close();
});

test('refresh failure keeps the current session, says so, retries later and never falls back to OpenAI', async () => {
  const h = harness({ tokens: [new Error('Enter your Gemini API key first.')] });
  await h.live();
  await h.play(4 * MINUTE + 200);
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.events.info.at(-1), { provider: 'gemini', number: 1, rotate: true, minutes: 4, note: 'refresh failed, keeping this session' });
  const sent = h.sockets[0].audio.length;
  await h.play(14000);
  assert.equal(h.requests.length, 1);
  assert.ok(h.sockets[0].audio.length >= sent + 140); // Translation continues on the current session.
  await h.play(1200);
  assert.equal(h.requests.length, 2);
  h.sockets[1].accept(); h.sockets[1].reply({ setupComplete: {} });
  await h.play(200);
  assert.equal(h.session.debug.number, 2);
  assert.equal(h.events.errors.length, 0);
  h.session.close();
});

test('a next session rejected before setup is a refresh failure, not a session failure', async () => {
  const h = harness();
  await h.live();
  await h.play(4 * MINUTE + 200);
  h.sockets[1].drop(1008, 'API key not valid');
  assert.equal(h.events.errors.length, 0);
  assert.match(h.events.info.at(-1).note, /refresh failed/);
  await h.play(500);
  assert.ok(h.sockets[0].audio.length > 2400);
  h.session.close();
});

test('unplanned loss of the live socket stops with a clear Gemini error and no silent restart', async () => {
  const h = harness();
  await h.live();
  h.sockets[0].drop(1006);
  assert.deepEqual(h.events.errors, ['Gemini connection lost. Check your network and start again.']);
  assert.equal(h.requests.length, 0);
  assert.equal(h.clock.pending, 0);
  h.session.onChunk(chunk());
  assert.equal(h.sockets.length, 1);
});

test('first-session failures map close codes and setup timeouts to actionable errors', async () => {
  for (const [code, reason, pattern] of [[1007, 'Unknown voice', /rejected the session settings \(Unknown voice\)/], [1008, 'Session closed due to client inactivity.', /idle session/], [1011, 'RESOURCE_EXHAUSTED', /quota/]]) {
    const h = harness();
    await h.session.start();
    h.sockets[0].accept();
    h.sockets[0].drop(code, reason);
    assert.match(h.events.errors[0], pattern);
    assert.equal(h.events.live.length, 0);
  }
  const h = harness();
  await h.session.start();
  h.clock.advance(15000);
  assert.deepEqual(h.events.errors, ['Gemini Live did not finish connecting. Check your network and start again.']);
  assert.deepEqual(h.sockets[0].closed, { code: 1000, reason: 'ended' });
});

test('close releases sockets, timers, capture and playback; late token replies are ignored', async () => {
  let release;
  const h = harness({ tokens: [new Promise(resolve => { release = resolve; })] });
  await h.live();
  h.sockets[0].reply({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AAAAAA==' } }] } } });
  h.session.rotate(); // Refresh now
  await tick();
  assert.equal(h.requests.length, 1);
  h.session.close();
  assert.deepEqual(h.sockets[0].closed, { code: 1000, reason: 'stopped' });
  assert.equal(h.clock.pending, 0);
  const [node] = h.nodes;
  assert.deepEqual(node.port.messages, ['stop']);
  assert.equal(node.port.onmessage, null);
  assert.equal(node.disconnected, true);
  assert.deepEqual(h.source.connected, []);
  assert.equal(h.context.sources[0].stopped, true);
  release({ ok: true, token: 'auth_tokens/late', setup: {} });
  await tick();
  assert.equal(h.sockets.length, 1);
  h.session.onChunk(chunk());
  assert.equal(h.events.errors.length, 0);
});

test('Refresh now hands off at the next pause, long before the interval', async () => {
  const h = harness();
  await h.live();
  await h.play(30000);
  h.session.rotate();
  await tick(); await tick();
  assert.equal(h.requests.length, 1);
  h.sockets[1].accept(); h.sockets[1].reply({ setupComplete: {} });
  await h.play(200);
  assert.equal(h.session.debug.number, 2);
  h.session.close();
});

test('ScriptProcessor fallback encodes capture when AudioWorklet is unavailable', async () => {
  const h = harness({ worklet: false });
  await h.live();
  const [node] = h.nodes;
  assert.deepEqual([node.size, node.inputs, node.outputs], [4096, 2, 1]);
  assert.deepEqual(h.source.connected, [node]);
  const frame = new Float32Array(4800);
  for (let i = 0; i < 2; i++) node.onaudioprocess({ inputBuffer: { numberOfChannels: 2, getChannelData: () => frame } });
  assert.equal(h.sockets[0].audio.length, 2); // 9,600 samples at 48 kHz -> two 100 ms chunks at 16 kHz.
  h.session.close();
  assert.equal(node.onaudioprocess, null);
});

test('handoff buffers replacement output while the retiring socket drains so dialogue stays in order', async () => {
  const h = harness({ auto: true });
  await h.session.start();
  await tick();
  h.clock.advance(1000);
  h.session.rotate();
  await tick();
  // New socket replies before retiring socket finishes its previous line.
  h.sockets[1].reply({ serverContent: { outputTranscription: { text: '1' } } });
  h.sockets[0].reply({ serverContent: { outputTranscription: { text: '0' }, turnComplete: true } });
  assert.deepEqual(h.events.transcript, ['0', '1']);
  h.session.close();
});

test('rotate waits until a retiring socket finishes draining so at most two sockets are ever open', async () => {
  const h = harness({ auto: true });
  await h.session.start();
  await tick();
  h.clock.advance(1000);
  h.session.rotate();
  await tick();
  // Calling rotate again while sockets[0] is still draining must not open a third socket.
  h.session.rotate();
  await tick();
  assert.equal(h.maxOpen(), 2);
  assert.equal(h.sockets.length, 2);
  // Once the retiring socket finishes draining, the queued refresh proceeds cleanly.
  h.sockets[0].reply({ serverContent: { turnComplete: true } });
  await tick();
  assert.equal(h.maxOpen(), 2);
  assert.equal(h.sockets.length, 3);
  h.session.close();
});
