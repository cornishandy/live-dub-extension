// Gemini Live transport for the offscreen audio document.
// Tab audio -> 16 kHz mono PCM -> WebSocket (BidiGenerateContentConstrained, single-use token).
// English 24 kHz PCM -> gapless playback through the English volume gain only.
// Rolling handoff: when a session has run its interval (or Gemini sends GoAway), the next session
// connects in the background and takes over at a natural pause, so no session's history grows
// unbounded during a two-hour film. The old socket flushes its last words, then closes.
import { PcmEncoder, PlaybackQueue, encodeAudioChunk, decodeAudioChunk, sampleRateOf } from './pcm.js';
import { gemini as config, geminiSocketURL, geminiCloseError, recapText } from './config.js';

const OPEN = 1;
export const timing = { setupMs: 15000, drainIdleMs: 2500, drainMaxMs: 8000, retryMs: 15000, goAwayRetryMs: 2000, goAwayMarginMs: 2000, goAwayFallbackMs: 10000, bufferChunks: 50 };
export function parseDuration(value) {
  const match = /^(\d+(?:\.\d+)?)s$/.exec(String(value ?? '').trim());
  return match ? Math.round(Number(match[1]) * 1000) : null;
}
const decoder = new TextDecoder();
export function parseMessage(data) {
  try { return JSON.parse(typeof data === 'string' ? data : decoder.decode(data)); } catch { return null; }
}

