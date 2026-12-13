# Changelog

## Unreleased (0.3.0)

- Add **Gemini Live** (Google) as a second provider beside OpenAI Realtime, with a Provider selector. OpenAI stays the default and is unchanged; the extension never switches provider on its own.
- Gemini uses `gemini-4-live-translate` over the Live API WebSocket: Continuous follows each speaker's voice; Choose a voice offers Kore, Aoede, Puck, Charon or Fenrir. Model IDs live in `config.js`.
- Gemini keys never reach the audio document: the service worker mints a single-use ephemeral token locked to the session settings.
- Capture tab audio as 16 kHz mono PCM through an AudioWorklet (ScriptProcessor fallback) with an anti-alias filter; play 24 kHz English gaplessly through the English slider only.
- Add **Fresh session every 4 min** (on by default) with **Refresh now**: a new Gemini session opens in the background, takes over at a natural pause with a short English recap, and the old one finishes its last sentence. Google's GoAway notices hand off the same way. Failed refreshes keep the current session and retry.
- Separate saved keys per provider, each with its own Forget key. An existing OpenAI key is migrated automatically.
- Add `docs/PROVIDERS.md`, a plain-English comparison of Gemini Live, OpenAI Realtime, a local pipeline and Chrome captions.
- Expand mocked tests for PCM encoding, Gemini setup and errors, session rotation, and provider isolation; tests fail on any network access.
- Remember the OpenAI API key across browser restarts (stored in local extension storage). Forget key still removes it.
- Add an Auto-detect source language for any spoken language; Korean remains the default.
- Label selectable voices as female or male, and explain that Continuous mode follows each speaker's voice.

## 0.2.0

- Add Japanese → English alongside Korean → English.
- Add a persisted source-language selector and matching status labels.
- Use source-specific interpreter instructions in selectable-voice mode; retain automatic source detection in continuous mode.
- Rename the project to Live Dub and provide complete setup, privacy, troubleshooting, and development documentation.
- Add a reproducible ZIP packager, GitHub Actions checks, and Japanese regression tests.

## 0.1.0

- Initial Korean → English beta with continuous streaming and four selectable voices.
- Independent original/translated volume controls, temporary API-key storage, rolling transcript, and capture lifecycle tests.
