import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  settings, sessionRequest, gemini, geminiSetup, geminiModel, geminiRotation, geminiTokenRequest, geminiTokenURL,
  geminiSocketURL, geminiError, geminiCloseError, recapText, isTranslateModel, geminiVoices,
} from '../config.js';

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
const manifest = JSON.parse(await read('manifest.json'));
const privacy = await read('PRIVACY.md');
const readme = await read('README.md');

test('settings keep OpenAI as the untouched default and normalize Gemini choices', () => {
  assert.equal(settings().provider, 'openai'); // Existing installs never switch provider by themselves.
  assert.equal(settings({ provider: 'gemini' }).provider, 'gemini');
  for (const bad of ['google', 'toString', undefined]) assert.equal(settings({ provider: bad }).provider, 'openai');
  assert.equal(settings({ geminiVoice: 'Puck' }).geminiVoice, 'Puck');
  assert.equal(settings({ geminiVoice: 'marin' }).geminiVoice, 'Kore');
  assert.deepEqual(geminiVoices, ['Kore', 'Aoede', 'Puck', 'Charon', 'Fenrir']);
  assert.equal(settings().rotate, true);
  assert.equal(settings({ rotate: false }).rotate, false);
  assert.equal(settings({ rotate: 'false' }).rotate, false);
  assert.equal(settings({ rotate: true }).rotate, true);
  // Gemini choices never leak into the OpenAI session request.
  assert.deepEqual(sessionRequest(settings({ provider: 'gemini', geminiVoice: 'Puck', mode: 'voice', voice: 'ash' })).session.audio.output, { voice: 'ash' });
});

test('Continuous Gemini setup uses Live Translate to English with voices that follow each speaker', () => {
  const setup = geminiSetup(settings({ provider: 'gemini', sourceLanguage: 'ja' }));
  assert.equal(geminiModel(settings()), gemini.models.continuous);
  assert.equal(setup.model, 'models/gemini-4-live-translate');
  assert.deepEqual(setup.generationConfig, { responseModalities: ['AUDIO'], translationConfig: { targetLanguageCode: 'en', echoTargetLanguage: false } });
  assert.deepEqual(setup.outputAudioTranscription, {});
  assert.equal(setup.generationConfig.speechConfig, undefined); // No preset voice: instant voice replication.
  assert.match(setup.systemInstruction.parts[0].text, /dialogue from a film or TV show/);
  assert.doesNotMatch(setup.systemInstruction.parts[0].text, /Japanese|Korean/); // Continuous auto-detects, like OpenAI's.
  for (const absent of ['realtimeInputConfig', 'contextWindowCompression', 'tools', 'inputAudioTranscription']) assert.equal(setup[absent], undefined);
});

test('Choose a voice on Gemini locks a prebuilt voice and passes the selected source language', () => {
  for (const [sourceLanguage, name] of [['ko', 'Korean'], ['ja', 'Japanese']]) {
    for (const voice of geminiVoices) {
      const setup = geminiSetup(settings({ provider: 'gemini', mode: 'voice', geminiVoice: voice, sourceLanguage }));
      assert.deepEqual(setup.generationConfig.speechConfig, { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } });
      assert.equal(setup.generationConfig.translationConfig.targetLanguageCode, 'en');
      assert.match(setup.systemInstruction.parts[0].text, new RegExp(`mostly ${name}`));
    }
  }
  const auto = geminiSetup(settings({ mode: 'voice', sourceLanguage: 'auto' }));
  assert.doesNotMatch(auto.systemInstruction.parts[0].text, /Korean|Japanese|Any language/);
});

