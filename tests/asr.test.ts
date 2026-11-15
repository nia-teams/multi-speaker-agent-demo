import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { WebSocketServer, type WebSocket } from 'ws';
import { once } from 'node:events';
import { cloudConfig } from '../scripts/common.js';
import { BailianRealtimeAsrStream, StereoAudioGuard, type AsrTurn } from '../scripts/realtime-asr.js';

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => boolean) {
  for (let i = 0; i < 1000; i++) { if (check()) return; await wait(10); }
  assert.fail('timed out');
}
async function mock(t: TestContext, handler: (ws: WebSocket, msg: any, connection: number) => void) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  t.after(async () => { for (const client of server.clients) client.terminate(); await new Promise<void>(resolve => server.close(() => resolve())); });
  let connections = 0;
  server.on('connection', (ws, req) => {
    assert.equal(req.headers.authorization, 'Bearer generated');
    assert.equal(new URL(req.url!, 'http://localhost').searchParams.get('model'), 'qwen3-asr-flash-realtime');
    const connection = ++connections;
    ws.on('message', data => handler(ws, JSON.parse(data.toString()), connection));
  });
  return { server, config: cloudConfig({ ASR_BASE_URL: `ws://127.0.0.1:${(server.address() as any).port}/realtime`, ASR_API_KEY: 'generated' }) };
}
const emit = (ws: WebSocket, type: string, fields: object = {}) => ws.send(JSON.stringify({ type, ...fields }));

test('real DashScope WS mock: server_vad handshake, text + stash, exact raw slices, async serial queue and trailing commit', async t => {
  let upstream!: WebSocket, appended = 0;
  const commands: string[] = [], turns: AsrTurn[] = [], partials: string[] = [], errors: Error[] = [], order: string[] = [];
  const { config } = await mock(t, (ws, msg) => {
    commands.push(msg.type); upstream = ws;
    if (msg.type === 'session.update') {
      assert.deepEqual(msg.session, { modalities: ['text'], input_audio_format: 'pcm', sample_rate: 16000,
        input_audio_transcription: { language: 'zh' },
        turn_detection: { type: 'server_vad', threshold: 0.2, silence_duration_ms: 800 } });
      setTimeout(() => emit(ws, 'session.updated'), 30);
    }
    if (msg.type === 'input_audio_buffer.append') { const bytes = Buffer.from(msg.audio, 'base64'); assert.ok(bytes.length <= 3200); appended += bytes.length / 2; }
    if (msg.type === 'session.finish') {
      emit(ws, 'input_audio_buffer.speech_started', { item_id: 'tail', audio_start_ms: 700 });
      emit(ws, 'input_audio_buffer.speech_stopped', { item_id: 'tail', audio_end_ms: 900 });
      emit(ws, 'conversation.item.input_audio_transcription.completed', { item_id: 'tail', transcript: '尾句' });
      emit(ws, 'session.finished');
    }
  });
  const stream = new BailianRealtimeAsrStream({ config, onPartial: p => partials.push(p.text), onError: error => errors.push(error),
    onTurnCompleted: async turn => { order.push('start:' + turn.itemId); await wait(40); turns.push(turn); order.push('end:' + turn.itemId); } });
  const pcm = Int16Array.from({ length: 16000 }, (_, i) => (i % 2000) - 1000);
  stream.append(pcm); await until(() => appended === pcm.length);
  emit(upstream, 'input_audio_buffer.speech_started', { item_id: 'one', audio_start_ms: 200 });
  emit(upstream, 'conversation.item.input_audio_transcription.text', { item_id: 'one', text: '已经', stash: '听见' });
  emit(upstream, 'input_audio_buffer.speech_stopped', { item_id: 'one', audio_end_ms: 500 });
  emit(upstream, 'conversation.item.input_audio_transcription.completed', { item_id: 'one', transcript: '  第一段。  ' });
  emit(upstream, 'conversation.item.input_audio_transcription.completed', { item_id: 'punct', transcript: '。！？' });
  await until(() => partials.includes('已经听见'));
  assert.equal(partials[0], '已经听见');
  assert.equal(await stream.flushAndClose(), true);
  assert.deepEqual(commands.slice(-2), ['input_audio_buffer.commit', 'session.finish']); assert.deepEqual(errors, []);
  assert.deepEqual(order, ['start:one', 'end:one', 'start:tail', 'end:tail']);
  assert.equal(turns[0].transcript, '第一段。'); assert.equal(turns[0].samples.length, (660 - 80) * 16);
  assert.deepEqual(turns[0].samples, Float32Array.from(pcm.subarray(80 * 16, 660 * 16), v => v / 32768));
  assert.equal(turns[0].durationSec, 0.58); assert.equal(turns[1].transcript, '尾句');
});

