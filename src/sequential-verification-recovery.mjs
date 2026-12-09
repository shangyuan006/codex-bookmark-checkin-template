import { createHash } from 'node:crypto';

// Resuming an unused checkbox click is not permission to repeat a check-in.
// Only an explicitly reviewed same-document verification replay can use it.
export function nativeReplayChallengeKey(target, config) {
  const rule = config.samePageManualCheckinRules?.[target.origin];
  const sequence = config.sequentialActionRules?.[target.origin], step = sequence?.steps?.[0];
  if (rule?.enabled === false || sequence?.enabled === false || rule?.browserMode !== 'native'
    || rule.nativeClickChallenge !== true || rule.siteReplaysAfterChallenge !== true
    || rule.startActionBeforeChallenge !== true || sequence?.steps?.length !== 1 || step?.dailyCheckin !== true
    || step.actionType !== target.actionType || step.actionType !== rule.sequentialActionType
    || !rule.widgetSelector || !rule.responseSelector || !step.rejectionEvidence?.length
    || step.rejectionEvidence.some(value => value.verificationRequired !== true || !value.urlPath
      || !value.methods?.includes('POST') || !value.rejectedAny?.length || !value.statuses?.length
      || value.statuses.some(status => status < 400 || status >= 500))) return null;
  try {
    const url = new URL(step.url);
    if (url.origin !== target.origin || url.pathname !== rule.expectedPath || url.search || url.hash) return null;
  } catch { return null; }
  return createHash('sha256').update(JSON.stringify([rule.expectedPath, rule.widgetSelector, rule.responseSelector, step])).digest('hex');
}

// Explicit local opt-in, one daily action, a reviewed unsigned control and
// exact verification rejection rules are all required for a single retry.
export function sequentialVerificationRecoveryKey(target, config) {
  const rule = config.samePageManualCheckinRules?.[target.origin];
  const steps = config.sequentialActionRules?.[target.origin]?.steps;
  const step = steps?.[0];
  if (rule?.retryRejectedVerification !== true || rule.enabled === false || rule.browserMode !== 'native'
    || config.sequentialActionRules?.[target.origin]?.enabled === false
    || !rule.siteReplaysAfterChallenge || steps?.length !== 1 || !step?.dailyCheckin
    || step.actionType !== target.actionType || step.actionType !== rule.sequentialActionType
    || !step.dailyUnsignedControl?.selector || !step.dailyUnsignedControl?.textPattern
    || !step.rejectionEvidence?.length || step.rejectionEvidence.some(value =>
      value.verificationRequired !== true || !value.urlPath || !value.rejectedAny?.length
      || !value.statuses?.length || value.statuses.some(status => status < 400 || status >= 500))) return null;
  try { const url = new URL(step.url);
    if (url.origin !== target.origin || url.pathname !== rule.expectedPath || url.search || url.hash) return null;
  } catch { return null; }
  return createHash('sha256').update(JSON.stringify([rule.expectedPath, rule.widgetSelector,
    rule.responseSelector, step])).digest('hex');
}

export function exactVerificationRejection(diagnostics) {
  const count = diagnostics?.submissionRequestCount;
  return Number.isInteger(count) && count > 0 && count <= 10000
    && diagnostics.submissionResponseConfirmed !== true && diagnostics.submissionRequestFailed !== true
    && diagnostics.submissionResponseCount === count && diagnostics.submissionRejectedCount === count
    && diagnostics.submissionVerificationRequiredCount === count && diagnostics.submissionPendingResponseCount === 0;
}

// A rejection can arrive before the site's delayed verification UI. Its brief
// absence is not an ended challenge. This wait never releases an intent.
export function createSequentialVerificationRecoveryWait({ now = Date.now, waitMs = 30000 } = {}) {
  const budget = Math.max(1000, Math.min(30000, Number(waitMs) || 30000));
  let key = null, rejectedAt = 0, absentSince = null, widgetObserved = false, terminalObserved = false;
  let lastWidgetPresent = false, lastFrameCount = 0;
  let initialCodes = new Set();
  let stage = 'not_rejected';
  return {
    observe(readiness, diagnostics, verification = {}) {
      const at = now();
      if (!exactVerificationRejection(diagnostics)) {
        absentSince = null; stage = 'not_rejected';
        return false;
      }
      const next = `${diagnostics.submissionRequestCount}:${diagnostics.lastSubmissionResponseAt ?? ''}`;
      if (key !== next) {
        key = next;
        const responseAt = Date.parse(diagnostics.lastSubmissionResponseAt ?? '');
        rejectedAt = Number.isFinite(responseAt) && responseAt <= at && at - responseAt <= 120000 ? responseAt : at;
        absentSince = null; widgetObserved = false; terminalObserved = false;
        lastWidgetPresent = false; lastFrameCount = 0;
        initialCodes = new Set(verification.publicErrorCodes ?? []);
      }
      const frameCount = Number.isInteger(verification.challengeFrameCount) ? verification.challengeFrameCount : 0;
      if (widgetObserved && (readiness.widgetPresent && !lastWidgetPresent || frameCount > lastFrameCount)) {
        // A replacement cannot inherit the previous widget's terminal result.
        terminalObserved = false; absentSince = null;
        initialCodes = new Set(verification.publicErrorCodes ?? []);
      }
      if (readiness.widgetPresent && ['checking', 'awaiting_trigger', 'awaiting_drag'].includes(readiness.verificationStage)) terminalObserved = false;
      lastWidgetPresent = readiness.widgetPresent === true;
      lastFrameCount = Math.max(lastFrameCount, frameCount);
      widgetObserved ||= readiness.widgetPresent === true;
      terminalObserved ||= widgetObserved && (['rejected', 'passed'].includes(readiness.verificationStage)
        || (verification.publicErrorCodes ?? []).some(code => !initialCodes.has(code)));
      if (readiness.widgetPresent || readiness.responseReady || readiness.verificationLoadFailed
        || readiness.buttonReady !== true) {
        absentSince = null; stage = 'verification_active';
        return false;
      }
      absentSince ??= at;
      if (!terminalObserved && at - rejectedAt < budget) { stage = 'awaiting_verification'; return false; }
      if (at - absentSince < 2000) { stage = 'settling'; return false; }
      stage = 'ready';
      return true;
    },
    diagnostics: () => ({ recoveryStage: stage, recoveryWaitMs: budget }),
  };
}

export function frozenSequentialRejection(diagnostics) {
  if (!exactVerificationRejection(diagnostics)) return null;
  return { submissionsFrozen: true, allRejected: true, requestFailed: false,
    requestCount: diagnostics.submissionRequestCount, rejectionCount: diagnostics.submissionRejectedCount,
    verificationRejectionCount: diagnostics.submissionVerificationRequiredCount, pendingResponseCount: 0 };
}
