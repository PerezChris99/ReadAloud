# Reading intelligence

## Setup

Use a trusted restricted ReadAloud service. Copy the AI settings from apps/api/.env.example into the server environment/secret manager. Set READALOUD_AI_ENABLED=true and one or both provider keys. Obtain keys from Google AI Studio and Groq Console. The client needs only the ReadAloud URL and service token, never provider secrets.

Defaults: Gemini 3.1 Flash-Lite and Groq openai/gpt-oss-20b. Models and quotas are operator-configurable; confirm free-tier eligibility in the actual accounts. Keep billing disabled/free-only at provider level. The API cannot guarantee whether a provider account is on a paid plan. Default daily caps are 30 attempted calls per provider (UTC); production requires shared Redis for enforcement. Auto tries Gemini first and Groq if unavailable, including quota exhaustion; explicit provider selection does not switch providers. No paid-provider upgrade, tools, web grounding or automatic retry loop.

## Reader controls

Off: original reading, no AI calls. Natural: contextual pacing, no explanation. Simple: plain-language notes only where useful. Detailed: more context. The exact indexed sentence remains the narration; AI can change only a bounded rate multiplier. Installed/optional Azure voices remain the speech engines. AI is not itself a replacement TTS engine. Manual Analyse/Explain requests the current group of up to six sentences (3200 characters max), or the focused sentence if the group exceeds the cap. Automatic is separately opt-in: at most one request per 30 seconds and 12 per session, only during playback; no waiting on AI for playback. Notes are visually separate and can be listened to using a device voice without advancing the book. No persistent AI note cache. AI results can be wrong.

## Release checks — NOT RUN

- Confirm missing keys/disabled mode and invalid input fail cleanly without provider calls.
- Mock both providers, structured parsing, malformed output, safety refusal, timeout, fallback, explicit provider selection, daily cap, Redis outage, and oversized streamed responses.
- Verify both clients use the same validated contract, no provider keys in bundles, no AI traffic when off, no automatic traffic without opt-in, and no full-document submission.
- Verify mode/provider persistence, switching books/seeking during pending requests, cancellation, caption/source fidelity, explanation audio without position changes, and system/neural playback through AI outages.
- Confirm production free-tier-only settings, actual account/model availability, data-use/retention terms, privacy notice and quota limits. Gemini free-tier content may be used to improve products; do not send confidential books.
- Test Android, iOS and Windows on actual builds. No live calls or device tests were run during source implementation.

## Playback recovery

A failed neural speech request falls back to the device voice for the remainder of the current run. Pause cancels pending callbacks and resumes from the current sentence boundary. Changing voice or selecting/importing another book stops obsolete playback. Verify these flows on actual builds. Production API keys and free-tier eligibility still require operator configuration.

## First-use connection check

Enter the ReadAloud service URL and service access token in Reader settings, then select Check service connection. It verifies authenticated API configuration flags without submitting book content or making paid provider calls. A configured flag does not guarantee that a key, model or quota works; the final live-provider smoke test must still be run. Save preferences, import a document and enable your desired reading mode. Local reading requires no API account.


## Playback resilience follow-up

Neural API failures and decoded-audio playback errors fall back to the installed device voice for the current reading run. The current sentence is replayed rather than skipped; subsequent sentences stay on the fallback voice until playback is restarted. Desktop persists the automatic-assistance toggle alongside mode and provider. Mobile persists all three through the platform secure store. These UI/native event paths still require full app type-checks and device verification.
