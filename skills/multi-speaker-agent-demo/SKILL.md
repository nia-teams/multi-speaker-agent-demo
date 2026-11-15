---
name: multi-speaker-agent-demo
description: Run, integrate, or customize @nia-teams/multi-speaker-agent-demo for browser audio capture, multi-speaker transcription, speaker attribution, and live Agent suggestions.
---

`@nia-teams/multi-speaker-agent-demo` turns browser audio into attributed transcript turns and live Agent suggestions. Browser WebAudio captures microphone input and streams 16 kHz PCM16LE over `WS /ws/audio` to a local Node.js server (`127.0.0.1`), decoupling the Node process from host audio hardware. The server enforces loopback `Host` and same-host `Origin` checks for HTTP and WebSocket requests; it has no built-in user authentication.

## CLI and working directory

Run `npx @nia-teams/multi-speaker-agent-demo setup`, `npx @nia-teams/multi-speaker-agent-demo doctor`, or `npx @nia-teams/multi-speaker-agent-demo start` from the consumer project. The CLI resolves `.env` and `models/eres2net_zh.onnx` from `process.cwd()` so project state survives package upgrades and works with read-only `node_modules`. Setup creates configuration from `.env.example` and downloads and verifies the model. Mono speaker clustering requires the ONNX model; stereo attributes speakers by physical channel without it. Provider defaults are defined in `.env.example` and `scripts/common.ts`; optional `ASR_PROMPT` supplies an ASR vocabulary hint and is omitted upstream when empty.

## Audio and session protocol

Read `session_id` from `GET /api/state` and open `/ws/audio?session_id=<id>&mode=mono|stereo`. Send ~100 ms binary frames of 16 kHz PCM16LE (3200 bytes mono; 6400 bytes interleaved L/R stereo). Mono assigns the first detected speaker to `SPK_A` (人 A). Mono enables browser `echoCancellation`, `noiseSuppression`, and `autoGainControl` for a shared mic; stereo disables all three so the browser does not mix or alter the independent L/R channels (`SPK_A` left, `SPK_B` right).

One process holds a single in-memory session shared across open browser tabs. In-progress text arrives as `partial` and completed speech as `utterance`. Send `{"type":"stop"}` and wait for `stopped` before switching inputs or calling `POST /api/clear` so active ASR streams flush trailing speech. Pass `reconnect=1` within 15 seconds to reattach to active ASR streams; `POST /api/clear` rotates `session_id` and resets speaker slots and conversation history. `server.ts` and `index.html` define the HTTP and WebSocket contracts.

## Customizing Agent suggestions

By default the Agent advises `SPK_A`. To adjust when or how the Agent speaks at runtime, update the Agent suggestion policy via `POST /api/prompt` (`{ "system_prompt": "..." }`) or edit `DEFAULT_AGENT_SYSTEM_PROMPT` in `server.ts` for persistent defaults. The Agent replies `[PASS]` to stay silent; the UI hides these turns. Put behavioral rules in the system prompt; speaker transcript JSONL is passed as user-turn dialogue data.
