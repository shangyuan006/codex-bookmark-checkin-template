import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { atomicWriteJson } from './security.mjs';
import { classifyOAuthFlowPage } from './oauth-target-state.mjs';
import { readPassiveTargetIds } from './passive-target-registry.mjs';

export function countManualTargetPages(pages, targets, { provider, socialProvider, providerLoginSubmitted = false,
  excludedTargetIds = new Set() } = {}) {
  return targets.map(target => pages.filter(page => {
    try {
      const url = new URL(page.url());
      if (excludedTargetIds.has(page.targetId)) return false;
      if (page.isClosed?.() || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) return false;
      if (url.origin === target.origin) return true;
      if (!target.accountKey || !provider) return false;
      const kind = classifyOAuthFlowPage(page, target.origin, provider,
        providerLoginSubmitted ? { socialProvider } : {});
      return ['provider_login', 'provider_home', 'provider_sso', 'provider_authorization', 'provider_approval', 'provider_social_login'].includes(kind);
    } catch { return false; }
  }).length);
}

export function manualTargetScopeFingerprint(targets) {
  return createHash('sha256').update(JSON.stringify(targets.map(target => target.origin))).digest('hex');
}

export function validateTargetPresence(value, identity, count, now = new Date(), scopeFingerprint) {
  return inspectTargetPresence(value, identity, count, now, scopeFingerprint).counts;
}

export function inspectTargetPresence(value, identity, count, now = new Date(), scopeFingerprint) {
  const absent = reason => ({ counts: null, reason });
  if (!value) return absent('report_missing');
  if (!/^[a-f0-9]{32}$/.test(identity ?? '') || value.identity !== identity) return absent('report_session_mismatch');
  if (scopeFingerprint && value.scopeFingerprint !== scopeFingerprint) return absent('report_scope_mismatch');
  const at = Date.parse(value?.checkedAt ?? '');
  if (!Number.isFinite(at) || !Array.isArray(value.counts) || value.counts.length !== count
    || !value.counts.every(n => Number.isInteger(n) && n >= 0 && n <= 1000)) return absent('report_invalid');
  if (now.getTime() - at < -1000 || now.getTime() - at > 10000) return absent('report_expired');
  return { counts: value.counts, reason: 'ready' };
}

// Inspect only the exact temporary extension. Never return profile contents or
// change developer mode, extension permissions, or other browser settings.
export async function manualPresenceExtensionStatus(profile, extensionDirectory) {
  const documents = await Promise.all(['Preferences', 'Secure Preferences'].map(name =>
    fs.readFile(path.join(profile, 'Default', name), 'utf8').then(JSON.parse).catch(() => null)));
  const expected = path.resolve(extensionDirectory).toLowerCase();
  for (const document of documents) {
    for (const entry of Object.values(document?.extensions?.settings ?? {})) {
      if (typeof entry?.path !== 'string' || path.resolve(entry.path).toLowerCase() !== expected) continue;
      if (entry.state === 0 || Array.isArray(entry.disable_reasons) && entry.disable_reasons.some(reason => Number.isInteger(reason) && reason > 0)) {
        return 'extension_disabled';
      }
    }
  }
  if (documents.some(document => document?.extensions?.ui?.developer_mode === false)) return 'developer_mode_disabled';
  return null;
}

export function manualPresenceWorker(origins, endpoint, identity, scopeFingerprint) {
  const report = async () => {
    try {
      const tabs = await chrome.tabs.query({});
      const counts = origins.map(scope => tabs.filter(tab => {
        try {
          const url = new URL(tab.url);
          if (url.username || url.password) return false;
          const allowed = typeof scope === 'string' ? [scope] : scope.origins;
          if (!allowed.includes(url.origin)) return false;
          return url.origin !== 'https://github.com' || /^\/(?:login(?:\/|$)|session(?:s)?(?:\/|$))/.test(url.pathname);
        }
        catch { return false; }
      }).length);
      await fetch(endpoint, { method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identity, counts, scopeFingerprint }) });
    } catch { /* Missing capability never means target present. */ }
  };
  chrome.tabs.onCreated.addListener(report);
  chrome.tabs.onRemoved.addListener(report);
  chrome.tabs.onUpdated.addListener(report);
  setInterval(report, 2000);
  void report();
}

