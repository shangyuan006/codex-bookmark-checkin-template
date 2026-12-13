import { sanitizeSubmissionDiagnostics, sanitizeSequentialClickDiagnostics } from './sequential-click-diagnostics.mjs';
import { createHash } from 'node:crypto';
import { sanitizeChallengeClick, sanitizeVerificationError, sanitizeVerificationPostClick } from './challenge-click-diagnostics.mjs';

const kinds = new Set(['observation', 'submission', 'verification', 'verification_recovery', 'completion']);
const states = new Set(['signed', 'already_signed', 'not_signed', 'ready', 'unconfirmed', 'needs_attention',
  'login_required', 'interactive_challenge', 'managed_challenge', 'managed_challenge_timeout', 'deferred', 'error', 'not_available']);
const stages = new Set(['absent', 'awaiting_trigger', 'awaiting_drag', 'checking', 'rejected', 'expired', 'passed', 'visible_unknown']);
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
    'submissionResponseProcessingCount', 'submissionFailedRequestCount', 'submissionPendingResponseCount',
    'submissionBodyUnconfirmedCount', 'submissionBodyTimeoutCount']) {
    if (Number.isInteger(value[key]) && value[key] >= 0 && value[key] <= 10000) result[key] = value[key];
  }
  if (Number.isInteger(value.submissionResponseStatus) && value.submissionResponseStatus >= 100
    && value.submissionResponseStatus <= 599) result.submissionResponseStatus = value.submissionResponseStatus;
  if (stages.has(value.verificationStage)) result.verificationStage = value.verificationStage;
  if (['aliyun', 'cloudflare', 'unknown', 'mixed'].includes(value.provider)) result.provider = value.provider;
  if (Array.isArray(value.publicErrorCodes)) {
    const codes = [...new Set(value.publicErrorCodes.filter(code => Number.isInteger(code) && code >= 10000 && code <= 999999))].slice(0, 12);
    if (codes.length) result.publicErrorCodes = codes;
  }
  if (typeof value.verificationClicked === 'boolean') result.verificationClicked = value.verificationClicked;
  const verificationClick = sanitizeChallengeClick(value.verificationClick);
  if (verificationClick) result.verificationClick = verificationClick;
  const verificationError = sanitizeVerificationError(value.verificationError);
  if (verificationError) result.verificationError = verificationError;
  const verificationPostClick = sanitizeVerificationPostClick(value.verificationPostClick);
  if (verificationPostClick) result.verificationPostClick = verificationPostClick;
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
    if (fixed.verificationPostClick && JSON.stringify(events.findLast(event => event.verificationPostClick)?.verificationPostClick)
      === JSON.stringify(fixed.verificationPostClick)) return;
    if (kind === 'verification' && (fixed.verificationClick || fixed.verificationError)
      && events.some(event => event.kind === kind && event.at === timestamp(at)
        && JSON.stringify(snapshot(event)) === JSON.stringify(fixed))) return;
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
  for (const item of [recovery?.verification, verification]) {
    if (item?.publicErrorCodes?.length || typeof item?.click?.clicked === 'boolean') append('verification', {
      provider: item.provider, publicErrorCodes: item.publicErrorCodes, verificationClicked: item.click?.clicked,
      verificationClick: item.click,
    }, item.click?.startedAt);
    if (item?.postClick) append('verification', { provider: item.provider, verificationPostClick: item.postClick });
    for (const error of item?.errorObservations ?? []) append('verification', {
      provider: item.provider, verificationError: error,
    }, Number.isFinite(Date.parse(item.startedAt))
      ? new Date(Date.parse(item.startedAt) + error.elapsedMs).toISOString() : undefined);
  }
  const verificationStart = Date.parse(verification?.startedAt ?? '');
  if (Number.isFinite(verificationStart)) for (const event of verification.events ?? []) {
    const stage = event.kind.replace(/^widget_/, '');
    if (stages.has(stage)) append('verification', { provider: event.provider ?? verification.provider, verificationStage: stage },
      new Date(verificationStart + event.elapsedMs).toISOString());
  }
  append('observation', { status: result?.status, failureCode: observed.failureCode,
    protected: result?.failureCode === 'submission_quarantined',
    verificationStage: observed?.readiness?.verificationStage ?? result?.readiness?.verificationStage ?? diagnostic?.verification?.widgetStage,
    provider: observed?.readiness?.verificationProvider ?? diagnostic?.verification?.provider,
    buttonVisible: observed?.readiness?.buttonVisible ?? result?.readiness?.buttonVisible,
    buttonEnabled: observed?.readiness?.buttonEnabled ?? result?.readiness?.buttonEnabled });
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

// Only report publication is debounced. Every pass still persists its actual
// observations, and neither this state nor its hashes can authorize a click.
export function manualReportPublication(results, previous, now = new Date(), { force = false } = {}) {
  const waiting = new Set(['ready', 'unconfirmed', 'needs_attention', 'interactive_challenge', 'managed_challenge', 'managed_challenge_timeout']);
  const important = result => {
    const value = { ...result };
    if (waiting.has(value.status)) {
      value.status = 'waiting'; delete value.reason;
      if (/^same_page_(?:completion_unconfirmed|waiting_[a-z_]+)$/.test(value.failureCode ?? '')) delete value.failureCode;
    }
    if (value.readiness) value.readiness = { verificationStage: value.readiness.verificationStage,
      provider: value.readiness.provider };
    if (value.sessionDiagnostics) value.sessionDiagnostics = { ...value.sessionDiagnostics,
      events: value.sessionDiagnostics.events.filter(event => event.kind !== 'observation') };
    if (Array.isArray(value.actionResults)) value.actionResults = value.actionResults.map(important);
    return value;
  };
  const withoutObservations = result => ({ ...result,
    ...(result.sessionDiagnostics ? { sessionDiagnostics: { ...result.sessionDiagnostics,
      events: result.sessionDiagnostics.events.filter(event => event.kind !== 'observation') } } : {}),
    ...(Array.isArray(result.actionResults) ? { actionResults: result.actionResults.map(withoutObservations) } : {}) });
  const hash = value => createHash('sha256').update(value).digest('hex');
  const values = results.map(withoutObservations);
  const key = hash(manualObservationKey(values)), criticalKey = hash(manualObservationKey(values.map(important)));
  const at = now.getTime(), valid = previous && ['key', 'criticalKey'].every(field => /^[a-f0-9]{64}$/.test(previous[field] ?? ''))
    && Number.isFinite(Date.parse(previous.publishedAt));
  const candidateSince = valid && previous.candidateKey === key ? previous.candidateSince : now.toISOString();
  const publish = force || !valid || criticalKey !== previous.criticalKey
    || key !== previous.key && at - Date.parse(candidateSince) >= 15000 && at - Date.parse(previous.publishedAt) >= 60000;
  return { publish, state: publish ? { key, criticalKey, publishedAt: now.toISOString() }
    : { key: previous.key, criticalKey: previous.criticalKey, publishedAt: previous.publishedAt,
      candidateKey: key, candidateSince } };
}