test('unexpected upstream disconnect replays the last five seconds, buffers handshake PCM and resets coordinates', async t => {
  let first!: WebSocket, second!: WebSocket, receivedFirst = 0, readySecond = false;
  const replay: Buffer[] = [], turns: AsrTurn[] = [], errors: Error[] = [];
  const { config } = await mock(t, (ws, msg, connection) => {
    if (connection === 1) first = ws; else second = ws;
    if (msg.type === 'session.update') {
      assert.deepEqual(msg.session.input_audio_transcription, {});
      setTimeout(() => { emit(ws, 'session.updated'); if (connection === 2) readySecond = true; }, connection === 1 ? 0 : 100);
    }
    if (msg.type === 'input_audio_buffer.append') {
      if (connection === 1) receivedFirst += Buffer.from(msg.audio, 'base64').length;
      else replay.push(Buffer.from(msg.audio, 'base64'));
    }
    if (msg.type === 'session.finish') emit(ws, 'session.finished');
  });
  const stream = new BailianRealtimeAsrStream({ config: { ...config, asrLanguage: '' }, onPartial() {}, onError: error => errors.push(error), onTurnCompleted: async turn => { turns.push(turn); } });
  stream.append(new Int16Array(1600).fill(5000)); await until(() => receivedFirst === 3200);
  stream.append(new Int16Array(6 * 16000).fill(5000)); await until(() => receivedFirst === 195200);
  first.terminate(); await wait(60);
  stream.append(new Int16Array(1600).fill(6000));
  await until(() => readySecond && Buffer.concat(replay).length === 163200);
  const raw = Buffer.concat(replay); assert.equal(raw.readInt16LE(0), 5000); assert.equal(raw.readInt16LE(160000), 6000);
  emit(second, 'input_audio_buffer.speech_started', { item_id: 'new', audio_start_ms: 0 });
  emit(second, 'input_audio_buffer.speech_stopped', { item_id: 'new', audio_end_ms: 5100 });
  emit(second, 'conversation.item.input_audio_transcription.completed', { item_id: 'new', transcript: '重连仍然保留' });
  await until(() => turns.length === 1); await stream.flushAndClose();
  assert.equal(turns[0].samples.length, 81600); assert.equal(turns[0].samples[0], 5000 / 32768); assert.equal(turns[0].samples[80000], 6000 / 32768); assert.deepEqual(errors, []);
});

test('rolling raw PCM stays bounded to 120 seconds and missing timestamps slice since last completion', async t => {
  let received = 0, upstream!: WebSocket; const turns: AsrTurn[] = [];
  const { config } = await mock(t, (ws, msg) => {
    upstream = ws;
    if (msg.type === 'session.update') emit(ws, 'session.updated');
    if (msg.type === 'input_audio_buffer.append') received += Buffer.from(msg.audio, 'base64').length / 2;
    if (msg.type === 'session.finish') emit(ws, 'session.finished');
  });
  const stream = new BailianRealtimeAsrStream({ config, onPartial() {}, onError: error => assert.fail(error.message), onTurnCompleted: async turn => { turns.push(turn); } });
  await until(() => !!upstream); await wait(20);
  for (let i = 0; i < 121; i++) { stream.append(new Int16Array(16000).fill(5000)); await until(() => received === (i + 1) * 16000); }
  await until(() => received === 121 * 16000);
  emit(upstream, 'conversation.item.input_audio_transcription.completed', { item_id: 'fallback', transcript: '后续转写' });
  await until(() => turns.length === 1); assert.equal(turns[0].samples.length, 120 * 16000);
  await stream.flushAndClose();
});