export async function buildManualPresenceExtension(root, identity, port, scopes, scopeFingerprint) {
  if (!/^[a-f0-9]{32}$/.test(identity ?? '') || !Number.isInteger(port) || port < 1024 || port > 65535
    || !/^[a-f0-9]{64}$/.test(scopeFingerprint ?? '')
    || !Array.isArray(scopes) || scopes.length !== 1 || scopes.some(scope => !Array.isArray(scope.origins)
      || scope.origins.length < 1 || scope.origins.length > 3 || scope.origins.some(origin => {
        try { const url = new URL(origin); return url.origin !== origin || url.protocol !== 'https:'; } catch { return true; }
      }))) throw new Error('Invalid presence extension scope');
  const output = path.join(root, 'tmp/agentrouter-presence-extension');
  const stat = await fs.lstat(output).catch(() => null);
  if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw new Error('Unsafe extension directory');
  await fs.mkdir(output, { recursive: true });
  const manifest = { manifest_version: 3, name: 'Check-in manual target presence', version: '1.0.0',
    permissions: ['tabs'], host_permissions: [`http://127.0.0.1:${port}/*`], background: { service_worker: 'presence.js' } };
  await fs.writeFile(path.join(output, 'manifest.json'), JSON.stringify(manifest), { mode: 0o600 });
  await fs.writeFile(path.join(output, 'presence.js'), `(${manualPresenceWorker.toString()})(${JSON.stringify(scopes)},${JSON.stringify(`http://127.0.0.1:${port}/presence`)},${JSON.stringify(identity)},${JSON.stringify(scopeFingerprint)});\n`, { mode: 0o600 });
  return output;
}

export async function startManualPresenceServer(root, identity, port, { agentrouter = false } = {}) {
  if (!/^[a-f0-9]{32}$/.test(identity ?? '') || !Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid presence scope');
  const statePath = path.join(root, 'tmp', agentrouter ? 'agentrouter-manual-state.json' : 'manual-session.json');
  const server = http.createServer(async (request, response) => {
    try {
      if (request.method !== 'POST' || request.url !== '/presence') { response.writeHead(404).end(); return; }
      let body = '';
      for await (const part of request) {
        body += part; if (body.length > 4096) throw new Error('Invalid presence size');
      }
      const state = JSON.parse(await fs.readFile(statePath, 'utf8'));
      const config = agentrouter ? JSON.parse(await fs.readFile(path.join(root, 'config/config.json'), 'utf8')) : null;
      const account = agentrouter ? config.agentrouterAccounts?.find(a => (a.accountKey ?? a.accountId ?? a.id) === state.accountKey) : null;
      if (agentrouter && !account) throw new Error('Invalid account');
      const targets = agentrouter ? [{ origin: account.origin }] : state.targets;
      const value = { ...JSON.parse(body), checkedAt: new Date().toISOString() };
      if (state.launchMarker !== identity || !validateTargetPresence(value, identity, targets.length,
        new Date(), manualTargetScopeFingerprint(targets))) throw new Error('Invalid presence identity');
      await atomicWriteJson(path.join(root, 'tmp', agentrouter ? 'agentrouter-target-presence.json' : 'manual-target-presence.json'),
        { identity, checkedAt: value.checkedAt, counts: value.counts, scopeFingerprint: value.scopeFingerprint });
      response.writeHead(204).end();
    } catch { response.writeHead(400).end(); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  const started = Date.now();
  const timer = setInterval(async () => {
    const state = await fs.readFile(statePath, 'utf8').then(JSON.parse).catch(() => null);
    if (state && state.launchMarker !== identity || !state && Date.now() - started > 30000
      || Date.now() - started > 86400000) { clearInterval(timer); server.closeAllConnections(); server.close(); }
  }, 2000);
  server.on('close', () => clearInterval(timer));
  return server;
}

const source = fileURLToPath(import.meta.url);

export async function inspectManualSessionPresence(root, kind, identity, { now = new Date(), fetchImpl = fetch } = {}) {
  try {
    if (!['ordinary', 'agentrouter'].includes(kind)) throw new Error('Invalid scope');
    const config = JSON.parse(await fs.readFile(path.join(root, 'config/config.json'), 'utf8'));
    const statePath = path.join(root, 'tmp', kind === 'ordinary' ? 'manual-session.json' : 'agentrouter-manual-state.json');
    const state = JSON.parse(await fs.readFile(statePath, 'utf8'));
    const marker = state.sessionId ?? state.launchMarker;
    if (!/^[a-f0-9]{32}$/.test(identity ?? '') || identity !== marker) return { counts: null, reason: 'session_changed' };
    const account = kind === 'agentrouter' ? config.agentrouterAccounts?.find(a => (a.accountKey ?? a.accountId ?? a.id) === state.accountKey) : null;
    if (kind === 'agentrouter' && !account) throw new Error('Account not found');
    const targets = account ? [{ origin: account.origin, accountKey: state.accountKey }] : state.targets;
    let result;
    if (Number.isInteger(state.nativeDebugPort) && state.nativeDebugPort >= 1024 && state.nativeDebugPort <= 65535) {
      try {
        const response = await fetchImpl(`http://127.0.0.1:${state.nativeDebugPort}/json/list`, { redirect: 'error', signal: AbortSignal.timeout(3000) });
        if (!response.ok) throw new Error('Inventory unavailable');
        const tabs = await response.json();
        if (!Array.isArray(tabs) || tabs.length > 1000) throw new Error('Inventory invalid');
        const excludedTargetIds = await readPassiveTargetIds(root, tabs, state, identity, now);
        result = { reason: 'ready', counts: countManualTargetPages(tabs.filter(t => t.type === 'page').map(t => ({ url: () => t.url, targetId: t.id })), targets,
          { provider: account?.provider ?? config.reauthCheckinRules?.[account?.origin]?.provider,
            excludedTargetIds,
            socialProvider: config.linuxDoLoginRecovery?.socialProvider,
            providerLoginSubmitted: state.providerLoginAttempt?.launchMarker === state.launchMarker }) };
      } catch { result = { counts: null, reason: 'inventory_unavailable' }; }
    } else {
      const value = state.mode === 'live_checkin' ? state.targetPagePresence
        : await fs.readFile(path.join(root, 'tmp', kind === 'ordinary' ? 'manual-target-presence.json' : 'agentrouter-target-presence.json'), 'utf8').then(JSON.parse).catch(() => null);
      result = inspectTargetPresence(value, marker, targets.length, now, manualTargetScopeFingerprint(targets));
      if (!result.counts && state.mode !== 'live_checkin') {
        const profile = account?.automationUserDataDir ?? config.automationUserDataDir;
        if (typeof profile === 'string' && profile) {
          const reason = await manualPresenceExtensionStatus(path.resolve(root, profile),
            path.join(root, 'tmp', kind === 'ordinary' ? 'manual-precheckin-extension' : 'agentrouter-presence-extension'));
          if (reason) result = { counts: null, reason };
        }
      }
    }
    const latest = JSON.parse(await fs.readFile(statePath, 'utf8'));
    if ((latest.sessionId ?? latest.launchMarker) !== marker
      || kind === 'ordinary' && manualTargetScopeFingerprint(latest.targets) !== manualTargetScopeFingerprint(targets)) {
      return { counts: null, reason: 'session_changed' };
    }
    return result;
  } catch { return { counts: null, reason: 'observation_unavailable' }; }
}

if (process.argv[1] && path.resolve(process.argv[1]) === source) {
  const root = path.dirname(path.dirname(source));
  const [mode, identity, port, accountKey, stage] = process.argv.slice(2);
  if (mode === '--serve') await startManualPresenceServer(root, identity, Number(port));
  else if (mode === '--serve-agentrouter') await startManualPresenceServer(root, identity, Number(port), { agentrouter: true });
  else if (mode === '--prepare-agentrouter') {
    const config = JSON.parse(await fs.readFile(path.join(root, 'config/config.json'), 'utf8'));
    const matches = config.agentrouterAccounts?.filter(a => (a.accountKey ?? a.accountId ?? a.id) === accountKey) ?? [];
    if (matches.length !== 1 || !['provider', 'agentrouter'].includes(stage)) throw new Error('Invalid account scope');
    const account = matches[0], provider = account.provider ?? config.reauthCheckinRules?.[account.origin]?.provider;
    const origins = stage === 'provider' && provider === 'LinuxDO' ? ['https://linux.do', 'https://connect.linux.do']
      : provider === 'GitHub' ? [account.origin, 'https://github.com'] : [account.origin];
    await buildManualPresenceExtension(root, identity, Number(port), [{ origins }], manualTargetScopeFingerprint([{ origin: account.origin }]));
    console.log(JSON.stringify({ prepared: true }));
  }
  else if (mode === '--inspect') {
    console.log(JSON.stringify(await inspectManualSessionPresence(root, identity, port)));
  } else throw new Error('Invalid presence mode');
}
