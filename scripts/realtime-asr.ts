import crypto from 'node:crypto';
import { createRealtimeWebSocket, type cloudConfig } from './common.js';

const SR = 16000, CAPACITY = SR * 120, PENDING_LIMIT = SR * 5;
export interface AsrTurn { itemId: string; transcript: string; samples: Float32Array; durationSec: number }
interface Options {
  config: ReturnType<typeof cloudConfig>;
  onPartial: (partial: { itemId: string; text: string }) => void;
  onTurnCompleted: (turn: AsrTurn) => Promise<void>;
  onError: (error: Error) => void;
}

/** One persistent upstream lane. Raw PCM and upstream sample coordinates share one bounded ring. */
export class BailianRealtimeAsrStream {
  private ws?: ReturnType<typeof createRealtimeWebSocket>;
  private ring = new Int16Array(CAPACITY);
  private samplesSent = 0;
  private retainedStart = 0;
  private completedEnd = 0;
  private items = new Map<string, { start?: number; end?: number }>();
  private replay?: Int16Array;
  private pending: Int16Array[] = [];
  private pendingSamples = 0;
  private ready = false;
  private closed = false;
  private stopping = false;
  private retries = 0;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private handshakeTimer?: ReturnType<typeof setTimeout>;
  private queue: Promise<void> = Promise.resolve();
  private finishResolve?: () => void;
  private finishConfirmed = false;
  private failed = false;
  private stopPromise?: Promise<boolean>;
  constructor(private options: Options) { this.connect(); }

