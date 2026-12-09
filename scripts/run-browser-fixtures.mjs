import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
if (args.some(arg => arg !== '--list' && !/^--shard=[1-9]\d*\/[1-9]\d*$/.test(arg))
  || args.filter(arg => arg.startsWith('--shard=')).length > 1) throw new Error('Use --list or --shard=index/total');
const shard = args.find(arg => arg.startsWith('--shard='));
if (shard) {
  const [index, total] = shard.slice(8).split('/').map(Number);
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(total) || index > total) throw new Error('Invalid fixture shard');
}
const candidates = (await fs.readdir(path.join(root, 'tests'))).filter(name => name.endsWith('.test.mjs')).sort();
const files = (await Promise.all(candidates.map(async name => {
  const source = await fs.readFile(path.join(root, 'tests', name), 'utf8');
  return /\bCHECKIN_BROWSER_FIXTURES\b/.test(source) ? 'tests/' + name : null;
}))).filter(Boolean);
if (!files.length) throw new Error('No browser fixture tests discovered');
if (args.includes('--list')) console.log(JSON.stringify({ count: files.length, files }));
else {
  console.log(`Running ${files.length} browser fixture files${shard ? ' (' + shard + ')' : ''}, concurrency 2`);
  const child = spawn(process.execPath, ['--test', '--test-concurrency=2', ...(shard ? ['--test-' + shard.slice(2)] : []), ...files], {
    cwd: root, stdio: 'inherit', windowsHide: true, env: { ...process.env, CHECKIN_BROWSER_FIXTURES: '1' },
  });
  child.on('error', () => { process.stderr.write('Browser fixture runner failed to start\n'); process.exitCode = 1; });
  child.on('exit', code => { process.exitCode = code ?? 1; });
}
