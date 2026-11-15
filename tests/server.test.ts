import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';

const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(check: () => boolean | Promise<boolean>, detail = 'condition') {
  for (let i=0; i<500; i++) { if (await check()) return; await wait(10); }
  assert.fail(`Timed out: ${detail}`);
}
const emit = (ws: WebSocket, type: string, fields: object = {}) => ws.send(JSON.stringify({ type, ...fields }));
async function fixture(t: TestContext, configured = true, withoutModel = false) {
  const upstream = new WebSocketServer({ host: '127.0.0.1', port: 0 }); await once(upstream, 'listening');
  const lanes: { ws: WebSocket; samples: number; pcm: Buffer[]; commits: number }[] = [];
  let holdAudioFinish = false;
  const finishing: typeof lanes = [];
  const finishAudioLane = (lane: typeof lanes[number]) => {
    if (lane.samples) complete(lane, '尾部语音'); emit(lane.ws, 'session.finished');
  };
  upstream.on('connection', ws => {
    const lane = { ws, samples: 0, pcm: [] as Buffer[], commits: 0 }; lanes.push(lane);
    ws.on('message', data => {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'session.update') emit(ws, 'session.updated');
      if (msg.type === 'input_audio_buffer.append') { const pcm=Buffer.from(msg.audio,'base64'); lane.pcm.push(pcm); lane.samples += pcm.length/2; }
      if (msg.type === 'input_audio_buffer.commit') lane.commits++;
      if (msg.type === 'session.finish') { if (holdAudioFinish) finishing.push(lane); else finishAudioLane(lane); }
    });
  });
  let hold = false, aborted = 0;
  const requests: any[] = [], responses: http.ServerResponse[] = [];
  function finish(res: http.ServerResponse) { res.end('data: '+JSON.stringify({id:'generated',object:'chat.completion.chunk',created:1,model:'qwen-flash',choices:[{index:0,delta:{},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n'); }
  const llm=http.createServer(async (req,res) => {
    let body=''; for await (const c of req) body+=c; requests.push(JSON.parse(body));
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const chunk={ id:'generated',object:'chat.completion.chunk',created:1,model:'qwen-flash',choices:[{index:0,delta:{role:'assistant',content:'【参谋判断】：关注交付。\n【直接念】：先确认范围。'},finish_reason:null}] };
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    if (hold) { responses.push(res); res.on('close',()=>{ if (!res.writableEnded) aborted++; }); }
    else finish(res);
  });
  llm.listen(0,'127.0.0.1'); await once(llm,'listening');
  const reserve=net.createServer(); reserve.listen(0,'127.0.0.1'); await once(reserve,'listening'); const port=(reserve.address() as net.AddressInfo).port; await new Promise<void>(r=>reserve.close(()=>r()));
  let cwd=fileURLToPath(new URL('..',import.meta.url));
  if(withoutModel){
    const installed=fs.mkdtempSync(path.join(os.tmpdir(),'multi-speaker-no-model-'));
    for(const name of ['server.ts','index.html','package.json'])fs.copyFileSync(path.join(cwd,name),path.join(installed,name));
    for(const name of ['node_modules','scripts'])fs.symlinkSync(path.join(cwd,name),path.join(installed,name),'dir');
    t.after(()=>fs.rmSync(installed,{recursive:true,force:true}));cwd=installed;
  }
  const child=spawn(process.execPath,['--import','tsx','server.ts'],{cwd,env:{...process.env,PORT:String(port),ASR_BASE_URL:`ws://127.0.0.1:${(upstream.address() as net.AddressInfo).port}/realtime`,ASR_API_KEY:configured?'generated':'',LLM_PROTOCOL:'openai-completions',LLM_BASE_URL:`http://127.0.0.1:${(llm.address() as net.AddressInfo).port}/v1`,LLM_MODEL:'qwen-flash',LLM_API_KEY:'generated'},stdio:['ignore','pipe','pipe']});
  let output=''; child.stdout.on('data',c=>output+=c); child.stderr.on('data',c=>output+=c);
  t.after(async()=>{
    child.kill('SIGTERM'); await Promise.race([once(child,'exit'),wait(3000)]); if(child.exitCode===null) {child.kill('SIGKILL'); await once(child,'exit');}
    for(const ws of upstream.clients) ws.terminate(); for(const r of responses) r.destroy(); llm.closeAllConnections();
    await Promise.all([new Promise<void>(r=>upstream.close(()=>r())),new Promise<void>(r=>llm.close(()=>r()))]);
  });
  await until(()=>output.includes('listening on') || child.exitCode!==null,'server boot'); assert.equal(child.exitCode,null,output);
  const base=`http://127.0.0.1:${port}`;
  async function state() { return (await fetch(base+'/api/state')).json() as Promise<any>; }
  async function post(route:string,body:object) { const res=await fetch(base+route,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}); assert.equal(res.status,200,await res.text()); }
  async function connect(mode='mono',sid?:string,reconnect=false) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/audio?session_id=${sid || (await state()).session_id}&mode=${mode}${reconnect?'&reconnect=1':''}`);
    const messages:any[]=[]; ws.on('message',data=>messages.push(JSON.parse(data.toString()))); ws.on('error',()=>{});
    await until(()=>messages.some(m=>m.type==='ready'||m.type==='error'),'browser handshake'); return { ws,messages };
  }
  return {port,base,state,post,connect,lanes,requests,responses,finish,holdAudioFinish(value:boolean){holdAudioFinish=value;},finishAudio(){holdAudioFinish=false;for(const lane of finishing.splice(0))finishAudioLane(lane);},hold(v:boolean){hold=v;},aborted:()=>aborted,output:()=>output};
}
let turnSeq=0;
function complete(lane: { ws:WebSocket;samples:number }, text:string) {
  const item_id=`turn-${++turnSeq}`;
  emit(lane.ws,'input_audio_buffer.speech_started',{item_id,audio_start_ms:0});
  emit(lane.ws,'conversation.item.input_audio_transcription.text',{item_id,text:'正在',stash:'识别'});
  emit(lane.ws,'input_audio_buffer.speech_stopped',{item_id,audio_end_ms:lane.samples/16});
  emit(lane.ws,'conversation.item.input_audio_transcription.completed',{item_id,transcript:text});
}
function mono() {const b=Buffer.alloc(32000);for(let i=0;i<16000;i++)b.writeInt16LE(Math.round(10000*Math.sin(i/13)),i*2);return b;}
function stereo(right=false) {const b=Buffer.alloc(6400);for(let i=0;i<1600;i++){b.writeInt16LE(Math.round((right?500:10000)*Math.sin(i/13)),i*4);b.writeInt16LE(Math.round((right?10000:500)*Math.cos(i/17)),i*4+2);}return b;}

test('HTTP and upgrade share Host/Origin enforcement; validation is explicit', {timeout:15000}, async t=>{
  const f=await fixture(t);
  async function request(path:string,headers:Record<string,string>={},method='GET',body?:string){return new Promise<number>((resolve,reject)=>{const req=http.request(f.base+path,{method,headers},res=>{res.resume();resolve(res.statusCode!);});req.on('error',reject);req.end(body);});}
  assert.equal(await request('/api/state',{Host:'untrusted.invalid'}),403);
  for (const host of [`127.0.0.1:${f.port}`, `localhost:${f.port}`, `[::1]:${f.port}`]) {
    assert.equal(await request('/api/state',{Host:host,Origin:`http://${host}`}),200);
  }
  assert.equal(await request('/api/state',{Origin:'https://evil.invalid'}),403);
  assert.equal(await request('/api/state',{Host:`localhost:${f.port}`,Origin:`http://127.0.0.1:${f.port}`}),403);
  assert.equal(await request('/api/mute',{},'POST','{invalid'),400);
  assert.equal(await request('/api/mute',{Origin:'https://evil.invalid'},'POST','{"mic_muted":true}'),403);
  assert.equal(await request('/api/mute',{},'POST','{"mic_muted":"yes"}'),400);
  assert.equal(await request('/missing'),404);
  for(const headers of [{Host:'bad.invalid'},{Origin:'https://evil.invalid'}]) {
    const ws=new WebSocket(`ws://127.0.0.1:${f.port}/ws/audio`,{headers}); ws.on('error',()=>{});
    const [,response]=await once(ws,'unexpected-response'); assert.equal(response.statusCode,403); response.resume(); ws.terminate();
  }
  assert.match(await (await fetch(f.base)).text(),/micDeviceSelect/);
});

test('mono real model, 2spk/6spk state, partials, trailing commit and clear epoch', {timeout:20000},async t=>{
  if(!fs.existsSync(new URL('../models/eres2net_zh.onnx',import.meta.url))) {t.skip('npm run setup');return;}
  const f=await fixture(t);
  for(const mode of ['2spk','6spk']) {
    await f.post('/api/speaker_mode',{speaker_mode:mode});
    const previousLanes=f.lanes.length; const c=await f.connect(); assert.ok(c.messages.some(m=>m.type==='ready'));
    c.ws.send(mono()); await until(()=>f.lanes.length>previousLanes&&f.lanes.at(-1)!.samples===16000);
    complete(f.lanes.at(-1)!,'项目范围是什么？');
    await until(()=>c.messages.some(m=>m.type==='utterance'));
    assert.ok(c.messages.some(m=>m.type==='partial'&&m.text==='正在识别'));
    const u=c.messages.find(m=>m.type==='utterance').utterance; assert.equal(u.speaker_id,'SPK_A'); assert.equal(u.capture_mode,'mono'); assert.equal(u.speaker_label,'人 A');
    assert.equal((await f.state()).speaker_mode,mode);
    c.ws.send(JSON.stringify({type:'stop'})); await until(()=>c.messages.some(m=>m.type==='stopped'));
    assert.ok(c.messages.some(m=>m.type==='utterance'&&m.utterance.text==='尾部语音')); assert.equal(f.lanes.at(-1)!.commits,1);
    const state=await f.state(); assert.equal(state.known_seats.length,1); assert.equal(state.known_seats[0].voiceprint,true);
    await f.post('/api/clear',{}); const next=await f.state(); assert.notEqual(next.session_id,state.session_id); assert.deepEqual(next.utterances,[]);assert.deepEqual(next.known_seats,[]);
  }
});

test('stereo routes independent L/R streams and coalesces utterances arriving during LLM streaming', {timeout:20000}, async t=>{
  const f=await fixture(t); f.hold(true); const c=await f.connect('stereo');
  c.ws.send(stereo()); c.ws.send(stereo(true));
  await until(()=>f.lanes.length===2&&f.lanes.every(l=>l.samples===3200));
  const left=Buffer.concat(f.lanes[0].pcm),right=Buffer.concat(f.lanes[1].pcm);
  assert.ok(left.subarray(0,3200).some(v=>v!==0)); assert.ok(left.subarray(3200).every(v=>v===0));
  assert.ok(right.subarray(0,3200).every(v=>v===0)); assert.ok(right.subarray(3200).some(v=>v!==0));
  complete(f.lanes[0],'第一段实质问题'); await until(()=>f.requests.length===1);
  complete(f.lanes[1],'第二段增量问题'); await until(()=>c.messages.filter(m=>m.type==='utterance').length===2);
  f.hold(false); f.finish(f.responses[0]); await until(()=>f.requests.length>=2);
  assert.match(JSON.stringify(f.requests),/第二段增量问题/);
  const utterances=c.messages.filter(m=>m.type==='utterance').map(m=>m.utterance);
  assert.deepEqual(utterances.map(u=>[u.speaker_id,u.channel]),[['SPK_A','left'],['SPK_B','right']]);
  await until(async()=>!(await f.state()).agent_activity);
  assert.ok((await f.state()).utterances.some((u:any)=>u.is_agent&&u.text.includes('【直接念】')));
  await f.post('/api/capture_mode',{capture_mode:'mono'}); assert.equal((await f.state()).capture_mode,'mono');
});

test('mute and clear abort in-flight agent streams and preserve lifecycle boundaries', {timeout:20000},async t=>{
  const f=await fixture(t);f.hold(true);
  for(const route of ['/api/mute','/api/clear']) {
    const c=await f.connect('stereo');c.ws.send(stereo());await until(()=>f.lanes.length>=2&&f.lanes.at(-2)!.samples>0);
    const before=f.requests.length;complete(f.lanes.at(-2)!,'需要推进的决策');await until(()=>f.requests.length>before);
    const aborts=f.aborted();await f.post(route,route==='/api/mute'?{mic_muted:true}:{});
    await until(()=>f.aborted()>aborts,'LLM request aborted'); assert.equal((await f.state()).agent_activity,null);assert.equal((await f.state()).mic_muted,true);
    assert.ok(c.messages.some(m=>m.type==='stopped'));
  }
});

test('missing ASR credential keeps server available and rejects live input clearly', {timeout:15000},async t=>{
  const f=await fixture(t,false);assert.equal((await f.state()).asr_configured,false);
  const c=await f.connect('stereo');assert.match(c.messages.find(m=>m.type==='error').error,/ASR_API_KEY/);
});

test('slow JSON bodies do not lock controls; timeout and 64 KiB limit are enforced', {timeout:15000}, async t=>{
  const f=await fixture(t);
  let slowStatus=0;
  const slow=http.request(f.base+'/api/prompt',{method:'POST',headers:{'Content-Type':'application/json'}},res=>{slowStatus=res.statusCode!;res.resume();});
  slow.on('error',()=>{});t.after(()=>slow.destroy());slow.write('{"system_prompt":"');
  const began=Date.now();await f.post('/api/mute',{mic_muted:true});assert.ok(Date.now()-began<2000);
  await f.post('/api/speaker_mode',{speaker_mode:'6spk'});
  await until(()=>slowStatus===408,'slow body rejected after five seconds');
  const large=await fetch(f.base+'/api/prompt',{method:'POST',body:JSON.stringify({system_prompt:'x'.repeat(66000)})});
  assert.equal(large.status,413);assert.match(await large.text(),/64 KiB/);
  await f.post('/api/clear',{});
});

test('browser reconnect and active handover reuse lanes; intentional stop commits once', {timeout:15000},async t=>{
  const f=await fixture(t);const sid=(await f.state()).session_id;const first=await f.connect('stereo');
  first.ws.send(stereo());await until(()=>f.lanes.length===2&&f.lanes.every(l=>l.samples===1600));
  first.ws.terminate();await once(first.ws,'close');
  const recovered=await f.connect('stereo',sid,true);assert.equal(f.lanes.length,2);assert.ok(f.lanes.every(l=>l.commits===0));
  recovered.ws.send(stereo(true));await until(()=>f.lanes.every(l=>l.samples===3200));
  const handover=await f.connect('stereo',sid,true);assert.equal(f.lanes.length,2);await until(()=>recovered.messages.some(m=>m.type==='stopped'));
  handover.ws.send(JSON.stringify({type:'stop'}));await until(()=>handover.messages.some(m=>m.type==='stopped'));
  assert.ok(f.lanes.every(l=>l.commits===1));assert.equal(handover.messages.filter(m=>m.type==='utterance'&&m.utterance.text==='尾部语音').length,2);assert.equal((await f.state()).mic_muted,true);
});

test('malformed and oversized audio frames fail cleanly and leave controls available', {timeout:15000},async t=>{
  const f=await fixture(t);let c=await f.connect('stereo');c.ws.send(Buffer.alloc(3));
  await until(()=>c.messages.some(m=>m.type==='error'));assert.match(c.messages.find(m=>m.type==='error').error,/PCM frame/);
  await until(()=>c.messages.some(m=>m.type==='stopped'));
  c=await f.connect('stereo');const closed=once(c.ws,'close');c.ws.send(Buffer.alloc(64*1024+4));const [code]=await closed;assert.equal(code,1009);
  await until(async()=>(await f.state()).mic_muted);await f.post('/api/clear',{});
});

test('stereo remains available without speaker model while mono reports the requirement', {timeout:15000},async t=>{
  const f=await fixture(t,true,true);const monoClient=await f.connect('mono');assert.match(monoClient.messages.find(m=>m.type==='error').error,/Mono requires eres2net/);
  const stereoClient=await f.connect('stereo');assert.ok(stereoClient.messages.some(m=>m.type==='ready'));await f.post('/api/mute',{mic_muted:true});
});

test('clear serializes with queued upgrades and rejects every pre-clear session connection', {timeout:15000},async t=>{
  const f=await fixture(t);const oldSession=(await f.state()).session_id;
  const active=await f.connect('stereo');active.ws.send(stereo());await until(()=>f.lanes.length===2&&f.lanes.every(l=>l.samples===1600));
  f.holdAudioFinish(true);
  // The replacement is inside the setup queue, blocked on the previous capture's trailing commit.
  const replacement=f.connect('stereo',oldSession);
  await until(()=>f.lanes.every(l=>l.commits===1));
  const clearing=fetch(f.base+'/api/clear',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
  // Confirm clear has entered its lifecycle critical section before adding another upgrade.
  await until(async()=>{
    const response=await fetch(f.base+'/api/speaker_mode',{method:'POST',headers:{'Content-Type':'application/json'},body:'{"speaker_mode":"2spk"}'});
    await response.text();return response.status===409;
  });
  const raced=f.connect('stereo',oldSession);
  f.finishAudio();
  const result=await clearing;assert.equal(result.status,200,await result.text());
  const [before,after]=await Promise.all([replacement,raced]);
  for(const client of [before,after]){
    assert.ok(client.messages.some(m=>m.type==='error'));assert.ok(!client.messages.some(m=>m.type==='ready'));
  }
  const next=await f.state();assert.notEqual(next.session_id,oldSession);assert.equal(next.mic_muted,true);assert.deepEqual(next.utterances,[]);assert.deepEqual(next.known_seats,[]);
  assert.equal(f.lanes.length,2,'no stale upgrade created new upstream lanes');
  const stale=await f.connect('stereo',oldSession);assert.ok(stale.messages.some(m=>m.type==='error'));assert.ok(!stale.messages.some(m=>m.type==='ready'));
  const fresh=await f.connect('stereo',next.session_id);assert.ok(fresh.messages.some(m=>m.type==='ready'));await f.post('/api/mute',{mic_muted:true});
});

test('mute and capture-mode mutations invalidate an upgrade already awaiting trailing speech', {timeout:15000},async t=>{
  const f=await fixture(t);
  for(const [route,body] of [['/api/mute',{mic_muted:true}],['/api/capture_mode',{capture_mode:'mono'}]] as const){
    const session=(await f.state()).session_id;
    const baseline=f.lanes.length;
    const active=await f.connect('stereo');active.ws.send(stereo());await until(()=>f.lanes.length===baseline+2&&f.lanes.slice(-2).every(l=>l.samples===1600));
    const previousCount=f.lanes.length;f.holdAudioFinish(true);
    const replacement=f.connect('stereo',session);
    await until(()=>f.lanes.slice(-2).every(l=>l.commits===1));
    const mutation=fetch(f.base+route,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    await until(async()=>{
      const response=await fetch(f.base+'/api/speaker_mode',{method:'POST',headers:{'Content-Type':'application/json'},body:'{"speaker_mode":"2spk"}'});
      await response.text();return response.status===409;
    });
    f.finishAudio();const response=await mutation;assert.equal(response.status,200,await response.text());
    const client=await replacement;assert.ok(client.messages.some(m=>m.type==='error'));assert.ok(!client.messages.some(m=>m.type==='ready'));
    assert.equal(f.lanes.length,previousCount,'invalidated upgrade must not create upstream ASR lanes');
    const state=await f.state();assert.equal(state.session_id,session);assert.equal(state.mic_muted,true);
    if(route==='/api/capture_mode')assert.equal(state.capture_mode,'mono');
  }
});

test('unconfirmed trailing audio closes with an error instead of stopped and leaves lifecycle controls available', {timeout:15000}, async t=>{
  const f=await fixture(t);f.holdAudioFinish(true);
  const c=await f.connect('stereo');c.ws.send(stereo());
  await until(()=>f.lanes.length===2&&f.lanes.every(l=>l.samples===1600));
  const closed=once(c.ws,'close');
  c.ws.send(JSON.stringify({type:'stop'}));
  const [code]=await closed;assert.equal(code,1000);
  assert.ok(c.messages.some(m=>m.type==='error'&&m.error==='尾部语音提交超时，请检查转写记录后重试'));
  assert.ok(!c.messages.some(m=>m.type==='stopped'));
  assert.ok(f.lanes.every(l=>l.commits===1));assert.equal((await f.state()).mic_muted,true);
  await f.post('/api/clear',{});
});