  append(pcm: Int16Array) {
    if (this.closed || this.stopping || !pcm.length) return;
    if (!this.ready) {
      // A bounded handshake backlog; fail explicitly rather than silently dropping speech.
      if (this.pendingSamples + pcm.length > PENDING_LIMIT) { this.fail(new Error('ASR reconnect audio backlog exceeds 5 seconds')); return; }
      this.pending.push(pcm.slice()); this.pendingSamples += pcm.length;
    } else this.sendPcm(pcm);
  }
  private send(type: string, fields: Record<string, unknown> = {}) {
    this.ws?.send(JSON.stringify({ event_id: crypto.randomUUID(), type, ...fields }));
  }
  private sendPcm(pcm: Int16Array) {
    if (this.closed) return;
    for (let at = 0; at < pcm.length; at += 1600) {
      if (!this.ws || this.ws.bufferedAmount + Math.ceil(Math.min(1600, pcm.length - at) * 2 / 3) * 4 + 256 > 1024 * 1024) {
        this.fail(new Error('ASR upstream congestion: WebSocket send buffer exceeds 1 MiB')); return;
      }
      const frame = pcm.subarray(at, at + 1600), bytes = Buffer.alloc(frame.length * 2);
      let square = 0, peak = 0;
      for (const v of frame) { square += (v / 32768) ** 2; peak = Math.max(peak, Math.abs(v) / 32768); }
      const rms = Math.sqrt(square / frame.length);
      const gain = rms > 0.0015 && rms < 0.03 ? Math.min(4, 0.035 / rms, 0.85 / peak) : 1;
      for (let i = 0; i < frame.length; i++) {
        this.ring[(this.samplesSent + i) % CAPACITY] = frame[i];
        bytes.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(frame[i] * gain))), i * 2);
      }
      this.samplesSent += frame.length;
      this.retainedStart = Math.max(this.retainedStart, this.samplesSent - CAPACITY);
      this.send('input_audio_buffer.append', { audio: bytes.toString('base64') });
    }
  }
  private slice(start: number, end: number) {
    start = Math.max(this.retainedStart, Math.floor(start)); end = Math.min(this.samplesSent, Math.floor(end));
    const samples = new Float32Array(Math.max(0, end - start));
    for (let i = 0; i < samples.length; i++) samples[i] = this.ring[(start + i) % CAPACITY] / 32768;
    return samples;
  }
  private recordItem(itemId: string, timing: { start?: number; end?: number } = {}) {
    this.items.set(itemId, { ...this.items.get(itemId), ...timing });
    if (this.items.size > 32) {
      const oldest = this.items.keys().next().value!;
      this.items.delete(oldest); this.options.onPartial({ itemId: oldest, text: '' });
    }
  }
  private connect() {
    if (this.closed) return;
    const url = new URL(this.options.config.asrBaseUrl);
    if (!url.searchParams.has('model')) url.searchParams.set('model', this.options.config.asrModel);
    const ws = this.ws = createRealtimeWebSocket(url.href, this.options.config.asrApiKey);
    let disconnected = false;
    const lost = () => {
      if (disconnected || this.ws !== ws || this.closed) return;
      disconnected = true; this.ready = false; clearInterval(this.heartbeat); clearTimeout(this.handshakeTimer);
      try { ws.close(); } catch {}
      if (this.stopping) { this.finishResolve?.(); return; }
      // Replay uncompleted speech in the new connection's coordinate system, then handshake backlog.
      const start = Math.max(this.retainedStart, this.completedEnd, this.samplesSent - PENDING_LIMIT);
      const count = this.samplesSent - start;
      if (count > 0) {
        const previous = this.replay;
        const keep = Math.min(previous?.length || 0, PENDING_LIMIT - count);
        const replay = new Int16Array(keep + count);
        if (previous && keep) replay.set(previous.subarray(previous.length - keep));
        for (let i = 0; i < count; i++) replay[keep + i] = this.ring[(start + i) % CAPACITY];
        this.replay = replay;
      }
      for (const itemId of this.items.keys()) this.options.onPartial({ itemId, text: '' });
      this.samplesSent = this.retainedStart = this.completedEnd = 0; this.items.clear();
      if (++this.retries > 5) { this.fail(new Error('ASR WebSocket reconnect exhausted')); return; }
      this.retryTimer = setTimeout(() => this.connect(), [200, 600, 1500][Math.min(this.retries - 1, 2)]);
    };
    this.handshakeTimer = setTimeout(lost, 5000);
    ws.addEventListener('open', () => {
      if (this.closed || disconnected) return;
      this.heartbeat = setInterval(() => { if (this.ws === ws && ws.readyState === 1) ws.ping(); }, 15000);
      const transcription: Record<string, unknown> = {};
      if (this.options.config.asrLanguage) transcription.language = this.options.config.asrLanguage;
      if (this.options.config.asrPrompt) transcription.corpus = { text: this.options.config.asrPrompt };
      this.send('session.update', { session: {
        modalities: ['text'], input_audio_format: 'pcm', sample_rate: SR,
        input_audio_transcription: transcription,
        turn_detection: { type: 'server_vad', threshold: 0.2, silence_duration_ms: 800 },
      } });
    });
    ws.addEventListener('message', event => {
      if (this.ws !== ws || this.closed || disconnected) return;
      try {
        const msg = JSON.parse(String(event.data));
        const itemId = String(msg.item_id || '');
        switch (msg.type) {
          case 'session.updated': {
            clearTimeout(this.handshakeTimer); this.ready = true;
            const pending = this.pending; this.pending = []; this.pendingSamples = 0;
            const replay = this.replay; this.replay = undefined;
            if (replay) this.sendPcm(replay);
            for (const pcm of pending) this.sendPcm(pcm);
            if (this.stopping) this.sendFinish();
            break;
          }
          case 'input_audio_buffer.speech_started':
            this.recordItem(itemId, { start: msg.audio_start_ms }); break;
          case 'input_audio_buffer.speech_stopped':
            this.recordItem(itemId, { end: msg.audio_end_ms }); break;
          case 'conversation.item.input_audio_transcription.text':
            this.recordItem(itemId);
            this.options.onPartial({ itemId, text: (msg.text || '') + (msg.stash || '') }); break;
          case 'conversation.item.input_audio_transcription.completed': {
            this.retries = 0;
            const item = this.items.get(itemId);
            const start = item?.start === undefined ? this.completedEnd : Math.max(0, item.start - 120) * 16;
            const end = item?.end === undefined ? this.samplesSent : (item.end + 160) * 16;
            const samples = this.slice(start, end);
            this.completedEnd = Math.max(this.completedEnd, item?.end === undefined ? this.samplesSent : Math.min(this.samplesSent, item.end * 16));
            this.items.delete(itemId);
            this.retainedStart = Math.max(this.retainedStart, Math.min(this.samplesSent, ...[...this.items.values()].map(i => Math.max(0, (i.start ?? 0) - 120) * 16)) - SR * 3);
            const transcript = String(msg.transcript || '').trim();
            this.options.onPartial({ itemId, text: '' });
            if (/[\p{L}\p{N}]/u.test(transcript)) {
              this.queue = this.queue.then(() => this.options.onTurnCompleted({ itemId, transcript, samples, durationSec: samples.length / SR }))
                .catch(error => this.options.onError(error instanceof Error ? error : new Error(String(error))));
            }
            break;
          }
          case 'session.finished': this.finishConfirmed = true; this.finishResolve?.(); break;
          case 'error': case 'conversation.item.input_audio_transcription.failed':
            this.fail(new Error(msg.error?.message || 'ASR transcription failed')); break;
        }
      } catch (error) { this.fail(error instanceof Error ? error : new Error(String(error))); }
    });
    ws.addEventListener('close', lost); ws.addEventListener('error', lost);
  }
  private fail(error: Error) { this.failed = true; this.options.onError(error); this.dispose(); this.finishResolve?.(); }
  private sendFinish() { this.send('input_audio_buffer.commit'); this.send('session.finish'); }
  flushAndClose(timeoutMs = 3000): Promise<boolean> {
    return this.stopPromise ??= this.flush(timeoutMs);
  }
  private async flush(timeoutMs: number): Promise<boolean> {
    const noAudio = this.samplesSent === 0 && !this.pendingSamples && !this.replay;
    if (this.closed) { await this.queue; return this.finishConfirmed || (!this.failed && noAudio); }
    this.stopping = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finished = new Promise<void>(resolve => { this.finishResolve = resolve; });
    try {
      if (this.ready) this.sendFinish();
      await Promise.race([finished.then(async () => { await this.queue; }), new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); })]);
    } finally { clearTimeout(timer); this.dispose(); }
    // Already accepted turns must settle before the owning session can switch.
    await this.queue;
    return this.finishConfirmed || (!this.failed && noAudio);
  }
  private dispose() {
    this.closed = true; this.ready = false; clearInterval(this.heartbeat); clearTimeout(this.retryTimer); clearTimeout(this.handshakeTimer);
    this.replay = undefined; this.pending = []; this.pendingSamples = 0;
    try { this.ws?.close(); } catch {}
  }
}

