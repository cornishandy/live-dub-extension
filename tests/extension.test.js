import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import * as config from '../config.js';
import { createGeminiSession } from '../gemini-session.js';
const { settings, sessionRequest, apiError, languages } = config;
const tick = () => new Promise(resolve => setImmediate(resolve));
async function worker(fetchImpl = async () => ({ ok: true, json: async () => ({ value: 'ephemeral-test-token' }) })) {
  let listener, documentOpen = false;
  const memory = {}, local = {}, messages = [], captures = [];
  const area = data => ({ get: async keys => Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map(k => [k, data[k]])), set: async values => Object.assign(data, values), remove: async k => { delete data[k]; } });
  const chrome = {
    runtime: { id: 'test', getURL: path => 'chrome-extension://test/' + path, getContexts: async () => documentOpen ? [{}] : [], onMessage: { addListener: fn => { listener = fn; } }, sendMessage: async m => { messages.push(m); return { ok: true }; } },
    storage: { session: area(memory), local: area(local) },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    offscreen: { createDocument: async () => { documentOpen = true; }, closeDocument: async () => { documentOpen = false; } },
    tabs: { get: async id => ({ id, url: 'https://www.youtube.com/watch?v=test', title: 'Test video' }), onRemoved: { addListener: () => {} }, onUpdated: { addListener: () => {} } },
    tabCapture: { getMediaStreamId: async options => { captures.push(options); return 'stream-test'; } },
  };
  vm.runInNewContext((await readFile(new URL('../background.js', import.meta.url), 'utf8')).replace(/^import .*\n/gm, ''), { ...config, chrome, fetch: fetchImpl, AbortController, setTimeout, clearTimeout });
  const deliver = (m, sender) => new Promise(resolve => listener({ target: 'worker', ...m }, sender, resolve));
  return { memory, local, messages, captures, chrome, open: () => documentOpen, send: m => deliver(m, { id: 'test' }), fromAudio: m => deliver(m, { id: 'test', url: 'chrome-extension://test/offscreen.html' }) };
}
test('volume bounds and supported modes/voices', () => {
  assert.deepEqual(settings({ original: -50, translated: 200, mode: 'bad', voice: 'bad' }), { original: 0, translated: 100, mode: 'continuous', voice: 'marin', sourceLanguage: 'ko', provider: 'openai', geminiVoice: 'Kore', rotate: true });
  assert.equal(settings({ original: 'not a number' }).original, 20);
  assert.equal(sessionRequest(settings()).session.audio.output.language, 'en');
  const voice = sessionRequest(settings({ mode: 'voice', voice: 'cedar' }));
  assert.equal(voice.session.audio.output.voice, 'cedar');
  assert.equal(voice.session.audio.input.turn_detection.interrupt_response, false);
});
test('no key prevents network and capture', async () => {
  const w = await worker(() => { throw new Error('Unexpected network request'); });
  assert.match((await w.send({ type: 'start', tabId: 1 })).error, /API key/);
  assert.equal(w.captures.length, 0);
});
test('successful start passes only short-lived token to audio, stop releases capture', async () => {
  const w = await worker();
  await w.send({ type: 'key', key: 'private-test-key' });
  assert.equal((await w.send({ type: 'start', tabId: 1 })).ok, true);
  assert.equal(w.open(), true);
  assert.equal(w.messages[0].secret, 'ephemeral-test-token');
  assert.equal(JSON.stringify(w.messages).includes('private-test-key'), false);
  await w.send({ type: 'stop' });
  assert.equal(w.open(), false);
  assert.equal(w.memory.state.phase, 'idle');
});
test('handoff refreshes only volumes after token and stream waits', async () => {
  for (const stage of ['token', 'stream']) {
    let release, requested;
    const gate = new Promise(resolve => { release = resolve; });
    const w = await worker(async (url, init) => {
      requested = { url, session: JSON.parse(init.body).session };
      if (stage === 'token') await gate;
      return { ok: true, json: async () => ({ value: 'synthetic-token' }) };
    });
    if (stage === 'stream') w.chrome.tabCapture.getMediaStreamId = async () => { await gate; return 'test-stream'; };
    await w.send({ type: 'key', key: 'synthetic' });
    const snapshot = settings({ mode: 'voice', sourceLanguage: 'ja', voice: 'ash' });
    await w.send({ type: 'settings', settings: snapshot });
    const pending = w.send({ type: 'start', tabId: 1 });
    await tick();
    assert.equal(w.memory.state.phase, 'connecting');
    await w.send({ type: 'settings', settings: settings({ original: 0, translated: 0 }) });
    release();
    await pending;
    const start = w.messages.find(m => m.type === 'start');
    assert.deepEqual({ ...start.options }, { ...snapshot, original: 0, translated: 0 });
    assert.equal(start.path, sessionRequest(snapshot).path);
    assert.deepEqual(requested.session, sessionRequest(snapshot).session);
    assert.equal(requested.url, `https://api.openai.com/v1${start.path}/client_secrets`);
    await w.send({ type: 'stop' });
  }
});
test('API key persists in local storage and Forget key removes it', async () => {
  const w = await worker();
  await w.send({ type: 'key', key: '  saved-test-key  ' });
  assert.equal(w.local.openaiApiKey, 'saved-test-key');
  assert.equal(w.memory.apiKey, undefined);
  assert.equal((await w.send({ type: 'state' })).hasKey, true);
  await w.send({ type: 'key', key: '' });
  assert.equal(w.local.openaiApiKey, undefined);
  assert.equal((await w.send({ type: 'state' })).hasKey, false);
});
test('401 never captures audio and shows actionable failure', async () => {
  const w = await worker(async () => ({ ok: false, status: 401 }));
  await w.send({ type: 'key', key: 'invalid' });
  await w.send({ type: 'start', tabId: 1 });
  assert.equal(w.captures.length, 0);
  assert.equal(w.memory.state.phase, 'error');
  assert.match(w.memory.state.message, /key rejected/);
});
test('stop during authentication cannot later restart capture', async () => {
  let finish;
  const w = await worker(() => new Promise(resolve => { finish = resolve; }));
  await w.send({ type: 'key', key: 'test' });
  const pending = w.send({ type: 'start', tabId: 1 });
  await tick();
  await w.send({ type: 'stop' });
  finish({ ok: true, json: async () => ({ value: 'late-token' }) });
  await pending;
  assert.equal(w.captures.length, 0);
  assert.equal(w.memory.state.phase, 'idle');
});
test('rapid double start creates only one connection', async () => {
  const w = await worker();
  await w.send({ type: 'key', key: 'test' });
  const results = await Promise.all([w.send({ type: 'start', tabId: 1 }), w.send({ type: 'start', tabId: 1 })]);
  assert.equal(results.filter(r => r.error).length, 1);
  assert.equal(w.captures.length, 1);
  await w.send({ type: 'stop' });
});
test('capture failure closes offscreen and restores idle audio lifecycle', async () => {
  const w = await worker();
  w.chrome.tabCapture.getMediaStreamId = async () => { throw new Error('Capture denied'); };
  await w.send({ type: 'key', key: 'test' });
  await w.send({ type: 'start', tabId: 1 });
  assert.equal(w.open(), false);
  assert.match(w.memory.state.message, /Capture denied/);
});
for (const pendingCapture of [false, true]) test(`offscreen mixer preserves latest volumes with pending capture=${pendingCapture} and closes on failure`, async () => {
  let listener, pc, stopped = false, closed = false, gainValue;
  const notices = [];
  let releaseCapture;
  const captureGate = new Promise(resolve => { releaseCapture = resolve; });
  const track = { stop: () => { stopped = true; }, addEventListener: () => {} };
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] };
  const output = { play: async () => {}, pause: () => {} };
  class AudioContext {
    currentTime = 0;
    destination = {};
    createGain() { return { gain: { setTargetAtTime: v => { gainValue = v; } }, connect: () => {} }; }
    createMediaStreamSource(s) { assert.equal(s, stream); return { connect: gain => gain }; }
    async resume() {}
    async close() { closed = true; }
  }
  class RTCPeerConnection {
    constructor() { pc = this; }
    addTrack(t) { assert.equal(t, track); }
    createDataChannel() { this.events = {}; return this.events; }
    async createOffer() { return { sdp: 'offer' }; }
    async setLocalDescription() {}
    async setRemoteDescription() { this.connectionState = 'connected'; this.onconnectionstatechange(); }
    close() {}
  }
  const chrome = { runtime: { id: 'test', onMessage: { addListener: fn => { listener = fn; } }, sendMessage: async m => notices.push(m) } };
  vm.runInNewContext((await readFile(new URL('../offscreen.js', import.meta.url), 'utf8')).replace(/^import .*\n/gm, ''), {
    chrome, apiError, languages, createGeminiSession, document: { querySelector: () => output }, navigator: { mediaDevices: { getUserMedia: async constraints => { assert.equal(constraints.audio.mandatory.chromeMediaSource, 'tab'); if (pendingCapture) await captureGate; return stream; } } },
    AudioContext, RTCPeerConnection, AbortController, setTimeout, clearTimeout,
    fetch: async () => ({ ok: true, text: async () => 'answer' }),
  });
  listener({ target: 'audio', type: 'start', path: '/realtime/translations', streamId: 'test', secret: 'ephemeral', options: settings(), tabId: 1 }, { id: 'test' }, () => {});
  if (pendingCapture) {
    listener({ target: 'audio', type: 'mix', options: settings({ original: 0, translated: 0, mode: 'voice', sourceLanguage: 'ja', voice: 'ash' }) }, { id: 'test' }, () => {});
    assert.equal(output.volume, 0);
    releaseCapture();
  }
  await tick();
  assert.equal(notices.at(-1).state.phase, 'live');
  assert.equal(gainValue, pendingCapture ? 0 : 0.2);
  assert.equal(output.volume, pendingCapture ? 0 : 1);
  assert.deepEqual({ ...notices.at(-1).state.options }, settings(pendingCapture ? { original: 0, translated: 0 } : {}));
  listener({ target: 'audio', type: 'mix', options: settings({ original: 0, translated: 45 }) }, { id: 'test' }, () => {});
  assert.equal(gainValue, 0);
  assert.equal(output.volume, 0.45);
  assert.equal(track.enabled, undefined);
  pc.connectionState = 'failed'; pc.onconnectionstatechange();
  await tick();
  assert.equal(stopped, true); assert.equal(closed, true);
  assert.equal(notices.at(-1).state.phase, 'error');
});

