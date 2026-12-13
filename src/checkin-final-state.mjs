import fs from 'node:fs/promises';
import { loadRuntimeConfig } from './runtime-config.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validManualCompletion } from './manual-result-reconciliation.mjs';
import { expireCycleResult } from './checkin-cycle.mjs';
import { readEffectiveBookmarkPlan } from './effective-bookmark-plan.mjs';
import { buildCurrentPlan } from './current-plan.mjs';
import { resultIdentity, normalizeReauthProvider } from './result-identity.mjs';
import { readDailyScopedReports } from './daily-scoped-reports.mjs';

function originOf(value) {
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.origin : null;
  } catch { return null; }
}
const dateKey = now => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai',
  year: 'numeric', month: '2-digit', day: '2-digit' }).format(now).replaceAll('-', '');

// This command only reads existing state. It does not request user input,
// reconcile queues, launch browsers, acquire locks or write reports.
export async function readCheckinFinalState(root, { now = new Date() } = {}) {
  const readErrors = [];
  async function read(relative, label) {
    try {
      const value = label === 'config' ? await loadRuntimeConfig(root)
        : JSON.parse(await fs.readFile(path.join(root, relative), 'utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value)) { readErrors.push(label); return null; }
      return value;
    }
    catch (error) {
      if (error.code !== 'ENOENT') readErrors.push(label);
      return null;
    }
  }
  const [report, savedPlan, config, handoff, verification, abandonment, session, accountSession, nativeSession, launch, lock] = await Promise.all([
    ['logs/latest.json', 'report'], ['data/last-valid-bookmark-plan.json', 'plan'], ['config/config.json', 'config'],
    ['tmp/manual-handoff.json', 'handoff'], ['tmp/manual-verification.json', 'verification'],
    ['tmp/manual-abandon.json', 'abandonment'], ['tmp/manual-session.json', 'session'],
    ['tmp/agentrouter-manual-state.json', 'account_session'], ['tmp/agentrouter-native-state.json', 'native_session'],
    ['tmp/manual-handoff-launch.json', 'launch'],
    ['tmp/run.lock', 'run_lock'],
  ].map(([file, label]) => read(file, label)));
  let plan = savedPlan, currentPlan;
  if (config?.bookmarksPath) {
    try {
      const freshPlan = await readEffectiveBookmarkPlan(config.bookmarksPath, config,
        path.join(root, 'data/last-valid-bookmark-plan.json'));
      plan = freshPlan;
    } catch { readErrors.push('bookmark_plan'); }
  }
  try {
    currentPlan = buildCurrentPlan(plan ?? { targets: [] }, config ?? {});
    plan = { ...plan, planFingerprint: currentPlan.planFingerprint };
  } catch { readErrors.push('plan_identity'); }
  const day = dateKey(now), current = String(report?.runId ?? '').startsWith(`${day}-`);
  const currentDocument = document => String(document?.sourceRunId ?? '').startsWith(`${day}-`);
  const targets = (plan?.targets ?? []).map(target => originOf(target.origin)).filter(Boolean);
  const expected = [...new Set(targets)];
  const results = new Map();
  for (const result of current && Array.isArray(report.results) ? report.results : []) {
    const origin = originOf(result?.origin);
    if (!origin || results.has(origin)) { readErrors.push('report_identity'); continue; }
    results.set(origin, expireCycleResult(result, config ?? {}, now, report.finishedAt));
  }
  const completed = result => {
    try { return !!result && validManualCompletion(result, now, config ?? {}); }
    catch { return false; }
  };
  const accountGroups = new Map((currentPlan?.accountGroups ?? []).map(group => [group.origin, group]));
  function accountComplete(account, origin, expectedAccount) {
    if (!account || account.origin && account.origin !== origin) return false;
    const value = { ...account, origin };
    try {
      return (!expectedAccount || resultIdentity(value) === expectedAccount.identity
        && normalizeReauthProvider(value.provider) === expectedAccount.provider && value.actionType === 'reauth')
        && completed(value);
    } catch { return false; }
  }
  const scoped = await readDailyScopedReports(root, day, now, expected, plan?.planFingerprint);
  readErrors.push(...scoped.errors);
  for (const supplement of scoped.reports) for (const raw of supplement.results) {
    const incoming = expireCycleResult(raw, config ?? {}, now, supplement.finishedAt);
    const origin = incoming.origin, group = accountGroups.get(origin), existing = results.get(origin);
    if (!group) {
      if ((incoming.actionType ?? 'checkin') !== 'checkin' || (incoming.accountKey ?? 'default') !== 'default'
        || incoming.accountResults?.length || !completed(incoming) || completed(existing)) continue;
      results.set(origin, incoming);
      continue;
    }
    const candidates = incoming.accountResults ?? [incoming];
    const identityOf = account => { try { return account && resultIdentity({ ...account, origin }); } catch { return null; } };
    if (!Array.isArray(candidates) || candidates.length > group.accounts.length
      || candidates.some(account => !identityOf(account))
      || new Set(candidates.map(identityOf)).size !== candidates.length
      || candidates.some(account => !group.accounts.some(expectedAccount => accountComplete(account, origin, expectedAccount)))) continue;
    const accounts = (existing?.accountResults ?? (existing ? [existing] : [])).filter(account =>
      group.accounts.some(expectedAccount => accountComplete(account, origin, expectedAccount)));
    for (const account of candidates) {
      const identity = identityOf(account);
      if (!accounts.some(current => identityOf(current) === identity)) accounts.push({ ...account, origin });
    }
    const complete = group.accounts.every(expectedAccount => accounts.filter(account => accountComplete(account, origin, expectedAccount)).length === 1);
    results.set(origin, { origin, actionType: 'checkin', status: complete ? 'already_signed' : 'needs_attention', accountResults: accounts });
  }
  function originComplete(origin) {
    const result = results.get(origin), group = accountGroups.get(origin);
    if (!completed(result)) return false;
    if (!group) return true;
    const accounts = result.accountResults ?? [result];
    return Array.isArray(accounts) && accounts.length === group.accounts.length
      && group.accounts.every(expectedAccount => accounts.filter(account => accountComplete(account, origin, expectedAccount)).length === 1);
  }
  const abandoned = new Set(abandonment?.date === day ? (abandonment.origins ?? []).map(originOf).filter(Boolean) : []);
  function targetComplete(target) {
    const result = results.get(originOf(target.origin));
    if (!result) return false;
    const keys = target.accountKeys ?? (target.accountKey ? [target.accountKey] : null);
    if (keys?.length) return keys.every(key => {
      const accounts = (result.accountResults ?? [result]).filter(item => item.accountKey === key);
      const group = accountGroups.get(result.origin);
      const expectedAccount = group?.accounts.find(item => item.identity === resultIdentity({ origin: result.origin, accountKey: key }));
      return accounts.length === 1 && (!group || expectedAccount)
        && accountComplete(accounts[0], result.origin, expectedAccount)
        && (!target.actionType || accounts[0].actionType === target.actionType);
    });
    if ((target.actionType ?? 'checkin') !== (result.actionType ?? 'checkin')) return false;
    return originComplete(result.origin);
  }
  const pendingTargets = document => (document?.targets ?? []).filter(target =>
    !targetComplete(target) && !abandoned.has(originOf(target.origin)));
  const pendingHandoffCount = currentDocument(handoff) && handoff.state === 'awaiting_manual_handoff'
    ? pendingTargets(handoff).length : 0;
  const pendingVerificationCount = currentDocument(verification) && verification.state === 'pending_verification'
    ? pendingTargets(verification).length : 0;
  const files = await fs.readdir(path.join(root, 'tmp')).catch(error => {
    if (error.code !== 'ENOENT') readErrors.push('account_queue');
    return [];
  });
  let pendingRewardCount = 0;
  for (const file of files.filter(file => /^agentrouter-verification-[a-z0-9_-]+\.json$/.test(file))) {
    const request = await read(`tmp/${file}`, 'reward_request');
    if (request?.date !== day || !['pending', 'needs_attention'].includes(request.state)) continue;
    const account = config?.agentrouterAccounts?.find(item => item.accountKey === request.accountKey);
    if (!account || !targetComplete({ origin: account.origin, accountKey: request.accountKey })) pendingRewardCount++;
  }
  const remainingTargets = expected.filter(origin => !originComplete(origin) && !abandoned.has(origin))
    .map(origin => ({ origin, status: ['signed', 'already_signed'].includes(results.get(origin)?.status)
      ? 'unconfirmed' : results.get(origin)?.status ?? 'missing' }));
  const activeSessionCount = [session, accountSession, nativeSession].filter(Boolean).length;
  const launchPending = !!launch && !['complete', 'completed', 'failed', 'closed', 'expired'].includes(launch.state);
  const reportFinal = current && report.runState === 'final' && report.isComplete === true
    && report.scopeComplete !== false && Array.isArray(report.results)
    && Number.isFinite(Date.parse(report.finishedAt)) && Date.parse(report.finishedAt) <= now.getTime();
  const planMatches = !plan?.planFingerprint || !report?.planFingerprint || plan.planFingerprint === report.planFingerprint;
  const readyToFinish = !!(reportFinal && expected.length && planMatches && config && !readErrors.length
    && !activeSessionCount && !launchPending && !lock && !pendingHandoffCount && !pendingVerificationCount
    && !pendingRewardCount && !remainingTargets.length);
  return { checkedAt: now.toISOString(), runId: current ? report.runId : null, reportFinal,
    planMatches, expectedCount: expected.length, completedCount: expected.filter(originComplete).length,
    abandonedCount: expected.filter(origin => !originComplete(origin) && abandoned.has(origin)).length,
    remainingTargets, activeSessionCount, launchPending, runInProgress: !!lock, cleanupRequired: lock?.cleanupRequired === true,
    pendingHandoffCount, pendingVerificationCount, pendingRewardCount, readErrors,
    readyToFinish, allCheckinsComplete: readyToFinish && expected.every(originComplete) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(await readCheckinFinalState(path.dirname(path.dirname(fileURLToPath(import.meta.url)))), null, 2));
}
