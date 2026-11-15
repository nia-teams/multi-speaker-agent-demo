import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';

const root=fileURLToPath(new URL('..',import.meta.url));
function consumer(){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'multi-speaker-cli-'));
  fs.mkdirSync(path.join(dir,'node_modules/@nia-teams'),{recursive:true});
  fs.symlinkSync(root,path.join(dir,'node_modules/@nia-teams/multi-speaker-agent-demo'),'dir');
  fs.mkdirSync(path.join(dir,'node_modules/.bin'));
  const cli=path.join(dir,'node_modules/.bin/multi-speaker-agent-demo');fs.symlinkSync(path.join(root,'scripts/cli.mjs'),cli);
  return{dir,cli};
}

test('CLI resolves package-local tsx and scripts from a consumer project and creates its .env', {timeout:30000},t=>{
  const c=consumer();t.after(()=>fs.rmSync(c.dir,{recursive:true,force:true}));
  const run=(command:string)=>spawnSync(process.execPath,[c.cli,command],{cwd:c.dir,encoding:'utf8',timeout:20000});
  const help=run('--help');assert.equal(help.status,0);assert.match(help.stdout,/Usage: multi-speaker-agent-demo/);assert.equal(run('unknown').status,1);
  const before=run('doctor');assert.equal(before.status,0,before.stderr);
  assert.equal(JSON.parse(before.stdout).checks.find((check:any)=>check.name==='eres2net_zh.onnx').status,'warn');
  fs.mkdirSync(path.join(c.dir,'models'));
  fs.copyFileSync(path.join(root,'models/eres2net_zh.onnx'),path.join(c.dir,'models/eres2net_zh.onnx'));
  const setup=run('setup');assert.equal(setup.status,0,setup.stderr);assert.ok(fs.existsSync(path.join(c.dir,'.env')));assert.match(setup.stdout,/eres2net_zh.onnx/);
  fs.writeFileSync(path.join(c.dir,'.env'),'LLM_MODEL=consumer-model\nASR_API_KEY=\nLLM_API_KEY=\n');
  const doctor=run('doctor');assert.equal(doctor.status,0,doctor.stderr);assert.equal(JSON.parse(doctor.stdout).ok,true);
  assert.equal(JSON.parse(doctor.stdout).checks.find((check:any)=>check.name==='eres2net_zh.onnx').status,'pass');
  assert.ok(fs.existsSync(path.join(c.dir,'models/eres2net_zh.onnx')));
});

test('CLI start serves consumer configuration and forwards termination', {timeout:15000},async t=>{
  const c=consumer();t.after(()=>fs.rmSync(c.dir,{recursive:true,force:true}));
  fs.mkdirSync(path.join(c.dir,'models'));
  fs.copyFileSync(path.join(root,'models/eres2net_zh.onnx'),path.join(c.dir,'models/eres2net_zh.onnx'));
  const reserve=net.createServer();reserve.listen(0,'127.0.0.1');await once(reserve,'listening');const port=(reserve.address() as net.AddressInfo).port;await new Promise<void>(r=>reserve.close(()=>r()));
  fs.writeFileSync(path.join(c.dir,'.env'),`PORT=${port}\nLLM_MODEL=consumer-model\nASR_API_KEY=\nLLM_API_KEY=\n`);
  const env:NodeJS.ProcessEnv={...process.env,PORT:String(port),ASR_API_KEY:'',LLM_API_KEY:''};delete env.LLM_MODEL;
  const child=spawn(process.execPath,[c.cli,'start'],{cwd:c.dir,env,stdio:['ignore','pipe','pipe']});
  let output='';child.stdout.on('data',c=>output+=c);child.stderr.on('data',c=>output+=c);
  t.after(async()=>{if(child.exitCode===null){child.kill('SIGTERM');await once(child,'exit');}});
  for(let i=0;i<500&&!output.includes('listening on')&&child.exitCode===null;i++)await new Promise(r=>setTimeout(r,10));
  assert.match(output,/listening on/);assert.match(output,/Speaker embedding dim=512/);const state=await (await fetch(`http://127.0.0.1:${port}/api/state`)).json() as any;
  assert.equal(state.agent_model,'consumer-model');assert.equal(state.asr_configured,false);
  child.kill('SIGTERM');const [code]=await once(child,'exit');assert.equal(code,0);
});