test('Japanese selection survives normalization and sets the interpreter language', () => {
  const options = settings({ sourceLanguage: 'ja', mode: 'voice', voice: 'ash' });
  assert.equal(options.sourceLanguage, 'ja');
  const spec = sessionRequest(options);
  assert.match(spec.session.instructions, /Japanese-to-English/);
  assert.match(spec.session.instructions, /incoming Japanese speech/);
  assert.doesNotMatch(spec.session.instructions, /Korean/);
  assert.equal(spec.session.audio.output.voice, 'ash');
  assert.equal(settings({ sourceLanguage: 'unknown' }).sourceLanguage, 'ko');
  assert.equal(settings({ sourceLanguage: 'toString' }).sourceLanguage, 'ko');
});
test('Auto-detect is selectable but Korean stays the default', () => {
  assert.equal(settings().sourceLanguage, 'ko');
  const options = settings({ sourceLanguage: 'auto', mode: 'voice' });
  assert.equal(options.sourceLanguage, 'auto');
  const { instructions } = sessionRequest(options).session;
  assert.match(instructions, /Identify the language of the incoming speech/);
  assert.doesNotMatch(instructions, /Korean|Japanese|Any language/);
});
test('continuous translation auto-detects source and always requests English output', () => {
  for (const sourceLanguage of ['ko', 'ja', 'auto']) {
    const spec = sessionRequest(settings({ sourceLanguage }));
    assert.equal(spec.path, '/realtime/translations');
    assert.deepEqual(spec.session.audio, { output: { language: 'en' } });
  }
});
test('Japanese preference reaches both API configuration and capture document', async () => {
  let requested;
  const w = await worker(async (url, init) => {
    requested = JSON.parse(init.body);
    return { ok: true, json: async () => ({ value: 'test-token' }) };
  });
  await w.send({ type: 'settings', settings: { sourceLanguage: 'ja', mode: 'voice' } });
  await w.send({ type: 'key', key: 'test' });
  await w.send({ type: 'start', tabId: 1 });
  assert.match(requested.session.instructions, /Japanese-to-English/);
  assert.equal(w.messages.at(-1).options.sourceLanguage, 'ja');
  await w.send({ type: 'stop' });
});

