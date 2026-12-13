import { sanitizeChallengeClick, sanitizeVerificationError, sanitizeVerificationPostClick } from './challenge-click-diagnostics.mjs';

const phases = new Set(['scan_control', 'trial_click', 'recheck_control', 'reserve_intent', 'dispatch_click', 'completed']);
const outcomes = new Set(['in_progress', 'failed', 'not_dispatched', 'click_returned']);
const errors = new Set(['timeout', 'context_unavailable', 'failed']);

// Persist fixed categories and relative timing, never browser error text,
// control labels, page URLs, or values from the document.
export function sanitizeSequentialClickDiagnostics(value) {
  if (!value || !phases.has(value.phase) || !outcomes.has(value.outcome)
    || typeof value.dispatchInvoked !== 'boolean') return null;
  return { phase: value.phase, outcome: value.outcome, dispatchInvoked: value.dispatchInvoked,
    elapsedMs: Math.max(0, Math.min(300_000, Math.round(Number(value.elapsedMs) || 0))),
    ...(typeof value.startedAt === 'string' && Number.isFinite(Date.parse(value.startedAt))
      ? { startedAt: new Date(value.startedAt).toISOString() } : {}),
    ...(typeof value.pageChanged === 'boolean' ? { pageChanged: value.pageChanged } : {}),
    ...(errors.has(value.errorKind) ? { errorKind: value.errorKind } : {}) };
}

