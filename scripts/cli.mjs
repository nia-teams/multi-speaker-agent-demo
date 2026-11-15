#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 20 || (major === 20 && minor < 12)) {
  console.error('multi-speaker-agent-demo requires Node.js 20.12 or newer.');
  process.exit(1);
}
const [command, ...args] = process.argv.slice(2);
const entries = { setup: './setup.ts', doctor: './doctor.ts', start: '../server.ts' };
if (command === '--help' || command === '-h') {
  console.log('Usage: multi-speaker-agent-demo <setup|doctor|start>');
} else if (!Object.hasOwn(entries, command || '') || args.length) {
  console.error('Usage: multi-speaker-agent-demo <setup|doctor|start>');
  process.exitCode = 1;
} else {
  const require = createRequire(import.meta.url);
  const child = spawn(process.execPath, ['--import', require.resolve('tsx'), fileURLToPath(new URL(entries[command], import.meta.url))], { stdio: 'inherit' });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
  child.on('error', error => { console.error(error.message); process.exitCode = 1; });
  child.on('exit', (code, signal) => { process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 143); });
}
