import fs from "node:fs/promises";
import path from "node:path";
import {
  atomicWriteJson,
  ensurePrivateDirectory,
  redactPrivateResultText,
} from "./security.mjs";
import { isTerminalResult } from "./result-contract.mjs";
import { reconcileCheckinResult, normalizeBoundEvidenceResult, clearResolvedFailureFields, bindSuccessEvidence } from "./checkin-evidence.mjs";
import { syncManualCompletion } from "./manual-result-reconciliation.mjs";
import { applyTodayAbandonment, readTodayAbandonment } from './manual-abandonment.mjs';
import { newerUnresolvedObservation, failureObservation } from './result-observation.mjs';
import { sanitizeSubmissionDiagnostics } from './sequential-click-diagnostics.mjs';
import { normalizeResultActionEntries } from './sequential-action-evidence.mjs';
import { sanitizeManualSessionDiagnostics } from './manual-session-diagnostics.mjs';

export function sanitizeForPersistence(value) {
  value = normalizeResultActionEntries(value);
  if (typeof value === "string") return redactPrivateResultText(value);
  if (Array.isArray(value)) return value.map(sanitizeForPersistence);
  if (!value || typeof value !== "object") return value;
  // Whole-page controls can include account menus and unrelated private links.
  // They are diagnostic input, never required completion evidence.
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => key !== "controls")
    .map(([key, item]) => [key, ['submissionDiagnostics', 'verificationRecoveryDiagnostics'].includes(key)
      ? sanitizeSubmissionDiagnostics(item) : key === 'sessionDiagnostics'
        ? sanitizeManualSessionDiagnostics(item) : sanitizeForPersistence(item)]));
}

// Scoped continuations must persist failed observations as well as completion.
// The normal merger keeps authoritative completion and today's abandonment.
export async function writeScopedCheckinResult(projectRoot, target, observation, config = {}, {
  startedAt = new Date().toISOString(), finishedAt = new Date().toISOString(),
} = {}) {
  const result = bindSuccessEvidence({ ...observation, origin: target.origin, title: target.title,
    folderNames: target.folderNames, observedAt: observation.observedAt ?? finishedAt }, target, config);
  const logs = path.join(projectRoot, 'logs'), log = await createRunLog(logs);
  const report = { runId: log.runId, startedAt, finishedAt, runState: 'final', isComplete: true,
    scopeComplete: false, plannedTotal: 1, processedTotal: 1, selectedTotal: 1, selectedProcessedTotal: 1,
    selectedOrigins: [target.origin], summary: summarizeResults([result]), results: [result] };
  await writeRunResult(logs, log, report, { updateLatest: false, reconcileLatest: true });
  return { result, report };
}

function completeFinalReport(report) {
  if (!report || report.runState !== "final" || report.isComplete !== true || !Array.isArray(report.results)) return false;
  const plannedTotal = Number(report.plannedTotal) || 0;
  const processedTotal = Number(report.processedTotal) || report.results.length;
  return plannedTotal > 0 && processedTotal >= plannedTotal && report.results.length >= plannedTotal;
}

function runDate(runId) {
  return String(runId ?? "").match(/^(\d{8})-/)?.[1] ?? null;
}

export function summarizeResults(results) {
  return Object.fromEntries(
    [...new Set(results.map((result) => result.status))]
      .map((status) => [status, results.filter((result) => result.status === status).length]),
  );
}

function completionEvidenceStrength(result, now) {
  if (result?.accountResults?.length) {
    const strengths = result.accountResults.map(account=>completionEvidenceStrength({...account,origin:account.origin??result.origin},now));
    return strengths.every(value=>value>0) ? Math.min(...strengths) : 0;
  }
  if (!["signed", "already_signed"].includes(result?.status)
    || reconcileCheckinResult(result, result.evidence, now).status === "unconfirmed") return 0;
  if (result.evidence.source === "user_rule") return result.confirmationSource === "operator_confirmation" ? 1 : 2;
  return 3;
}

function completionEvidenceTime(result) {
  if (result?.accountResults?.length) return Math.min(...result.accountResults.map(completionEvidenceTime));
  return Date.parse(result?.evidence?.confirmedAt??'');
}