// ---- Gemini Live provider: worker ----
const plain = value => JSON.parse(JSON.stringify(value));
const geminiOk = (name = 'auth_tokens/single-use-test') => async () => ({ ok: true, json: async () => ({ name }) });
async function geminiWorker(fetchImpl = geminiOk(), options = {}) {
  const w = await worker(fetchImpl);
  await w.send({ type: 'settings', settings: { provider: 'gemini', ...options } });
  await w.send({ type: 'key', provider: 'gemini', key: ' gemini-private-key ' });
  return w;
}
test('Gemini start mints a single-use token locked to the exact setup; the audio document never sees the key', async () => {
  const calls = [];
  const w = await geminiWorker(async (url, init) => { calls.push({ url, init }); return { ok: true, json: async () => ({ name: 'auth_tokens/single-use-test' }) }; }, { mode: 'voice', geminiVoice: 'Puck', sourceLanguage: 'ja', rotate: false });
  assert.equal((await w.send({ type: 'start', tabId: 1 })).ok, true);
  assert.equal(calls.length, 1, 'one token request, nothing sent to OpenAI');
  const [{ url, init }] = calls;
  assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/auth_tokens');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers['x-goog-api-key'], 'gemini-private-key', 'key travels only in the request header');
  assert.equal(url.includes('gemini-private-key') || init.body.includes('gemini-private-key'), false);
  const body = JSON.parse(init.body);
  assert.equal(body.uses, 1);
  const start = w.messages.find(m => m.type === 'start');
  const options = settings({ provider: 'gemini', mode: 'voice', geminiVoice: 'Puck', sourceLanguage: 'ja', rotate: false });
  assert.equal(start.provider, 'gemini');
  assert.equal(start.token, 'auth_tokens/single-use-test');
  assert.equal(start.secret, undefined);
  assert.deepEqual(plain(start.setup), plain(config.geminiSetup(options)));
  assert.deepEqual(body.bidiGenerateContentSetup, plain(start.setup), 'the token is locked to what the socket will send');
  assert.equal(start.setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Puck');
  assert.deepEqual(plain(start.rotation), plain(config.geminiRotation(options)));
  assert.equal(start.rotation.enabled, false);
  assert.equal(JSON.stringify(w.messages).includes('gemini-private-key'), false);
  assert.equal(w.memory.state.phase, 'connecting');
  assert.match(w.memory.state.message, /Gemini Live/);
  assert.equal(w.captures.length, 1);
  await w.send({ type: 'stop' });
  assert.equal(w.open(), false);
});
test('each provider keeps its own key: Forget removes only that one, and a pre-0.3 key migrates', async () => {
  const w = await worker(() => { throw new Error('Unexpected network request'); });
  w.local.apiKey = 'legacy-openai-key';
  let state = await w.send({ type: 'state' });
  assert.equal(w.local.openaiApiKey, 'legacy-openai-key');
  assert.equal(w.local.apiKey, undefined);
  assert.deepEqual(plain(state.keys), { openai: true, gemini: false });
  await w.send({ type: 'settings', settings: { provider: 'gemini' } });
  state = await w.send({ type: 'state' });
  assert.equal(state.hasKey, false, 'the OpenAI key never stands in for Gemini');
  assert.match((await w.send({ type: 'start', tabId: 1 })).error, /Gemini API key/);
  assert.equal(w.captures.length, 0);
  await w.send({ type: 'key', provider: 'gemini', key: '  gemini-key  ' });
  assert.equal(w.local.geminiApiKey, 'gemini-key');
  assert.equal(w.local.openaiApiKey, 'legacy-openai-key');
  assert.equal((await w.send({ type: 'state' })).hasKey, true);
  await w.send({ type: 'key', provider: 'gemini', key: '' }); // Forget the Gemini key.
  assert.equal(w.local.geminiApiKey, undefined);
  assert.equal(w.local.openaiApiKey, 'legacy-openai-key');
  state = await w.send({ type: 'state' });
  assert.equal(state.hasKey, false);
  assert.deepEqual(plain(state.keys), { openai: true, gemini: false });
  await w.send({ type: 'key', provider: 'gemini', key: 'gemini-key-2' });
  await w.send({ type: 'key', provider: 'openai', key: '' }); // Forget the OpenAI key.
  assert.equal(w.local.openaiApiKey, undefined);
  assert.equal(w.local.apiKey, undefined);
  assert.equal(w.local.geminiApiKey, 'gemini-key-2');
  assert.deepEqual(plain((await w.send({ type: 'state' })).keys), { openai: false, gemini: true });
  assert.equal(JSON.stringify(w.memory).includes('gemini-key'), false, 'keys never reach session storage');
});
test('Gemini key, quota and model failures never capture audio and never fall back to OpenAI', async () => {
  for (const [status, detail, expected] of [
    [400, 'API key not valid. Please pass a valid API key.', /Gemini API key rejected/],
    [403, 'Permission denied.', /Gemini API key rejected/],
    [429, 'Resource has been exhausted (e.g. check quota).', /Gemini quota or rate limit/],
    [404, 'models/x is not found.', /access to this model/],
  ]) {
    const urls = [];
    const w = await worker(async url => { urls.push(url); return { ok: false, status, json: async () => ({ error: { message: detail } }) }; });
    await w.send({ type: 'key', provider: 'openai', key: 'openai-key' }); // An OpenAI key is saved too...
    await w.send({ type: 'key', provider: 'gemini', key: 'gemini-key' });
    await w.send({ type: 'settings', settings: { provider: 'gemini' } });
    await w.send({ type: 'start', tabId: 1 });
    assert.deepEqual(urls, [config.geminiTokenURL()], '...but it is never used');
    assert.equal(w.captures.length, 0);
    assert.equal(w.open(), false);
    assert.equal(w.memory.state.phase, 'error');
    assert.match(w.memory.state.message, expected);
    assert.equal(w.memory.state.message.includes('gemini-key'), false);
  }
});
test('stop during the Gemini token request cannot later start capture', async () => {
  let finish;
  const w = await geminiWorker(() => new Promise(resolve => { finish = resolve; }));
  const pending = w.send({ type: 'start', tabId: 1 });
  await tick();
  assert.equal(w.memory.state.phase, 'connecting');
  await w.send({ type: 'stop' });
  finish({ ok: true, json: async () => ({ name: 'auth_tokens/late' }) });
  await pending;
  assert.equal(w.captures.length, 0);
  assert.equal(w.open(), false);
  assert.equal(w.messages.some(m => m.type === 'start'), false);
  assert.equal(w.memory.state.phase, 'idle');
});
test('only the audio document gets refresh tokens, only for a running Gemini session, with the recap locked in', async () => {
  const bodies = [];
  const w = await geminiWorker(async (url, init) => { bodies.push(JSON.parse(init.body)); return { ok: true, json: async () => ({ name: `auth_tokens/t${bodies.length}` }) }; });
  assert.match((await w.fromAudio({ type: 'gemini-token', context: 'Hi.' })).error, /No Gemini session/);
  await w.send({ type: 'start', tabId: 1 });
  assert.equal(bodies.length, 1);
  const fromPopup = await w.send({ type: 'gemini-token', context: 'Hi.' });
  assert.equal(fromPopup.token, undefined, 'popup or other senders cannot mint tokens');
  assert.equal(bodies.length, 1);
  const reply = await w.fromAudio({ type: 'gemini-token', context: 'He said hello. "Run!" She left.' });
  assert.equal(reply.ok, true);
  assert.equal(reply.token, 'auth_tokens/t2');
  assert.equal(bodies[1].uses, 1);
  assert.deepEqual(bodies[1].bidiGenerateContentSetup, plain(reply.setup));
  assert.match(reply.setup.systemInstruction.parts[0].text, /for context only \(do not translate or repeat it\): "Run! She left\."$/);
  assert.equal(reply.setup.model, bodies[0].bidiGenerateContentSetup.model, 'same model and settings as the running session');
  w.memory.state = { ...w.memory.state, phase: 'live', options: settings({ provider: 'openai' }) };
  assert.match((await w.fromAudio({ type: 'gemini-token' })).error, /No Gemini session/, 'an OpenAI session never mints Gemini tokens');
  await w.send({ type: 'stop' });
  assert.match((await w.fromAudio({ type: 'gemini-token' })).error, /No Gemini session/);
  assert.equal(bodies.length, 2);
});
test('Refresh now is relayed to the audio document only while it is open', async () => {
  const w = await geminiWorker();
  await w.send({ type: 'refresh' });
  assert.equal(w.messages.some(m => m.type === 'rotate'), false);
  await w.send({ type: 'start', tabId: 1 });
  await w.send({ type: 'refresh' });
  assert.deepEqual(plain(w.messages.at(-1)), { target: 'audio', type: 'rotate' });
  await w.send({ type: 'stop' });
});

// ---- Gemini Live provider: offscreen audio document with the real session ----
test('offscreen Gemini: raw capture branch, independent English gain, live on setup, clean failure teardown', async () => {
  let listener, worklet, closedContext = false, stopped = false;
  const notices = [], graph = [], sockets = [], modules = [], gains = [], deferred = [], tokenRequests = [];
  const track = { stop: () => { stopped = true; }, addEventListener: () => {} };
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] };
  const output = { play: async () => {}, pause: () => {} };
  const node = (name, extra = {}) => ({ name, connect(to) { graph.push([name, to.name]); return to; }, disconnect() {}, ...extra });
  class AudioContext {
    currentTime = 1; sampleRate = 48000; destination = { name: 'speakers' };
    audioWorklet = { addModule: async url => { modules.push(url); } };
    createGain() { const gain = node(`gain${gains.length + 1}`, { gain: { value: 1, setTargetAtTime(value) { this.value = value; } } }); gains.push(gain); return gain; }
    createMediaStreamSource(s) { assert.equal(s, stream); return node('tab'); }
    createBuffer(channels, length, sampleRate) { const data = new Float32Array(length); return { sampleRate, length, getChannelData: () => data }; }
    createBufferSource() { return node('english', { start() {}, stop() {} }); }
    async resume() {}
    async close() { closedContext = true; }
  }
  class AudioWorkletNode {
    constructor(context, name, options) { worklet = this; this.name = name; this.options = options; this.port = { messages: [], postMessage: m => this.port.messages.push(m), onmessage: null }; }
    connect(to) { graph.push([this.name, to.name]); return to; }
    disconnect() {}
  }
  class WebSocket {
    constructor(url) { this.url = url; this.sent = []; this.readyState = 0; sockets.push(this); }
    send(data) { this.sent.push(JSON.parse(data)); }
    close(code) { this.readyState = 3; this.closedWith = code; }
  }
  const chrome = { runtime: { id: 'test', onMessage: { addListener: fn => { listener = fn; } }, sendMessage: async m => {
    if (m.type === 'gemini-token') { tokenRequests.push(m); return { ok: true, token: 'auth_tokens/two', setup: { model: 'models/gemini-4-live-translate', n: 2 } }; }
    notices.push(plain(m));
  } } };
  vm.runInNewContext((await readFile(new URL('../offscreen.js', import.meta.url), 'utf8')).replace(/^import .*\n/gm, ''), {
    chrome, apiError, languages, createGeminiSession, WebSocket, AudioWorkletNode, AudioContext, AbortController, clearTimeout,
    setTimeout: (fn, ms) => ms === 150 ? (deferred.push(fn), deferred.length) : setTimeout(fn, ms),
    document: { querySelector: () => output },
    navigator: { mediaDevices: { getUserMedia: async constraints => { assert.equal(constraints.audio.mandatory.chromeMediaSourceId, 'stream-test'); return stream; } } },
    RTCPeerConnection: class { constructor() { throw new Error('WebRTC must not start for Gemini'); } },
    fetch: async () => { throw new Error('No HTTP from the audio document for Gemini'); },
  });
  const setup = { model: 'models/gemini-4-live-translate', n: 1 };
  const options = settings({ provider: 'gemini', original: 20, translated: 100 });
  listener({ target: 'audio', type: 'start', provider: 'gemini', streamId: 'stream-test', token: 'auth_tokens/one', setup, rotation: { enabled: true, intervalMs: 240000, forceMs: 20000, quietMs: 1000 }, options, tabId: 1, title: 'Film' }, { id: 'test' }, () => {});
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].url, config.geminiSocketURL('auth_tokens/one'));
  assert.deepEqual(modules, ['audio-worklet.js']);
  assert.equal(worklet.name, 'live-dub-capture');
  const [original, english, mute] = gains;
  assert.ok(graph.some(([from, to]) => from === 'tab' && to === original.name), 'original audio goes through its own gain');
  assert.ok(graph.some(([from, to]) => from === 'tab' && to === 'live-dub-capture'), 'the translator hears the raw capture, before the original-volume gain');
  assert.ok(graph.some(([from, to]) => from === 'live-dub-capture' && to === mute.name) && mute.gain.value === 0, 'capture branch is silent');
  assert.equal(original.gain.value, 0.2);
  assert.equal(english.gain.value, 1);
  sockets[0].readyState = 1; sockets[0].onopen();
  assert.deepEqual(sockets[0].sent, [{ setup }]);
  sockets[0].onmessage({ data: new TextEncoder().encode(JSON.stringify({ setupComplete: {} })).buffer }); // Binary frame.
  assert.equal(notices.at(-1).state.phase, 'live');
  assert.deepEqual(notices.at(-1).state.session, { provider: 'gemini', number: 1, rotate: true, minutes: 4 });
  worklet.port.onmessage({ data: new Int16Array(1600) });
  assert.equal(sockets[0].sent.at(-1).realtimeInput.audio.mimeType, 'audio/pcm;rate=16000');
  listener({ target: 'audio', type: 'mix', options: settings({ provider: 'gemini', original: 0, translated: 45 }) }, { id: 'test' }, () => {});
  assert.equal(original.gain.value, 0);
  assert.equal(english.gain.value, 0.45, 'English volume is independent of the original slider');
  const speech = Buffer.from(new Int16Array(480).fill(8192).buffer).toString('base64');
  sockets[0].onmessage({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: speech } }] }, outputTranscription: { text: 'Where are you going?' } } }) });
  assert.ok(graph.some(([from, to]) => from === 'english' && to === english.name));
  assert.equal(graph.some(([from, to]) => from === 'english' && to !== english.name), false, 'English never bypasses its gain');
  sockets[0].onmessage({ data: JSON.stringify({ serverContent: { turnComplete: true } }) });
  deferred.splice(0).forEach(fn => fn());
  assert.equal(notices.at(-1).state.transcript, 'Where are you going?\n');
  listener({ target: 'audio', type: 'rotate' }, { id: 'test' }, () => {}); // Refresh now.
  for (let i = 0; i < 3; i++) await tick();
  assert.deepEqual(tokenRequests.map(m => [m.target, m.context]), [['worker', 'Where are you going?']]);
  assert.equal(sockets.length, 2);
  assert.equal(sockets[1].url, config.geminiSocketURL('auth_tokens/two'));
  sockets[0].readyState = 3; sockets[0].onclose({ code: 1011, reason: 'Internal error' }); // Unplanned loss mid-handoff, before the next session is ready...
  sockets[1].readyState = 3; sockets[1].onclose({ code: 1006, reason: '' }); // ...and the next one fails too.
  for (let i = 0; i < 3; i++) await tick();
  assert.equal(notices.at(-1).state.phase, 'error');
  assert.match(notices.at(-1).state.message, /Gemini/);
  assert.equal(stopped, true);
  assert.equal(closedContext, true);
  assert.deepEqual(worklet.port.messages, ['stop']);
  assert.equal(worklet.port.onmessage, null);
});