test('stereo guard rejects duplicated channels from the first candidate, warns only at fifteen frames, and suppresses lapel bleed', () => {
  const guard = new StereoAudioGuard();
  const interleave = (a: number, b: number) => Int16Array.from({ length: 3200 }, (_, i) => Math.round(Math.sin(Math.floor(i / 2) / 13) * (i % 2 ? b : a)));
  for (let i = 0; i < 17; i++) { const result = guard.process(interleave(8000, 8000)); assert.equal(result.warning, i === 14); assert.ok(result.right.every(v => v === 0)); }
  const split = new StereoAudioGuard();
  const left = split.process(interleave(10000, 1000)); assert.ok(left.left.some(v => v !== 0)); assert.ok(left.right.every(v => v === 0));
  const right = split.process(interleave(1000, 10000)); assert.ok(right.right.some(v => v !== 0)); assert.ok(right.left.every(v => v === 0));
});

test('flush has a bounded upstream wait and initial handshake buffering fails visibly above five seconds', async t => {
  const errors: Error[] = [];
  const { config } = await mock(t, () => {});
  const stream = new BailianRealtimeAsrStream({ config, onPartial() {}, onError: error => errors.push(error), async onTurnCompleted() {} });
  const at = Date.now(); assert.equal(await stream.flushAndClose(40), true); assert.ok(Date.now() - at < 500);
  const overflow = new BailianRealtimeAsrStream({ config, onPartial() {}, onError: error => errors.push(error), async onTurnCompleted() {} });
  overflow.append(new Int16Array(80001)); await overflow.flushAndClose();
  assert.equal(errors.length, 1); assert.match(errors[0].message, /5 seconds/);
});

test('reconnect stops after five consecutive retries and emits one actionable failure', async t => {
  let connections = 0; const errors: Error[] = [];
  const { config } = await mock(t, (ws, msg) => { if (msg.type === 'session.update') { connections++; ws.terminate(); } });
  const stream = new BailianRealtimeAsrStream({ config, onPartial() {}, onError: error => errors.push(error), async onTurnCompleted() {} });
  await until(() => errors.length > 0); assert.equal(connections, 6); assert.equal(errors.length, 1); assert.match(errors[0].message, /reconnect exhausted/);
  await stream.flushAndClose();
});


test('wrapped >120s ring replays exact last-five-second sample order across consecutive failed handshakes', async t => {
  let first!: WebSocket, received = 0, firstReady = false;
  const recovered: Buffer[] = [], errors: Error[] = [];
  const pcm = Int16Array.from({ length: 121 * 16000 + 12345 }, (_, i) => 10000 + (i % 20000));
  const pending = new Int16Array(1600).fill(31000);
  const { config } = await mock(t, (ws, msg, connection) => {
    if (connection === 1) first = ws;
    if (msg.type === 'session.update') {
      if (connection === 2 || connection === 3) {
        if (connection === 3) stream.append(pending);
        ws.terminate();
      } else { emit(ws, 'session.updated'); if (connection === 1) firstReady = true; }
    }
    if (msg.type === 'input_audio_buffer.append') {
      if (connection === 1) received += Buffer.from(msg.audio, 'base64').length / 2;
      else recovered.push(Buffer.from(msg.audio, 'base64'));
    }
    if (msg.type === 'session.finish') emit(ws, 'session.finished');
  });
  const stream = new BailianRealtimeAsrStream({ config, onPartial() {}, onError: error => errors.push(error), async onTurnCompleted() {} });
  await until(() => firstReady); await wait(20);
  for (let offset = 0; offset < pcm.length; offset += 16000) { stream.append(pcm.subarray(offset, offset + 16000)); await until(() => received === Math.min(pcm.length, offset + 16000)); }
  await until(() => received === pcm.length); first.terminate();
  await until(() => Buffer.concat(recovered).length === (80000 + pending.length) * 2);
  const expected = new Int16Array(80000 + pending.length); expected.set(pcm.subarray(-80000)); expected.set(pending, 80000);
  const actual = Buffer.concat(recovered); assert.deepEqual(actual, Buffer.from(expected.buffer));
  await stream.flushAndClose(); assert.deepEqual(errors, []);
});