function promoteResult(current, incoming, now, observationTimes = {}) {
  const resolvedCurrent = completionEvidenceStrength(current, now) > 0
    ? clearResolvedFailureFields(current) : current;
  if (!incoming || !isTerminalResult(incoming,now)) return newerUnresolvedObservation(resolvedCurrent, incoming, { ...observationTimes, now }) ?? resolvedCurrent;
  if ((current.accountKey ?? 'default') !== (incoming.accountKey ?? 'default')) return resolvedCurrent;
  if ((incoming.actionType ?? "checkin") !== (current.actionType ?? "checkin")) return resolvedCurrent;
  const incomingStrength = completionEvidenceStrength(incoming, now);
  if (["signed", "already_signed"].includes(incoming.status) && incomingStrength === 0) return resolvedCurrent;
  const statusPromotion = !isTerminalResult(current,now)
    || (incoming.status === "signed" && current.status !== "signed");
  const currentStrength = completionEvidenceStrength(current, now);
  const strongerEvidence = incomingStrength > currentStrength
    && ["signed", "already_signed"].includes(current.status)
    && (!currentStrength || completionEvidenceTime(incoming) >= completionEvidenceTime(current));
  if (!statusPromotion && !strongerEvidence) return resolvedCurrent;
  const promoted = { ...current, ...incoming };
  if (incomingStrength > 0 && !completionEvidenceStrength(current, now)) {
    // A native status probe can omit a reason. Never inherit the failure text
    // from the result which this new, bound completion has just replaced.
    if (!String(incoming.reason ?? '').trim()) {
      promoted.reason = incoming.evidence?.source === 'user_rule'
        ? '本地明确配置的完成条件已满足' : '页面或接口已明确确认今日签到完成';
    }
    promoted.observationHistory = [...(current.observationHistory ?? []),
      failureObservation(current, current.observedAt ?? observationTimes.currentAt)].slice(-8);
  }
  if (currentStrength > incomingStrength || (currentStrength && incomingStrength
    && completionEvidenceTime(incoming) < completionEvidenceTime(current))) {
    promoted.evidence = current.evidence;
    if (current.accountResults?.length) promoted.accountResults = current.accountResults;
  }
  if (current.status === "signed" && incoming.status === "already_signed") promoted.status = "signed";
  if ((promoted.evidence?.authoritative === true || strongerEvidence) && !incoming.confirmationSource
    && promoted.confirmationSource === "operator_confirmation") delete promoted.confirmationSource;
  return clearResolvedFailureFields(promoted);
}

function currentBookmarkPlan(incoming) {
  if (incoming?.scopeComplete !== true || !Array.isArray(incoming?.bookmarkSummary?.targets)) return null;
  const targets = incoming.bookmarkSummary.targets;
  const origins = targets.map((target) => target?.origin).filter(Boolean);
  const targetCount = Number(incoming.bookmarkSummary.targetCount);
  const plannedTotal = Number(incoming.plannedTotal);
  if (origins.length === 0
    || new Set(origins).size !== origins.length
    || targetCount !== origins.length
    || plannedTotal !== origins.length) return null;
  return { origins, targets };
}

