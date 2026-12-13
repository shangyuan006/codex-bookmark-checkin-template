import fs from 'node:fs/promises';
import path from 'node:path';
import { inspectProcessIdentity } from './run-lock.mjs';

const atomicTargets = new Set(['manual-handoff.json', 'manual-handoff-launch.json', 'manual-handoff-request.json',
  'manual-session.json', 'manual-session-history.json', 'manual-verification.json', 'manual-abandon.json',
  'manual-continuation-progress.json', 'native-waf-preflight.json', 'agentrouter-manual-state.json',
  'agentrouter-native-state.json', 'manual-target-presence.json', 'agentrouter-target-presence.json']);
const sameFile = (a, b) => ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].every(key => a[key] === b[key]);

// Top-level files only. A timestamp alone never proves a log or atomic write
// is abandoned: require its encoded writer PID to be conclusively dead too.
export async function cleanupTemporaryFiles(root, retentionDays, {
  now = Date.now(), inspectProcess = inspectProcessIdentity,
} = {}) {
  const result = { removed: 0, skipped: 0 };
  if (!Number.isFinite(retentionDays) || retentionDays < 1) return result;
  const directory = path.resolve(root, 'tmp'), parent = await fs.lstat(path.resolve(root));
  if (!parent.isDirectory() || parent.isSymbolicLink()) return result;
  const stat = await fs.lstat(directory).catch(() => null);
  if (!stat?.isDirectory() || stat.isSymbolicLink()) return result;
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile() || entry.isSymbolicLink()) continue;
    const atomic = /^([a-z][a-z0-9-]*\.json)\.([1-9]\d*)(?:\.(?:[a-f0-9]{32}|[a-f0-9-]{36}))?\.tmp$/.exec(entry.name);
    const log = /^(?:checkin|checkin-test|checkin-diagnostic)-[a-z0-9_-]+\.([1-9]\d*)\.log$/.exec(entry.name);
    if (!(atomic && atomicTargets.has(atomic[1])) && !log) continue;
    const pid = Number(atomic?.[2] ?? log[1]);
    if (!Number.isSafeInteger(pid) || pid === process.pid) { result.skipped++; continue; }
    const file = path.resolve(directory, entry.name);
    if (path.dirname(file) !== directory) continue;
    try {
      const before = await fs.lstat(file);
      const age = atomic ? 86400000 : retentionDays * 86400000;
      if (!before.isFile() || before.isSymbolicLink() || now - before.mtimeMs < age
        || (await inspectProcess(pid))?.alive !== false) { result.skipped++; continue; }
      const after = await fs.lstat(file), currentDirectory = await fs.lstat(directory);
      if (!currentDirectory.isDirectory() || currentDirectory.isSymbolicLink() || !sameFile(before, after)) { result.skipped++; continue; }
      await fs.unlink(file); result.removed++;
    } catch { result.skipped++; }
  }
  return result;
}
