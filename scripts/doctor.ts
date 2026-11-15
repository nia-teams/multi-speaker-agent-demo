import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { modelDir, loadEnv, models, cloudConfig } from './common.js';

type Check = { name: string; status: 'pass' | 'fail' | 'warn'; detail: string; fix?: string };
export function checkModel(filename: string, model: typeof models[number]): Check {
  const size = fs.existsSync(filename) ? fs.statSync(filename).size : 0;
  const hash = size ? createHash('sha256').update(fs.readFileSync(filename)).digest('hex') : '';
  return { name: model.name, status: size === model.bytes && hash === model.sha256 ? 'pass' : 'fail', detail: `${size} bytes; SHA-256 ${hash || 'missing'}`, fix: 'npx @nia-teams/multi-speaker-agent-demo setup' };
}
export async function diagnose(modelDirectory = modelDir): Promise<Check[]> {
  loadEnv();
  const checks: Check[] = [];
  const [major, minor] = process.versions.node.split('.').map(Number);
  checks.push({ name: 'node', status: major > 20 || (major === 20 && minor >= 12) ? 'pass' : 'fail', detail: process.version, fix: 'Install Node.js 20.12 or newer.' });
  for (const model of models) {
    const filename = path.join(modelDirectory, model.name);
    checks.push(fs.existsSync(filename) ? checkModel(filename, model) : {
      name: model.name, status: 'warn', detail: 'Mono voiceprint diarization disabled; stereo L/R separation is available without this model', fix: 'Run setup for mono mode',
    });
  }
  try {
    const config = cloudConfig();
    checks.push({ name: 'streaming_asr', status: config.asrConfigured ? 'pass' : 'warn', detail: config.asrConfigured ? 'DashScope server_vad streaming configured (connectivity not probed)' : 'Live microphone disabled; configure ASR_API_KEY' });
    for (const [name, missing] of [
      ['asr_config', config.asrMissing], ['llm_config', config.llmMissing],
    ] as const) checks.push({ name, status: missing.length ? 'warn' : 'pass', detail: missing.length ? `Service disabled; missing: ${missing.join(', ')}` : 'Model and credential configured (credential not printed); endpoint uses explicit URL or protocol default', fix: 'Configure independent ASR/LLM credentials in .env. Live microphone requires ASR_API_KEY.' });
  } catch (error) { checks.push({ name: 'credentials', status: 'fail', detail: String(error), fix: 'Check ASR_BASE_URL and LLM_PROTOCOL in .env' }); }

  return checks;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const checks = await diagnose();
    console.log(JSON.stringify({ ok: checks.every(c => c.status !== 'fail'), checks }, null, 2));
    process.exitCode = checks.some(c => c.status === 'fail') ? 1 : 0;
  } catch (error) { console.error(JSON.stringify({ ok: false, error: String(error) })); process.exitCode = 1; }
}
