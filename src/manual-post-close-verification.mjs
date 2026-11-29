import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { launchAutomationContext } from "./automation-browser.mjs";
import { processTarget } from "./browser.mjs";
import { readEffectiveBookmarkPlan } from './effective-bookmark-plan.mjs';
import { acquireRunLock, releaseRunLock, retainRunLockForCleanup } from './run-lock.mjs';
import { localRunDate } from './retry-policy.mjs';
import { readTodayAbandonment } from './manual-abandonment.mjs';
import { pendingManualVerificationOrigins, assertManualVerificationExecution } from './manual-verification-guard.mjs';
import { validManualCompletion, syncManualCompletion } from './manual-result-reconciliation.mjs';
import { writeScopedCheckinResult } from './logger.mjs';
import { closeAutomationContext, automationCleanupAllowsRecovery } from './automation-context-close.mjs';
import { loadRuntimeConfig } from './runtime-config.mjs';

const exec = promisify(execFile);

const read = filename => fs.readFile(filename, 'utf8').then(JSON.parse);
const exists = filename => fs.stat(filename).then(() => true, () => false);
const loginTarget = target => target.previousStatus === 'login_required'
  || target.previousStatus === 'needs_attention' && (target.loginRecoveryRequired === true
    || target.failureCode === 'login_recovery_requires_manual');

export function validatePostCloseScope(document, report, plan, origins, sessionId, config, now = new Date()) {
  const today = localRunDate(now);
  if (!/^[a-f0-9]{32}$/.test(sessionId) || document.manualSessionId !== sessionId
    || !String(document.sourceRunId).startsWith(today + '-')
    || !String(report.runId).startsWith(today + '-') || report.runState !== 'final' || report.isComplete !== true
    || report.scopeComplete === false || !Array.isArray(report.results) || !report.plannedTotal
    || report.results.length < report.plannedTotal
    || !Number.isFinite(Date.parse(document.manualSessionClosedAt))
    || !Number.isFinite(Date.parse(document.createdAt))
    || localRunDate(new Date(document.createdAt)) !== today
    || Date.parse(document.createdAt) > now.getTime()
    || Date.parse(document.manualSessionClosedAt) > now.getTime()
    || localRunDate(new Date(document.manualSessionClosedAt)) !== today) {
    throw new Error('人工关闭后的只读复核会话或当天完整报告已失效');
  }
  assertManualVerificationExecution(document, { runDate: today, consume: true, resumeRequested: true,
    selectedOrigins: origins, allowSubset: true });
  const pending = new Set(pendingManualVerificationOrigins(document));
  return origins.map(origin => {
    const matching = document.targets.filter(target => target.origin === origin);
    const target = plan.targets.find(target => target.origin === origin);
    if (matching.length !== 1 || !pending.has(origin) || !target || !report.results.some(result => result.origin === origin)
      || (matching[0].manualSessionId ?? document.manualSessionId) !== sessionId
      || loginTarget(matching[0]) || config.reauthCheckinRules?.[origin]
      || matching[0].accountKey || matching[0].accountKeys?.length
      || matching[0].actionType && matching[0].actionType !== 'checkin') {
      throw new Error('只读复核目标不属于刚关闭的普通签到会话');
    }
    return target;
  });
}

// This entry deliberately omits login recovery, OAuth, preflight, notification
// and retry orchestration. processTarget receives the existing read-only guard.
export async function verifyClosedManualSession(root, config, origins, sessionId, dependencies = {}) {
  const now = dependencies.now ?? (() => new Date());
  const launch = dependencies.launch ?? launchAutomationContext;
  const inspect = dependencies.inspect ?? processTarget;
  const close = dependencies.close ?? closeAutomationContext;
  const readPlan = dependencies.readPlan ?? (() => readEffectiveBookmarkPlan(config.bookmarksPath, config,
    path.join(root, 'data', 'last-valid-bookmark-plan.json')));
  const lock = await acquireRunLock(path.join(root, 'tmp', 'run.lock'));
  let context;
  try {
    if (await exists(path.join(root, 'tmp', 'manual-session.json'))
      || await exists(path.join(root, 'tmp', 'manual-handoff-launch.json'))) throw new Error('人工会话仍在运行或启动');
    const document = await read(path.join(root, 'tmp', 'manual-verification.json'));
    const report = await read(path.join(root, 'logs', 'latest.json'));
    const targets = validatePostCloseScope(document, report, await readPlan(), origins, sessionId, config, now());
    const abandoned = new Set((await readTodayAbandonment(root, now()))?.origins ?? []);
    const passiveConfig = { ...config, checkinReadOnly: true, retryCount: 0, failureScreenshots: false,
      submissionJournalPath: path.join(root, 'data', 'submission-journal.json') };
    const results = [];
    for (const target of targets) {
      if (abandoned.has(target.origin)) continue;
      const previous = report.results.find(result => result.origin === target.origin);
      if (validManualCompletion(previous, now(), passiveConfig)) {
        await syncManualCompletion(root, report, { config: passiveConfig, now: now() });
        results.push(previous); continue;
      }
      context ??= await launch(passiveConfig);
      const startedAt = now().toISOString();
      const observation = await inspect(context, target, passiveConfig, { rules: [] }, path.join(root, 'logs'));
      const written = await writeScopedCheckinResult(root, target, observation, passiveConfig,
        { startedAt, finishedAt: now().toISOString() });
      results.push(written.result);
    }
    return { checkedCount: results.length, completedCount: results.filter(result => validManualCompletion(result, now(), passiveConfig)).length };
  } finally {
    const fallback = dependencies.fallback ?? (() => exec(config.powershellExecutable || 'pwsh.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts/Close-RecoveryBrowser.ps1'),
      '-SkipPendingAccountVerification',
    ], { cwd: root, windowsHide: true, timeout: 25_000, maxBuffer: 65_536 }));
    let outcome;
    try { outcome = await close(context, { timeoutMs: 10_000, fallback: context ? fallback : null }); }
    catch { outcome = { closed: false }; }
    if (automationCleanupAllowsRecovery(outcome)) await releaseRunLock(lock);
    else {
      await retainRunLockForCleanup(lock);
      throw new Error('只读复核浏览器尚未确认关闭，已保留清理锁，停止后续浏览器任务');
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(process.argv[2] ?? '.');
  try {
    const result = await verifyClosedManualSession(root, await loadRuntimeConfig(root),
      String(process.argv[4] ?? '').split(','), String(process.argv[3] ?? ''));
    console.log(JSON.stringify(result));
  } catch { console.error('人工关闭后的只读复核未完成；未启动登录或签到提交。'); process.exit(1); }
}
