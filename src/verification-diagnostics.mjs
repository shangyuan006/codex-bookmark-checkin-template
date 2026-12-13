import { sanitizeChallengeClick, sanitizeVerificationError } from './challenge-click-diagnostics.mjs';

// Persist only fixed stages, timestamps, counts and public numeric error codes. Never
// persist console text, frame URLs, response bodies or verification tokens.
export function watchVerificationDiagnostics(page, { now = Date.now, watchdogMs = 0, provider = 'cloudflare' } = {}) {
  if (!['cloudflare', 'aliyun', 'auto'].includes(provider)) throw new Error('Unsupported verification provider');
  let observedProvider = provider === 'auto' ? 'unknown' : provider;
  const startedAt = now(), known = new WeakSet(), codes = new Set(), events = [];
  const observationStartedAt = new Date().toISOString();
  let attached = 0, detached = 0, failed = 0, firstWidgetAt = null, widgetVisible = false;
  let widgetStage = null;
  let attemptId = 0, clickPhase = null, clickStartedAt = null, lastClick = null;
  let submission = {}, clickBaseline = { requests: 0, responses: 0, rejected: 0 }, postClick = null, responseReady = false;
  const errorObservations = [];
  const elapsed = () => Math.max(0, now() - startedAt);
  const isChallenge = value => {
    try {
      const url = new URL(value);
      const cf = url.hostname === 'challenges.cloudflare.com';
      const aliyun = ['o.alicdn.com', 'g.alicdn.com'].includes(url.hostname) && url.pathname.startsWith('/captcha-frontend/')
        || /(?:^|\.)(?:captcha-open[^.]*|static-captcha[^.]*)\.aliyuncs\.com$/.test(url.hostname);
      return provider === 'auto' ? cf || aliyun : provider === 'cloudflare' ? cf : aliyun;
    } catch { return false; }
  };
  const event = kind => { events.push({ kind, elapsedMs: elapsed(), provider: observedProvider }); if (events.length > 24) events.shift(); };
  const afterClick = () => {
    if (!lastClick?.clicked || !postClick) return;
    postClick.additionalRequestCount = Math.max(0, (submission.submissionRequestCount ?? 0) - clickBaseline.requests);
    postClick.additionalResponseCount = Math.max(0, (submission.submissionResponseCount ?? 0) - clickBaseline.responses);
    postClick.outcome = submission.submissionResponseConfirmed === true ? 'submission_confirmed'
      : postClick.additionalResponseCount > 0 && submission.submissionRejectedCount > clickBaseline.rejected ? 'submission_rejected'
      : postClick.additionalRequestCount > 0 ? 'submission_observed'
      : postClick.lastWidgetStage === 'rejected' ? 'verification_rejected'
      : postClick.lastWidgetStage === 'expired' ? 'verification_expired'
      : postClick.responseReadyObserved || postClick.passedPanelObserved ? 'verification_passed_without_submission'
      : postClick.lastWidgetStage === 'absent' ? 'widget_disappeared'
      : 'awaiting_verification';
  };
  const frame = value => {
    if (!known.has(value) && isChallenge(value.url())) {
      known.add(value); attached++; event('frame_observed');
    }
  };
  const detach = value => { if (known.has(value)) { detached++; event('frame_detached'); } };
  const requestFailed = request => { if (isChallenge(request.url())) { failed++; event('request_failed'); } };
  const consoleMessage = message => {
    if (observedProvider !== 'cloudflare') return;
    const match = /(?:turnstile|cloudflare)[\s\S]{0,80}?\b([1-9]\d{4,5})\b/i.exec(message.text());
    if (match && codes.size < 12) {
      codes.add(Number(match[1])); event('public_error_code');
      const observation = sanitizeVerificationError({ code: Number(match[1]), elapsedMs: elapsed(),
        ...(attemptId && clickPhase ? { attemptId } : {}), phase: clickPhase });
      if (observation) { errorObservations.push(observation); if (errorObservations.length > 24) errorObservations.shift(); }
    }
  };
  page.on('frameattached', frame); page.on('framenavigated', frame); page.on('framedetached', detach);
  page.on('requestfailed', requestFailed); page.on('console', consoleMessage);
  for (const value of page.frames?.() ?? []) frame(value);
  return {
    beginClickAttempt() {
      attemptId++; clickPhase = 'before_click'; clickStartedAt = new Date().toISOString();
      clickBaseline = { requests: submission.submissionRequestCount ?? 0, responses: submission.submissionResponseCount ?? 0,
        rejected: submission.submissionRejectedCount ?? 0 };
      return attemptId;
    },
    observeClickProgress(value) {
      if (value?.phase === 'dispatch_click') clickPhase = 'dispatching';
    },
    finishClickAttempt(value) {
      lastClick = sanitizeChallengeClick({ clicked: value?.clicked === true,
        outcome: /^[a-z_]{1,80}$/.test(value?.outcome ?? '') ? value.outcome : 'unknown',
        details: value?.details, attemptId, startedAt: clickStartedAt });
      clickPhase = lastClick.clicked ? 'after_click' : null;
      postClick = lastClick.clicked ? { attemptId, outcome: 'awaiting_verification', responseReadyObserved: false,
        passedPanelObserved: false, additionalRequestCount: 0, additionalResponseCount: 0 } : null;
      return lastClick;
    },
    observeSubmission(value) {
      submission = value ?? {};
      const previous = postClick?.outcome;
      afterClick();
      if (postClick && previous !== postClick.outcome) event('post_click_' + postClick.outcome);
    },
    observeReadiness(readiness) {
      if (provider === 'auto' && ['cloudflare', 'aliyun', 'unknown', 'mixed'].includes(readiness.verificationProvider)) {
        observedProvider = readiness.verificationProvider;
      }
      widgetVisible = readiness.widgetPresent === true;
      if (['absent','awaiting_trigger','awaiting_drag','checking','rejected','expired','passed','visible_unknown'].includes(readiness.verificationStage)) {
        if (widgetStage !== readiness.verificationStage) event('widget_'+readiness.verificationStage);
        widgetStage = readiness.verificationStage;
      }
      if (responseReady !== (readiness.responseReady === true)) {
        responseReady = readiness.responseReady === true;
        event(responseReady ? 'response_ready' : 'response_cleared');
      }
      if (postClick) {
        if (['absent','awaiting_trigger','awaiting_drag','checking','rejected','expired','passed','visible_unknown'].includes(readiness.verificationStage)) {
          postClick.lastWidgetStage = readiness.verificationStage;
        }
        postClick.responseReadyObserved ||= responseReady;
        postClick.passedPanelObserved ||= readiness.verificationStage === 'passed';
        afterClick();
      }
      if (readiness.widgetPresent && firstWidgetAt === null) { firstWidgetAt = elapsed(); event('widget_visible'); }
    },
    diagnostics: () => ({ provider: observedProvider, configuredProvider: provider, startedAt: observationStartedAt,
      manualRequired: observedProvider !== 'cloudflare' && widgetVisible,
      ...(widgetStage ? { widgetStage } : {}),
      challengeFrameCount: attached, challengeFrameDetachedCount: detached,
      challengeFrameReplacementCount: Math.min(detached, Math.max(0, attached - 1)), challengeRequestFailedCount: failed,
      publicErrorCodes: [...codes], firstWidgetAfterMs: firstWidgetAt,
      errorObservations: errorObservations.map(value => ({ ...value })),
      ...(postClick ? { postClick: { ...postClick } } : {}),
      ...(lastClick ? { click: { ...lastClick, ...(lastClick.details ? { details: { ...lastClick.details } } : {}) } } : {}),
      // A hint about the site's configured watchdog, not proof CF rejected it.
      siteWatchdogElapsed: watchdogMs > 0 && firstWidgetAt !== null && elapsed() - firstWidgetAt >= watchdogMs,
      events: events.map(value => ({ ...value })) }),
    stop() {
      page.off('frameattached', frame); page.off('framenavigated', frame); page.off('framedetached', detach);
      page.off('requestfailed', requestFailed); page.off('console', consoleMessage);
    },
  };
}