// These observations explain an uncertain intent; they never authorize a retry.
export function sanitizeSubmissionDiagnostics(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const result = {};
  for (const key of ['submissionRequestObserved', 'submissionEvidenceConfigured', 'submissionResponseConfirmed',
    'submissionRequestFailed', 'intentReserved', 'requestFailed']) {
    if (typeof value[key] === 'boolean') result[key] = value[key];
  }
  for (const key of ['submissionRequestCount', 'submissionResponseCount', 'submissionRejectedCount',
    'sameOriginWriteRequestCount', 'sameOriginWriteResponseCount',
    'submissionAwaitingResponseCount', 'submissionResponseProcessingCount', 'submissionFailedRequestCount',
    'submissionBodyUnconfirmedCount', 'submissionBodyTimeoutCount',
    'submissionPendingResponseCount', 'submissionVerificationRequiredCount', 'requestCount', 'rejectionCount',
    'verificationRejectionCount', 'pendingResponseCount', 'verificationRetryCount', 'preDispatchRetryCount']) {
    if (Number.isInteger(value[key]) && value[key] >= 0 && value[key] <= 10000) result[key] = value[key];
  }
  if (Number.isInteger(value.submissionResponseStatus) && value.submissionResponseStatus >= 100
    && value.submissionResponseStatus <= 599) result.submissionResponseStatus = value.submissionResponseStatus;
  for (const key of ['firstSubmissionRequestAt', 'lastSubmissionResponseAt']) {
    if (typeof value[key] === 'string' && Number.isFinite(Date.parse(value[key]))) result[key] = new Date(value[key]).toISOString();
  }
  const action = sanitizeSequentialClickDiagnostics(value.action);
  if (action) result.action = action;
  const firstPreDispatchFailure = sanitizeSequentialClickDiagnostics(value.firstPreDispatchFailure);
  if (firstPreDispatchFailure) result.firstPreDispatchFailure = firstPreDispatchFailure;
  if (['not_attempted', 'existing_intent', 'in_progress', 'not_dispatched',
    'click_returned', 'click_failed_or_uncertain'].includes(value.clickOutcome)) result.clickOutcome = value.clickOutcome;
  if (['completed', 'protected', 'rejected_intent_released', 'challenge_budget_exhausted'].includes(value.outcome)) result.outcome = value.outcome;
  if (value.submissionGuard && typeof value.submissionGuard === 'object') {
    const guard = {};
    for (const key of ['blockedCount', 'readOnlyBlockedCount', 'intentBlockedCount', 'documentBlockedCount']) {
      const count = value.submissionGuard[key];
      if (Number.isInteger(count) && count >= 0 && count <= 10000) guard[key] = count;
    }
    const blocked = value.submissionGuard.lastBlockedRequest;
    if (blocked && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(blocked.method)
      && ['document', 'xhr', 'fetch', 'other'].includes(blocked.resourceType) && typeof blocked.navigation === 'boolean'
      && ['configured_submission', 'action_path_match'].includes(blocked.endpointKind)
      && ['read_only', 'intent_protected'].includes(blocked.reason)) {
      guard.lastBlockedRequest = { method: blocked.method, resourceType: blocked.resourceType,
        navigation: blocked.navigation, endpointKind: blocked.endpointKind, reason: blocked.reason };
    }
    if (Object.keys(guard).length) result.submissionGuard = guard;
  }
  if (value.verification && typeof value.verification === 'object') {
    const verification = {};
    if (typeof value.verification.startedAt === 'string' && Number.isFinite(Date.parse(value.verification.startedAt))) {
      verification.startedAt = new Date(value.verification.startedAt).toISOString();
    }
    if (['cloudflare', 'aliyun', 'unknown', 'mixed'].includes(value.verification.provider)) verification.provider = value.verification.provider;
    if (['cloudflare', 'aliyun', 'auto'].includes(value.verification.configuredProvider)) verification.configuredProvider = value.verification.configuredProvider;
    if (typeof value.verification.manualRequired === 'boolean') verification.manualRequired = value.verification.manualRequired;
    if (['absent','awaiting_trigger','awaiting_drag','checking','rejected','expired','passed','visible_unknown'].includes(value.verification.widgetStage)) verification.widgetStage = value.verification.widgetStage;
    if (['not_rejected', 'awaiting_verification', 'verification_active', 'settling', 'ready'].includes(value.verification.recoveryStage)) verification.recoveryStage = value.verification.recoveryStage;
    if (Number.isInteger(value.verification.recoveryWaitMs) && value.verification.recoveryWaitMs >= 1000
      && value.verification.recoveryWaitMs <= 30000) verification.recoveryWaitMs = value.verification.recoveryWaitMs;
    for (const key of ['challengeFrameCount', 'challengeFrameDetachedCount', 'challengeFrameReplacementCount', 'challengeRequestFailedCount', 'probeCount', 'loadRetryCount']) {
      const count = value.verification[key];
      if (Number.isInteger(count) && count >= 0 && count <= 10000) verification[key] = count;
    }
    const first = value.verification.firstWidgetAfterMs;
    if (first === null || Number.isFinite(first) && first >= 0 && first <= 600000) verification.firstWidgetAfterMs = first;
    if (typeof value.verification.siteWatchdogElapsed === 'boolean') verification.siteWatchdogElapsed = value.verification.siteWatchdogElapsed;
    const challengeClick = sanitizeChallengeClick(value.verification.click);
    if (challengeClick) verification.click = challengeClick;
    const postClick = sanitizeVerificationPostClick(value.verification.postClick);
    if (postClick) verification.postClick = postClick;
    if (Array.isArray(value.verification.errorObservations)) verification.errorObservations = value.verification.errorObservations
      .map(sanitizeVerificationError).filter(Boolean).slice(-24);
    if (Array.isArray(value.verification.publicErrorCodes)) verification.publicErrorCodes = [...new Set(value.verification.publicErrorCodes
      .filter(code => Number.isInteger(code) && code >= 10000 && code <= 999999))].slice(0, 12);
    if (Array.isArray(value.verification.events)) verification.events = value.verification.events.filter(event =>
      ['frame_observed', 'frame_detached', 'request_failed', 'public_error_code', 'widget_visible',
        'widget_absent','widget_awaiting_trigger','widget_awaiting_drag','widget_checking','widget_rejected','widget_expired','widget_passed','widget_visible_unknown',
        'response_ready','response_cleared','post_click_submission_observed','post_click_submission_rejected',
        'post_click_submission_confirmed','post_click_widget_disappeared','post_click_verification_passed_without_submission',
        'post_click_verification_rejected','post_click_verification_expired','post_click_awaiting_verification'].includes(event?.kind)
      && Number.isFinite(event.elapsedMs) && event.elapsedMs >= 0 && event.elapsedMs <= 600000)
      .slice(-24).map(event => ({ kind: event.kind, elapsedMs: Math.round(event.elapsedMs),
        ...(['cloudflare', 'aliyun', 'unknown', 'mixed'].includes(event.provider) ? { provider: event.provider } : {}) }));
    if (Object.keys(verification).length) result.verification = verification;
  }
  return Object.keys(result).length ? result : null;
}

export function createSequentialClickDiagnostics(page, onProgress = () => {}) {
  const startedAt = Date.now(), initialUrl = page.url?.();
  let current = { phase: 'scan_control', outcome: 'in_progress', dispatchInvoked: false };
  const update = (phase, outcome = 'in_progress', extra = {}) => {
    current = sanitizeSequentialClickDiagnostics({ ...current, phase, outcome, ...extra,
      startedAt: new Date(startedAt).toISOString(), elapsedMs: Date.now() - startedAt, pageChanged: page.url?.() !== initialUrl });
    onProgress(current);
    return current;
  };
  return { update, snapshot: () => ({ ...current }), fail(error) {
    const message = String(error?.message ?? '');
    const errorKind = /timeout/i.test(message) ? 'timeout'
      : /detached|context.*destroyed|target.*closed/i.test(message) ? 'context_unavailable' : 'failed';
    const diagnostic = update(current.phase, 'failed', { errorKind });
    const failure = new Error('Sequential check-in control failed');
    failure.actionDiagnostics = diagnostic;
    return failure;
  } };
}
