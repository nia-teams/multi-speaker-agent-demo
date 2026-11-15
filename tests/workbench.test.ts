import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';
const html=fs.readFileSync(new URL('../index.html',import.meta.url),'utf8');
const script=html.match(/<script>([\s\S]*?)<\/script>/)![1];
function ui() {
  const dom=new JSDOM(html,{url:'http://127.0.0.1:18765',runScripts:'outside-only'}),win=dom.window;
  let current:any={session_id:'s1',speaker_mode:'2spk',capture_mode:'mono',mic_muted:true,asr_configured:true,llm_configured:true,agent_model:'qwen-flash',system_prompt:'Generated prompt',utterances:[],known_seats:[]};
  const constraints:any[]=[], requests:any[]=[], sockets:any[]=[], timers:{fn:()=>void;delay:number}[]=[];
  let devices=[{kind:'audioinput',deviceId:'mic1',label:'Test mic'}], stopped=0,deviceChange=()=>{};
  const source={connect(){},disconnect(){}};
  const stream={getTracks:()=>[{stop(){stopped++;},readyState:'live'}],getAudioTracks:()=>[{readyState:'live'}]};
  Object.defineProperty(win.navigator,'mediaDevices',{value:{enumerateDevices:async()=>devices,getUserMedia:async(c:any)=>{constraints.push(c);return stream;},addEventListener(_event:string,fn:()=>void){deviceChange=fn;}}});
  class AudioContext {sampleRate=44100;state='running';destination={};createMediaStreamSource(){return source;}createScriptProcessor(){return{...source,onaudioprocess:null};}createGain(){return{...source,gain:{value:1}};}async close(){this.state='closed';}}
  class Socket {static OPEN=1;readyState=1;bufferedAmount=0;sent:any[]=[];onmessage?:any;onclose?:any;onerror?:any;url:string;constructor(url:string){this.url=url;sockets.push(this);}send(data:any){this.sent.push(data);if(typeof data==='string'&&JSON.parse(data).type==='stop')this.message({type:'stopped'});}message(data:any){this.onmessage?.({data:JSON.stringify(data)});}close(){this.readyState=3;this.onclose?.();}}
  Object.assign(win,{AbortSignal,AudioContext,WebSocket:Socket,fetch:async(route:string,options?:any)=>{requests.push({route,body:options?.body&&JSON.parse(options.body)});return{ok:true,json:async()=>current};},setTimeout:(fn:()=>void,delay:number)=>{timers.push({fn,delay});return timers.length;},clearTimeout:()=>{}});
  win.eval(script.replace(/^    refresh\(\);$/m,'')+`\nwindow.api={render,acquireMicStream,attachLiveStream,stopLiveListening,refreshMicDevices,handleDeviceChange,recording:()=>recording,update(next){state=next;render();}};`);
  const api=(win as any).api,node=(id:string)=>win.document.getElementById(id) as any;
  api.update(current);
  return{win,api,node,sockets,timers,requests,constraints,stream,update(patch:any){current={...current,...patch};api.update(current);},setDevices(list:any[]){devices=list;},deviceChange:()=>deviceChange(),stopped:()=>stopped,close:()=>win.close()};
}

