import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const [suite, ...flags] = process.argv.slice(2);
if (!['unit', 'contracts'].includes(suite) || flags.some(flag => flag !== '--list')) throw new Error('Use unit|contracts [--list]');
const contractFile = /contract|public-template|runtime-config|runtime-rule|integrity|module-reachability|submission|private-runtime/;
const candidates = (await fs.readdir(path.join(root, 'tests'))).filter(name => name.endsWith('.test.mjs')).sort();
const files = [];
for (const name of candidates) {
  const contract = contractFile.test(name);
  if (suite === 'contracts' ? contract : !contract && !/\bCHECKIN_BROWSER_FIXTURES\b/.test(await fs.readFile(path.join(root, 'tests', name), 'utf8'))) {
    files.push('tests/' + name);
  }
}
if (!files.length) throw new Error('Test suite is empty');
if (flags.includes('--list')) console.log(JSON.stringify({ suite, count: files.length, files }));
else {
  const child = spawn(process.execPath, ['--test', '--test-concurrency=4', ...files], {
    cwd: root, stdio: 'inherit', windowsHide: true, env: { ...process.env, CHECKIN_BROWSER_FIXTURES: '0' },
  });
  child.on('error', () => { process.stderr.write('Test suite failed to start\n'); process.exitCode = 1; });
  child.on('exit', code => { process.exitCode = code ?? 1; });
}
