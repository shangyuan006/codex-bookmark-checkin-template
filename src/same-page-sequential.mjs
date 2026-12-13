import { getConfiguredSequentialActionRule, readConfiguredSequentialStepEvidence, clickConfiguredSequentialAction,
  dismissConfiguredPreCheckinOverlay, watchConfiguredSequentialResponses } from './browser.mjs';
import { bindSuccessEvidence, successEvidence, dailyReadinessEvidence, reconcileCheckinResult } from './checkin-evidence.mjs';
import { createSubmissionScope, guardPageSubmissions, reconcileSubmissionResult, partitionSubmissions } from './submission-guard.mjs';
import { readSequentialStatus } from './sequential-status.mjs';
import { continueCheckinOnSamePage, getSamePageManualRule, readSamePageReadiness, readSamePageLocationState, samePageMaySubmit, samePageVerificationPending, createSamePageReadinessReader } from './same-page-checkin.mjs';
import { watchVerificationDiagnostics } from './verification-diagnostics.mjs';
import { assertBookmarkNavigation, safeLogUrl } from './security.mjs';
import { sequentialVerificationRecoveryKey, exactVerificationRejection, frozenSequentialRejection, nativeReplayChallengeKey, createSequentialVerificationRecoveryWait } from './sequential-verification-recovery.mjs';
import { piggoCalendarRule, readPiggoCalendarState } from './piggo-calendar.mjs';
import { unsignedRecoveryPolicy, unsignedRecoveryEndpoints } from './unsigned-recovery.mjs';
import { resumeConfiguredIdleUnlock } from './idle-unlock.mjs';
import { resumeConfiguredRetainedLogin } from './retained-credential-login.mjs';
import { recoverVerificationLoad } from './verification-load-recovery.mjs';
import { recoverVerificationSession } from './verification-session-recovery.mjs';

export function samePageSequentialStep(target, config, rule) {
  if (!rule.sequentialActionType) return null;
  const steps = getConfiguredSequentialActionRule(target, config)?.steps;
  if (steps?.length !== 1 || steps[0].actionType !== rule.sequentialActionType
    || new URL(steps[0].url).origin !== target.origin || new URL(steps[0].url).pathname !== rule.expectedPath) {
    throw new Error('Same-page sequential continuation requires one matching configured step');
  }
  if (rule.authenticatedActionFallback && (!steps[0].dailyCheckin
    || steps[0].statusCheck?.reader !== 'page_daily_rewards' || steps[0].statusCheck.pageFallback !== true
    || steps[0].statusCheck.transport !== 'context_get')) throw new Error('Authenticated action fallback requires reviewed reward GET evidence');
  return steps[0];
}

export function samePageSequentialResult(result, target, config, step) {
  if (!step) return result;
  const now = new Date();
  const actionTarget = { ...target, actionType: step.actionType };
  const action = reconcileCheckinResult({ ...result, actionType: step.actionType }, result.evidence,
    now, { target: actionTarget, config, requireBinding: true });
  // Rebind the aggregate identity only after validating the original step.
  // Preserve its real source, observation time and authority level.
  const evidence = ['signed', 'already_signed'].includes(action.status)
    ? { ...action.evidence, binding: { ...action.evidence.binding, actionType: target.actionType ?? 'checkin' } }
    : result.evidence;
  return bindSuccessEvidence({ ...action, actionType: target.actionType ?? 'checkin', evidence,
    requiredActionTypes: [step.actionType], actionResults: [action],
    submissionTrackedPerAction: true }, target, config, now);
}

async function readSamePageUnsignedEvidence(page, target, config, step, readEvidence) {
  const url = assertBookmarkNavigation(page.url(), target.allowedOrigins ?? [target.origin]);
  if (!step.dailyCheckin || url !== step.url) return null;
  const before = await readEvidence(page, step, 'before');
  if (page.url() !== url || before.done || before.state?.status !== 'ready' || before.state.unresolvedChallenge) return null;
  const status = step.statusCheck ? await readSequentialStatus(page.request, step.statusCheck, { page, target, config }) : null;
  if (page.url() !== url || status && status.status !== 'not_signed') return null;
  if (!status && before.explicitDailyUnsigned !== true) return null;
  return dailyReadinessEvidence(target, config, { source: status ? 'status_endpoint' : 'page_text',
    observedOrigin: new URL(url).origin });
}

