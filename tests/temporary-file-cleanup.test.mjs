import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { cleanupTemporaryFiles } from '../src/temporary-file-cleanup.mjs';

test('cleanup removes only old known files with dead writers and retains active or unknown state', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'temporary-cleanup-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const directory = path.join(root, 'tmp'); await fs.mkdir(directory);
  const files = ['manual-session.json.424242.tmp', 'checkin-diagnostic-old.424242.log',
    'manual-session.json.424243.tmp', 'manual-session.json.424244.tmp', 'manual-session.json.424245.tmp',
    'unknown.json.424242.tmp', 'manual-session.json', 'run.lock', 'close-manual-session.signal', 'unknown.log'];
  const old = new Date(Date.now() - 40 * 86400000);
  for (const file of files) { await fs.writeFile(path.join(directory, file), 'preserve'); await fs.utimes(path.join(directory, file), old, old); }
  const result = await cleanupTemporaryFiles(root, 30, { inspectProcess: async pid => {
    if (pid === 424243) return { alive: true };
    if (pid === 424244) return null;
    if (pid === 424245) await fs.appendFile(path.join(directory, 'manual-session.json.424245.tmp'), 'changed');
    return { alive: false };
  } });
  assert.equal(result.removed, 2);
  for (const file of files.slice(2)) await fs.access(path.join(directory, file));
});

test('cleanup ignores linked temporary directories and nested contract trees', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'temporary-links-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const outside = path.join(root, 'outside'); await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'manual-session.json.424242.tmp'), 'preserve');
  await fs.symlink(outside, path.join(root, 'tmp'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await cleanupTemporaryFiles(root, 1, { inspectProcess: () => assert.fail('must not inspect') })).removed, 0);
  await fs.access(path.join(outside, 'manual-session.json.424242.tmp'));
});
