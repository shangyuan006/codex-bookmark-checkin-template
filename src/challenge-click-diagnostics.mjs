// Only fixed observations leave the browser. DOM IDs, coordinates, text,
// frame URLs and verification responses must never enter reports or journals.
export function sanitizeChallengeClick(value) {
  if (typeof value?.clicked !== 'boolean' || !/^[a-z_]{1,80}$/.test(value.outcome ?? '')) return null;
  const result = { clicked: value.clicked, outcome: value.outcome };
  if (Number.isInteger(value.attemptId) && value.attemptId > 0 && value.attemptId <= 10000) result.attemptId = value.attemptId;
  if (typeof value.startedAt === 'string' && Number.isFinite(Date.parse(value.startedAt))) {
    result.startedAt = new Date(value.startedAt).toISOString();
  }
  const details = {};
  for (const key of ['documentLoaded', 'controlVisible', 'controlEnabled', 'controlUnchecked',
    'loading', 'positionStable', 'hitTarget', 'preClickRechecked']) {
    if (typeof value.details?.[key] === 'boolean') details[key] = value.details[key];
  }
  for (const key of ['frameStableMs', 'reservationWaitMs', 'recheckCount', 'layoutChangeCount',
    'controlReplacementCount', 'frameReplacementCount']) {
    const number = value.details?.[key];
    if (Number.isFinite(number) && number >= 0 && number <= 600000) details[key] = Math.round(number);
  }
  if (Object.keys(details).length) result.details = details;
  return result;
}

export function sanitizeVerificationError(value) {
  if (!Number.isInteger(value?.code) || value.code < 10000 || value.code > 999999
    || !Number.isFinite(value.elapsedMs) || value.elapsedMs < 0 || value.elapsedMs > 600000) return null;
  const result = { code: value.code, elapsedMs: Math.round(value.elapsedMs), source: 'console',
    association: Number.isInteger(value.attemptId) && value.attemptId > 0 && value.attemptId <= 10000 ? 'temporal_only' : 'unassociated',
    phase: ['before_click', 'dispatching', 'after_click'].includes(value.phase)
      ? value.phase : 'unassociated' };
  if (Number.isInteger(value.attemptId) && value.attemptId > 0 && value.attemptId <= 10000) result.attemptId = value.attemptId;
  return result;
}

export function sanitizeVerificationPostClick(value) {
  const outcomes = ['awaiting_verification', 'verification_rejected', 'verification_expired', 'widget_disappeared',
    'verification_passed_without_submission', 'submission_observed', 'submission_rejected', 'submission_confirmed'];
  if (!value || !outcomes.includes(value.outcome) || !Number.isInteger(value.attemptId)
    || value.attemptId < 1 || value.attemptId > 10000) return null;
  const result = { attemptId: value.attemptId, outcome: value.outcome };
  if (['absent','awaiting_trigger','awaiting_drag','checking','rejected','expired','passed','visible_unknown'].includes(value.lastWidgetStage)) {
    result.lastWidgetStage = value.lastWidgetStage;
  }
  for (const key of ['responseReadyObserved', 'passedPanelObserved']) {
    if (typeof value[key] === 'boolean') result[key] = value[key];
  }
  for (const key of ['additionalRequestCount', 'additionalResponseCount']) {
    if (Number.isInteger(value[key]) && value[key] >= 0 && value[key] <= 10000) result[key] = value[key];
  }
  return result;
}
