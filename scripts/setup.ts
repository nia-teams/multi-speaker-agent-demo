import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { root, modelDir, models, cloudConfig } from './common.js';
import { diagnose } from './doctor.js';

// Official release URLs, HTTPS redirects, streamed writes and atomic rename.
// Release byte counts and SHA-256 are pinned in common.ts.
async function main() {
  const envPath = path.resolve('.env');
  if (!fs.existsSync(envPath)) fs.copyFileSync(path.join(root, '.env.example'), envPath, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(envPath, 0o600);
  fs.mkdirSync(modelDir, { recursive: true });
  const manifestPath = path.join(modelDir, 'downloads.json');
  const manifest: Record<string, { sha256: string; bytes: number; url: string }> = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : {};
  for (const model of models) {
    const dest = path.join(modelDir, model.name);
    if (fs.existsSync(dest) && fs.statSync(dest).size >= model.minBytes) {
      const bytes = fs.readFileSync(dest);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      if (sha256 !== model.sha256 || bytes.length !== model.bytes) throw new Error(`${model.name}: SHA-256 mismatch; remove the damaged file and rerun setup`);
      console.log(`[Models] ${model.name}: present (${bytes.length} bytes, sha256 ${sha256})`);
      continue;
    }
    const temp = dest + '.part';
    try {
      const response = await fetch(model.url, { signal: AbortSignal.timeout(300_000) });
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}: ${model.url}`);
      const expectedSize = Number(response.headers.get('content-length') || 0);
      const file = await fs.promises.open(temp, 'w');
      const hash = createHash('sha256');
      let bytes = 0, lastPercent = -1;
      try {
        for await (const chunk of response.body) {
          // FileHandle.writeFile writes the entire chunk (unlike a single write syscall).
          await file.writeFile(chunk);
          hash.update(chunk); bytes += chunk.length;
          const percent = expectedSize ? Math.floor(bytes / expectedSize * 10) * 10 : Math.floor(bytes / 1_000_000);
          if (percent !== lastPercent) { console.log(`[Download] ${model.name}: ${bytes}/${expectedSize || '?'} bytes`); lastPercent = percent; }
        }
      } finally { await file.close(); }
      if (bytes < model.minBytes || (expectedSize && bytes !== expectedSize)) throw new Error(`${model.name}: invalid size ${bytes}, expected ${expectedSize}`);
      const sha256 = hash.digest('hex');
      if (sha256 !== model.sha256 || bytes !== model.bytes) throw new Error(`${model.name}: release SHA-256/size mismatch`);
      fs.renameSync(temp, dest);
      manifest[model.name] = { sha256, bytes, url: model.url };
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
      console.log(`[Models] ${model.name}: sha256 ${sha256}`);
    } catch (error) { fs.rmSync(temp, { force: true }); throw error; }
  }
  const checks = await diagnose();
  console.log(JSON.stringify({ setup: 'complete', readyForLive: checks.every(c => c.status !== 'fail') && checks.some(c => c.name === models[0].name && c.status === 'pass') && cloudConfig().asrConfigured, checks }, null, 2));
  // Missing credentials leave live services disabled.
}
main().catch(error => { console.error(`[Setup] ${error.message}`); process.exitCode = 1; });
