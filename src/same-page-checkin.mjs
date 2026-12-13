import { assertBookmarkNavigation } from "./security.mjs";
import { sanitizeSequentialClickDiagnostics } from './sequential-click-diagnostics.mjs';
import { hasCloudflareDomFrame, hasVisibleCloudflareFrame } from './challenge-frame-state.mjs';
import { readClosedShadowChallengeState } from './closed-shadow-challenge.mjs';
import { verificationSessionRecoveryPolicy } from './unsigned-recovery.mjs';
import { CLOUDFLARE_HOST, ALIYUN_WIDGET_SELECTOR } from './verification-providers.mjs';

export function getSamePageManualRule(target, config) {
  const raw = config.samePageManualCheckinRules?.[target.origin];
  if (!raw || raw.enabled === false) return null;
  if (typeof raw.expectedPath !== "string" || !/^\/(?!\/)/.test(raw.expectedPath) || /[?#]/.test(raw.expectedPath)
    || ![raw.widgetSelector, raw.responseSelector].every(value => typeof value === "string" && value.trim() && value.length <= 300)
    || !(typeof raw.actionName === 'string' && raw.actionName.trim() && raw.actionName.length <= 300
      || typeof raw.sequentialActionType === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(raw.sequentialActionType))) {
    throw new Error("Same-page manual check-in requires an exact path and explicit controls");
  }
  if (raw.verificationProvider != null && !['cloudflare', 'aliyun', 'auto'].includes(raw.verificationProvider)) {
    throw new Error('Unsupported same-page verification provider');
  }
  if (raw.actionTextPattern != null) {
    let valid = false;
    try { valid = typeof raw.actionTextPattern === 'string' && raw.actionTextPattern.length <= 200
      && raw.actionTextPattern.startsWith('^') && raw.actionTextPattern.endsWith('$')
      && !/[\r\n]/.test(raw.actionTextPattern) && !new RegExp(raw.actionTextPattern, 'u').test(''); }
    catch { /* Do not expose the private pattern in a RegExp error. */ }
    if (!valid) throw new Error('Invalid same-page action text pattern');
  }
  if (raw.authenticatedActionFallback === true && (raw.browserMode !== 'native' || !raw.sequentialActionType
    || raw.siteReplaysAfterChallenge || raw.startActionBeforeChallenge || raw.allowSubmitWithoutChallenge)) {
    throw new Error('Authenticated action fallback requires a native, verification-first sequential rule');
  }
  if (raw.verificationLoadRecovery != null) {
    const recovery = raw.verificationLoadRecovery;
    if (raw.authenticatedActionFallback !== true || !recovery || recovery.kind !== 'retry_control'
      || ![recovery.errorText, recovery.retryText].every(value => typeof value === 'string' && value.trim() && value.length <= 200)
      || typeof recovery.challengePath !== 'string' || !/^\/(?!\/)[^?#\\\r\n]+$/.test(recovery.challengePath)
      || recovery.challengePath.includes('%') || new URL(recovery.challengePath, target.origin).pathname !== recovery.challengePath
      || /logout|sign[-_]?out|delete|revoke|claim|draw|lottery/i.test(recovery.challengePath)) {
      throw new Error('Verification load recovery requires an exact reviewed retry control and GET path');
    }
  }
  if (raw.verificationSessionRecovery != null) verificationSessionRecoveryPolicy({ ...target, actionType: raw.sequentialActionType }, config);
  return { ...raw, attentionAfterMs: Math.max(1000, Math.min(600_000, Number(raw.attentionAfterMs) || 120_000)) };
}

export function samePageManualTargetEligible(target, config) {
  const rule = getSamePageManualRule(target, config);
  return !!rule && rule.browserMode !== 'native' && (target.manualBrowserMode !== 'native' || rule.preferSamePage === true);
}

export function samePageActionLocator(page, rule) {
  return page.getByRole('button', { name: rule.actionTextPattern ? new RegExp(rule.actionTextPattern, 'u') : rule.actionName, exact: true });
}

export function samePageMaySubmit(readiness, rule = {}) {
  if (!readiness?.buttonReady) return false;
  if (readiness.verificationLoadFailed) return false;
  if (rule.authenticatedActionFallback === true) return readiness.authenticatedActionReady === true;
  if (rule.siteReplaysAfterChallenge === true) {
    return rule.startActionBeforeChallenge === true && readiness.widgetPresent === false;
  }
  return readiness.responseReady === true || rule.allowSubmitWithoutChallenge === true
    && readiness.challengeAbsentReady === true && readiness.widgetPresent === false && readiness.responseFieldPresent === false;
}

export function createSamePageReadinessReader(page, target, rule, { readReady = readSamePageReadiness, now = Date.now } = {}) {
  let absenceSince = null, documentStartedAt = null;
  return async () => {
    const ready = await readReady(page, target, rule);
    const candidate = rule.authenticatedActionFallback === true ? ready.authenticatedActionCandidate : ready.challengeAbsentCandidate;
    if (rule.allowSubmitWithoutChallenge !== true && rule.authenticatedActionFallback !== true) return ready;
    if (!candidate || !Number.isFinite(ready.documentStartedAt)
      || documentStartedAt !== ready.documentStartedAt) {
      absenceSince = null; documentStartedAt = ready.documentStartedAt;
    }
    if (candidate) absenceSince ??= now();
    const stable = absenceSince !== null && now() - absenceSince >= 2000;
    if (rule.authenticatedActionFallback === true) return { ...ready, authenticatedActionReady: candidate === true && stable };
    return { ...ready, challengeAbsentReady: ready.challengeAbsentCandidate === true && stable };
  };
}

export async function readSamePageLocationState(page, target, rule) {
  const url = assertBookmarkNavigation(page.url(), target.allowedOrigins ?? [target.origin]);
  if (new URL(url).origin === target.origin && new URL(url).pathname === rule.expectedPath) return null;
  const loginVisible = await page.evaluate(() => [...document.querySelectorAll('input[type="password"]')].some(element => {
    const box = element.getBoundingClientRect(), style = getComputedStyle(element);
    return box.width > 0 && box.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
  }));
  assertBookmarkNavigation(page.url(), target.allowedOrigins ?? [target.origin]);
  if (page.url() !== url) return { status: 'unconfirmed' };
  return loginVisible ? { status: 'login_required', failureCode: 'same_page_login_required', reason: '原签到标签已返回登录表单，需要恢复登录' }
    : { status: 'unconfirmed', reason: '等待原标签返回配置的签到页面' };
}

export async function readSamePageReadiness(page, target, rule) {
  const url = assertBookmarkNavigation(page.url(), target.allowedOrigins ?? [target.origin]);
  if (new URL(url).origin !== target.origin || new URL(url).pathname !== rule.expectedPath) {
    const location = await readSamePageLocationState(page, target, rule);
    return { widgetPresent: false, responseReady: false, buttonReady: false,
      pageStatus: location?.status === 'login_required' ? 'login_required' : 'unexpected_page' };
  }
  const response = await page.evaluate(({ widgetSelector, responseSelector }) => ({
    widgetElementPresent: document.querySelector(widgetSelector) !== null,
    widgetPresent: [...document.querySelectorAll(widgetSelector)].some(element => {
      const r = element.getBoundingClientRect(), s = getComputedStyle(element);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
    }),
    responseReady: [...document.querySelectorAll(responseSelector)].some(element =>
      (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) && String(element.value).trim().length > 0),
    responseFieldPresent: document.querySelector(responseSelector) !== null,
  }), rule);
  let provider = rule.verificationProvider;
  if (provider === 'auto') {
    const visible = await page.evaluate(({ cloudflareHost, aliyunSelector }) => {
      const shown = element => { const r = element.getBoundingClientRect(), s = getComputedStyle(element);
        return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
      return {
        aliyun: [...document.querySelectorAll(aliyunSelector)].some(shown),
        cloudflare: [...document.querySelectorAll('iframe[src]')].some(element => {
          try { const url = new URL(element.src);
            return url.protocol === 'https:' && (url.hostname === cloudflareHost || url.hostname.endsWith('.' + cloudflareHost))
              && !url.username && !url.password && shown(element); } catch { return false; }
        }),
      };
    }, { cloudflareHost: CLOUDFLARE_HOST, aliyunSelector: ALIYUN_WIDGET_SELECTOR });
    // Do not gate the existing closed-root click helper on Playwright's later
    // frame attachment or a stale Frame owner. Inspect the browser DOM first.
    if (!visible.cloudflare) visible.cloudflare = await hasCloudflareDomFrame(page) === true;
    if (!visible.cloudflare) visible.cloudflare = await hasVisibleCloudflareFrame(page, target.origin);
    provider = visible.aliyun && visible.cloudflare ? 'mixed' : visible.aliyun ? 'aliyun' : visible.cloudflare ? 'cloudflare' : 'unknown';
    response.widgetPresent ||= visible.aliyun || visible.cloudflare;
    response.widgetElementPresent ||= response.widgetPresent;
    response.verificationStage = response.widgetPresent ? 'visible_unknown' : 'absent';
  }
  if (page.url() !== url) return { widgetPresent: false, responseReady: false, buttonReady: false,
    pageStatus: 'unexpected_page', verificationProvider: 'unknown' };
  if (provider === 'cloudflare' && response.widgetPresent) {
    const observed = await readClosedShadowChallengeState(page, target.origin);
    response.verificationStage = observed?.stage ?? (response.responseReady ? 'passed' : 'visible_unknown');
  }
  if (provider === 'aliyun') {
    response.verificationStage = await page.evaluate(selector => {
      const visible = element => { const r=element.getBoundingClientRect(),s=getComputedStyle(element);
        return r.width>0 && r.height>0 && s.display!=='none' && s.visibility!=='hidden'; };
      const hosts=[...document.querySelectorAll(selector)].filter(visible);
      if (!hosts.length) return 'absent';
      const text=hosts.map(element=>element.innerText ?? '').join(' ').slice(0,3000);
      if (/验证失败|验证错误|请重试|重试验证|已过期/.test(text)) return 'rejected';
      if (/验证成功|验证通过/.test(text)) return 'passed';
      if (/验证中|正在验证|加载中/.test(text)) return 'checking';
      if (/拖动|滑动|拼图|图块/.test(text)) return 'awaiting_drag';
      if (/点击.*验证|点击.*开始/.test(text)) return 'awaiting_trigger';
      return 'visible_unknown';
    },rule.verificationProvider === 'auto'
      ? ALIYUN_WIDGET_SELECTOR : rule.widgetSelector);
  }
  const action = samePageActionLocator(page, rule);
  const actionCount = await action.count();
  const buttonVisible = actionCount === 1 && await action.isVisible();
  const buttonEnabled = buttonVisible && await action.isEnabled();
  const loadState = rule.authenticatedActionFallback === true || rule.verificationLoadRecovery
    ? await page.evaluate(errorText => {
    const visible = e => { const r = e.getBoundingClientRect(), s = getComputedStyle(e);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
    const messages = [...document.querySelectorAll('[role="status"],[role="alert"]')].filter(visible)
      .map(e => String(e.innerText ?? '').trim());
    return { documentStartedAt: performance.timeOrigin, loaded: document.readyState === 'complete',
      password: [...document.querySelectorAll('input[type=password]')].some(visible),
      busy: [...document.querySelectorAll('[aria-busy=true],.ant-spin-spinning')].some(visible),
      verificationLoadFailed: messages.some(text => text === errorText
        || /^Human verification (?:failed to load|couldn't start|timed out)[\s.]/i.test(text)) };
  }, rule.verificationLoadRecovery?.errorText ?? null) : { password: false, verificationLoadFailed: false };
  if (rule.authenticatedActionFallback === true) {
    response.authenticatedActionCandidate = loadState.loaded && !loadState.password && !loadState.busy
      && !loadState.verificationLoadFailed && buttonEnabled;
    response.documentStartedAt = loadState.documentStartedAt;
    // This opt-in trusts only the site's exact enabled control as readiness;
    // the runner separately requires a fresh account-bound reward read.
    if (response.authenticatedActionCandidate) response.verificationStage = 'passed';
  }
  let absence = {};
  if (rule.allowSubmitWithoutChallenge === true && buttonEnabled && !response.widgetElementPresent
    && !response.responseReady && !response.responseFieldPresent) {
    absence = await action.evaluate((element, expectedPath) => {
      const form = element.form, visible = e => !!e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden';
      const challenge = document.querySelector('.cf-turnstile,.h-captcha,.g-recaptcha,[data-sitekey],'
        + 'iframe[src*=challenge],iframe[src*=captcha],iframe[src*=turnstile],'
        + 'input[name*=turnstile],textarea[name*=turnstile],input[name*=captcha],textarea[name*=captcha]');
      const script = [...document.scripts].some(e => /turnstile|hcaptcha|recaptcha|challenges\.cloudflare/i.test(e.src + e.textContent));
      return { documentStartedAt: performance.timeOrigin,
        challengeAbsentCandidate: document.readyState === 'complete' && !challenge && !script
          && ![...document.querySelectorAll('input[type=password]')].some(visible)
          && [...document.querySelectorAll('a[href]')].some(e => visible(e)
            && /(?:^|\/)logout\.php(?:[?#]|$)/i.test(e.getAttribute('href')))
          && form?.method.toLowerCase() === 'post' && new URL(form.action).origin === location.origin
          && new URL(form.action).pathname === expectedPath
          && [...form.elements].every(e => e.type === 'hidden' || e === element) };
    }, rule.expectedPath);
  }
  return { ...response, ...absence, verificationLoadFailed: loadState.verificationLoadFailed, actionCount, buttonVisible, buttonEnabled,
    ...(provider ? { verificationProvider: provider } : {}),
    buttonReady: buttonEnabled && !loadState.password && !loadState.verificationLoadFailed && page.url() === url,
    pageStatus: loadState.password ? 'login_required' : loadState.verificationLoadFailed ? 'verification_load_failed'
      : !buttonVisible ? 'action_not_found' : !buttonEnabled ? 'button_disabled'
      : response.widgetPresent && !response.responseReady ? 'verification_required' : 'ready' };
}

export function samePageVerificationPending(diagnostics = {}, rule = {}) {
  // Only an explicitly matched verification response can be a replay
  // handshake. An arbitrary 422/403 remains a rejection.
  return rule.siteReplaysAfterChallenge === true && diagnostics.submissionResponseConfirmed !== true
    && diagnostics.submissionVerificationRequiredCount > 0
    && diagnostics.submissionVerificationRequiredCount === diagnostics.submissionResponseCount
    && diagnostics.submissionRejectedCount === diagnostics.submissionResponseCount
    && diagnostics.submissionRequestFailed !== true;
}

export function samePageSubmissionFailure(diagnostics = {}, rule = {}) {
  if (diagnostics.submissionResponseConfirmed === true || samePageVerificationPending(diagnostics, rule)) return null;
  if (diagnostics.submissionRequestFailed === true) {
    return { failureCode: 'same_page_submission_network_failed', reason: '签到请求网络失败，尚未确认签到完成' };
  }
  const status = diagnostics.submissionResponseStatus;
  if (Number.isInteger(status) && status >= 400 && status < 500 && diagnostics.submissionResponseCount > 0) {
    return { failureCode: `same_page_http_${status}_rejected`, reason: `签到请求返回 HTTP ${status}，尚未确认签到完成` };
  }
  return null;
}

export function samePageCloseReason(signal, sessionId) {
  if (signal?.sessionId !== sessionId || signal?.command !== 'close') return 'external_close';
  return signal.reason === 'abandoned' ? 'abandoned' : 'user_requested';
}

// Fixed diagnostic codes only: browser exceptions can contain page text,
// credentials or response URLs and must not enter the session record.
export function samePageErrorCode(error, phase = 'inspection') {
  const message = String(error?.message ?? '');
  const kind = /timeout/i.test(message) ? 'timeout' : /detached|context.*destroyed/i.test(message)
    ? 'context_unavailable' : 'failed';
  return `same_page_${phase}_${kind}`;
}

// Keep the original verified document alive. Human completion can remove the
// verification response, so always look for success before waiting for readiness.
// A wait timeout reports attention; it never closes or refreshes the window.
export async function continueCheckinOnSamePage({ readState, readReady, submit, isClosed, shouldClose,
  onStage, delay, now = Date.now, attentionAfterMs = 120_000, rule = {}, initialSubmissionAttempted = false,
  readSubmissionDiagnostics = async () => ({}), recoverRejectedVerification = async () => false,
  stopReason = '用户已停止同页接管' }) {
  let attempted = initialSubmissionAttempted, waitingSince = now(), lastProgress = null, lastPublishedAt = -Infinity;
  let failureCode = null, clickOutcome = initialSubmissionAttempted ? 'existing_intent' : 'not_attempted';
  let submissionDiagnostics = {}, submissionAttempted = initialSubmissionAttempted, failureReason = null;
  let firstSubmissionFailure = null, preDispatchRetries = 0;
  const stage = async (name, readiness, terminalResult = false) => {
    submissionDiagnostics = { ...await readSubmissionDiagnostics(), clickOutcome };
    const rejection = samePageSubmissionFailure(submissionDiagnostics, rule);
    if (name !== 'completed' && !terminalResult && rejection) {
      failureCode = rejection.failureCode; failureReason = rejection.reason; name = 'submission_rejected';
    }
    submissionAttempted = submissionDiagnostics.intentReserved === true
      || submissionDiagnostics.submissionRequestObserved === true
      || (attempted && submissionDiagnostics.intentReserved !== false);
    const progress = { stage: name, submissionAttempted, failureCode, ...(failureReason ? { reason: failureReason } : {}),
      submissionDiagnostics, ...(readiness ? { readiness } : {}),
      waitTimedOut: now() - waitingSince >= attentionAfterMs };
    const key = JSON.stringify(progress);
    if (key === lastProgress && now() - lastPublishedAt < 5000) return;
    await onStage(progress);
    lastProgress = key; lastPublishedAt = now();
  };
  const finish = result => ({ ...result, submissionAttempted, submissionDiagnostics,
    ...(firstSubmissionFailure ? { firstSubmissionFailure } : {}),
    ...(!['signed', 'already_signed'].includes(result.status) && failureCode
      ? { failureCode, ...(failureReason ? { reason: failureReason } : {}) } : {}) });
  while (!isClosed()) {
    if (await shouldClose()) return finish({ status: "unconfirmed", reason: stopReason });
    let phase = 'inspection';
    try {
      const state = await readState();
      if (["signed", "already_signed"].includes(state?.status)) {
        failureCode = null; failureReason = null;
        await stage("completed");
        return finish(state);
      }
      if (state?.status === 'login_required' && state.failureCode === 'reward_account_changed') {
        failureCode = null; failureReason = null;
        await stage('waiting_for_login', undefined, true);
        return finish(state);
      }
      if (isClosed()) break;
      if (await shouldClose()) return finish({ status: 'unconfirmed', reason: stopReason });
      // Keep observing controls after an attempted click; a stale pre-click
      // readiness snapshot cannot describe the page the user is looking at.
      const readiness = { ...await readReady(), ...(['login_required', 'deferred'].includes(state?.status)
        ? { pageStatus: state.status, buttonReady: false } : {}) };
      if (attempted && await recoverRejectedVerification(readiness)) {
        attempted = false; failureCode = null; failureReason = null;
        clickOutcome = 'not_attempted'; waitingSince = now();
      }
      if (!attempted && samePageMaySubmit(readiness, rule)) {
        // Lock this invocation before calling submit, but do not claim the
        // click was dispatched. The durable intent and request are separate.
        attempted = true;
        clickOutcome = 'in_progress';
        await stage("submitting_once", readiness);
        phase = 'submission';
        const submitted = await submit();
        if (submitted === false || submitted?.clicked === false && submitted.intentReserved !== true) {
          attempted = false; clickOutcome = 'not_dispatched';
        } else {
          clickOutcome = submitted?.clicked === false ? 'existing_intent' : 'click_returned';
          waitingSince = now();
          failureCode = null; failureReason = null;
        }
        if (submitted?.stopResult && ['signed', 'already_signed', 'login_required'].includes(submitted.stopResult.status)) {
          failureCode = null; failureReason = null;
          await stage(submitted.stopResult.status === 'login_required' ? 'waiting_for_login' : 'completed', undefined, true);
          return finish(submitted.stopResult);
        }
        phase = 'inspection';
      }
      const timedOut = now() - waitingSince >= attentionAfterMs;
      const verificationPending = samePageVerificationPending(submissionDiagnostics, rule);
      const pageWait = { login_required: 'waiting_for_login', deferred: 'waiting_for_schedule', unexpected_page: 'waiting_for_checkin_page',
        action_not_found: 'waiting_for_checkin_button',
        button_disabled: readiness.widgetPresent ? 'waiting_for_verification' : 'waiting_for_button_enabled' }[readiness.pageStatus];
      await stage(readiness.pageStatus === 'login_required' ? 'waiting_for_login' : failureCode ? 'needs_attention' : verificationPending ? (timedOut ? 'verification_wait_timeout' : 'waiting_for_verification') : pageWait ?? (timedOut ? (attempted ? "completion_wait_timeout" : "verification_wait_timeout")
        : (attempted ? "waiting_for_completion" : "waiting_for_verification")), readiness);
    } catch (error) {
      if (isClosed()) break;
      const action = sanitizeSequentialClickDiagnostics(error?.actionDiagnostics);
      failureCode = action ? `same_page_action_${action.phase}_${action.errorKind ?? 'failed'}` : samePageErrorCode(error, phase);
      if (phase === 'submission') {
        firstSubmissionFailure ??= { failureCode, ...(action ? { action } : {}) };
        const current = await readSubmissionDiagnostics();
        // Only a known pre-dispatch failure with no durable intent can retry.
        // Zero matched network requests alone never establishes that proof.
        const retry = action?.dispatchInvoked === false && current.intentReserved === false
          && current.submissionRequestObserved !== true && preDispatchRetries < 1;
        if (retry) { attempted = false; preDispatchRetries++; }
        clickOutcome = retry ? 'not_dispatched' : 'click_failed_or_uncertain';
      }
      await stage("needs_attention");
    }
    await delay(500);
  }
  return finish({ status: "unconfirmed", reason: "同页接管窗口已关闭，尚未确认签到完成" });
}