test('ASR item timing map is capped at 32 and completed captions clear even for evicted or unknown items', async t => {
  let upstream!: WebSocket, appended = false;
  const partials: { itemId: string; text: string }[] = [], turns: AsrTurn[] = [];
  const { config } = await mock(t, (ws, msg) => {
    upstream = ws;
    if (msg.type === 'session.update') emit(ws, 'session.updated');
    if (msg.type === 'input_audio_buffer.append') appended = true;
    if (msg.type === 'session.finish') emit(ws, 'session.finished');
  });
  const stream = new BailianRealtimeAsrStream({ config, onPartial: value => partials.push(value), onError: error => assert.fail(error.message), async onTurnCompleted(turn) { turns.push(turn); } });
  stream.append(new Int16Array(1600).fill(5000)); await until(() => appended);
  for (let i = 0; i < 40; i++) {
    emit(upstream, 'input_audio_buffer.speech_started', { item_id: `item_${i}`, audio_start_ms: i });
    emit(upstream, 'conversation.item.input_audio_transcription.text', { item_id: `item_${i}`, text: '字幕' });
  }
  await until(() => partials.filter(p => p.text).length === 40);
  assert.equal((stream as unknown as { items: Map<string, unknown> }).items.size, 32);
  const clears = partials.filter(p => p.itemId === 'item_0' && !p.text).length;
  emit(upstream, 'conversation.item.input_audio_transcription.completed', { item_id: 'item_0', transcript: '已经完成' });
  emit(upstream, 'conversation.item.input_audio_transcription.completed', { item_id: 'unknown', transcript: '。' });
  await until(() => turns.length === 1 && partials.some(p => p.itemId === 'unknown' && !p.text));
  assert.equal(partials.filter(p => p.itemId === 'item_0' && !p.text).length, clears + 1);
  await stream.flushAndClose();
});

test('stereo latching requires 15 consecutive duplicates, releases immediately for independent Right and never re-latches real lapels', () => {
  const duplicate = Int16Array.from({ length: 3200 }, (_, i) => Math.round(8000 * Math.sin(Math.floor(i / 2) / 13)));
  const independentRight = Int16Array.from({ length: 3200 }, (_, i) => Math.round(i % 2 ? 12000 * Math.sin(Math.floor(i / 2) / 13) : 1000 * Math.cos(Math.floor(i / 2) / 13)));
  const independentLeft = Int16Array.from({ length: 3200 }, (_, i) => Math.round(i % 2 ? 1000 * Math.cos(Math.floor(i / 2) / 13) : 12000 * Math.sin(Math.floor(i / 2) / 13)));
  const guard = new StereoAudioGuard();
  for (let i = 0; i < 14; i++) assert.equal(guard.process(duplicate).warning, false);
  guard.process(independentLeft);
  for (let i = 0; i < 14; i++) assert.equal(guard.process(duplicate).warning, false);
  assert.equal(guard.process(duplicate).warning, true);
  const right = guard.process(independentRight); assert.ok(right.right.some(v => v !== 0)); assert.ok(right.left.every(v => v === 0));
  for (let i = 0; i < 20; i++) {
    const laughter = guard.process(duplicate); assert.equal(laughter.warning, false); assert.ok(laughter.right.some(v => v !== 0));
  }
  const split = new StereoAudioGuard(); split.process(independentRight);
  for (let i = 0; i < 20; i++) assert.equal(split.process(duplicate).warning, false, 'prior independent right frames prohibit latching');
  const correlatedButDifferent = Int16Array.from({ length: 3200 }, (_, i) => {
    const t = Math.floor(i / 2) / 13;
    return Math.round(8000 * (i % 2 ? 0.87 * Math.sin(t) + Math.sqrt(1 - 0.87 ** 2) * Math.cos(t) : Math.sin(t)));
  });
  const cautious = new StereoAudioGuard();
  for (let i = 0; i < 20; i++) assert.equal(cautious.process(correlatedButDifferent).warning, false, 'correlation below 0.88 cannot latch');
});