export function mergeAuthoritativeDailyResults(latest, incoming, reconciledAt = new Date()) {
  const latestDate = runDate(latest?.runId);
  if (!completeFinalReport(latest)
    || incoming?.runState !== "final"
    || !Array.isArray(incoming?.results)
    || !latestDate
    || runDate(incoming.runId) !== latestDate) return null;

  const incomingByOrigin = new Map(incoming.results
    .filter((result) => result?.origin
      && (!["signed", "already_signed"].includes(result.status)
        || completionEvidenceStrength(result, reconciledAt) > 0))
    .map((result) => [result.origin, result]));
  const observationTimes = { currentAt: latest.finishedAt, incomingAt: incoming.finishedAt };
  const bookmarkPlan = currentBookmarkPlan(incoming);
  if (bookmarkPlan) {
    const currentOrigins = new Set(bookmarkPlan.origins);
    const latestByOrigin = new Map(latest.results.map((result) => [result?.origin, result]));
    if (latestByOrigin.size !== latest.results.length
      || latest.results.some((result) => !result?.origin || !currentOrigins.has(result.origin))
      || [...incomingByOrigin.keys()].some((origin) => !currentOrigins.has(origin))) return null;

    const newOrigins = bookmarkPlan.origins.filter((origin) => !latestByOrigin.has(origin));
    if (newOrigins.some((origin) => !isTerminalResult(incomingByOrigin.get(origin), reconciledAt))) return null;
    const results = bookmarkPlan.origins.map((origin) => {
      const current = latestByOrigin.get(origin);
      const candidate = incomingByOrigin.get(origin);
      if (!current) return candidate;
      return promoteResult(current, candidate, reconciledAt, observationTimes);
    });
    const changed = newOrigins.length > 0
      || results.some((result, index) => result !== latestByOrigin.get(bookmarkPlan.origins[index]));
    if (!changed) return null;

    const remainingDeferred = results
      .filter((result) => result.status === "deferred" && result.nextEligibleAt)
      .map((result) => Date.parse(result.nextEligibleAt))
      .filter(Number.isFinite)
      .sort((left, right) => left - right);
    return {
      ...latest,
      planFingerprint: incoming.planFingerprint
        ?? incoming.bookmarkSummary?.planFingerprint
        ?? latest.planFingerprint
        ?? null,
      plannedTotal: results.length,
      processedTotal: results.length,
      isComplete: true,
      scopeComplete: true,
      bookmarkSummary: incoming.bookmarkSummary,
      selectedTotal: Number(incoming.selectedTotal) || incoming.results.length,
      selectedProcessedTotal: Number(incoming.selectedProcessedTotal) || incoming.results.length,
      selectedOrigins: incoming.selectedOrigins ?? incoming.results.map((result) => result.origin).filter(Boolean),
      selectedSummary: incoming.selectedSummary ?? summarizeResults(incoming.results),
      summary: summarizeResults(results),
      nextRetryAt: remainingDeferred.length > 0 ? new Date(remainingDeferred[0]).toISOString() : null,
      results,
      reconciledAt: reconciledAt.toISOString(),
      reconciledFromRunIds: [...new Set([
        ...(latest.reconciledFromRunIds ?? []),
        incoming.runId,
      ])].slice(-20),
    };
  }
  let changed = false;
  const results = latest.results.map((current) => {
    const candidate = incomingByOrigin.get(current.origin);
    const promoted = promoteResult(current, candidate, reconciledAt, observationTimes);
    if (promoted !== current) changed = true;
    return promoted;
  });
  if (!changed) return null;

  const remainingDeferred = results
    .filter((result) => result.status === "deferred" && result.nextEligibleAt)
    .map((result) => Date.parse(result.nextEligibleAt))
    .filter(Number.isFinite)
    .sort((left, right) => left - right);
  return {
    ...latest,
    selectedTotal: Number(incoming.selectedTotal) || incoming.results.length,
    selectedProcessedTotal: Number(incoming.selectedProcessedTotal) || incoming.results.length,
    selectedOrigins: incoming.selectedOrigins ?? incoming.results.map((result) => result.origin).filter(Boolean),
    selectedSummary: incoming.selectedSummary ?? summarizeResults(incoming.results),
    summary: summarizeResults(results),
    nextRetryAt: remainingDeferred.length > 0 ? new Date(remainingDeferred[0]).toISOString() : null,
    results,
    reconciledAt: reconciledAt.toISOString(),
    reconciledFromRunIds: [...new Set([
      ...(latest.reconciledFromRunIds ?? []),
      incoming.runId,
    ])].slice(-20),
  };
}