/** Deterministic protection for explicitly selected physical split microphones. */
export class StereoAudioGuard {
  private duplicates = 0;
  private guarded = false;
  private independentRight = false;
  process(pcm: Int16Array) {
    const left = new Int16Array(pcm.length / 2), right = new Int16Array(pcm.length / 2);
    let l2 = 0, r2 = 0, lsum = 0, rsum = 0, cross = 0;
    for (let i = 0; i < left.length; i++) {
      const l = left[i] = pcm[2 * i], r = right[i] = pcm[2 * i + 1];
      l2 += l * l; r2 += r * r; lsum += l; rsum += r; cross += l * r;
    }
    const n = left.length || 1, rmsL = Math.sqrt(l2 / n) / 32768, rmsR = Math.sqrt(r2 / n) / 32768;
    const variance = Math.sqrt(Math.max(0, l2 - lsum * lsum / n) * Math.max(0, r2 - rsum * rsum / n));
    const corr = variance ? (cross - lsum * rsum / n) / variance : (l2 && l2 === r2 && cross === l2 ? 1 : 0);
    if (rmsR >= 2.2 * rmsL && rmsR >= 0.01 && corr < 0.65) {
      this.independentRight = true; this.guarded = false; this.duplicates = 0;
    }
    const ratio = rmsL / rmsR;
    const duplicate = Math.max(rmsL, rmsR) >= 0.008 && corr > 0.88 && ratio > 0.72 && ratio < 1.38;
    if (Math.max(rmsL, rmsR) >= 0.008) this.duplicates = duplicate ? this.duplicates + 1 : 0;
    const warning = !this.independentRight && !this.guarded && this.duplicates >= 15;
    if (warning) this.guarded = true;
    // Per-frame anti-echo applies immediately, but independent lapels can never stay latched off.
    if (this.guarded || (duplicate && !this.independentRight) || (rmsL >= 2.2 * rmsR && rmsL >= 0.008)) right.fill(0);
    else if (rmsR >= 2.2 * rmsL && rmsR >= 0.008) left.fill(0);
    return { left, right, warning };
  }
}
