import { settings, sessionRequest, apiError, providers, geminiSetup, geminiRotation, geminiTokenURL, geminiTokenRequest, geminiError } from './config.js';
let generation = 0;
let starting = false;
let request;
let creating;
const refreshes = new Set();
const offscreenURL = chrome.runtime.getURL('offscreen.html');
const idle = { phase: 'idle', message: 'Ready when you are.', transcript: '', tabId: null };
const keyNames = { openai: 'openaiApiKey', gemini: 'geminiApiKey' };
const missingKey = provider => `Enter your ${providers[provider].label} API key first.`;
async function publish(state) {
  await chrome.storage.session.set({ state });
  await chrome.action.setBadgeText({ text: state.phase === 'live' ? 'EN' : state.phase === 'connecting' ? '…' : '' });
  await chrome.action.setBadgeBackgroundColor({ color: '#56ddba' });
}
async function exists() {
  return (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [offscreenURL] })).length > 0;
}
async function ensureOffscreen() {
  if (await exists()) return;
  if (!creating) creating = chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['USER_MEDIA'], justification: 'Capture the selected tab and play original and translated audio with separate volume controls.' }).finally(() => { creating = null; });
  await creating;
}
// Each provider's key lives only in chrome.storage.local. The pre-Gemini name moves to openaiApiKey once.
async function keys() {
  const stored = await chrome.storage.local.get(['apiKey', 'openaiApiKey', 'geminiApiKey']);
  if (stored.apiKey) {
    if (!stored.openaiApiKey) await chrome.storage.local.set({ openaiApiKey: stored.apiKey });
    stored.openaiApiKey ||= stored.apiKey;
    await chrome.storage.local.remove('apiKey');
  }
  return { openai: stored.openaiApiKey, gemini: stored.geminiApiKey };
}
// Swap the Gemini key for a single-use token locked to this session's setup. Only the token leaves the worker.
async function geminiToken(key, setup, signal) {
  const response = await fetch(geminiTokenURL(), {
    method: 'POST', headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify(geminiTokenRequest(setup)), signal,
  });
  if (!response.ok) throw new Error(geminiError(response.status, await response.json().then(body => body?.error?.message || '', () => '')));
  const { name } = await response.json();
  if (!name) throw new Error('Gemini did not return a session token.');
  return name;
}
async function stop(message = 'Stopped. Original audio restored.') {
  generation++;
  starting = false;
  request?.abort();
  for (const controller of refreshes) controller.abort();
  refreshes.clear();
  if (creating) await creating;
  if (await exists()) await chrome.offscreen.closeDocument();
  await publish({ ...idle, message });
}
async function start(tabId) {
  if (starting) throw new Error('A connection is already starting.');
  starting = true;
  const ticket = ++generation;
  let key, tab, options;
  try {
    const { state } = await chrome.storage.session.get('state');
    if (['live', 'connecting'].includes(state?.phase)) throw new Error('Stop the current session first.');
    options = settings((await chrome.storage.local.get('settings')).settings);
    key = (await keys())[options.provider];
    if (!key) throw new Error(missingKey(options.provider));
    tab = await chrome.tabs.get(tabId);
    if (!/^https?:\/\//.test(tab.url || '')) throw new Error('Open your video in a regular website tab first.');
  } catch (error) { if (ticket === generation) starting = false; throw error; }
  if (ticket !== generation) return;
  const gemini = options.provider === 'gemini';
  await publish({ ...idle, phase: 'connecting', message: gemini ? 'Connecting to Gemini Live…' : 'Connecting to the audio service…', tabId, title: tab.title, options });
  try {
    const controller = new AbortController();
    request = controller;
    const timeout = setTimeout(() => controller.abort(), 20000);
    let auth;
    try {
      if (gemini) {
        const setup = geminiSetup(options);
        auth = { provider: 'gemini', token: await geminiToken(key, setup, controller.signal), setup, rotation: geminiRotation(options) };
      } else {
        const spec = sessionRequest(options);
        const response = await fetch(`https://api.openai.com/v1${spec.path}/client_secrets`, {
          method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ session: spec.session }), signal: controller.signal,
        });
        if (!response.ok) throw new Error(apiError(response.status));
        const { value: secret } = await response.json();
        if (!secret) throw new Error('The audio service did not return a session token.');
        auth = { provider: 'openai', secret, path: spec.path };
      }
    } finally { clearTimeout(timeout); }
    if (ticket !== generation) return;
    await ensureOffscreen();
    if (ticket !== generation) return;
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
    const volumes = settings((await chrome.storage.local.get('settings')).settings);
    if (ticket !== generation) return;
    // Keep the session configuration matched to its token; only the mix is live.
    options = { ...options, original: volumes.original, translated: volumes.translated };
    const result = await chrome.runtime.sendMessage({ target: 'audio', type: 'start', streamId, ...auth, options, tabId, title: tab.title });
    if (!result?.ok) throw new Error(result?.error || 'Could not start audio capture.');
  } catch (error) {
    if (ticket === generation) {
      await stop();
      await publish({ ...idle, phase: 'error', message: error.name === 'AbortError' ? 'Connection timed out. Check your network and retry.' : error.message });
    }
  } finally { if (ticket === generation) starting = false; }
}
// A fresh token for the next rolling Gemini session, built from the running session's own settings.
async function refreshToken(context) {
  const { state } = await chrome.storage.session.get('state');
  if (!['live', 'connecting'].includes(state?.phase) || state.options?.provider !== 'gemini') throw new Error('No Gemini session is running.');
  const key = (await keys()).gemini;
  if (!key) throw new Error(missingKey('gemini'));
  const controller = new AbortController();
  refreshes.add(controller);
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const setup = geminiSetup(state.options, typeof context === 'string' ? context : '');
    return { ok: true, token: await geminiToken(key, setup, controller.signal), setup };
  } finally { clearTimeout(timeout); refreshes.delete(controller); }
}
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || message.target !== 'worker') return;
  const run = async () => {
    if (message.type === 'state') {
      const result = await chrome.storage.session.get('state');
      if (!starting && ['live', 'connecting'].includes(result.state?.phase) && !(await exists())) {
        result.state = { ...idle, message: 'Audio session ended. Start again to reconnect.' };
        await publish(result.state);
      }
      const options = settings((await chrome.storage.local.get('settings')).settings);
      const saved = await keys();
      return { state: result.state || idle, hasKey: Boolean(saved[options.provider]), keys: { openai: Boolean(saved.openai), gemini: Boolean(saved.gemini) }, settings: options };
    }
    if (message.type === 'key') {
      const provider = message.provider === 'gemini' ? 'gemini' : 'openai';
      if (message.key) await chrome.storage.local.set({ [keyNames[provider]]: message.key.trim() });
      else {
        await chrome.storage.local.remove(keyNames[provider]);
        if (provider === 'openai') await chrome.storage.local.remove('apiKey');
      }
      await chrome.storage.session.remove('apiKey');
    } else if (message.type === 'settings') {
      const options = settings(message.settings);
      await chrome.storage.local.set({ settings: options });
      if (await exists()) await chrome.runtime.sendMessage({ target: 'audio', type: 'mix', options });
    } else if (message.type === 'start') {
      await start(message.tabId);
    } else if (message.type === 'stop') {
      await stop();
    } else if (message.type === 'refresh') {
      if (await exists()) await chrome.runtime.sendMessage({ target: 'audio', type: 'rotate' });
    } else if (message.type === 'gemini-token' && sender.url === offscreenURL) {
      return refreshToken(message.context);
    } else if (message.type === 'audio-state' && sender.url === offscreenURL) {
      await publish(message.state);
      if (message.state.phase === 'error' || message.state.phase === 'idle') {
        if (await exists()) await chrome.offscreen.closeDocument();
      }
    }
    return { ok: true };
  };
  run().then(reply).catch(error => reply({ error: error.message }));
  return true;
});
chrome.tabs.onRemoved.addListener(async tabId => {
  const { state } = await chrome.storage.session.get('state');
  if (state?.tabId === tabId) await stop('Video tab closed.');
});
chrome.tabs.onUpdated.addListener(async (tabId, change) => {
  if (!change.url) return;
  const { state } = await chrome.storage.session.get('state');
  if (state?.tabId === tabId) await stop('Page changed. Start again to translate this video.');
});
