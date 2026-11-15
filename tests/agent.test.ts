import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import vm from 'node:vm';
import test from 'node:test';
import ts from 'typescript';
import { AgentRuntime, InMemoryConversationStore } from '@nia-teams/agent-core';
import { createDefaultBuiltinPlugins } from '@nia-teams/agent-core/builtins';
import { createClient } from '@nia-teams/ai';
import { speakerContext, cloudConfig } from '../scripts/common.js';

test('current agent loop streams replies, suppresses PASS and respects mute', { timeout: 15000 }, async t => {
  let reply = '【直接念】：我们先确认交付风险吧。';
  const requests: { model: string; messages: { role: string; content: unknown }[] }[] = [];
  const llm = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body)); res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunk = { id: 'generated', object: 'chat.completion.chunk', created: 1, model: 'qwen-flash',
      choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: "stop" }] };
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  });
  t.after(() => new Promise<void>(resolve => llm.close(() => resolve())));
  await new Promise<void>(resolve => llm.listen(0, '127.0.0.1', resolve));
  const { port } = llm.address() as import('node:net').AddressInfo;
  const source = fs.readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
  // Execute the current agent section, not a copy or a legacy HTTP entry point.
  const section = source.slice(source.indexOf('function speakerLabelFor'), source.indexOf('async function readJsonBody'));
  assert.match(section, /async function runCloudAgentTurn\(/);
  const state = { session_id: 'generated', mic_muted: true, agent_model: 'qwen-flash', agent_activity: null,
    utterances: [{ seq: 1, id: 'human', speaker_id: 'SPK_A', speaker_label: '人 A', text: '项目交付有什么风险？', is_agent: false, latency_ms: null as number | null }] };
  const errors: unknown[] = [];
  const code = ts.transpileModule(section + '\n({ runCloudAgentTurn, cancelAgent });', {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  const agent = vm.runInNewContext(code, { state, AbortController, setTimeout, clearTimeout, AgentRuntime, InMemoryConversationStore, createDefaultBuiltinPlugins,
    utteranceSeq: 1, createClient, speakerContext, config: cloudConfig({ LLM_MODEL: ' qwen-flash ', LLM_API_KEY: 'generated-token', LLM_PROTOCOL: 'openai-completions', LLM_BASE_URL: `http://127.0.0.1:${port}/v1` }), console: { error: (...args: unknown[]) => errors.push(args) },
    process: { env: { LLM_API_KEY: 'generated-token', LLM_BASE_URL: `http://127.0.0.1:${port}/v1` } },
  }) as { runCloudAgentTurn(): Promise<void> };
  await agent.runCloudAgentTurn(); assert.equal(requests.length, 0);
  state.mic_muted = false; await agent.runCloudAgentTurn();
  assert.equal(requests.length, 1); assert.equal(requests[0].model, 'qwen-flash');
  const user = requests[0].messages.find(message => message.role === 'user'); assert.ok(user);
  assert.match(JSON.stringify(user.content), /以下为麦克风实时转写记录（JSONL 对话数据）：/);
  assert.match(JSON.stringify(user.content), /SPK_A/);
  assert.doesNotMatch(JSON.stringify(user.content), /speaker_label|capture_mode|channel|voiceprint_sim/);
  const policy=JSON.stringify(requests[0].messages.filter(message=>message.role==='system'));
  assert.match(policy,/speaker_id 为 SPK_A/);assert.match(policy,/信息缺口或决策点/);
  assert.match(policy,/判断基于对话已知事实，点明关键利害、结论或待确认项/);assert.match(policy,/张口就能直接说的一句话/);
  assert.doesNotMatch(policy,/麦克风实时转写记录/);
  assert.ok(requests[0].messages.filter(message => message.role === 'system').every(message => !JSON.stringify(message.content).includes('项目交付有什么风险')));
  const assistant = state.utterances.find(item => item.is_agent); assert.ok(assistant);
  assert.equal(assistant.text, reply); assert.equal(typeof assistant.latency_ms, 'number');
  assert.equal(state.agent_activity, null);
  reply = '[PASS]'; state.utterances.push({ ...state.utterances[0], seq: 3, id: 'human2' }); await agent.runCloudAgentTurn();
  assert.equal(requests.length, 2); assert.equal(state.utterances.filter(item => item.is_agent).length, 1);
  assert.equal(state.agent_activity, null); assert.deepEqual(errors, []);
  // More than 90 humans, interleaved with assistant replies, roll the 80-item UI window.
  reply = 'Generated reply';
  for (let i = 0; i < 100; i++) {
    const text = `New human utterance ${i}`;
    state.utterances.push({ ...state.utterances[0], seq: 10 + i * 2, id: `human-${i}`, text, is_agent: false });
    state.utterances = state.utterances.slice(-80);
    await agent.runCloudAgentTurn();
    assert.equal(requests.length, 3 + i);
    const users = requests.at(-1)!.messages.filter(message => message.role === 'user');
    const latest = JSON.stringify(users.at(-1)!.content);
    assert.match(latest, new RegExp(text));
    assert.equal((latest.match(/speaker_id/g) || []).length, 1, `turn ${i} must contain only one fresh transcript`);
  }
  await agent.runCloudAgentTurn(); assert.equal(requests.length, 102, 'no new speech means no repeated request');
  assert.equal(state.utterances.length, 80); assert.deepEqual(errors, []);
});

test('snapshot turns coalesce speech and cancelled/cleared late completions cannot mutate a newer turn',async()=>{
  const source=fs.readFileSync(new URL('../server.ts',import.meta.url),'utf8');
  const section=source.slice(source.indexOf('function speakerLabelFor'),source.indexOf('async function readJsonBody'));
  const runs:any[]=[];
  class DelayedRuntime {
    store:InMemoryConversationStore;
    constructor(options:any){this.store=options.store;}
    async run(options:any){
      let release!:()=>void,reject!:(error:Error)=>void;
      const done=new Promise<void>((resolve,no)=>{release=resolve;reject=no;});
      const run={options,store:this.store,release,reject};runs.push(run);
      await done;
      options.onEvent({type:'text_delta',delta:'late output'});
      await this.store.persist([{type:'assistant',content:[{type:'text',text:'late output'}]}] as any);
    }
  }
  const state:any={session_id:'first',mic_muted:false,agent_model:'qwen-flash',agent_activity:null,utterances:[]};
  const code=ts.transpileModule(section+`\n({runCloudAgentTurn,cancelAndSettleRealtimeAgent,get messages(){return sessionMessages},get synced(){return lastSyncedHumanSeq},clear(){cancelAgent();sessionMessages=[];lastSyncedHumanSeq=0;state.session_id='second';state.utterances=[];}})`,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.None}}).outputText;
  const agent=vm.runInNewContext(code,{state,utteranceSeq:0,AbortController,setTimeout,clearTimeout,AgentRuntime:DelayedRuntime,InMemoryConversationStore,createDefaultBuiltinPlugins,createClient:()=>({}),speakerContext,config:cloudConfig({LLM_API_KEY:'generated'}),console});
  const speech=(seq:number,text:string)=>state.utterances.push({seq,id:'human-'+seq,speaker_id:'SPK_A',speaker_label:'人 A',text});
  speech(1,'first speech');const first=agent.runCloudAgentTurn();
  speech(3,'concurrent speech');await agent.runCloudAgentTurn();assert.equal(runs.length,1);
  runs[0].release();await first;assert.equal(runs.length,2);
  assert.match(JSON.stringify(await runs[1].store.loadAll()),/concurrent speech/);
  assert.equal(agent.synced,1);runs[1].release();await new Promise(r=>setTimeout(r,0));assert.equal(agent.synced,3);
  speech(5,'cancelled speech');const old=agent.runCloudAgentTurn();assert.equal(runs.length,3);
  await agent.cancelAndSettleRealtimeAgent(1);assert.equal(runs[2].options.abortSignal.aborted,true);
  agent.clear();speech(1,'new session speech');const next=agent.runCloudAgentTurn();
  const before=JSON.stringify(state);runs[2].release();await old;
  assert.equal(JSON.stringify(state),before);assert.equal(agent.messages.length,0);assert.equal(agent.synced,0);
  assert.doesNotMatch(JSON.stringify(await runs[3].store.loadAll()),/cancelled speech|first speech|concurrent speech/);
  runs[3].release();await next;assert.equal(agent.synced,1);assert.equal(state.agent_activity,null);
  // A late rejected run is isolated just like a late successful run.
  speech(7,'cancelled error');const failing=agent.runCloudAgentTurn();await agent.cancelAndSettleRealtimeAgent(1);
  agent.clear();const cleared=JSON.stringify(state);runs[4].reject(new Error('late failure'));await failing;assert.equal(JSON.stringify(state),cleared);
});
