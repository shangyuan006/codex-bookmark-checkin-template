import { sanitizeSubmissionDiagnostics, sanitizeSequentialClickDiagnostics } from './sequential-click-diagnostics.mjs';

const kinds = new Set(['observation', 'submission', 'verification', 'verification_recovery', 'completion']);
const states = new Set(['signed', 'already_signed', 'not_signed', 'ready', 'unconfirmed', 'needs_attention',
  'login_required', 'interactive_challenge', 'managed_challenge', 'managed_challenge_timeout', 'deferred', 'error', 'not_available']);
const stages = new Set(['absent', 'awaiting_trigger', 'awaiting_drag', 'checking', 'rejected', 'passed', 'visible_unknown']);
const timestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value))
  ? new Date(value).toISOString() : null;

function snapshot(value) {
  if (!value || typeof value !== 'object') return null;
  const result = {};
  if (states.has(value.status)) result.status = value.status;
  if (/^(?:same_page_|manual_continuation_|piggo_)[a-z0-9_]{1,80}$/.test(value.failureCode ?? '')) result.failureCode = value.failureCode;
  if (typeof value.protected === 'boolean') result.protected = value.protected;
  const action = sanitizeSequentialClickDiagnostics(value.action);
  if (action) {
    // Relative click timings remain in the per-pass diagnostic. They are not
    // state changes and must not generate another report on every observation.
    const { elapsedMs, startedAt, ...fixedAction } = action;
    result.action = fixedAction;
  }
  for (const key of ['submissionRequestCount', 'submissionResponseCount', 'submissionRejectedCount',
    'submissionVerificationRequiredCount', 'verificationRetryCount', 'submissionAwaitingResponseCount',
    'submissionResponseProcessingCount', 'submissionFailedRequestCount', 'submissionPendingResponseCount']) {
    if (Number.isInteger(value[key]) && value[key] >= 0 && value[key] <= 10000) result[key] = value[key];
  }
  if (Number.isInteger(value.submissionResponseStatus) && value.submissionResponseStatus >= 100
    && value.submissionResponseStatus <= 599) result.submissionResponseStatus = value.submissionResponseStatus;
  if (stages.has(value.verificationStage)) result.verificationStage = value.verificationStage;
  if (['aliyun', 'cloudflare', 'unknown', 'mixed'].includes(value.provider)) result.provider = value.provider;
  if (value.submissionGuard) {
    const sanitized = sanitizeSubmissionDiagnostics({ submissionGuard: value.submissionGuard });
    if (sanitized?.submissionGuard) result.submissionGuard = sanitized.submissionGuard;
  }
  for (const key of ['buttonVisible', 'buttonEnabled']) if (typeof value[key] === 'boolean') result[key] = value[key];
  if (['page_text', 'status_endpoint', 'user_rule'].includes(value.source)) result.source = value.source;
  return Object.keys(result).length ? result : null;
}

export function sanitizeManualSessionDiagnostics(value) {
  if (value?.schemaVersion !== 1 || !Array.isArray(value.events)) return null;
  const events = value.events.flatMap(event => {
    const at = timestamp(event?.at), data = snapshot(event);
    return kinds.has(event?.kind) && at && data ? [{ kind: event.kind, at, ...data }] : [];
  });
  // Preserve the initial dispatch/rejection even during a long manual session.
  const bounded = events.length > 64 ? [...events.slice(0, 8), ...events.slice(-56)] : events;
  return { schemaVersion: 1, events: bounded };
}

// These are diagnostic observations, never receipts or permission to retry.
// Request counts belong to each observation; do not sum them across reconnects.
export function mergeManualSessionDiagnostics(previous, result, now = new Date(), { completionConfirmed = false } = {}) {
  const events = [...(sanitizeManualSessionDiagnostics(previous)?.events ?? [])];
  const observed = result?.submissionObservation ?? result ?? {};
  const append = (kind, data, at = now.toISOString()) => {
    const fixed = snapshot(data);
    if (!fixed) return;
    const prior = events.findLast(event => event.kind === kind);
    if (prior && JSON.stringify(snapshot(prior)) === JSON.stringify(fixed)) return;
    events.push({ kind, at: timestamp(at) ?? now.toISOString(), ...fixed });
  };
  const recovery = sanitizeSubmissionDiagnostics(result?.verificationRecoveryDiagnostics
    ?? observed.verificationRecoveryDiagnostics);
  const diagnostic = sanitizeSubmissionDiagnostics(result?.submissionDiagnostics ?? observed.submissionDiagnostics);
  if (recovery) append('verification_recovery', recovery,
    recovery.lastSubmissionResponseAt ?? recovery.firstSubmissionRequestAt);
  if (diagnostic && (diagnostic.action || diagnostic.submissionRequestCount || diagnostic.submissionResponseCount)) {
    append('submission', diagnostic, diagnostic.lastSubmissionResponseAt
      ?? diagnostic.firstSubmissionRequestAt ?? diagnostic.action?.startedAt);
  }
  const verification = diagnostic?.verification;
  const verificationStart = Date.parse(verification?.startedAt ?? '');
  if (Number.isFinite(verificationStart)) for (const event of verification.events ?? []) {
    const stage = event.kind.replace(/^widget_/, '');
    if (stages.has(stage)) append('verification', { provider: event.provider ?? verification.provider, verificationStage: stage },
      new Date(verificationStart + event.elapsedMs).toISOString());
  }
  append('observation', { status: result?.status, failureCode: observed.failureCode,
    protected: result?.failureCode === 'submission_quarantined',
    verificationStage: result?.readiness?.verificationStage ?? diagnostic?.verification?.widgetStage,
    provider: diagnostic?.verification?.provider, buttonVisible: result?.readiness?.buttonVisible,
    buttonEnabled: result?.readiness?.buttonEnabled });
  const completion = result?.actionResults?.length === 1 ? result.actionResults[0]?.evidence ?? result.evidence : result?.evidence;
  if (completionConfirmed && ['signed', 'already_signed'].includes(result?.status) && completion) append('completion', {
    status: result.status, source: completion.source,
  }, completion.confirmedAt);
  return sanitizeManualSessionDiagnostics({ schemaVersion: 1, events });
}

// Ignore clocks and per-poll timings. A new fixed observation or a completion
// still writes a report, while an unchanged pending page only updates progress.
export function manualObservationKey(results) {
  const stable = value => {
    if (Array.isArray(value)) return value.map(stable);
    if (!value || typeof value !== 'object') return value;
    const clocks = new Set(['at', 'observedAt', 'confirmedAt', 'passiveObservedAt', 'passiveDocumentStartedAt',
      'elapsedMs', 'firstWidgetAfterMs', 'checkedAt', 'startedAt', 'firstSubmissionRequestAt', 'lastSubmissionResponseAt']);
    return Object.fromEntries(Object.keys(value).sort().filter(key => !clocks.has(key))
      .map(key => [key, stable(value[key])]));
  };
  const observation = result => ({ ...Object.fromEntries(
    ['origin', 'status', 'reason', 'failureCode', 'actionType', 'actionAttempted', 'submissionAttempted', 'evidence', 'cycle',
      'requiredActionTypes', 'firstSubmissionFailure', 'submissionDiagnostics', 'verificationRecoveryDiagnostics',
      'continuationDiagnostics', 'sessionDiagnostics', 'readiness'].map(key => [key, result[key]])),
    ...(Array.isArray(result.actionResults) ? { actionResults: result.actionResults.map(observation) } : {}) });
  return JSON.stringify(results.map(result => stable(observation(result))));
}