test('upstream connection sends a WebSocket heartbeat every fifteen seconds',async t=>{
  let upstream!: WebSocket,pings=0;
  const {config}=await mock(t,(ws,msg)=>{upstream=ws;if(msg.type==='session.update'){ws.on('ping',()=>pings++);emit(ws,'session.updated');}if(msg.type==='session.finish')emit(ws,'session.finished');});
  t.mock.timers.enable({apis:['setInterval']});
  const stream=new BailianRealtimeAsrStream({config,onPartial(){},onError:error=>assert.fail(error.message),async onTurnCompleted(){}});
  await until(()=>!!upstream);t.mock.timers.tick(15000);await until(()=>pings===1);await stream.flushAndClose();
});

test('upstream congestion fails once before enqueueing more audio',async t=>{
  let appended=0,ready=false;const errors:Error[]=[];
  const {config}=await mock(t,(ws,msg)=>{if(msg.type==='session.update'){emit(ws,'session.updated');ready=true;}if(msg.type==='input_audio_buffer.append')appended++;});
  const stream=new BailianRealtimeAsrStream({config,onPartial(){},onError:e=>errors.push(e),async onTurnCompleted(){}});
  await until(()=>ready);await wait(20);
  const ws=(stream as unknown as {ws:WebSocket}).ws;
  Object.defineProperty(ws,'bufferedAmount',{get:()=>1024*1024});
  stream.append(new Int16Array(3200));stream.append(new Int16Array(1600));
  await stream.flushAndClose();assert.equal(errors.length,1);assert.match(errors[0].message,/congestion.*1 MiB/);assert.equal(appended,0);
});


test('configured ASR vocabulary hint is trimmed and sent as corpus text', async t => {
  let transcription: unknown;
  const { config } = await mock(t, (ws, msg) => {
    if (msg.type === 'session.update') {
      transcription = msg.session.input_audio_transcription;
      emit(ws, 'session.updated');
    }
    if (msg.type === 'session.finish') emit(ws, 'session.finished');
  });
  const asrPrompt = cloudConfig({ ASR_PROMPT: '  ERes2Net 项目术语  ' }).asrPrompt;
  const stream = new BailianRealtimeAsrStream({ config: { ...config, asrPrompt }, onPartial() {},
    onError(error) { assert.fail(error.message); }, onTurnCompleted: async () => {} });
  t.after(() => stream.flushAndClose());
  stream.append(new Int16Array(1600));
  await until(() => transcription !== undefined);
  assert.deepEqual(transcription, { language: 'zh', corpus: { text: 'ERes2Net 项目术语' } });
  await stream.flushAndClose();
});


test('flush rejects unconfirmed sent or buffered speech and preserves failure after disposal', async t => {
  for (const behavior of ['timeout', 'disconnect', 'error', 'never-ready'] as const) {
    await t.test(behavior, async t => {
      let appended = false, handshake = false;
      const { config } = await mock(t, (ws, msg) => {
        if (msg.type === 'session.update') {
          handshake = true;
          if (behavior !== 'never-ready') emit(ws, 'session.updated');
        }
        if (msg.type === 'input_audio_buffer.append') {
          appended = true;
          if (behavior === 'error') emit(ws, 'error', { error: { message: 'transcription failed' } });
        }
        if (msg.type === 'session.finish' && behavior === 'disconnect') ws.close();
      });
      const errors: Error[] = [];
      const stream = new BailianRealtimeAsrStream({ config, onPartial() {}, onError: e => errors.push(e), async onTurnCompleted() {} });
      stream.append(new Int16Array(1600).fill(5000));
      await until(() => behavior === 'never-ready' ? handshake : behavior === 'error' ? errors.length > 0 : appended);
      const stopped = stream.flushAndClose(40);
      assert.equal(stream.flushAndClose(40), stopped, 'repeated stop shares its confirmation result');
      assert.equal(await stopped, false);
    });
  }
});
