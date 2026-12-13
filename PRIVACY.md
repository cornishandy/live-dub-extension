# Privacy and permissions

Live Dub is a personal, bring-your-own-key Chrome extension. It has no analytics, advertising, developer-operated backend, or account system. You choose one translation provider per session: **Gemini Live** (Google) or **OpenAI Realtime**. The extension never switches provider, model, or key on its own.

## Information handled

- **Selected tab audio:** after you click Start, the tab's audio goes directly to the provider you selected (Google or OpenAI) for speech translation. This includes any ads or other audible material in that tab. The extension does not capture your microphone or other tabs.
- **OpenAI API key:** stored in local extension storage (`chrome.storage.local`) on this computer so you don't have to re-enter it, and never in Chrome Sync. Only trusted extension contexts have access. The service worker sends it to OpenAI to obtain a short-lived client token; the audio document receives only that token. The key is not injected into websites. It stays saved across browser restarts until you click Forget key (which also stops translation) or uninstall the extension. Local extension storage is not encrypted, so anyone with access to your computer's browser profile could read it.
- **Gemini API key:** stored separately in `chrome.storage.local` on this computer, never in Chrome Sync, with the same protections and limits as the OpenAI key. The service worker sends it only to Google, in a request header, to mint a **single-use** ephemeral token that is locked to this session's settings and cannot start a new session after about a minute. The audio document receives only that token and uses it once to open the Gemini Live connection; Google's browser connection requires it in the encrypted WebSocket address. A fresh single-use token is minted for each new session, so the key never leaves the service worker. The Gemini key has its own Forget key button, which stops translation and removes only that key.
- **English transcript:** a rolling excerpt of about 1,600 characters is held in session memory for the popup. Stop clears it. The extension does not write transcript or audio files.
- **Gemini session recap:** when Gemini starts a fresh session (every few minutes by default, or when Google asks), the last one or two English sentences, at most 200 characters, are sent to Google with the new session so the translation keeps its context. Turn off **Fresh session every 4 min** to stop timed refreshes; Google-requested handoffs still carry the recap.
- **Preferences:** provider, source language, voices, mode, the fresh-session toggle, and volume levels are saved in local extension storage.
- **Current session:** selected tab ID/title, provider, Gemini session number, and connection status are held in session memory. They are not included in the translation request.

Each provider independently processes transmitted audio under its own data policies. This extension's lack of local recordings does not imply that a provider retains no data.

- OpenAI API data policies: https://platform.openai.com/docs/guides/your-data
- Gemini API terms: https://ai.google.dev/gemini-api/terms. On the Gemini API **free tier**, Google's pricing page says content is used to improve its products; on the paid tier it is not. Use a billed Google project before sending anything private.

## Chrome permissions

| Permission | Purpose |
| --- | --- |
| `activeTab` | Access the tab you explicitly invoke the extension on. |
| `tabCapture` | Capture that tab's audio after Start. |
| `offscreen` | Keep capture and playback running when the popup closes. |
| `storage` | Store preferences, your saved API keys, and session state. |
| `https://api.openai.com/*` | Obtain session tokens and negotiate audio connections with OpenAI. |
| `https://generativelanguage.googleapis.com/*` | Mint single-use Gemini Live session tokens with your Gemini API key. |

The extension's content security policy also allows `wss://generativelanguage.googleapis.com`, the Gemini Live audio connection. Chrome governs WebSocket connections through that policy rather than host permissions; no other site can be contacted.

No content script, microphone capture, browsing-history access, or website DOM scraping is used.

## Stopping and removing data

Click Stop to close the audio connection and release capture. Closing the popup alone does not stop translation or API usage. Each provider's Forget key also removes that provider's credential. Uninstall the extension to remove its stored preferences and keys.

## Shared deployments

Do not embed a shared API key in a public extension. A hosted product should use its own authenticated backend to issue short-lived client tokens. This package is designed for each user to supply their own key.
