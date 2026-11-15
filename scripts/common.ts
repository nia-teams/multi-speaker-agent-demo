import { WebSocket as Socket } from 'ws';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const modelDir = path.resolve(process.cwd(), 'models');
export function loadEnv() {
  const envPath = path.resolve('.env');
  if (fs.existsSync(envPath)) process.loadEnvFile(envPath);
}
export function speakerContext(u: { speaker_id: string; text: string }): string {
  return JSON.stringify({ speaker_id: u.speaker_id, text: u.text });
}
export const models = [
  { name: 'eres2net_zh.onnx', url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx', minBytes: 1_000_000, bytes: 39593761, sha256: '1a331345f04805badbb495c775a6ddffcdd1a732567d5ec8b3d5749e3c7a5e4b' },
];

export function createRealtimeWebSocket(url: string, token: string): Socket {
  return new Socket(url, { headers: { Authorization: `Bearer ${token}` } });
}

export function cloudConfig(env: NodeJS.ProcessEnv = process.env) {
  const protocol = env.LLM_PROTOCOL || 'openai-completions';
  if (protocol !== 'openai-completions' && protocol !== 'openai-responses' && protocol !== 'anthropic' && protocol !== 'gemini') throw new Error('LLM_PROTOCOL must be openai-completions, openai-responses, anthropic or gemini');
  const asrBaseUrl = env.ASR_BASE_URL?.trim() || 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime';
  if (!['ws:', 'wss:'].includes(new URL(asrBaseUrl).protocol)) throw new Error('ASR_BASE_URL must use ws or wss');
  const asrModel = env.ASR_MODEL?.trim() || 'qwen3-asr-flash-realtime';
  const asrApiKey = env.ASR_API_KEY?.trim() || '';
  const baseURL = env.LLM_BASE_URL !== undefined ? env.LLM_BASE_URL.trim() : (protocol === 'openai-completions' ? 'https://dashscope.aliyuncs.com/compatible-mode/v1' : '');
  const llmModel = env.LLM_MODEL?.trim() || 'qwen-flash';
  const llmApiKey = env.LLM_API_KEY?.trim() || '';
  const asrMissing = [['ASR_BASE_URL', asrBaseUrl], ['ASR_MODEL', asrModel], ['ASR_API_KEY', asrApiKey]].filter(([, value]) => !value).map(([name]) => name);
  const llmMissing = [['LLM_MODEL', llmModel], ['LLM_API_KEY', llmApiKey]].filter(([, value]) => !value).map(([name]) => name);
  return {
    asrBaseUrl, asrModel, asrApiKey,
    asrLanguage: env.ASR_LANGUAGE === undefined ? 'zh' : env.ASR_LANGUAGE.trim(),
    asrPrompt: env.ASR_PROMPT?.trim() || '',
    protocol, baseURL, llmModel, llmApiKey,
    asrMissing, llmMissing, asrConfigured: !asrMissing.length, llmConfigured: !llmMissing.length,
  } as const;
}
