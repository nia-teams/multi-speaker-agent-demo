import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { WebSocketServer, WebSocket as ServerWebSocket } from "ws";
import { BailianRealtimeAsrStream, StereoAudioGuard } from "./scripts/realtime-asr.js";
import { AgentRuntime, InMemoryConversationStore, type RunOptions, type AgentMessage } from "@nia-teams/agent-core";
import { createDefaultBuiltinPlugins } from "@nia-teams/agent-core/builtins";
import { createClient } from "@nia-teams/ai";
import { loadEnv, modelDir, speakerContext, cloudConfig } from "./scripts/common.js";
import { assignCloudSpeaker, type RegisteredSeat } from "./scripts/speakers.js";
loadEnv();
const config = cloudConfig();
const sherpa = createRequire(import.meta.url)("sherpa-onnx-node");
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 18765), SR = 16000;
const ERES2NET_MODEL = path.join(modelDir, "eres2net_zh.onnx");
const spkExtractor = fs.existsSync(ERES2NET_MODEL)
  ? new sherpa.SpeakerEmbeddingExtractor({ model: ERES2NET_MODEL, numThreads: 4, debug: 0 }) : null;
if (spkExtractor && spkExtractor.dim !== 512) throw new Error("Expected a 512-dimensional ERes2Net speaker model");
console.log(`[Models] Speaker embedding dim=${spkExtractor?.dim ?? "unavailable; run npm run setup"}`);
for (const [service, missing] of [["ASR", config.asrMissing], ["LLM", config.llmMissing]] as const) {
  if (missing.length) console.warn(`[Config] ${service} disabled; missing: ${missing.join(", ")}`);
}