export function createGeminiSession({
  context, source, destination, token, setup, rotation = {}, requestToken, events = {},
  WebSocketImpl = globalThis.WebSocket, AudioWorkletNodeImpl = globalThis.AudioWorkletNode,
  clock = globalThis, now = () => Date.now(), workletURL = 'audio-worklet.js', limits = {},
}) {
  const t = { ...timing, ...limits };
  const plan = {
    enabled: rotation.enabled !== false,
    intervalMs: rotation.intervalMs ?? config.rotationMinutes * 60000,
    forceMs: rotation.forceMs ?? config.forceRotationSeconds * 1000,
    quietMs: rotation.quietMs ?? config.pauseMs,
  };
  const playback = new PlaybackQueue(context, destination);
  const legs = new Set();
  const timers = new Set();
  let active = null, next = null, retiring = null, closed = false, opened = 0, number = 0, buffered = [], tail = '', manual = false, blockedUntil = 0, nodes = [];

  const later = (fn, ms) => {
    const id = clock.setTimeout(() => { timers.delete(id); fn(); }, ms);
    timers.add(id);
    return id;
  };
  const cancel = id => { if (id !== undefined && id !== null) { clock.clearTimeout(id); timers.delete(id); } };
  const info = note => ({ provider: 'gemini', number, rotate: plan.enabled, minutes: Math.round(plan.intervalMs / 60000), ...(note ? { note } : {}) });
  const send = (leg, message) => {
    if (leg?.ws.readyState === OPEN) leg.ws.send(typeof message === 'string' ? message : JSON.stringify(message));
  };
  function fail(message) {
    if (closed) return;
    close();
    events.error?.(message);
  }

  function open(tokenValue, setupValue) {
    const leg = { id: ++opened, ws: new WebSocketImpl(geminiSocketURL(tokenValue)), ready: false, lastOutputAt: now(), outbox: [] };
    legs.add(leg);
    leg.ws.binaryType = 'arraybuffer';
    leg.ws.onopen = () => send(leg, { setup: setupValue });
    leg.ws.onmessage = ({ data }) => receive(leg, data);
    leg.ws.onerror = () => {}; // A close event always follows and carries the code.
    leg.ws.onclose = event => ended(leg, event);
    leg.setupTimer = later(() => ended(leg, {}, 'Gemini Live did not finish connecting. Check your network and start again.'), t.setupMs);
    return leg;
  }
  function emitContent(leg, content) {
    for (const part of content.modelTurn?.parts || []) {
      const audio = part.inlineData;
      if (!audio?.data || !/^audio\/pcm/i.test(audio.mimeType || 'audio/pcm')) continue;
      playback.play(decodeAudioChunk(audio.data), sampleRateOf(audio.mimeType, config.outputRate), leg.id);
      leg.lastOutputAt = now();
    }
    const text = content.outputTranscription?.text;
    if (text) {
      leg.lastOutputAt = now();
      tail = (tail + text).slice(-1000);
      events.transcript?.(text);
    }
    if (content.interrupted) playback.clear(leg.id);
    if (content.turnComplete || content.generationComplete) events.turn?.();
  }
  function drainOutbox(leg) {
    if (!leg || !leg.outbox.length) return;
    const queued = leg.outbox.splice(0);
    for (const content of queued) emitContent(leg, content);
  }
  function closeLeg(leg, reason) {
    if (!leg || leg.closing) return;
    leg.closing = true;
    for (const id of [leg.setupTimer, leg.drainIdle, leg.drainMax]) cancel(id);
    legs.delete(leg);
    const wasRetiring = retiring === leg;
    if (active === leg) active = null;
    if (next === leg) next = null;
    if (wasRetiring) retiring = null;
    try { leg.ws.close(1000, reason); } catch {}
    if (wasRetiring && !closed) {
      drainOutbox(active);
      tick();
    }
  }
  function ended(leg, event = {}, message = geminiCloseError(event.code, event.reason)) {
    if (closed || leg.closing) return;
    const role = leg === active ? 'active' : leg === next ? 'next' : 'old';
    closeLeg(leg, 'ended');
    if (role === 'old') return;
    if (role === 'next') return refreshFailed(message);
    if (!leg.ready) return fail(message); // The first session never got going.
    if (next) { if (next.ready) promote(); return; } // Audio waits in the buffer for the next session.
    if (leg.goAway) { blockedUntil = 0; return prepare(); } // Announced end: carry on in a fresh session.
    fail(message); // Unplanned loss: never restart paid usage silently.
  }

  function receive(leg, data) {
    if (closed || leg.closing) return;
    const message = parseMessage(data);
    if (!message) return;
    if (message.setupComplete) ready(leg);
    if (message.goAway && leg === active) goAway(leg, message.goAway.timeLeft);
    const content = message.serverContent;
    if (content) {
      if (leg === active && retiring) {
        leg.outbox.push(content);
        if (content.modelTurn?.parts?.some(p => p.inlineData?.data) || content.outputTranscription?.text) {
          leg.lastOutputAt = now();
        }
      } else {
        emitContent(leg, content);
      }
    }
    if (leg.retired) {
      if (content && (content.turnComplete || content.generationComplete)) {
        closeLeg(leg, 'rotated');
        return;
      }
      cancel(leg.drainIdle);
      leg.drainIdle = later(() => closeLeg(leg, 'rotated'), t.drainIdleMs);
    }
    tick();
  }
  function ready(leg) {
    if (leg.ready) return;
    leg.ready = true;
    leg.readyAt = now();
    cancel(leg.setupTimer);
    if (leg === active) {
      number = 1;
      leg.liveAt = now();
      flush();
      events.live?.(info());
    } else if (leg === next) {
      if (!active) return promote();
      later(tick, plan.forceMs); // The forced handoff happens even if nothing else ticks.
      tick();
    }
  }
  function goAway(leg, timeLeft) {
    const left = Math.max(0, (parseDuration(timeLeft) ?? t.goAwayFallbackMs) - t.goAwayMarginMs);
    leg.goAway = true;
    leg.deadline = now() + left;
    blockedUntil = 0;
    later(tick, left);
  }

  function prepare() {
    if (closed || next || retiring || now() < blockedUntil) return;
    const pending = next = { pending: true };
    Promise.resolve()
      .then(() => requestToken(recapText(tail)))
      .then(reply => {
        if (closed || next !== pending) return;
        if (!reply?.token || !reply?.setup) throw new Error(reply?.error || 'Could not refresh the Gemini session.');
        next = open(reply.token, reply.setup);
      })
      .catch(error => {
        if (closed || next !== pending) return;
        next = null;
        refreshFailed(error?.message || 'Could not refresh the Gemini session.');
      });
  }
  function refreshFailed(message) {
    if (closed) return;
    if (!active) return fail(message); // Nothing left to keep translating with.
    const wait = active.goAway ? t.goAwayRetryMs : t.retryMs;
    blockedUntil = now() + wait;
    events.info?.(info('refresh failed, keeping this session'));
    later(tick, wait);
  }
  function tick() {
    if (closed || !active?.ready) return;
    const time = now();
    const due = plan.enabled && time - active.liveAt >= plan.intervalMs;
    if ((due || manual || active.goAway) && !next) prepare();
    if (!next?.ready) return;
    const pause = time - active.lastOutputAt >= plan.quietMs;
    const forced = time - next.readyAt >= plan.forceMs || (active.deadline !== undefined && time >= active.deadline);
    if (pause || forced) promote();
  }
  function promote() {
    const old = active, leg = next;
    if (!leg?.ready) return;
    next = null;
    active = leg;
    manual = false;
    number += 1;
    leg.liveAt = now();
    flush();
    if (old) retire(old);
    events.info?.(info());
  }
  function retire(leg) {
    leg.retired = true;
    retiring = leg;
    send(leg, { realtimeInput: { audioStreamEnd: true } }); // Flush the last utterance on the old socket.
    leg.drainIdle = later(() => closeLeg(leg, 'rotated'), t.drainIdleMs);
    leg.drainMax = later(() => closeLeg(leg, 'rotated'), t.drainMaxMs);
  }

  function onChunk(samples) {
    if (closed) return;
    const payload = JSON.stringify({ realtimeInput: { audio: { data: encodeAudioChunk(samples), mimeType: `audio/pcm;rate=${config.inputRate}` } } });
    if (active?.ready) send(active, payload);
    else {
      buffered.push(payload);
      if (buffered.length > t.bufferChunks) buffered.shift();
    }
    tick();
  }
  function flush() {
    while (buffered.length && active?.ready) send(active, buffered.shift());
  }

  async function capture() {
    const chunkSamples = Math.round(config.inputRate * config.chunkMs / 1000);
    const mute = context.createGain();
    mute.gain.value = 0;
    mute.connect(context.destination);
    let node;
    try {
      if (!AudioWorkletNodeImpl || !context.audioWorklet) throw new Error('AudioWorklet unavailable');
      await context.audioWorklet.addModule(workletURL);
      node = new AudioWorkletNodeImpl(context, 'live-dub-capture', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], processorOptions: { targetRate: config.inputRate, chunkSamples } });
      node.port.onmessage = ({ data }) => onChunk(data instanceof Int16Array ? data : new Int16Array(data));
    } catch {
      // ScriptProcessor fallback: same encoder, on the document thread.
      const encoder = new PcmEncoder({ inputRate: context.sampleRate, outputRate: config.inputRate, chunkSamples });
      node = context.createScriptProcessor(4096, 2, 1);
      node.onaudioprocess = ({ inputBuffer }) => {
        const channels = Array.from({ length: inputBuffer.numberOfChannels }, (_, c) => inputBuffer.getChannelData(c));
        for (const chunk of encoder.push(channels)) onChunk(chunk);
      };
    }
    nodes = [node, mute];
    if (closed) return release();
    source.connect(node); // Raw capture, BEFORE the original-volume gain: 0% original still translates.
    node.connect(mute); // Keeps the branch pulled by the graph while staying silent.
  }
  function release() {
    for (const node of nodes) {
      try { node.port?.postMessage('stop'); } catch {}
      if (node.port) node.port.onmessage = null;
      if (node.onaudioprocess) node.onaudioprocess = null;
      try { source.disconnect?.(node); } catch {}
      try { node.disconnect(); } catch {}
    }
    nodes = [];
  }

  async function start() {
    active = open(token, setup);
    await capture();
  }
  function close() {
    if (closed) return;
    closed = true;
    for (const id of timers) clock.clearTimeout(id);
    timers.clear();
    for (const leg of [...legs]) closeLeg(leg, 'stopped');
    active = next = retiring = null;
    buffered = [];
    release();
    playback.clear();
  }
  function rotate() {
    if (closed || !active) return;
    manual = true;
    blockedUntil = 0;
    tick();
  }
  return {
    start, close, rotate, onChunk,
    get debug() { return { active, next, legs: [...legs], number, buffered: buffered.length, timers: timers.size, playing: playback.sources.size }; },
  };
}