test('a conversational Live model in config gets the strict interpreter prompt, no barge-in and a context cap', () => {
  const options = settings({ provider: 'gemini', mode: 'voice', geminiVoice: 'Charon', sourceLanguage: 'ko' });
  const setup = geminiSetup(options, '', 'gemini-4-live');
  assert.equal(isTranslateModel('gemini-4-live'), false);
  assert.equal(setup.model, 'models/gemini-4-live');
  assert.equal(setup.generationConfig.translationConfig, undefined);
  assert.deepEqual(setup.generationConfig, { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Charon' } } } });
  // Same interpreter wording as OpenAI's Choose a voice mode.
  assert.equal(setup.systemInstruction.parts[0].text, sessionRequest(options).session.instructions);
  assert.equal(setup.realtimeInputConfig.activityHandling, 'NO_INTERRUPTION');
  assert.deepEqual(setup.realtimeInputConfig.automaticActivityDetection, { prefixPaddingMs: 300, silenceDurationMs: 300 });
  assert.deepEqual(setup.contextWindowCompression, { triggerTokens: '16000', slidingWindow: { targetTokens: '8000' } });
});

test('rolling recap is one or two recent sentences, sanitized and capped', () => {
  assert.equal(recapText(''), '');
  assert.equal(recapText('First line. Second line! Third line?'), 'Second line! Third line?');
  assert.equal(recapText('No punctuation yet'), 'No punctuation yet');
  assert.equal(recapText('He said "run"\n now.\u0007'), 'He said run now.');
  const long = recapText(`${'word '.repeat(200)}end.`);
  assert.ok(long.length <= gemini.contextChars && long.endsWith('end.'));
  assert.equal(recapText('Anything.', 0), '');
  const setup = geminiSetup(settings({ provider: 'gemini' }), 'Min-jun left. Ji-woo waits by the river.');
  assert.match(setup.systemInstruction.parts[0].text, /for context only \(do not translate or repeat it\): "Min-jun left\. Ji-woo waits by the river\."$/);
  assert.doesNotMatch(geminiSetup(settings()).systemInstruction.parts[0].text, /context only/);
});

test('token request is single use, short lived and locked to the exact setup; socket uses only the token', () => {
  const setup = geminiSetup(settings({ provider: 'gemini' }));
  const now = Date.UTC(2026, 11, 13, 12, 0, 0);
  const body = geminiTokenRequest(setup, now);
  assert.deepEqual(Object.keys(body).sort(), ['bidiGenerateContentSetup', 'expireTime', 'newSessionExpireTime', 'uses']);
  assert.equal(body.uses, 1);
  assert.equal(body.newSessionExpireTime, '2026-12-13T12:01:00.000Z');
  assert.equal(body.expireTime, '2026-12-13T13:10:00.000Z'); // Covers Live Translate's 60-minute session cap.
  assert.equal(body.bidiGenerateContentSetup, setup);
  assert.equal(geminiTokenURL(), 'https://generativelanguage.googleapis.com/v1beta/auth_tokens');
  assert.equal(geminiSocketURL('auth_tokens/a+b='), 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained?access_token=auth_tokens%2Fa%2Bb%3D');
  assert.doesNotMatch(geminiSocketURL('x'), /[?&]key=/);
});

test('rotation plan follows the popup toggle and config interval', () => {
  assert.deepEqual(geminiRotation(settings()), { enabled: true, intervalMs: 240000, forceMs: 20000, quietMs: 1000 });
  assert.equal(geminiRotation(settings({ rotate: false })).enabled, false);
});

test('Gemini HTTP and socket failures map to actionable messages without leaking tokens', () => {
  assert.equal(geminiError(400, 'API key not valid. Please pass a valid API key.'), 'Gemini API key rejected. Check your Gemini API key.');
  assert.equal(geminiError(401), 'Gemini API key rejected. Check your Gemini API key.');
  assert.match(geminiError(400, 'Invalid JSON payload'), /model ID in config\.js/);
  assert.match(geminiError(404), /access to this model/);
  assert.match(geminiError(429, 'Quota exceeded for quota metric per API key'), /quota or rate limit/);
  assert.match(geminiError(503), /HTTP 503/);
  assert.match(geminiCloseError(1007, 'Invalid voice name'), /rejected the session settings \(Invalid voice name\)/);
  assert.match(geminiCloseError(1008, 'Session closed due to client inactivity.'), /idle session/);
  assert.match(geminiCloseError(1011, 'RESOURCE_EXHAUSTED'), /quota/);
  assert.match(geminiCloseError(1006), /connection lost/);
  assert.match(geminiCloseError(1000), /ended the session/);
  const leaked = geminiCloseError(1008, 'Token auth_tokens/secret-value expired');
  assert.doesNotMatch(leaked, /secret-value/);
});

test('manifest, CSP and PRIVACY.md describe the Gemini connection consistently', () => {
  assert.deepEqual(manifest.host_permissions, ['https://api.openai.com/*', 'https://generativelanguage.googleapis.com/*']);
  const csp = manifest.content_security_policy.extension_pages;
  for (const origin of ['https://api.openai.com', 'https://generativelanguage.googleapis.com', 'wss://generativelanguage.googleapis.com']) assert.ok(csp.split(/\s+/).includes(origin), origin);
  assert.match(csp, /script-src 'self'; object-src 'self';/);
  assert.deepEqual(manifest.permissions, ['activeTab', 'tabCapture', 'offscreen', 'storage']); // Still no microphone or new permissions.
  for (const permission of [...manifest.permissions, ...manifest.host_permissions]) assert.ok(privacy.includes(`\`${permission}\``), `${permission} documented`);
  assert.match(privacy, /wss:\/\/generativelanguage\.googleapis\.com/);
  assert.match(privacy, /Gemini API key/);
  assert.match(privacy, /chrome\.storage\.local/);
  assert.match(privacy, /never in Chrome Sync/);
  assert.match(privacy, /Forget key/);
  assert.match(privacy, /single-use/);
  assert.match(privacy, /free tier/i); // Google may use free-tier API data to improve products.
  assert.match(readme, /docs\/PROVIDERS\.md/);
});

test('packager ships every module the extension loads, plus the provider guide, and nothing secret', async () => {
  const packager = await read('scripts/package.py');
  const files = [...packager.matchAll(/'([^']+\.(?:js|json|html|css|md))'/g)].map(([, name]) => name);
  const needed = new Set(['manifest.json', 'background.js', 'popup.html', 'offscreen.html', 'docs/PROVIDERS.md']);
  const queue = ['background.js', 'popup.html', 'offscreen.html'];
  while (queue.length) {
    const file = queue.shift();
    const text = await read(file);
    const refs = [...text.matchAll(/(?:from |src=|href=|addModule\(|workletURL = )['"]\.?\/?([\w-]+\.(?:js|css))['"]/g)].map(([, name]) => name);
    for (const ref of refs) if (!needed.has(ref)) { needed.add(ref); queue.push(ref); }
  }
  for (const file of ['gemini-session.js', 'pcm.js', 'audio-worklet.js', 'popup.css']) assert.ok(needed.has(file), `${file} reachable`);
  for (const file of needed) assert.ok(files.includes(file), `${file} packaged`);
  assert.equal(files.some(name => /(^|\/)\.env|\.pem$|\.key$/.test(name)), false);
});