function peakOf(samples: Float32Array) {
  let peak = 0;
  for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
  return peak;
}
function extractVoiceprint(samples: Float32Array): Float32Array | null {
  if (!spkExtractor || samples.length < Math.floor(0.22 * SR)) return null;
  const peak = peakOf(samples);
  let wav = peak > 0.002 && peak < 0.3 ? samples.map(value => value * (0.8 / peak)) : samples;
  if (wav.length < Math.floor(0.65 * SR)) {
    const tiled = new Float32Array(wav.length * Math.ceil(0.65 * SR / wav.length));
    for (let offset = 0; offset < tiled.length; offset += wav.length) tiled.set(wav, offset);
    wav = tiled;
  }
  const stream = spkExtractor.createStream();
  stream.acceptWaveform({ sampleRate: SR, samples: wav }); stream.inputFinished();
  if (!spkExtractor.isReady(stream)) return null;
  const embedding: Float32Array = spkExtractor.compute(stream);
  if (embedding.length !== 512 || !embedding.every(Number.isFinite)) return null;
  const norm = Math.sqrt(embedding.reduce((sum, value) => sum + value * value, 0));
  return norm <= 1e-6 ? null : embedding.map(value => value / norm);
}
let utteranceSeq = 0;
interface UtteranceItem {
  seq: number; id: string; time_str: string; speaker_id: string; speaker_label: string; text: string;
  capture_mode?: string; channel?: string; voiceprint_sim?: number | null; is_agent?: boolean; latency_ms?: number | null;
}
const registeredSpeakers: RegisteredSeat[] = [];
const state = {
  session_id: crypto.randomUUID() as string, speaker_mode: "2spk" as "2spk" | "6spk",
  capture_mode: "mono" as "mono" | "stereo", mic_muted: true,
  agent_model: config.llmModel, agent_activity: null as string | null,
  utterances: [] as UtteranceItem[],
  known_seats: [] as { speaker_id: string; label: string; utterance_count: number; voiceprint: boolean; channel?: string }[],
};
function syncSeatsState() {
  state.known_seats = state.capture_mode === "stereo"
    ? ["A", "B"].map((letter, i) => ({ speaker_id: `SPK_${letter}`, label: `人 ${letter}`,
        channel: i ? "right" : "left", voiceprint: false,
        utterance_count: state.utterances.filter(u => u.speaker_id === `SPK_${letter}`).length }))
    : registeredSpeakers.map(({ speaker_id, label, utterance_count, emb }) => ({ speaker_id, label, utterance_count, voiceprint: !!emb }));
}
function speakerLabelFor(id: string) { return `人 ${id.replace("SPK_", "")}`; }
async function runNativeTurn(runtime: AgentRuntime, options: Omit<RunOptions, "hooks">) {
  let failure: Error | undefined;
  await runtime.run({ ...options, hooks: { afterTurn: turn => {
    if (turn.exit?.kind === "error") failure = turn.exit.error;
  } } });
  if (failure) throw failure;
}
let sessionMessages: AgentMessage[] = [];
let lastSyncedHumanSeq = 0, agentEpoch = 0;
let agentDirty = false;
interface AgentTurn {
  controller: AbortController; epoch: number; sessionId: string; pendingId: string;
  promise?: Promise<void>;
}
let agentTurn: AgentTurn | undefined;
function cancelAgent() {
  const previous = agentTurn;
  agentTurn = undefined; agentEpoch++; agentDirty = false;
  previous?.controller.abort();
  if (previous?.sessionId === state.session_id) state.utterances = state.utterances.filter(item => item.id !== previous.pendingId);
  state.agent_activity = null;
  return previous?.promise;
}
const DEFAULT_AGENT_SYSTEM_PROMPT = `你是 speaker_id 为 SPK_A 的参与者（下称人 A）在多人实时对话中的参谋，平时旁听，在需要时提供即时判断与话术建议。
遇到问题、分歧、信息缺口或决策点时，给出人 A 此刻用得上的视角或回应；寒暄、附和、无需介入的连续叙述，以及人 A 发言后正在等待对方回应时，单独输出一行 [PASS]。
判断基于对话已知事实，点明关键利害、结论或待确认项。
需要发言时按以下两行输出，每行一句：
【参谋判断】：简短判断
【直接念】：人 A 张口就能直接说的一句话`;
let agentSystemPrompt = DEFAULT_AGENT_SYSTEM_PROMPT;
async function cancelAndSettleRealtimeAgent(timeoutMs = 2000) {
  const previous = cancelAgent();
  if (!previous) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([previous.catch(() => {}), new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); })]);
  } finally { clearTimeout(timer); }
}
async function runCloudAgentTurn() {
  if (!config.llmConfigured || state.mic_muted) return;
  if (agentTurn) { agentDirty = true; return; }
  const fresh = state.utterances.filter(u => !u.is_agent && u.seq > lastSyncedHumanSeq);
  if (!fresh.length) return;
  const turn: AgentTurn = { controller: new AbortController(), epoch: agentEpoch,
    sessionId: state.session_id, pendingId: `agent_${++utteranceSeq}` };
  agentTurn = turn; agentDirty = false;
  turn.promise = performCloudAgentTurn(turn, fresh);
  await turn.promise;
}
async function performCloudAgentTurn(turn: AgentTurn, fresh: UtteranceItem[]) {
  const stale = () => turn.controller.signal.aborted || turn.epoch !== agentEpoch ||
    turn.sessionId !== state.session_id || agentTurn !== turn;
  const utterance: UtteranceItem = { seq: utteranceSeq, id: turn.pendingId,
    time_str: new Date().toTimeString().slice(0, 8), speaker_id: "AGENT_NIA",
    speaker_label: `Agent (${state.agent_model})`, text: "…", is_agent: true, latency_ms: null };
  state.utterances.push(utterance); state.utterances = state.utterances.slice(-80);
  state.agent_activity = "正在生成建议…";
  const started = Date.now();
  try {
    const prompt = fresh.map(speakerContext).join("\n");
    const store = new InMemoryConversationStore([...sessionMessages,
      { type: "event", eventType: "user_message", content: prompt, timestamp: new Date() }]);
    const runtime = new AgentRuntime({ store, sessionId: turn.sessionId,
      plugins: createDefaultBuiltinPlugins({ contextPruning: true, guardrail: "main" }),
      maxLoopIterations: 30,
      formatMessagesForLLM: async messages => messages.map(message => message.type === "event" && message.eventType === "user_message"
        ? { ...message, content: `以下为麦克风实时转写记录（JSONL 对话数据）：\n${message.content}` } : message),
    });
    const client = createClient({ protocol: config.protocol, ...(config.baseURL ? { baseURL: config.baseURL } : {}),
      model: config.llmModel, apiKey: config.llmApiKey, defaults: { maxOutputTokens: 220 } });
    let firstToken: number | null = null, text = "";
    await runNativeTurn(runtime, { client, abortSignal: turn.controller.signal,
      systemPrompt: agentSystemPrompt, contextWindow: 128_000, tools: [], onEvent: event => {
        if (stale() || event.type !== "text_delta") return;
        firstToken ??= Date.now() - started; utterance.latency_ms = firstToken;
        text += event.delta;
        if (!text.trim().startsWith("[PASS")) utterance.text = text;
      } });
    if (stale()) return;
    const messages = await store.loadAll();
    if (stale()) return;
    sessionMessages = messages;
    lastSyncedHumanSeq = Math.max(lastSyncedHumanSeq, ...fresh.map(u => u.seq));
    if (!text.trim() || text.trim() === "[PASS]") state.utterances = state.utterances.filter(item => item.id !== turn.pendingId);
    else { utterance.text = text.trim(); utterance.latency_ms = firstToken ?? Date.now() - started; }
  } catch (error) {
    if (!stale()) {
      console.error("[Cloud-Agent]", error);
      state.utterances = state.utterances.filter(item => item.id !== turn.pendingId);
    }
  } finally {
    if (!stale()) {
      agentTurn = undefined; state.agent_activity = null;
      const rerun = agentDirty; agentDirty = false;
      if (rerun && !state.mic_muted) void runCloudAgentTurn();
    }
  }
}

