import { settings, languages, providers, gemini, isTranslateModel } from './config.js';
const $ = id => document.getElementById(id);
const fields = ['original', 'translated', 'mode', 'voice', 'sourceLanguage', 'provider', 'geminiVoice', 'rotate'];
const locked = ['mode', 'voice', 'sourceLanguage', 'provider', 'geminiVoice', 'rotate'];
const read = name => name === 'rotate' ? $(name).checked !== false : $(name).value;
const write = (name, value) => { if (name === 'rotate') $(name).checked = value; else $(name).value = value; };
let current = settings();
let settingsVersion = 0;
let initGeneration = 0;
let stateVersion = 0;
let latestState;
let busy = false;
let keys = { openai: false, gemini: false };
const hasKey = () => Boolean(keys[current.provider]);
async function send(type, extra = {}) {
  const response = await chrome.runtime.sendMessage({ target: 'worker', type, ...extra });
  if (response?.error) throw new Error(response.error);
  return response;
}
function error(e) { $('error').textContent = e.message || String(e); }
function modeHint() {
  if (current.provider !== 'gemini') return current.mode === 'voice' ? 'Natural AI voices. Waits for short pauses; may lag during continuous dialogue. Stop to change voices.' : 'Streams translations as speech arrives. Voice follows each speaker’s tone and pitch.';
  if (!isTranslateModel(gemini.models[current.mode])) return current.mode === 'voice' ? 'Gemini voices. Waits for short pauses; may lag during continuous dialogue. Stop to change voices.' : 'Gemini’s default voice. Waits for short pauses; may lag during continuous dialogue.';
  return current.mode === 'voice' ? 'Gemini Live Translate streams as speech arrives, in one steady voice for every speaker. Stop to change voices.' : 'Gemini Live Translate streams as speech arrives. Voice follows each speaker’s tone and pitch.';
}
function renderMode() {
  const isGemini = current.provider === 'gemini';
  $('sourceNative').textContent = languages[current.sourceLanguage].native;
  $('sourceName').textContent = languages[current.sourceLanguage].name;
  $('sourceLanguageHint').hidden = current.mode !== 'continuous';
  $('voiceRow').hidden = isGemini || current.mode !== 'voice';
  $('geminiVoiceRow').hidden = !isGemini || current.mode !== 'voice';
  $('modeHint').textContent = modeHint();
  $('rotateRow').hidden = !isGemini;
  $('rotateLabel').textContent = `Fresh session every ${gemini.rotationMinutes} min`;
  $('rotateHint').textContent = isTranslateModel(gemini.models[current.mode])
    ? 'Live Translate bills a flat rate per minute; each fresh session also starts with a one-line recap. Off: one session until Gemini asks to reconnect.'
    : 'Keeps long films cheap: each fresh session starts with a one-line recap instead of re-sending a growing history.';
  $('geminiKeyRow').hidden = !isGemini;
  $('openaiKeyRow').hidden = isGemini;
  $('privacy').textContent = `Start sends this tab’s audio to ${isGemini ? 'Google (Gemini)' : 'OpenAI'} for translation. Voices are AI-generated. No microphone or local recordings.`;
}
function sessionLabel(info) {
  const refresh = info.rotate ? `fresh every ${info.minutes} min` : 'auto-refresh off';
  return `Gemini session ${info.number} · ${refresh}${info.note ? ` · ${info.note}` : ''}`;
}
function render(state) {
  const running = ['live', 'connecting'].includes(state.phase);
  const interrupted = state.phase === 'live' && state.message === 'Connection interrupted…';
  const needsKey = state.phase === 'idle' && !hasKey();
  const info = running && state.session?.provider === 'gemini' ? state.session : null;
  document.body.dataset.phase = interrupted ? 'interrupted' : state.phase;
  $('phase').textContent = interrupted ? 'Interrupted' : needsKey ? 'API key needed' : { idle: 'Ready', live: 'Live translation', connecting: 'Connecting', error: 'Needs attention' }[state.phase] || 'Ready';
  $('status').textContent = needsKey ? `Add your ${providers[current.provider].label} API key under API connection to start translating.` : state.message;
  $('source').textContent = running ? state.title || 'Selected tab' : '';
  $('sessionInfo').hidden = !info;
  $('sessionText').textContent = info ? sessionLabel(info) : '';
  $('refresh').hidden = !info || state.phase !== 'live';
  $('start').disabled = running || busy || !hasKey();
  $('stop').disabled = !running && !busy;
  for (const name of locked) $(name).disabled = running || busy;
  $('transcript').textContent = state.transcript || 'Translated words will appear here.';
  $('transcript').scrollTop = $('transcript').scrollHeight;
  $('keyStatus').textContent = hasKey() ? 'Saved key' : 'Key needed';
  $('forgetKey').disabled = !keys.openai;
  $('forgetGeminiKey').disabled = !keys.gemini;
}
async function init() {
  if (!globalThis.chrome?.runtime?.id) {
    $('error').textContent = 'Preview only. Load this folder as an unpacked Chrome extension to translate.';
    $('start').disabled = true;
    for (const id of ['key', 'saveKey', 'forgetKey', 'geminiKey', 'saveGeminiKey', 'forgetGeminiKey']) $(id).disabled = true;
    return;
  }
  const version = settingsVersion;
  const generation = ++initGeneration;
  const sessionVersion = stateVersion;
  const result = await send('state');
  if (generation !== initGeneration) return;
  if (sessionVersion === stateVersion) latestState = result.state;
  if (version === settingsVersion) {
    current = result.settings;
    for (const name of fields) write(name, current[name]);
    for (const name of ['original', 'translated']) $(name + 'Value').textContent = current[name] + '%';
  }
  keys = result.keys || { openai: false, gemini: false, [result.settings?.provider || 'openai']: Boolean(result.hasKey) };
  $('setup').open = !hasKey();
  renderMode(); render(latestState);
}
for (const name of fields) {
  $(name).addEventListener(name === 'original' || name === 'translated' ? 'input' : 'change', async () => {
    settingsVersion++;
    current = settings({ ...current, [name]: read(name) });
    if (name === 'original' || name === 'translated') $(name + 'Value').textContent = current[name] + '%';
    renderMode();
    if (name === 'provider') {
      $('setup').open = !hasKey();
      if (latestState) render(latestState);
    }
    try { await send('settings', { settings: current }); } catch (e) { error(e); }
  });
}
// Each provider has its own key field, Use key and Forget key; neither touches the other's key.
function keyForm(provider, input, alert, save, forget) {
  $(input).addEventListener('input', () => { $(alert).textContent = ''; });
  $(save).onclick = async () => {
    try {
      const key = $(input).value.trim();
      if (!key) throw new Error('Paste your API key into this field.');
      await send('key', { provider, key });
    } catch (e) {
      $(alert).textContent = e.message || String(e);
      return;
    }
    $(input).value = ''; $(alert).textContent = '';
    try { await init(); $('setup').open = false; } catch (e) { error(e); }
  };
  $(forget).onclick = async () => { try { await send('stop'); await send('key', { provider, key: '' }); await init(); } catch (e) { error(e); } };
}
keyForm('openai', 'key', 'keyError', 'saveKey', 'forgetKey');
keyForm('gemini', 'geminiKey', 'geminiKeyError', 'saveGeminiKey', 'forgetGeminiKey');
$('start').onclick = async () => {
  busy = true; $('start').disabled = true; $('error').textContent = '';
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) throw new Error('Select the video tab first.');
    await send('start', { tabId: tab.id });
  } catch (e) { error(e); }
  finally { busy = false; await init().catch(error); }
};
$('stop').onclick = async () => { try { await send('stop'); busy = false; await init(); } catch (e) { error(e); } };
$('refresh').onclick = async () => { try { await send('refresh'); } catch (e) { error(e); } };
if (globalThis.chrome?.storage) chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && changes.state) {
    stateVersion++;
    latestState = changes.state.newValue;
    render(latestState);
  }
});
init().catch(error);
