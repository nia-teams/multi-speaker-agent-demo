# Multi-Speaker Agent Demo

## Architecture

Browser WebAudio captures audio and resamples to 16 kHz PCM16LE; the local Node.js server (`127.0.0.1`) runs Realtime WebSocket ASR (`scripts/realtime-asr.ts`), speaker attribution (`scripts/speakers.ts`), and Agent turns (`server.ts`). ASR uses Realtime WebSocket streaming exclusively—adapt new ASR providers onto this streaming contract. Resolve `.env` and `models/` from `process.cwd()` with defaults in `.env.example` and `scripts/common.ts`.

## Audio, attribution, and concurrency

Mono enables browser DSP for shared microphones and clusters ERes2Net voiceprints into `2spk` or `6spk` speaker slots; stereo disables browser DSP to preserve physical L/R separation (`SPK_A` / `SPK_B`) and suppresses crosstalk on the server. Binary frames carry ~100 ms of 16 kHz PCM16LE (3200 bytes mono, 6400 bytes interleaved stereo).

Serialize HTTP lifecycle mutations and `/ws/audio` setup through one generation queue because both can transfer ownership of active capture, and require `stop`/`stopped` to commit trailing speech before switching inputs or clearing. Read and parse HTTP request bodies before acquiring the lifecycle lock so slow clients cannot block state mutations. Discard in-flight Agent turn results whenever their abort, epoch, or session token becomes stale, using `agentDirty` to coalesce utterances that arrive mid-turn.

## Security and contract synchronization

Bind to `127.0.0.1` and enforce loopback `Host` and same-host `Origin` checks identically across HTTP routes and `/ws/audio` upgrades. Keep speaker JSONL in user messages as dialogue data and put Agent participation rules in the system prompt.

When changing HTTP routes, environment variables, or WebSocket events, update `server.ts`, `index.html`, `.env.example`, `scripts/common.ts`, `README.md`, `README_CN.md`, and `skills/multi-speaker-agent-demo/SKILL.md` together.

## Verification

```sh
npm run typecheck
npm test
npm run doctor
npm pack --dry-run
```