test('workbench has accessible selectors and responsive visual style',()=>{
  assert.match(html,/<title>多说话人实时对话工作台<\/title>/);assert.match(html,/class="brand">多说话人实时对话工作台/);
  assert.match(html,/for="micDeviceSelect">输入设备/);assert.match(html,/for="speakerMode">说话人上限/);
  assert.match(html,/<summary>建议策略<\/summary>/);
  assert.match(html,/<textarea id="systemPrompt" aria-label="建议策略"/);
  assert.match(html,/<button id="savePrompt" disabled>保存<\/button>/);
  assert.match(html,/>建议模型</);assert.match(html,/<h2>未开始收音<\/h2>/);
  const ids=[...html.matchAll(/\bid="([^"]+)"/g)].map(m=>m[1]);assert.equal(new Set(ids).size,ids.length);
  for(const id of ['micDeviceSelect','micChannelMode','speakerMode','capture','clear','speakers','systemPrompt','savePrompt','stream'])assert.ok(ids.includes(id));
  assert.match(html,/#f8fafc/);assert.match(html,/#5366d6/);assert.match(html,/@media \(max-width: 700px\)/);
  const forbidden=['den'+'tal','pat'+'ient','open'+'viking','xr'+'ay','Web'+'USB','angle'+'_deg','beam'+'_slot'];
  for(const word of forbidden)assert.equal(html.toLowerCase().includes(word.toLowerCase()),false,word);
});

test('device enumeration, permission labels, devicechange and mono/stereo DSP constraints',async t=>{
  const u=ui();t.after(u.close);await u.api.refreshMicDevices();assert.equal(u.node('micDeviceSelect').options.length,2);
  u.node('micDeviceSelect').value='mic1';await u.api.acquireMicStream();assert.equal(u.constraints[0].audio.echoCancellation,true);assert.equal(u.constraints[0].audio.noiseSuppression,true);assert.equal(u.constraints[0].audio.autoGainControl,true);assert.equal(u.constraints[0].audio.deviceId.exact,'mic1');
  u.node('micChannelMode').value='stereo';u.api.render();await u.api.acquireMicStream();assert.equal(u.constraints[1].audio.echoCancellation,false);assert.equal(u.constraints[1].audio.noiseSuppression,false);assert.equal(u.constraints[1].audio.autoGainControl,false);assert.equal(u.node('speakerMode').disabled,true);assert.equal(u.node('modeHint').textContent,'物理左右分轨：左声道为人 A，右声道为人 B；Agent 默认为人 A 提供建议');
  u.setDevices([{kind:'audioinput',deviceId:'mic2',label:'Granted label'}]);await u.deviceChange();assert.match(u.node('micDeviceSelect').textContent,/Granted label/);assert.equal(u.node('micDeviceSelect').value,'');
});

test('partial bubbles, completed metadata, streamed Agent suggestions and PASS suppression escape content',async t=>{
  const u=ui();t.after(u.close);const media=await u.api.acquireMicStream();u.api.attachLiveStream(media);const ws=u.sockets[0];
  assert.match(ws.url,/ws:/);assert.match(ws.url,/session_id=s1/);ws.message({type:'ready'});
  ws.message({type:'partial',lane:'mono',item_id:'i',text:'<script>正在发言'});assert.match(u.node('stream').textContent,/正在听写/);assert.equal(u.node('stream').querySelector('script'),null);
  ws.message({type:'utterance',lane:'mono',item_id:'i',utterance:{id:'h',speaker_id:'SPK_A',text:'发言',time_str:'10:00',voiceprint_sim:.84}});assert.equal(u.node('stream').querySelector('.partial'),null);assert.match(u.node('stream').textContent,/声纹相似度 0.84/);
  u.update({utterances:[{id:'a',is_agent:true,text:'【参谋判断】：关注范围\n【直接念】：<先确认>',latency_ms:42},{id:'p',is_agent:true,text:'[PASS]'}]});assert.match(u.node('stream').querySelector('.suggestion').textContent,/<先确认>/);assert.match(u.node('stream').textContent,/42 ms/);assert.doesNotMatch(u.node('stream').textContent,/PASS/);
});

test('stateful 44.1kHz resampling frames PCM16LE and flushes partial trailing packet before stop',async t=>{
  const u=ui();t.after(u.close);u.api.attachLiveStream(await u.api.acquireMicStream());const rec=u.api.recording(),ws=u.sockets[0];ws.message({type:'ready'});
  for(let frame=0;frame<11;frame++){
    const data=Float32Array.from({length:4096},(_,i)=>Math.sin((frame*4096+i)/31)*.25);
    rec.processor.onaudioprocess({inputBuffer:{numberOfChannels:1,getChannelData:()=>data}});
  }
  const sentSamples=ws.sent.reduce((n:number,b:any)=>n+b.byteLength/2,0)+rec.used;
  assert.ok(Math.abs(sentSamples-11*4096*16000/44100)<2);assert.ok(ws.sent.every((b:any)=>b.byteLength===3200));
  const first=new DataView(ws.sent[0]);assert.equal(first.getInt16(0,true),0);assert.ok(first.getInt16(2,true)>0);
  const tail=rec.used;assert.ok(tail>0);await u.api.stopLiveListening(true);
  assert.equal(ws.sent.at(-2).byteLength,tail*2);assert.equal(JSON.parse(ws.sent.at(-1)).type,'stop');assert.equal(u.api.recording(),null);assert.ok(u.stopped()>0);
});

test('browser reconnect backoff ignores stale socket events and congestion stops visibly',async t=>{
  const u=ui();t.after(u.close);u.api.attachLiveStream(await u.api.acquireMicStream());const rec=u.api.recording(),first=u.sockets[0];first.message({type:'ready'});first.close();
  const retry=u.timers.find(t=>t.delay===250);assert.ok(retry);retry.fn();assert.equal(u.sockets.length,2);const second=u.sockets[1];
  first.message({type:'partial',lane:'mono',item_id:'stale',text:'stale'});assert.doesNotMatch(u.node('stream').textContent,/stale/);
  second.message({type:'ready'});second.bufferedAmount=1_000_000;
  for(let i=0;i<2;i++) rec.processor.onaudioprocess({inputBuffer:{numberOfChannels:1,getChannelData:()=>new Float32Array(4096).fill(.1)}});
  await Promise.resolve();assert.equal(u.api.recording(),null);assert.match(u.node('notice').textContent,/拥塞/);
});

test('stop waits for ready, reconnect retries stop at five, and offline queues remain bounded',async t=>{
  const u=ui();t.after(u.close);u.api.attachLiveStream(await u.api.acquireMicStream());const rec=u.api.recording(),ws=u.sockets[0];
  rec.processor.onaudioprocess({inputBuffer:{numberOfChannels:1,getChannelData:()=>new Float32Array(4096).fill(.1)}});
  const stop=u.api.stopLiveListening(true);assert.equal(ws.sent.length,0);ws.message({type:'ready'});await stop;
  assert.equal(JSON.parse(ws.sent.at(-1)).type,'stop');
  u.api.attachLiveStream(await u.api.acquireMicStream());
  for(let attempt=0;attempt<6;attempt++) {
    u.sockets.at(-1).close();
    if(attempt<5) {const timer=u.timers.at(-1)!;assert.equal(timer.delay,[250,700,1500][Math.min(attempt,2)]);timer.fn();}
  }
  assert.equal(u.api.recording(),null);assert.match(u.node('notice').textContent,/连接恢复失败/);
  u.api.attachLiveStream(await u.api.acquireMicStream());const offline=u.api.recording();
  for(let i=0;i<100&&u.api.recording();i++)offline.processor.onaudioprocess({inputBuffer:{numberOfChannels:1,getChannelData:()=>new Float32Array(4096).fill(.1)}});
  assert.equal(u.api.recording(),null);assert.ok(offline.queuedBytes<=131200);assert.match(u.node('notice').textContent,/拥塞/);
});

test('stereo PCM is interleaved and microphone/mode changes commit before replacement',async t=>{
  const u=ui();t.after(u.close);u.node('micChannelMode').value='stereo';u.api.attachLiveStream(await u.api.acquireMicStream());
  const rec=u.api.recording(),ws=u.sockets[0];ws.message({type:'ready'});
  for(let i=0;i<2;i++)rec.processor.onaudioprocess({inputBuffer:{numberOfChannels:2,getChannelData:(channel:number)=>new Float32Array(4096).fill(channel?-.25:.25)}});
  assert.equal(ws.sent[0].byteLength,6400);const view=new DataView(ws.sent[0]);assert.equal(view.getInt16(0,true),8192);assert.equal(view.getInt16(2,true),-8192);
  u.node('micChannelMode').value='mono';await u.node('micChannelMode').onchange();assert.equal(JSON.parse(ws.sent.at(-1)).type,'stop');assert.equal(u.sockets.length,2);assert.equal(u.api.recording().mode,'mono');assert.equal(u.constraints.at(-1).audio.echoCancellation,true);
  u.sockets[1].message({type:'ready'});await u.node('micDeviceSelect').onchange();assert.equal(JSON.parse(u.sockets[1].sent.at(-1)).type,'stop');assert.equal(u.sockets.length,3);
});

test('server-initiated mute closes browser capture instead of reconnecting',async t=>{
  const u=ui();t.after(u.close);u.api.attachLiveStream(await u.api.acquireMicStream());const ws=u.sockets[0];ws.message({type:'ready'});
  ws.message({type:'stopped'});await Promise.resolve();assert.equal(u.api.recording(),null);assert.ok(u.stopped()>0);assert.equal(u.timers.filter(t=>[250,700,1500].includes(t.delay)).length,0);
});

test('reconnect exhaustion sends best-effort mute and tags resumed connections',async t=>{
  const u=ui();t.after(u.close);u.api.attachLiveStream(await u.api.acquireMicStream());u.sockets[0].message({type:'ready'});
  for(let i=0;i<6;i++){
    u.sockets.at(-1).close();
    if(i<5){u.timers.at(-1)!.fn();assert.match(u.sockets.at(-1).url,/reconnect=1/);}
  }
  await new Promise(r=>setImmediate(r));
  assert.equal(u.api.recording(),null);const mute=u.requests.find(r=>r.route==='/api/mute');assert.equal(mute.body.mic_muted,true);assert.equal(mute.body.session_id,'s1');
});

test('microphone restart applies new mode after socket drops before or during stop',async t=>{
  const u=ui();t.after(u.close);u.api.attachLiveStream(await u.api.acquireMicStream());const first=u.sockets[0];first.message({type:'ready'});
  // Drop the connection instead of acknowledging the stop control.
  first.send=(data:any)=>{first.sent.push(data);if(typeof data==='string')first.close();};
  u.node('micChannelMode').value='stereo';await u.node('micChannelMode').onchange();
  assert.equal(u.api.recording().mode,'stereo');assert.equal(u.constraints.at(-1).audio.echoCancellation,false);assert.ok(u.requests.some(r=>r.route==='/api/mute'));
  const second=u.sockets[1];second.message({type:'ready'});second.close();u.node('micChannelMode').value='mono';
  const switching=u.node('micChannelMode').onchange();const timeout=u.timers.at(-1)!;assert.equal(timeout.delay,5000);timeout.fn();await switching;
  assert.equal(u.api.recording().mode,'mono');assert.equal(u.constraints.at(-1).audio.echoCancellation,true);assert.equal(u.sockets.length,3);
});

test('workbench status copy distinguishes configuration, capture, and voiceprint availability',async t=>{
  const u=ui();t.after(u.close);
  assert.equal(u.node('deviceStatus').textContent,'转写服务已配置');
  assert.equal(u.node('modeHint').textContent,'单声道按出场顺序编号：首位开口者为人 A，Agent 默认为人 A 提供建议');
  assert.equal(u.node('capture').textContent,'开始收音');assert.match(u.node('stream').textContent,/选择输入设备与收音模式/);
  u.update({asr_configured:false});assert.equal(u.node('deviceStatus').textContent,'转写服务未配置');assert.equal(u.node('capture').disabled,true);
  u.update({asr_configured:true,known_seats:[{speaker_id:'SPK_A',utterance_count:2,voiceprint:true}]});
  assert.match(u.node('speakers').textContent,/发言 2 次 · 声纹已建立/);
  u.api.attachLiveStream(await u.api.acquireMicStream());assert.equal(u.node('deviceStatus').textContent,'正在采集音频');assert.equal(u.node('capture').textContent,'停止收音');
  assert.match(u.node('liveMicStatus').textContent,/单声道实时转写 · 声纹识别/);
});


test('empty state restores after partials clear, PASS-only turns, and history reset', async t=>{
  const u=ui();t.after(u.close);
  const assertEmpty=()=>assert.ok(u.node('stream').querySelector('.empty'));
  assertEmpty();
  u.api.attachLiveStream(await u.api.acquireMicStream());const ws=u.sockets[0];ws.message({type:'ready'});
  ws.message({type:'partial',lane:'mono',item_id:'i',text:'正在发言'});
  assert.equal(u.node('stream').querySelector('.empty'),null);
  ws.message({type:'partial',lane:'mono',item_id:'i',text:''});assertEmpty();
  u.update({utterances:[{id:'pass',is_agent:true,text:'[PASS]'}]});assertEmpty();
  ws.message({type:'partial',lane:'mono',item_id:'j',text:'下一句'});
  await u.api.stopLiveListening(false);u.update({utterances:[]});assertEmpty();
  u.update({utterances:[{id:'human',speaker_id:'SPK_A',text:'已完成发言'}]});
  assert.equal(u.node('stream').querySelector('.empty'),null);
  u.update({utterances:[]});assertEmpty();
});