function localRunId(date = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export async function createRunLog(rootDirectory, executionAttemptId = null) {
  const runId = `${localRunId()}${executionAttemptId ? `-${executionAttemptId}` : ""}`;
  const directory = path.join(rootDirectory, runId);
  await ensurePrivateDirectory(directory);
  return { runId, directory };
}

export async function writeRunResult(rootDirectory, runLog, result, {
  updateLatest = true,
  reconcileLatest = false,
  now = new Date(),
} = {}) {
  const runFile = path.join(runLog.directory, "result.json");
  const latestFile = path.join(rootDirectory, "latest.json");
  const at=Number.isFinite(Date.parse(result.finishedAt??''))?new Date(result.finishedAt):new Date();
  const normalizedResults=(result.results??[]).map(entry=>normalizeBoundEvidenceResult(entry,undefined,at));
  const abandonment = await readTodayAbandonment(path.dirname(path.resolve(rootDirectory)), now);
  const safeResult = sanitizeForPersistence(applyTodayAbandonment({...result,results:normalizedResults,
    ...(result.summary?{summary:summarizeResults(normalizedResults)}:{})}, abandonment, now));
  let manualSource=safeResult;
  await atomicWriteJson(runFile, safeResult);
  if (updateLatest) {
    await atomicWriteJson(latestFile, safeResult);
  } else if (reconcileLatest) {
    const latest = await fs.readFile(latestFile, "utf8").then(JSON.parse).catch(() => null);
    const merged = mergeAuthoritativeDailyResults(latest, safeResult, now);
    const reconciled = applyTodayAbandonment(merged ?? latest, abandonment, now);
    if (reconciled && (merged || reconciled !== latest)) { await atomicWriteJson(latestFile, reconciled); manualSource=reconciled; }
  }
  if(safeResult.runState==="final" && safeResult.isComplete===true) {
    await syncManualCompletion(path.dirname(path.resolve(rootDirectory)),manualSource,{now});
  }
  if (safeResult.runState === 'final') {
    // History failure is diagnostic only and must never replay a check-in.
    try {
      const { historyModel } = await import('./status-history.mjs');
      const { recordStatusHistory } = await import('./status-history-store.mjs');
      const [day] = historyModel([manualSource],{now:at,maxDays:1});
      if (day) await recordStatusHistory(path.dirname(path.resolve(rootDirectory)),day);
    } catch { console.warn('[status history] 每日历史摘要未更新，原始签到结果已保留。'); }
  }
  return runFile;
}

async function readJson(filePath) {
  return fs.readFile(filePath, "utf8").then(JSON.parse).catch(() => null);
}

async function sanitizeJsonFile(filePath) {
  const value = await readJson(filePath);
  if (!value) return { value: null, changed: false };
  const safeValue = sanitizeForPersistence(value);
  const changed = JSON.stringify(value) !== JSON.stringify(safeValue);
  if (changed) await atomicWriteJson(filePath, safeValue);
  return { value: safeValue, changed };
}

export async function repairLocalResultHistory(rootDirectory, siteStatePath = null) {
  const resolvedRoot = path.resolve(rootDirectory);
  const runFiles = [];
  for (const entry of await fs.readdir(resolvedRoot, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const directory = path.resolve(resolvedRoot, entry.name);
    if (!directory.startsWith(`${resolvedRoot}${path.sep}`)) continue;
    for (const name of ["progress.json", "result.json"]) {
      const filePath = path.join(directory, name);
      const stat = await fs.lstat(filePath).catch(() => null);
      if (stat?.isFile() && !stat.isSymbolicLink()) runFiles.push(filePath);
    }
  }

  const latestPath = path.join(resolvedRoot, "latest.json");
  const latestStat = await fs.lstat(latestPath).catch(() => null);
  let sanitizedFiles = 0;
  let latest = null;
  if (latestStat?.isFile() && !latestStat.isSymbolicLink()) {
    const repaired = await sanitizeJsonFile(latestPath);
    latest = repaired.value;
    sanitizedFiles += Number(repaired.changed);
  }

  const runReports = [];
  for (const filePath of runFiles.sort()) {
    const repaired = await sanitizeJsonFile(filePath);
    sanitizedFiles += Number(repaired.changed);
    if (path.basename(filePath) === "result.json" && repaired.value) runReports.push(repaired.value);
  }

  const reconciledRunIds = [];
  for (const report of runReports.sort((left, right) => String(left.runId).localeCompare(String(right.runId)))) {
    const reconciled = mergeAuthoritativeDailyResults(latest, report);
    if (!reconciled) continue;
    latest = reconciled;
    reconciledRunIds.push(report.runId);
  }
  if (reconciledRunIds.length > 0) await atomicWriteJson(latestPath, latest);

  if (siteStatePath) {
    const resolvedState = path.resolve(siteStatePath);
    const stateStat = await fs.lstat(resolvedState).catch(() => null);
    if (stateStat?.isFile() && !stateStat.isSymbolicLink()) {
      const repaired = await sanitizeJsonFile(resolvedState);
      sanitizedFiles += Number(repaired.changed);
    }
  }

  return {
    scannedFiles: runFiles.length + Number(Boolean(latestStat?.isFile())) + Number(Boolean(siteStatePath)),
    sanitizedFiles,
    reconciledRunIds,
  };
}

export async function cleanupOldLogs(rootDirectory, retentionDays) {
  const resolvedRoot = path.resolve(rootDirectory);
  const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  for (const entry of await fs.readdir(rootDirectory, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const fullPath = path.resolve(rootDirectory, entry.name);
    if (!fullPath.startsWith(`${resolvedRoot}${path.sep}`)) continue;
    const stat = await fs.lstat(fullPath).catch(() => null);
    if (stat?.isSymbolicLink()) continue;
    if (stat && stat.mtimeMs < cutoff) await fs.rm(fullPath, { recursive: true, force: true });
  }
}
