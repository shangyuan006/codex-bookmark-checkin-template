import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteJson } from './security.mjs';

const projectRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const targetIdValid = value => /^[a-f0-9]{32}$/i.test(value ?? '');
const markerValid = value => /^[a-f0-9]{32}$/.test(value ?? '');
const originOf = value => { try { return new URL(value).origin; } catch { return null; } };
const directory = root => path.join(root, 'tmp/passive-targets');

// Only a registered target belonging to this live session can be omitted.
// A normal second tab, a stale lease, or a missing retained tab still counts.
export function passiveTargetIds(records, tabs, state, identity, now = new Date()) {
  const ids = new Set();
  if (!markerValid(identity) || (state.sessionId ?? state.launchMarker) !== identity) return ids;
  for (const record of records) {
    const created = Date.parse(record?.createdAt ?? ''), expires = Date.parse(record?.expiresAt ?? '');
    if (record?.version !== 1 || record.identity !== identity || record.port !== state.nativeDebugPort
      || !targetIdValid(record.targetId) || !targetIdValid(record.retainedTargetId)
      || record.targetId === record.retainedTargetId || !state.targets?.some(t => t.origin === record.origin)
      || !Number.isFinite(created) || !Number.isFinite(expires) || created > now.getTime()
      || expires <= now.getTime() || expires - created > 60_000 || expires <= created) continue;
    const retained = tabs.filter(tab => tab.type === 'page' && tab.id === record.retainedTargetId);
    const passive = tabs.filter(tab => tab.type === 'page' && tab.id === record.targetId);
    if (retained.length === 1 && passive.length === 1 && originOf(retained[0].url) === record.origin
      && originOf(passive[0].url) === record.origin) ids.add(record.targetId);
  }
  return ids;
}

export async function readPassiveTargetIds(root, tabs, state, identity, now = new Date()) {
  const files = await fs.readdir(directory(root)).catch(() => []);
  if (files.length > 1000) return new Set();
  const records = await Promise.all(files.filter(name => /^[a-f0-9]{32}\.json$/i.test(name)).map(async name => {
    const file = path.join(directory(root), name), stat = await fs.lstat(file).catch(() => null);
    if (!stat?.isFile() || stat.isSymbolicLink() || stat.size > 4096) return null;
    return fs.readFile(file, 'utf8').then(JSON.parse).catch(() => null);
  }));
  return passiveTargetIds(records, tabs, state, identity, now);
}

export async function registerPassiveTarget(context, retainedPage, passivePage, origin, {
  root = projectRoot, now = new Date(), fetchImpl = fetch,
} = {}) {
  const noop = async () => {};
  if (!retainedPage || originOf(retainedPage.url()) !== origin) return noop;
  let retained, passive;
  try {
    const state = await fs.readFile(path.join(root, 'tmp/manual-session.json'), 'utf8').then(JSON.parse);
    const identity = state.sessionId ?? state.launchMarker;
    if (!markerValid(identity) || !Number.isInteger(state.nativeDebugPort) || state.nativeDebugPort < 1024
      || state.nativeDebugPort > 65535 || !state.targets?.some(t => t.origin === origin)) return noop;
    retained = await context.newCDPSession(retainedPage);
    passive = await context.newCDPSession(passivePage);
    const parent = (await retained.send('Target.getTargetInfo')).targetInfo;
    const probe = (await passive.send('Target.getTargetInfo')).targetInfo;
    if (!targetIdValid(parent?.targetId) || !targetIdValid(probe?.targetId)
      || parent.targetId === probe.targetId || parent.browserContextId !== probe.browserContextId) return noop;
    const response = await fetchImpl(`http://127.0.0.1:${state.nativeDebugPort}/json/list`, {
      redirect: 'error', signal: AbortSignal.timeout(2000),
    });
    if (!response.ok) return noop;
    const tabs = await response.json();
    if (!Array.isArray(tabs) || tabs.length > 1000
      || tabs.filter(t => t.type === 'page' && t.id === parent.targetId && t.url === retainedPage.url()).length !== 1
      || tabs.filter(t => t.type === 'page' && t.id === probe.targetId && t.url === 'about:blank').length !== 1) return noop;
    const current = await fs.readFile(path.join(root, 'tmp/manual-session.json'), 'utf8').then(JSON.parse);
    if ((current.sessionId ?? current.launchMarker) !== identity || current.nativeDebugPort !== state.nativeDebugPort) return noop;
    const record = { version: 1, identity, port: state.nativeDebugPort, origin,
      retainedTargetId: parent.targetId, targetId: probe.targetId,
      createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + 60_000).toISOString() };
    const file = path.join(directory(root), `${probe.targetId}.json`);
    await fs.mkdir(directory(root), { recursive: true });
    await atomicWriteJson(file, record);
    return async () => { await fs.unlink(file).catch(() => {}); };
  } catch { return noop; }
  finally { await retained?.detach().catch(() => {}); await passive?.detach().catch(() => {}); }
}