// Retains the logged-in document except for explicit reviewed GET preparation
// before an action. Observers never navigate or interrupt a pending site replay.
export async function continueNativeSamePage(page, target, config, { readOnly = false, continuationOnly = false,
  deferCalendarProbe = false,
  nativeDebugPort,
  waitMs = 45_000, now = Date.now, delay = ms => new Promise(resolve => setTimeout(resolve, ms)),
  advanceChallenge, readEvidence = readConfiguredSequentialStepEvidence, readReady = readSamePageReadiness,
  clickAction = clickConfiguredSequentialAction, dismiss = dismissConfiguredPreCheckinOverlay } = {}) {
  const rawRule = getSamePageManualRule(target, config);
  if (rawRule?.browserMode !== 'native') throw new Error('Native same-page rule is required');
  const step = samePageSequentialStep(target, config, rawRule);
  if (!step) throw new Error('Native same-page continuation requires a sequential step');
  const rule = { ...rawRule, actionName: step.actionTexts[0], actionTextPattern: step.actionTextPattern };
  const readSubmissionReady = createSamePageReadinessReader(page, target, rule, { readReady, now });
  const actionTarget = { ...target, actionType: step.actionType };
  const challengeRuleKey = nativeReplayChallengeKey(actionTarget, config);
  const idleUnlockDiagnostics = await resumeConfiguredIdleUnlock(page, target, config, {
    nativeDebugPort, allowSubmit: !readOnly && !continuationOnly,
  });
  const retainedLoginDiagnostics = await resumeConfiguredRetainedLogin(page, target, config, {
    nativeDebugPort, allowSubmit: !readOnly && !continuationOnly,
  });
  const scope = createSubmissionScope(config.submissionJournalPath, actionTarget, config);
  const calendarEnabled = !!piggoCalendarRule(actionTarget, config);
  let calendarProbe;
  const readCalendar = async () => {
    const observed = await readPiggoCalendarState(page.context(), actionTarget, config, { retainedPage: page });
    calendarProbe = { checkedAt: new Date().toISOString(), status: observed?.status ?? 'unconfirmed',
      ...(observed?.calendarDiagnostics ? { diagnostics: observed.calendarDiagnostics } : {}) };
    return observed;
  };
  const currentEntries = partitionSubmissions(await scope.pending(), actionTarget, config).current;
  const fingerprints = new Set(currentEntries.map(entry => entry.accountFingerprint).filter(value => /^[a-f0-9]{64}$/.test(value ?? '')));
  const retainedFingerprint = fingerprints.size === 1 ? [...fingerprints][0] : null;
  // Only an observer of an already bound pending action may defer its periodic
  // probe. Neither this hint nor a previous negative result permits a click.
  const deferredProbe = calendarEnabled && readOnly && continuationOnly && deferCalendarProbe && retainedFingerprint;
  let calendar = calendarEnabled && !deferredProbe ? await readCalendar() : null;
  const recovery = calendar?.status === 'not_signed' ? await recoverVerificationSession(page, actionTarget, config, {
    allowed: !readOnly && !continuationOnly, scope, calendar, readReady: readSubmissionReady, readCalendar,
  }) : null;
  const verificationSessionRecovery = recovery && { attempted: recovery.attempted, recovered: recovery.recovered, outcome: recovery.outcome };
  if (recovery?.calendar) calendar = recovery.calendar;
  const rewardsEnabled = step.statusCheck?.reader === 'page_daily_rewards';
  const readRewards = () => readSequentialStatus(page.request, step.statusCheck, { page, target: actionTarget, config });
  let rewards = rewardsEnabled ? await readRewards() : null;
  const rewardStopResult = fresh => fresh.accountFingerprint && fresh.accountFingerprint !== rewards.accountFingerprint
    ? { status: 'login_required', failureCode: 'reward_account_changed', reason: '当前账号已变化，停止签到接续' }
    : fresh.status === 'already_signed' && fresh.accountFingerprint === rewards.accountFingerprint
      || fresh.status === 'login_required' ? fresh : null;
  const calendarResult = async observed => {
    await scope.observe(observed);
    return samePageSequentialResult({ ...reconcileSubmissionResult(observed, await scope.allPending(), actionTarget, config),
      ...(calendarProbe ? { calendarProbe } : {}),
      ...(verificationSessionRecovery ? { verificationSessionRecovery } : {}),
      ...(retainedLoginDiagnostics ? { retainedLoginDiagnostics } : {}),
      ...(idleUnlockDiagnostics ? { idleUnlockDiagnostics } : {}) }, target, config, step);
  };
  if (rewardsEnabled && (rewards?.status === 'already_signed' || rewards?.status === 'login_required'
    || !rewards?.accountFingerprint)) return calendarResult(rewards);
  if (recovery?.attempted && !recovery.recovered) return calendarResult({ status: 'needs_attention',
    failureCode: 'verification_session_reload_unconfirmed', retryable: false,
    reason: '已尝试一次恢复验证页面，但账号或当日状态尚未重新确认，未提交签到' });
  if (calendarEnabled && !deferredProbe && calendar?.status !== 'not_signed') {
    if (!['signed', 'already_signed'].includes(calendar?.status)) {
      const location = await readSamePageLocationState(page, target, rule);
      calendar = { ...calendar, ...location, readiness: await readSubmissionReady() };
    }
    return calendarResult(calendar);
  }
  let unsignedRecoveryReserved = false;
  if (calendarEnabled && !readOnly && !continuationOnly && unsignedRecoveryPolicy(actionTarget, config)) {
    const { current: entries } = partitionSubmissions(await scope.pending(), actionTarget, config);
    const documentStartedAt = await page.evaluate(() => performance.timeOrigin).catch(() => null);
    const ready = await readSubmissionReady();
    if (entries.length === 1 && entries[0].cycleId === calendar.evidence.binding.cycleId
      && entries[0].accountFingerprint === calendar.accountFingerprint
      && Number.isFinite(documentStartedAt) && documentStartedAt > Date.parse(entries[0].startedAt)
      && ready.buttonReady && !ready.widgetPresent && !ready.responseReady) {
      let lateRequest = false;
      const endpoints = unsignedRecoveryEndpoints(actionTarget, config, step);
      const matches = url => url.origin === target.origin
        && endpoints.some(value => value.urlPath === url.pathname);
      const freeze = async route => {
        const request = route.request(), url = new URL(request.url());
        if (endpoints.some(value => value.urlPath === url.pathname && value.methods.includes(request.method()))) {
          lateRequest = true; await route.abort('blockedbyclient');
        }
        else await route.fallback();
      };
      await page.route(matches, freeze);
      try {
        await delay(2000);
        const freshReady = await readSubmissionReady();
        if (!lateRequest && freshReady.buttonReady && !freshReady.widgetPresent && !freshReady.responseReady
          && await page.evaluate(() => performance.timeOrigin) === documentStartedAt) {
          calendar = await readCalendar();
          const finalReady = await readSubmissionReady();
          if (!lateRequest && calendar?.status === 'not_signed' && finalReady.buttonReady
            && !finalReady.widgetPresent && !finalReady.responseReady
            && await page.evaluate(() => performance.timeOrigin) === documentStartedAt) {
            try { await scope.reserveUnsignedRecovery(calendar, { documentStartedAt }); unsignedRecoveryReserved = true; }
            catch { /* Preserve the original intent if the locked proof check fails. */ }
          }
        }
      } finally { await page.unroute(matches, freeze); }
      if (calendar?.status !== 'not_signed') return calendarResult(calendar);
    }
  }
  const pending = await scope.pending();
  let continuedCycle = false;
  if (!readOnly && pending.length && !partitionSubmissions(pending, actionTarget, config).current.length) {
    await dismiss(page, target, target.origin, config, { waitForAppearance: false });
    const unsigned = await readSamePageUnsignedEvidence(page, actionTarget, config, step, readEvidence);
    if (unsigned) {
      await scope.prepareNewCycleAfterVerifiedReadiness(unsigned);
      continuedCycle = true;
    }
  }
  const remaining = await scope.pending();
  const blocked = remaining.length > 0 && !unsignedRecoveryReserved;
  const currentPending = partitionSubmissions(remaining, actionTarget, config).current.length > 0;
  let watcher = watchConfiguredSequentialResponses(page, step, target.origin);
  const verification = watchVerificationDiagnostics(page, { now, watchdogMs: Number(rule.verificationTimeoutMs) || 0,
    provider: rule.verificationProvider ?? 'cloudflare' });
  const deadline = now() + Math.max(500, Math.min(120_000, waitMs));
  let intentReserved = currentPending, progress = {}, challengeAttempted = false, actionDiagnostics = null;
  let challengeStartedAt = null, challengeProbes = 0;
  let challengeClick = null, retryPrepared = false, verificationRetried = false;
  let verificationRecoveryDiagnostics = null;
  let verificationLoadRecovery, loadRecoveryChecked = false, nextRewardsRead = 0;
  const recoveryKey = sequentialVerificationRecoveryKey(actionTarget, config);
  const recoveryWait = createSequentialVerificationRecoveryWait({ now, waitMs: rule.verificationTimeoutMs });
  // After a prior intent, observe only. Even a read-only abort route would
  // interrupt the site's delayed replay after successful verification.
  let submissionGuard;
  try {
    if (!blocked && !readOnly) submissionGuard = await guardPageSubmissions(page, actionTarget, scope);
    let result = await continueCheckinOnSamePage({
      now, delay, rule, attentionAfterMs: rule.attentionAfterMs,
      initialSubmissionAttempted: currentPending && !unsignedRecoveryReserved,
      isClosed: () => page.isClosed(), shouldClose: async () => now() >= deadline,
      stopReason: '同页观察时限已到，保留原生项目窗口继续接续',
      readState: async () => {
        const url = assertBookmarkNavigation(page.url(), target.allowedOrigins ?? [target.origin]);
        if (new URL(url).origin !== target.origin || new URL(url).pathname !== rule.expectedPath) {
          return await readSamePageLocationState(page, target, rule) ?? { status: 'unconfirmed' };
        }
        await dismiss(page, target, target.origin, config, { waitForAppearance: false });
        const observation = await readEvidence(page, step, 'after', watcher.confirmed());
        if (page.url() !== url) return { status: 'unconfirmed' };
        if (rewardsEnabled) {
          if (now() >= nextRewardsRead || observation.done) {
            const fresh = await readRewards(); nextRewardsRead = now() + 1500;
            const stop = rewardStopResult(fresh);
            if (stop) return stop;
          }
          return observation.done ? { status: 'unconfirmed' } : observation.state;
        }
        return observation.done ? observation : observation.state;
      },
      readReady: async () => {
        let readiness = await readSubmissionReady();
        if (!readOnly && !continuationOnly && !blocked && !intentReserved && !loadRecoveryChecked
          && rule.verificationLoadRecovery && readiness.verificationLoadFailed) {
          loadRecoveryChecked = true;
          verificationLoadRecovery = await recoverVerificationLoad(page, actionTarget, config, rule, scope,
            { accountFingerprint: rewards?.accountFingerprint, readStatus: readRewards });
          if (verificationLoadRecovery?.recovered) {
            challengeAttempted = false; challengeStartedAt = null;
            readiness = await readSubmissionReady();
          }
        }
        if (rule.authenticatedActionFallback && !rewards?.accountFingerprint) readiness.authenticatedActionReady = false;
        verification.observeReadiness(readiness);
        verification.observeSubmission(watcher.diagnostics());
        recoveryWait.observe(readiness, watcher.diagnostics(), verification.diagnostics());
        const provider = readiness.verificationProvider ?? rule.verificationProvider ?? 'cloudflare';
        const challengeDocument = challengeRuleKey && typeof page.evaluate === 'function' && { ruleKey: challengeRuleKey,
          accountFingerprint: calendar?.accountFingerprint,
          documentStartedAt: await page.evaluate(() => performance.timeOrigin).catch(() => null) };
        const mayContinueChallenge = !readOnly && !continuationOnly
          && (!blocked || challengeDocument && await scope.nativeChallengeMayContinue(challengeDocument));
        if (!readOnly && mayContinueChallenge && !continuationOnly && provider === 'cloudflare'
          && rule.nativeClickChallenge === true && readiness.widgetPresent
          && !readiness.responseReady && !readiness.authenticatedActionReady && !readiness.verificationLoadFailed
          && !challengeAttempted && advanceChallenge) {
          challengeStartedAt ??= now();
          const budget = Math.max(1000, Math.min(30_000, Number(rule.verificationTimeoutMs) || 12_000));
          if (now() - challengeStartedAt >= budget) {
            challengeAttempted = true;
            if (challengeDocument) await scope.finishNativeChallengeAttempt(challengeDocument, 'challenge_wait_timeout');
            return { ...readiness, buttonReady: false };
          }
          challengeProbes++;
          verification.beginClickAttempt();
          const outcome = await advanceChallenge(page, target.origin, {
            onProgress: value => verification.observeClickProgress(value),
            ...(challengeDocument ? {
              beforeClick: async () => {
                if (page.url() !== step.url) return false;
                const fresh = await readSubmissionReady();
                if (fresh.verificationProvider !== 'cloudflare' || !fresh.widgetPresent || fresh.responseReady
                  || await page.evaluate(() => performance.timeOrigin) !== challengeDocument.documentStartedAt) return false;
                return scope.reserveNativeChallengeClick(challengeDocument);
              },
            } : {}),
          });
          challengeClick = verification.finishClickAttempt(outcome);
          // A rendered host can precede its iframe. Reacquire transiently
          // missing/loading controls within one bounded attempt; click once.
          challengeAttempted = challengeClick.clicked || !new Set(['challenge_not_found', 'challenge_loading',
            'challenge_not_ready', 'challenge_frame_not_stable', 'challenge_frame_unreadable']).has(challengeClick.outcome);
          if (challengeAttempted && challengeDocument) await scope.finishNativeChallengeAttempt(challengeDocument,
            /^challenge_[a-z_]{1,60}$/.test(challengeClick.outcome) ? challengeClick.outcome : 'challenge_unconfirmed');
        }
        return readOnly || blocked ? { ...readiness, buttonReady: false } : readiness;
      },
      submit: async () => {
        if (readOnly || !retryPrepared && !unsignedRecoveryReserved && (await scope.pending()).length) return { clicked: false, intentReserved: true };
        if (!samePageMaySubmit(await readSubmissionReady(), rule)) return false;
        let stopResult, clicked;
        try {
          clicked = await clickAction(page, step, target.allowedOrigins ?? [target.origin], async () => {
            if (rewardsEnabled) {
              const fresh = await readRewards();
              stopResult = rewardStopResult(fresh);
              if (stopResult || fresh.accountFingerprint !== rewards.accountFingerprint
                || !samePageMaySubmit(await readSubmissionReady(), rule)) throw new Error('Reward account or action readiness changed');
            }
            if (continuedCycle && !retryPrepared) {
              const unsigned = await readSamePageUnsignedEvidence(page, actionTarget, config, step, readEvidence);
              if (!unsigned) throw new Error('Current daily unsigned state changed before submission');
              await scope.prepareNewCycleAfterVerifiedReadiness(unsigned);
            }
            await scope.begin({ accountFingerprint: calendar?.accountFingerprint ?? rewards?.accountFingerprint }); intentReserved = true;
            if (challengeRuleKey) await scope.bindNativeChallengeDocument({ ruleKey: challengeRuleKey,
              documentStartedAt: await page.evaluate(() => performance.timeOrigin) });
          }, { onProgress: value => { actionDiagnostics = value; } });
        }
        catch (error) {
          if (!stopResult) throw error;
          return { clicked: false, intentReserved, stopResult };
        }
        retryPrepared = false;
        unsignedRecoveryReserved = false;
        return { clicked: clicked.clicked, intentReserved };
      },
      recoverRejectedVerification: async readiness => {
        if (readOnly || blocked || !recoveryKey || verificationRetried || !readiness.buttonReady
          || readiness.widgetPresent || readiness.responseReady || !exactVerificationRejection(watcher.diagnostics())) return false;
        if (!recoveryWait.observe(readiness, watcher.diagnostics(), verification.diagnostics())) return false;
        const documentStart = await page.evaluate(() => performance.timeOrigin).catch(() => null);
        if (!Number.isFinite(documentStart)) return false;
        if (challengeRuleKey && !await scope.nativeChallengeMayContinue({ ruleKey: challengeRuleKey,
          documentStartedAt: documentStart, accountFingerprint: calendar?.accountFingerprint })) {
          verificationRecoveryDiagnostics = { ...watcher.diagnostics(), outcome: 'challenge_budget_exhausted' };
          return false;
        }
        const unsigned = await readSamePageUnsignedEvidence(page, actionTarget, config, step, readEvidence);
        if (!unsigned) return false;
        const fresh = await readSubmissionReady();
        if (!fresh.buttonReady || fresh.widgetPresent || fresh.responseReady || !exactVerificationRejection(watcher.diagnostics())
          || !recoveryWait.observe(fresh, watcher.diagnostics(), verification.diagnostics())
          || await page.evaluate(() => performance.timeOrigin).catch(() => null) !== documentStart) return false;
        // Freeze only the exact action endpoint, after the widget has ended.
        // Any late replay invalidates recovery; never interrupt an active widget.
        const matches = url => url.origin === target.origin && step.rejectionEvidence.some(value => value.urlPath === url.pathname);
        let lateReplay = false;
        const freeze = async route => {
          const request = route.request(), url = new URL(request.url());
          if (step.rejectionEvidence.some(value => value.urlPath === url.pathname && value.methods.includes(request.method()))) {
            lateReplay = true; await route.abort('blockedbyclient');
          }
          else await route.fallback();
        };
        await page.route(matches, freeze);
        try {
          await watcher.stop();
          verificationRecoveryDiagnostics = { ...watcher.diagnostics(), outcome: 'protected' };
          const rejection = frozenSequentialRejection(watcher.diagnostics());
          const proof = await readSamePageUnsignedEvidence(page, actionTarget, config, step, readEvidence);
          const final = await readSubmissionReady();
          if (lateReplay || !rejection || !proof || !final.buttonReady || final.widgetPresent || final.responseReady
            || !recoveryWait.observe(final, watcher.diagnostics(), verification.diagnostics())
            || await page.evaluate(() => performance.timeOrigin).catch(() => null) !== documentStart) return false;
          await scope.beginAfterRejectedSequentialVerification(proof, recoveryKey, rejection);
          verificationRecoveryDiagnostics.outcome = 'rejected_intent_released';
          verificationRetried = true; retryPrepared = true;
          return true;
        } finally {
          await page.unroute(matches, freeze);
          watcher = watchConfiguredSequentialResponses(page, step, target.origin);
        }
      },
      readSubmissionDiagnostics: async () => {
        const submission = watcher.diagnostics();
        verification.observeSubmission(submission);
        return { ...submission,
          ...(submissionGuard ? { submissionGuard: submissionGuard.diagnostics() } : {}),
          intentReserved: intentReserved || partitionSubmissions(await scope.pending(), actionTarget, config).current.length > 0,
          ...(actionDiagnostics ? { action: actionDiagnostics } : {}),
          verification: { ...verification.diagnostics(), probeCount: challengeProbes,
            ...recoveryWait.diagnostics(),
            ...(verificationLoadRecovery ? { loadRetryCount: Number(verificationLoadRecovery.attempted) } : {}),
            ...(challengeClick ? { click: challengeClick } : {}) },
          verificationRetryCount: Number(verificationRetried) };
      },
      onStage: async value => { progress = value; },
    });
    // A page completion or a newly observed write response always gets a fresh
    // authority check. Idle read-only passes do not query the calendar twice.
    const needsFinalCalendar = calendarEnabled && (!readOnly || ['signed', 'already_signed'].includes(result.status)
      || result.submissionDiagnostics?.submissionResponseCount > 0);
    if (needsFinalCalendar) {
      const finalCalendar = await readCalendar();
      const expectedFingerprint = calendar?.accountFingerprint ?? retainedFingerprint;
      if (['signed', 'already_signed'].includes(finalCalendar?.status)
        && finalCalendar.accountFingerprint === expectedFingerprint) result = { ...result, ...finalCalendar };
      else if (['signed', 'already_signed'].includes(result.status)) result = { ...result, status: 'unconfirmed',
        failureCode: 'piggo_calendar_unconfirmed', reason: '页面文字已变化，但当日日历接口尚未确认签到完成' };
    }
    const complete = ['signed', 'already_signed'].includes(result.status);
    if (!complete && result.failureCode === 'reward_account_changed') result = { ...result, status: 'login_required' };
    else if (!complete && progress.readiness?.pageStatus === 'login_required') result = { ...result,
      status: 'login_required', failureCode: 'same_page_login_required', reason: '原签到标签已返回登录表单，需要恢复登录' };
    else if (!complete && progress.readiness?.verificationLoadFailed) result = { ...result,
      failureCode: 'verification_load_failed', reason: '真人验证组件加载失败或超时，保留原页面等待处理' };
    else if (!complete && verificationRecoveryDiagnostics?.outcome === 'challenge_budget_exhausted') result = { ...result,
      failureCode: 'same_page_verification_budget_exhausted',
      reason: '本周期自动验证额度已用完，未再次提交签到，保留原页面等待人工处理' };
    else if (!complete && (progress.readiness?.verificationProvider ?? rule.verificationProvider) === 'aliyun' && progress.readiness?.widgetPresent) result = { ...result,
      failureCode: 'same_page_aliyun_verification_required',
      reason: '阿里云滑块验证尚未通过，保留原页面等待人工验证，通过后由站点自动续交签到' };
    else if (!complete && !result.failureCode) result = { ...result,
      failureCode: progress.readiness?.widgetPresent || samePageVerificationPending(result.submissionDiagnostics, rule) ? 'same_page_verification_unresolved'
        : progress.readiness?.pageStatus === 'login_required' ? 'same_page_login_required' : 'same_page_completion_unconfirmed' };
    const currentCycleSubmissionAttempted = intentReserved || result.submissionAttempted === true
      || partitionSubmissions(await scope.pending(), actionTarget, config).current.length > 0;
    result = bindSuccessEvidence({ ...result, origin: target.origin, url: safeLogUrl(page.url()), retryable: false,
      actionAttempted: currentCycleSubmissionAttempted, submissionAttempted: currentCycleSubmissionAttempted,
      currentCycleSubmissionAttempted, samePageStage: progress.stage, readiness: progress.readiness,
      ...(calendarProbe ? { calendarProbe } : {}),
      ...(verificationSessionRecovery ? { verificationSessionRecovery } : {}),
      ...(idleUnlockDiagnostics ? { idleUnlockDiagnostics } : {}),
      ...(retainedLoginDiagnostics ? { retainedLoginDiagnostics } : {}),
      ...(verificationRecoveryDiagnostics ? { verificationRecoveryDiagnostics } : {}),
      ...(verificationLoadRecovery ? { verificationLoadRecovery } : {}),
      ...(calendar?.accountFingerprint ? { accountFingerprint: calendar.accountFingerprint } : {}),
      ...(complete ? { evidence: result.evidence ?? successEvidence('page_text', 'sequential_step_confirmed') } : {}) }, actionTarget, config);
    await scope.observe(result);
    result = reconcileSubmissionResult(result, await scope.allPending(), actionTarget, config);
    return samePageSequentialResult(result, target, config, step);
  } finally {
    verification.stop();
    try { await watcher.stop(); }
    finally { await submissionGuard?.stop(); }
  }
}
