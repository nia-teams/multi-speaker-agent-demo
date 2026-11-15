import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { cloudConfig, modelDir, models, speakerContext } from '../scripts/common.js';
import { diagnose, checkModel } from '../scripts/doctor.js';
import { assignCloudSpeaker, type RegisteredSeat } from '../scripts/speakers.js';

test('single realtime config validates URLs and protocols, isolates credentials and omits empty language', () => {
  const c = cloudConfig({});
  assert.equal(c.baseURL, 'https://dashscope.aliyuncs.com/compatible-mode/v1');
  assert.equal(cloudConfig({ LLM_PROTOCOL: 'anthropic' }).baseURL, '');
  assert.equal(cloudConfig({ LLM_BASE_URL: '' }).baseURL, '');
  assert.equal(cloudConfig({ LLM_BASE_URL: ' https://example.org/v1 ' }).baseURL, 'https://example.org/v1');
  assert.equal(c.asrBaseUrl, 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime');
  assert.equal(c.asrModel, 'qwen3-asr-flash-realtime'); assert.equal(c.asrLanguage, 'zh');
  assert.deepEqual(c.asrMissing, ['ASR_API_KEY']); assert.deepEqual(c.llmMissing, ['LLM_API_KEY']);
  const key = cloudConfig({ ASR_API_KEY: ' generated ', ASR_LANGUAGE: '' });
  assert.equal(key.asrApiKey, 'generated'); assert.equal(key.llmApiKey, ''); assert.equal(key.asrLanguage, '');
  assert.throws(() => cloudConfig({ ASR_BASE_URL: 'https://example.org' }), /ASR_BASE_URL/);
  assert.throws(() => cloudConfig({ LLM_PROTOCOL: 'invalid' }), /LLM_PROTOCOL/);
  for (const protocol of ['openai-completions','openai-responses','anthropic','gemini']) assert.equal(cloudConfig({ LLM_PROTOCOL: protocol }).protocol, protocol);
  assert.deepEqual(JSON.parse(speakerContext({ speaker_id: 'SPK_A', text: 'hello' })), { speaker_id: 'SPK_A', text: 'hello' });
  assert.equal(c.asrPrompt, '');
  assert.equal(cloudConfig({ ASR_PROMPT: '  项目术语  ' }).asrPrompt, '项目术语');
  assert.equal(cloudConfig({ ASR_PROMPT: '   ' }).asrPrompt, '');
});

test('doctor checks the real pinned model, reports disabled credentials, and detects model damage', async t => {
  assert.equal(modelDir, path.resolve(process.cwd(), 'models'));
  const filename = path.join(modelDir, 'eres2net_zh.onnx');
  if (!fs.existsSync(filename)) { t.skip('npm run setup installs the speaker model'); return; }
  const model = fs.readFileSync(filename);
  assert.equal(model.length, models[0].bytes); assert.equal(createHash('sha256').update(model).digest('hex'), models[0].sha256);
  const checks = await diagnose(); assert.equal(checks.find(c => c.name === models[0].name)?.status, 'pass');
  const filenameBad = `/tmp/multi-speaker-check-${process.pid}.onnx`;
  try {
    const damaged = Buffer.from(model); damaged[0] ^= 255; fs.writeFileSync(filenameBad, damaged);
    assert.equal(checkModel(filenameBad, models[0]).status, 'fail');
  } finally { fs.rmSync(filenameBad, { force: true }); }
  assert.equal(checkModel(filenameBad, models[0]).status, 'fail');
});

test('512-dim calibrated splitting, caps, short-speech exclusion and centroid updates', () => {
  const emb = (similarity: number, axis=1) => { const v = new Float32Array(512); v[0]=similarity; v[axis]=Math.sqrt(1-similarity**2); return v; };
  const seats: RegisteredSeat[]=[];
  assert.equal(assignCloudSpeaker(emb(1),1,seats,2,'第一人发言').seat.label, '人 A');
  assert.equal(assignCloudSpeaker(emb(.681),1,seats,2,'同一声音').seat.speaker_id, 'SPK_A');
  assert.equal(assignCloudSpeaker(emb(.679),1,seats,2,'另一声音').seat.speaker_id, 'SPK_B');
  assignCloudSpeaker(emb(0,2),1,seats,2,'第三声音'); assert.equal(seats.length,2);
  const many: RegisteredSeat[]=[];
  assignCloudSpeaker(emb(1),1,many,6,'第一位发言'); assignCloudSpeaker(emb(0),1,many,6,'第二位发言');
  assert.equal(assignCloudSpeaker(emb(.521,2),1,many,6,'已有声音').seat.speaker_id,'SPK_A');
  assert.equal(assignCloudSpeaker(emb(.519,2),1,many,6,'第三位发言').seat.speaker_id,'SPK_C');
  for(let i=3;i<9;i++) assignCloudSpeaker(emb(0,i),1,many,6,'会议发言'); assert.equal(many.length,6);
  const single: RegisteredSeat[]=[]; assignCloudSpeaker(emb(1),1,single,1,'建档声音'); const original=single[0].emb;
  assignCloudSpeaker(emb(.719),1,single,1,'相似声音'); assert.equal(single[0].emb,original);
  assignCloudSpeaker(emb(.72),1,single,1,'相似声音'); assert.notEqual(single[0].emb,original);
  assert.ok(Math.abs(single[0].emb!.reduce((n,v)=>n+v*v,0)-1)<1e-6);
  const short: RegisteredSeat[]=[]; assignCloudSpeaker(emb(1),.5,short,6,'嗯'); assert.equal(short[0].emb,null);
});

test('doctor reports missing mono model as a warning and describes independent stereo availability',async()=>{
  const checks=await diagnose('/tmp/multi-speaker-model-directory-not-installed');
  const model=checks.find(c=>c.name==='eres2net_zh.onnx');assert.equal(model?.status,'warn');assert.match(model!.detail,/Mono.*disabled.*stereo.*available/);
});

test('package, CLI, and distributed skill share the finalized public identity',()=>{
  const pkg=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8'));
  assert.equal(pkg.name,'@nia-teams/multi-speaker-agent-demo');assert.equal(pkg.version,'0.1.0');
  assert.equal(pkg.description,'Browser-audio multi-speaker transcription, speaker attribution, and live Agent suggestions demo');
  assert.equal(pkg.repository.url,'https://github.com/nia-teams/multi-speaker-agent-demo.git');
  assert.deepEqual(pkg.bin,{'multi-speaker-agent-demo':'./scripts/cli.mjs'});
  const skill=fs.readFileSync(new URL('../skills/multi-speaker-agent-demo/SKILL.md',import.meta.url),'utf8');
  assert.match(skill,/name: multi-speaker-agent-demo/);
  assert.match(skill,/description: Run, integrate, or customize @nia-teams\/multi-speaker-agent-demo/);
  assert.match(skill,/live Agent suggestions/);
});