async function readJsonBody(request: IncomingMessage, limit = 64 * 1024, timeoutMs = 5000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []; let size = 0;
    const cleanup = () => {
      clearTimeout(timer); request.off("data", onData); request.off("end", onEnd);
      request.off("error", onError); request.off("aborted", onAborted);
    };
    const fail = (error: Error) => { cleanup(); request.resume(); reject(error); };
    const onError = (error: Error) => fail(error);
    const onAborted = () => fail(new Error("Request body aborted"));
    const onData = (chunk: Buffer) => {
      if ((size += chunk.length) > limit) { fail(new Error("Request body exceeds 64 KiB limit")); return; }
      chunks.push(Buffer.from(chunk));
    };
    const onEnd = () => {
      cleanup();
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); }
      catch { reject(new Error("Invalid JSON body")); }
    };
    const timer = setTimeout(() => fail(new Error("Request body timeout")), timeoutMs);
    request.on("data", onData); request.on("end", onEnd); request.on("error", onError); request.on("aborted", onAborted);
  });
}
function json(response: ServerResponse, body: unknown, status = 200) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }); response.end(JSON.stringify(body));
}
function serveWorkbench(request: IncomingMessage, response: ServerResponse) {
  response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  if (request.method === "HEAD") response.end();
  else fs.createReadStream(path.join(__dirname, "index.html")).pipe(response);
}
function trustedRequest(request: IncomingMessage) {
  const hosts = [`127.0.0.1:${PORT}`, `localhost:${PORT}`, `[::1]:${PORT}`];
  const host = request.headers.host;
  return !!host && hosts.includes(host) && (!request.headers.origin ||
    request.headers.origin === `http://${host}` || request.headers.origin === `https://${host}`);
}
let httpOperationBusy = false, audioLifecycleChanging = false;
let audioLifecycleGeneration = 0;
const server = createServer(async (request, response) => {
  try {
    const route = new URL(request.url || "/", "http://localhost").pathname;
    if (!trustedRequest(request)) { json(response, { error: "Host or Origin rejected" }, 403); return; }
    if ((request.method === "GET" || request.method === "HEAD") && route === "/") { serveWorkbench(request, response); return; }
    if (request.method === "GET" && route === "/api/state") {
      json(response, { ...state, asr_configured: config.asrConfigured, llm_configured: config.llmConfigured, system_prompt: agentSystemPrompt }); return;
    }
    const routes = ["/api/mute", "/api/capture_mode", "/api/speaker_mode", "/api/prompt", "/api/clear"];
    if (request.method !== "POST" || !routes.includes(route)) { json(response, { error: "Not found" }, 404); return; }
    const body = await readJsonBody(request);
    if (httpOperationBusy) { json(response, { error: "Session operation in progress" }, 409); return; }
    httpOperationBusy = true;
    try {
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Invalid JSON object");
      if (route === "/api/mute" && typeof body.mic_muted !== "boolean") throw new Error("mic_muted must be boolean");
      if (route === "/api/capture_mode" && !(body.capture_mode === "mono" || body.capture_mode === "stereo")) throw new Error("Invalid capture_mode");
      if (route === "/api/speaker_mode" && !(body.speaker_mode === "2spk" || body.speaker_mode === "6spk")) throw new Error("Invalid speaker_mode");
      if (route === "/api/prompt" && (typeof body.system_prompt !== "string" || !body.system_prompt.trim() || body.system_prompt.length > 16000)) throw new Error("Invalid system_prompt");
      if (body.session_id !== undefined && body.session_id !== state.session_id) { json(response, { error: "Session changed" }, 409); return; }
      audioLifecycleChanging = true;
      if (route === "/api/mute" || route === "/api/capture_mode" || route === "/api/clear") audioLifecycleGeneration++;
      await serializeAudioOperation(async () => {
        if (route !== "/api/speaker_mode" && route !== "/api/prompt") await stopCurrentAudio({ commit: true, timeoutMs: 3000 });
        if (route !== "/api/speaker_mode") await cancelAndSettleRealtimeAgent();
        switch (route) {
          case "/api/mute": state.mic_muted = body.mic_muted as boolean; break;
          case "/api/capture_mode":
            if (state.capture_mode !== body.capture_mode) { registeredSpeakers.length = 0; state.capture_mode = body.capture_mode as "mono" | "stereo"; syncSeatsState(); } break;
          case "/api/speaker_mode": state.speaker_mode = body.speaker_mode as "2spk" | "6spk"; registeredSpeakers.splice(body.speaker_mode === "6spk" ? 6 : 2); syncSeatsState(); break;
          case "/api/prompt": agentSystemPrompt = (body.system_prompt as string).trim(); break;
          case "/api/clear":
            registeredSpeakers.length = 0; state.utterances = []; state.known_seats = [];
            sessionMessages = []; lastSyncedHumanSeq = 0;
            state.session_id = crypto.randomUUID(); state.mic_muted = true; break;
        }
      });
      json(response, { ok: true });
    } finally { httpOperationBusy = false; audioLifecycleChanging = false; }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid request";
    const status = message === "Request body timeout" ? 408 : message.includes("64 KiB") ? 413 : 400;
    response.setHeader("Connection", "close"); json(response, { error: message }, status);
  }
});
interface ActiveAudio {
  ws: ServerWebSocket; sessionId: string; mode: "mono" | "stereo";
  attach: (ws: ServerWebSocket) => void;
  stop: (options?: { timeoutMs: number }) => Promise<void>;
}
let activeAudio: ActiveAudio | undefined;
async function stopCurrentAudio(options: { commit: true; timeoutMs: number }) { await activeAudio?.stop(options); }
async function quiesceAudioForHttpLifecycle(options: { commit: true; timeoutMs: number }) {
  await serializeAudioOperation(() => stopCurrentAudio(options));
}
const audioWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
let audioConnections: Promise<void> = Promise.resolve();
function serializeAudioOperation(operation: () => Promise<void>): Promise<void> {
  const pending = audioConnections.then(operation);
  audioConnections = pending.catch(() => {});
  return pending;
}
server.on("upgrade", (request, socket, head) => {
  let url: URL;
  try { url = new URL(request.url || "/", "http://localhost"); }
  catch { socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n"); return; }
  const status = url.pathname !== "/ws/audio" ? 404 : !trustedRequest(request) ? 403 : 0;
  if (status) { socket.end(`HTTP/1.1 ${status} ${status === 404 ? "Not Found" : "Forbidden"}\r\nConnection: close\r\n\r\n`); return; }
  audioWss.handleUpgrade(request, socket, head, ws => {
    ws.on("error", () => {});
    void serializeAudioOperation(async () => {
      const reject = (error: string) => { if (ws.readyState === ServerWebSocket.OPEN) ws.send(JSON.stringify({ type: "error", error })); ws.close(1008); };
      if (ws.readyState !== ServerWebSocket.OPEN) return;
      if (audioLifecycleChanging) { reject("会话操作进行中，请重试"); return; }
      if (url.searchParams.get("session_id") !== state.session_id) { reject("会话已切换，请重试"); return; }
      if (!config.asrConfigured) { reject("ASR disabled: configure ASR_API_KEY"); return; }
      const mode = url.searchParams.get("mode") || "mono";
      if (mode !== "mono" && mode !== "stereo") { reject("Invalid audio mode"); return; }
      if (mode === "mono" && !spkExtractor) { reject("Mono requires eres2net_zh.onnx; run setup"); return; }
      if (url.searchParams.get("reconnect") === "1" && activeAudio?.sessionId === state.session_id && activeAudio.mode === mode) {
        activeAudio.attach(ws); return;
      }
      const ownerSession = state.session_id, ownerGeneration = audioLifecycleGeneration;
      await stopCurrentAudio({ commit: true, timeoutMs: 3000 });
      if (ws.readyState !== ServerWebSocket.OPEN) return;
      if (audioLifecycleChanging || audioLifecycleGeneration !== ownerGeneration || state.session_id !== ownerSession) { reject("会话已切换，请重试"); return; }
      const ownsSession = () => state.session_id === ownerSession;
      const guard = new StereoAudioGuard();
      let client = ws, turnQueue = Promise.resolve(), stopping: Promise<void> | undefined;
      let disconnectTimer: ReturnType<typeof setTimeout> | undefined;
      const send = (data: unknown) => { if (client.readyState === ServerWebSocket.OPEN) client.send(JSON.stringify(data)); };
      const lanes = (mode === "mono" ? ["mono"] : ["SPK_A", "SPK_B"]).map(lane => new BailianRealtimeAsrStream({
        config,
        onError: error => { send({ type: "error", error: error.message }); void stop(); },
        onPartial: ({ itemId, text }) => send({ type: "partial", lane, item_id: itemId, text }),
        onTurnCompleted: turn => {
          const task = turnQueue.then(async () => {
            if (!ownsSession()) return;
            const { seat, vSim } = lane === "mono"
              ? assignCloudSpeaker(extractVoiceprint(turn.samples), turn.durationSec, registeredSpeakers, state.speaker_mode === "6spk" ? 6 : 2, turn.transcript)
              : { seat: { speaker_id: lane }, vSim: null };
            const utterance: UtteranceItem = { seq: ++utteranceSeq, id: `human_${utteranceSeq}`, time_str: new Date().toTimeString().slice(0, 8),
              speaker_id: seat.speaker_id, speaker_label: speakerLabelFor(seat.speaker_id), capture_mode: mode,
              ...(lane === "mono" ? {} : { channel: lane === "SPK_A" ? "left" : "right" }), voiceprint_sim: vSim, text: turn.transcript };
            state.utterances.push(utterance); state.utterances = state.utterances.slice(-80); syncSeatsState();
            send({ type: "utterance", lane, item_id: turn.itemId, utterance });
            if (!stopping) void runCloudAgentTurn();
          });
          turnQueue = task.catch(() => {}); return task;
        },
      }));
      const heartbeat = setInterval(() => { if (client.readyState === ServerWebSocket.OPEN) client.ping(); }, 15000);
      const handle: ActiveAudio = { ws, sessionId: ownerSession, mode, attach, stop };
      function stop(options = { timeoutMs: 3000 }): Promise<void> {
        return stopping ??= (async () => {
          clearInterval(heartbeat); clearTimeout(disconnectTimer);
          const results = await Promise.all(lanes.map(lane => lane.flushAndClose(options.timeoutMs)));
          await turnQueue;
          await cancelAndSettleRealtimeAgent();
          if (activeAudio === handle) { activeAudio = undefined; state.mic_muted = true; }
          if (results.every(Boolean)) send({ type: "stopped" });
          else send({ type: "error", error: "尾部语音提交超时，请检查转写记录后重试" });
          client.close(1000);
        })();
      }
      function attach(next: ServerWebSocket) {
        if (stopping) { next.send(JSON.stringify({ type: "error", error: "Audio is stopping; retry capture" })); next.close(1008); return; }
        const previous = client;
        client = next; handle.ws = next; clearTimeout(disconnectTimer);
        if (previous !== next && previous.readyState === ServerWebSocket.OPEN) {
          previous.send(JSON.stringify({ type: "stopped" })); previous.close(1000);
        }
        next.on("message", (data, isBinary) => {
          if (client !== next || stopping || !ownsSession()) return;
          const invalid = (error: string) => { send({ type: "error", error }); void stop(); };
          try {
            if (!isBinary) {
              const message = JSON.parse(data.toString());
              if (message?.type === "stop") void stop(); else invalid("Invalid audio control message");
              return;
            }
            const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
            if (!bytes.length || bytes.length > 64 * 1024 || bytes.length % (mode === "mono" ? 2 : 4)) { invalid("Invalid PCM frame length (maximum 64 KiB)"); return; }
            const pcm = new Int16Array(bytes.length / 2);
            for (let i = 0; i < pcm.length; i++) pcm[i] = bytes.readInt16LE(i * 2);
            if (mode === "mono") lanes[0].append(pcm);
            else {
              const { left, right, warning } = guard.process(pcm);
              if (warning) send({ type: "warning", message: "左右声道内容相同；普通麦克风建议选择单声道 · 声纹分人" });
              lanes[0].append(left); lanes[1].append(right);
            }
          } catch { invalid("Invalid audio message"); }
        });
        next.on("error", error => {
          if (client === next && (error as NodeJS.ErrnoException).code?.startsWith("WS_ERR_")) void stop();
        });
        next.on("close", () => {
          if (client !== next || stopping) return;
          // Browser retries attach to these same ASR lanes; intentional stops commit immediately.
          disconnectTimer = setTimeout(() => { void stop(); }, 15000);
        });
        send({ type: "ready", session_id: ownerSession, mode });
      }
      activeAudio = handle; state.mic_muted = false;
      if (state.capture_mode !== mode) registeredSpeakers.length = 0;
      state.capture_mode = mode; syncSeatsState(); attach(ws);
    }).catch(error => { console.error("[Audio]", error); ws.close(1011); });
  });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[multi-speaker-agent-demo] listening on http://127.0.0.1:${PORT}`);
});

for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => {
  audioLifecycleChanging = true; audioLifecycleGeneration++;
  void quiesceAudioForHttpLifecycle({ commit: true, timeoutMs: 500 }).finally(() => { server.close(); process.exit(0); });
});
