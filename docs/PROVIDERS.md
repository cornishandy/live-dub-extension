# Choosing a translation provider

Live Dub can use **Gemini Live** (Google) or **OpenAI Realtime**. Two other ways to follow a foreign-language film are also covered here: a fully local pipeline (not built into Live Dub) and Chrome's own captions. Prices were checked against official pricing pages in December 2026 and can change; always confirm before heavy use.

## The short answer

- **Moving off OpenAI?** Use **Gemini Live → Continuous**. The voice follows each speaker, it costs about the same as OpenAI's Continuous, and there is a free tier to try it.
- **Want the original, unchanged setup?** **OpenAI Realtime → Continuous** still works exactly as before.
- **Want free and fully private?** Use Chrome's **Live Caption** for text today; a local voice pipeline is possible later but slower.

Neither cloud provider has been listening-tested in Live Dub yet, so compare them on the same scene before settling.

## At a glance

| | Gemini Live | OpenAI Realtime | Local pipeline | Chrome captions |
| --- | --- | --- | --- | --- |
| You get | Spoken English | Spoken English | Spoken English | On-screen text |
| Voice | Follows each speaker, or 1 of 5 presets | Follows each speaker, or 1 of 4 presets | Fixed preset voice | None |
| Cost per minute | About $0.005–0.037 | $0.034 (Continuous), about $0.06–0.08 (Choose a voice) | $0 | Free |
| 2-hour film | About $0.65–4.40 | About $4.10, or $7–10 | $0 | Free |
| Delay | Streams while people talk (not yet measured) | Streams while people talk (not yet measured) | Roughly 3–6 s (estimate) | Near real time |
| Where audio goes | Google | OpenAI | Stays on your Mac | Stays on your device |
| In Live Dub | Built in | Built in | Not built | Separate Chrome feature |

## Gemini Live (Google)

Live Dub uses `gemini-4-live-translate`, Google's dedicated live speech-translation model. It only translates: it will not chat back or answer questions in the dialogue.

- **Continuous:** Google's instant voice replication makes the English voice follow each speaker's tone, pitch and pace.
- **Choose a voice:** one preset voice for everyone: Kore or Aoede (female), Puck, Charon or Fenrir (male). Google offers over 2,000 presets; more can be added in `config.js` and `popup.html`.
- **Price:** $3.50 per million input audio tokens and $21 per million output tokens, at 25 tokens per second of audio. Listening costs about $0.005 per minute; English speech adds up to about $0.032 per minute. A talky film costs about the same as OpenAI's Continuous; a quieter one costs less. Choose a voice costs the same as Continuous, about half of OpenAI's Choose a voice.
- **Free tier:** free of charge for testing, but Google's pricing page says free-tier content is used to improve its products. Turn on billing before watching anything private.

### How long films stay smooth

Each Gemini session can stream for up to 60 minutes, and Google closes a session after 120 seconds without audio. Live Dub handles both:

1. **Fresh session every 4 min** (on by default): a new session connects in the background while the current one keeps translating.
2. It switches at the next natural pause, when the English has been quiet for a second, or after 20 seconds at most.
3. The new session gets a one- or two-sentence recap of the latest English (at most 200 characters), so names and context carry over without re-sending a growing history.
4. The old session gets a short grace period to finish its last sentence, then closes. At most two connections are ever open.
5. If Google sends a GoAway notice before its own limit, Live Dub hands off the same way, even with the toggle off.
6. If a refresh fails, the current session keeps going, the popup says so, and Live Dub retries shortly. It never switches to OpenAI.
7. A paused video still streams silence, so the session does not time out.

**Refresh now** in the popup switches at the next pause on demand. An unexpected disconnect still stops translation with a clear message instead of silently reconnecting.

### Trade-offs to know

- Uses Google's `v1beta` API, the only version that offers single-use ephemeral tokens, so Google may change details.
- Sends uncompressed audio: about 0.35 Mbit/s up and up to 0.5 Mbit/s down. That is trivial on home broadband, but more than OpenAI's compressed WebRTC.
- Each refresh can, rarely, split a sentence across sessions. Listen at refresh points during testing.

### Optional: Gemini 4 Live (conversational)

Change `gemini.models` in `config.js` to `gemini-4-live` to try Google's general voice model. It is cheaper per token ($3 per million in, $12 per million out). Live Dub then gives it a strict interpreter prompt, stops it from cutting itself off when new speech starts, and caps its memory. However, it is an assistant rather than a translator, so it may comment, skip lines or answer the dialogue. Conversational models also re-bill the conversation on every turn, which is where the 4-minute refresh saves the most money. Keep Live Translate unless testing shows a clear win.

## OpenAI Realtime

The original Live Dub path, unchanged in 0.3.0.

- **Continuous:** `gpt-realtime-translate`, $0.034 per minute of audio. The voice follows each speaker. It uses WebRTC, which compresses audio and smooths over network jitter.
- **Choose a voice:** `gpt-realtime-2.1` with Marin, Coral, Cedar or Ash. It bills per audio token ($32 per million in, $64 per million out), so roughly $0.06–0.08 per minute of dialogue.
- **Needs** a billed OpenAI API project with model access. OpenAI lists no free tier for `gpt-realtime-translate`.

## Local or hybrid pipeline (not built)

A Mac-only route with no per-minute cost:

1. **Speech to text:** Whisper (`whisper.cpp`, or MLX Whisper on Apple Silicon). Whisper can translate straight into English. Use `large-v3` or `medium` for that; the faster `turbo` model was not trained for translation.
2. **Translate (optional):** a local LLM through MLX or Ollama, for better phrasing than Whisper's built-in translation.
3. **Speak:** Kokoro, a small open voice model (Apache-2.0) with natural English voices.

- **Pros:** $0 per minute, audio never leaves the Mac, no API keys, works offline.
- **Cons:** each step waits for a whole phrase, so English lags roughly 3–6 seconds (estimate). There is one fixed voice rather than voice-following, the models need downloading, a helper app must run alongside Chrome, and quality depends on the local models.
- **Hybrid:** local Whisper and Kokoro with a cheap cloud text model for translation keeps cost near zero but has the same phrase-by-phrase delay.

Live Dub would need a new local connection to support this; it is not part of 0.3.0.

## Chrome Live Caption

Chrome on desktop can caption any audio playing in the browser, on device (`chrome://settings/accessibility` → **Live Caption**). Recent versions can also translate those captions for some languages.

- **Pros:** free, private, nothing to install, and it works next to Live Dub.
- **Cons:** text only, with no English voice. Language support and accuracy vary by Chrome version and platform.

It is a good free fallback, or a way to read along while Live Dub speaks.

## Sources

- Gemini Live Translate: https://ai.google.dev/gemini-api/docs/live-api/live-translate
- Gemini session limits: https://ai.google.dev/gemini-api/docs/live-api/session-management
- Gemini ephemeral tokens: https://ai.google.dev/gemini-api/docs/live-api/ephemeral-tokens
- Gemini pricing: https://ai.google.dev/gemini-api/docs/pricing
- Gemini API terms: https://ai.google.dev/gemini-api/terms
- OpenAI `gpt-realtime-translate`: https://developers.openai.com/api/docs/models/gpt-realtime-translate
- OpenAI `gpt-realtime-2.1`: https://developers.openai.com/api/docs/models/gpt-realtime-2.1
- OpenAI pricing: https://openai.com/api/pricing/
