import { normalizeText } from './detector.mjs';
import { assertBookmarkNavigation, safeErrorMessage } from './security.mjs';
import { SUBMISSION_SCOPE, createSubmissionScope, beforePageSubmission, attachSubmissionScope, reconcileSubmissionResult, partitionSubmissions } from './submission-guard.mjs';
import { bindSuccessEvidence, successEvidence, dailyReadinessEvidence } from './checkin-evidence.mjs';
import { readSequentialDailyQuota, sequentialCompletionKind, sequentialCompletedControlMatches } from './sequential-action-evidence.mjs';
import { readSequentialStatus } from './sequential-status.mjs';
import { getConfiguredSequentialActionRule } from './sequential-action-rules.mjs';
import { createSequentialClickDiagnostics, sanitizeSubmissionDiagnostics } from './sequential-click-diagnostics.mjs';
import { inspectPersonalRankPage, personalRankState, selectPersonalRankActionCandidate } from './reviewed-page-status.mjs';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function valueAtJsonPath(value, pathValue) {
  return pathValue.split(".").reduce((current, key) => (
    current && typeof current === "object" ? current[key] : undefined
  ), value);
}

export function configuredSequentialResponseProvesSuccess(response, rule, expectedOrigin) {
  let url;
  try { url = new URL(response?.url); } catch { return false; }
  if (url.origin !== expectedOrigin || !url.pathname.toLowerCase().includes(rule.urlIncludes)) return false;
  if (!rule.methods.includes(String(response?.method || "").toUpperCase())) return false;
  const status = Number(response?.status);
  if (rule.statuses.length > 0 ? !rule.statuses.includes(status) : status < 200 || status >= 300) return false;
  return rule.successAny.some((condition) => {
    const actual = valueAtJsonPath(response?.json, condition.path);
    if (Object.hasOwn(condition, "equals") && Object.is(actual, condition.equals)) return true;
    return condition.includes && String(actual ?? "").includes(condition.includes);
  });
}

export function selectConfiguredSequentialActionCandidate(candidates, step, allowedOrigins) {
  const originSet = new Set(allowedOrigins);
  const matched = (Array.isArray(candidates) ? candidates : []).filter((candidate) => {
    const text = normalizeText(candidate?.text);
    if (!candidate?.visible || candidate.disabled || !(step.actionTexts.includes(text)
      || (text.length <= 120 && step.actionTextPattern && new RegExp(step.actionTextPattern, 'u').test(text)))) return false;
    if (step.actionTags?.length > 0 && !step.actionTags.includes(String(candidate.tagName || "").toUpperCase())) return false;
    for (const destination of [candidate.href, candidate.formAction]) {
      if (!destination) continue;
      try {
        if (!originSet.has(new URL(destination).origin)) return false;
      } catch {
        return false;
      }
    }
    return true;
  });
  if (matched.length === 1) return { candidate: matched[0], outcome: "ready" };
  if (matched.length > 1 && step.preferInteractive) {
    const interactive = matched.filter((candidate) => candidate.hasHandler || candidate.formAction);
    if (interactive.length === 1) return { candidate: interactive[0], outcome: "ready" };
  }
  return { candidate: null, outcome: matched.length === 0 ? "action_not_found" : "action_not_unique" };
}


export function createSequentialCheckin({ snapshotState, visibleCandidates, dismissConfiguredPreCheckinOverlay, runConfiguredChallengePhase }) {
  function inspectSequentialControl(element) {
    const style = getComputedStyle(element), box = element.getBoundingClientRect();
    return {
      tagName: element.tagName,
      text: String(element.innerText || element.value || element.getAttribute("aria-label") || element.title || "").replace(/\s+/g, " ").trim(),
      visible: element.isConnected && style.display !== "none" && style.visibility !== "hidden" && box.width > 0 && box.height > 0,
      disabled: Boolean(element.disabled || element.getAttribute("aria-disabled") === "true"),
      href: element.tagName === "A" ? element.href : null,
      formAction: element.form ? element.form.action : null,
      hasHandler: Boolean(element.form || element.getAttribute("onclick") || element.getAttribute("data-action")),
    };
  }

  // Bind the current DOM element, rather than retaining an index across renders.
  // Trial clicks cannot dispatch an action and must pass before reserving intent.
  async function clickConfiguredSequentialAction(page, step, allowedOrigins, beforeSubmit, { onProgress, expectedAccountFingerprint } = {}) {
    const diagnostic = createSequentialClickDiagnostics(page, onProgress);
    const rankRule = step.statusCheck?.reader === 'page_personal_rank' && step.statusCheck.useUnsignedControl ? step.statusCheck : null;
    const selectionFor = candidates => rankRule ? selectPersonalRankActionCandidate(candidates, rankRule)
      : selectConfiguredSequentialActionCandidate(candidates, step, allowedOrigins);
    const readRank = async () => {
      if (page.url() !== rankRule.pageUrl || !expectedAccountFingerprint) throw new Error('Reviewed daily control identity unavailable');
      const state = await inspectPersonalRankPage(page, rankRule), value = personalRankState(state, new URL(rankRule.pageUrl).origin, rankRule);
      if (value?.status !== 'not_signed' || value.accountFingerprint !== expectedAccountFingerprint) throw new Error('Reviewed daily control state changed');
      return state.documentStartedAt;
    };
    const deadline = Date.now() + Math.min(15_000, Math.max(0, Number(step.waitMs) || 8000));
    let firstObservation = true;
    try {
      while (true) {
        if (!firstObservation) await sleep(Math.min(250, Math.max(1, deadline - Date.now())));
        firstObservation = false;
        if (typeof page.url === 'function') assertBookmarkNavigation(page.url(), allowedOrigins);
        const rankDocument = rankRule ? await readRank() : null;
        diagnostic.update('scan_control');
        const handles = await page.locator(rankRule?.unsignedSelector ?? 'button, a, [role="button"], input[type="button"], input[type="submit"]').elementHandles();
        try {
          if (handles.length > 400) throw new Error("顺序动作页面目标控件过多");
          const candidates = await Promise.all(handles.map(async (handle, index) => ({
            ...await handle.evaluate(inspectSequentialControl).catch(() => ({ visible: false })), index,
          })));
          const selection = selectionFor(candidates);
          if (!selection.candidate) {
            if (selection.outcome !== 'action_not_found' || Date.now() >= deadline) return { clicked: false, outcome: selection.outcome,
              actionDiagnostics: diagnostic.update('scan_control', 'not_dispatched') };
            // Re-read a late frontend render without reserving an intent or reusing
            // detached controls. A late completion is handled by the caller too.
            if (typeof page.evaluate === 'function') {
              const evidence = await readConfiguredSequentialStepEvidence(page, step, 'before');
              if (evidence.done) return { clicked: false, outcome: 'already_completed', completion: evidence,
                actionDiagnostics: diagnostic.update('completed', 'not_dispatched') };
              if (evidence.state?.status !== 'ready') return { clicked: false, outcome: 'action_not_ready',
                actionDiagnostics: diagnostic.update('scan_control', 'not_dispatched') };
            }
            continue;
          }
          const candidate = selection.candidate, handle = handles[candidate.index];
          diagnostic.update('trial_click');
          await handle.click({ trial: true, timeout: 8000 });
          diagnostic.update('recheck_control');
          const current = await handle.evaluate(inspectSequentialControl);
          if (!selectionFor([current]).candidate
            || current.tagName !== candidate.tagName || current.text !== candidate.text
            || current.href !== candidate.href || current.formAction !== candidate.formAction) {
            return { clicked: false, outcome: "action_changed_before_submit",
              actionDiagnostics: diagnostic.update('recheck_control', 'not_dispatched') };
          }
          if (rankRule && await readRank() !== rankDocument) throw new Error('Reviewed daily document changed');
          diagnostic.update('reserve_intent');
          await beforeSubmit();
          diagnostic.update('dispatch_click', 'in_progress', { dispatchInvoked: true });
          await handle.click({ timeout: 10000 });
          return { clicked: true, text: candidate.text || step.actionTexts[0],
            actionDiagnostics: diagnostic.update('completed', 'click_returned') };
        } finally {
          await Promise.allSettled(handles.map(handle => handle.dispose()));
        }
      }
    } catch (error) { throw diagnostic.fail(error); }
  }

  async function readConfiguredSequentialStepEvidence(page, step, phase, responseConfirmed = false) {
    const state = await snapshotState(page, step.entryNavigation ? step.url : undefined);
    if (step.entryNavigation && page.url() !== step.url) {
      return { done: false, state: state.status === 'login_required' ? state : sequentialEntryUnconfirmed() };
    }
    const evidence = await page.evaluate(({ actionTexts, actionTextPattern, completedTexts, completedControl, dailyUnsignedControl, successTexts, completedIncludes, successIncludes,dailyQuotaPattern,dailyQuotaMinimum }) => {
      const normalize = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
      const visible = (element) => {
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
      };
      const bodyLines = String(document.body?.innerText ?? "").split(/[\r\n]+/).map(normalize).filter(Boolean);
      const bodyLineSet = new Set(bodyLines);
      const controls = [...document.querySelectorAll(
        'button, a, [role="button"], input[type="button"], input[type="submit"]',
      )].slice(0, 400).map((element, index) => ({
        index,
        tagName: element.tagName,
        text: normalize(element.innerText || element.value || element.getAttribute("aria-label") || element.title || ""),
        visible: visible(element),
        disabled: Boolean(element.disabled || element.getAttribute("aria-disabled") === "true"),
        href: element instanceof HTMLAnchorElement ? element.href : null,
        formAction: element.form ? element.form.action : null,
        hasHandler: Boolean(element.form || element.getAttribute("onclick") || element.getAttribute("data-action")),
      }));
      return {
        dailyUnsignedControls: dailyUnsignedControl ? [...document.querySelectorAll(dailyUnsignedControl.selector)].slice(0, 21).map(element => ({
          text: normalize(element.innerText || element.value || element.getAttribute('aria-label') || ''),
          visible: visible(element),
          interactive: element.matches('button, a, [role="button"], input[type="button"], input[type="submit"]'),
        })) : [],
        completedControls: completedControl ? (() => {
          const elements = [...document.querySelectorAll(completedControl.selector)];
          if (elements.length > 20) return [];
          return elements.map(element => ({
            text: normalize(element.innerText || element.value || element.getAttribute('aria-label') || ''),
            visible: visible(element),
            interactive: element.matches('button, a, [role="button"], input[type="button"], input[type="submit"]'),
          }));
        })() : [],
        completedTextPresent: completedTexts.some((text) => bodyLineSet.has(text))
          || completedIncludes.some((text) => bodyLines.some((line) => line.includes(text))),
        enabledActionPresent: controls.some(control => control.visible && !control.disabled && actionTexts.includes(control.text)),
        successTextPresent: successTexts.some((text) => bodyLineSet.has(text))
          || successIncludes.some((text) => bodyLines.some((line) => line.includes(text))),
        disabledActionPresent: controls.some((control) => (
          control.visible && control.disabled && (actionTexts.includes(control.text)
            || (control.text.length <= 120 && actionTextPattern && new RegExp(actionTextPattern, 'u').test(control.text)))
        )),
        explicitDailyUnsigned: /(?:今日|今天|当日)\s*(?:尚未|还未|未)\s*(?:完成)?\s*签到/.test(bodyLines.join(" ")),
        bodyLines,
        loaded: document.readyState === "complete",
        busy: [...document.querySelectorAll('[aria-busy="true"], .ant-btn-loading, .semi-button-loading, .ant-spin-spinning')].some(visible),
      };
    }, {
      actionTexts: step.actionTexts,
      actionTextPattern: step.actionTextPattern,
      completedTexts: step.completedTexts,
      completedControl: step.completedControl,
      dailyUnsignedControl: step.dailyUnsignedControl,
      successTexts: step.successTexts,
      completedIncludes: step.completedIncludes,
      successIncludes: step.successIncludes,
      dailyQuotaPattern: step.dailyQuotaPattern,
      dailyQuotaMinimum: step.dailyQuotaMinimum,
    });

    const quota = readSequentialDailyQuota(evidence.bodyLines.join(" "), step);
    const completedControlPresent = sequentialCompletedControlMatches(evidence.completedControls, step.completedControl);
    if (step.entryNavigation) {
      if (page.url() !== step.url) return { done: false, state: sequentialEntryUnconfirmed() };
      if (state.unresolvedChallenge) return { done: false, state: { status: 'interactive_challenge', reason: '签到页仍有人工验证' } };
      if (completedControlPresent && evidence.enabledActionPresent) {
        return { done: false, state: { status: 'needs_attention', reason: '签到页同时显示可提交按钮和已完成控件' } };
      }
    }
    const kind = sequentialCompletionKind({ ...evidence,
      completedTextPresent: evidence.completedTextPresent || completedControlPresent,
      stateStatus: state.status, quota }, step, phase, responseConfirmed);
    if (kind === "generic") {
      return { done: true, status: state.status, reason: state.reason };
    }
    if (kind === "completed_text") {
      return { done: true, status: phase === "before" ? "already_signed" : "signed", reason: "步骤页面显示完成状态" };
    }
    if (kind === "success_text") {
      return { done: true, status: "signed", reason: "步骤页面显示成功状态" };
    }
    if (kind === "daily_quota_zero") {
      return { done: true, status: phase === "before" ? "already_signed" : "signed", reason: "步骤页面明确确认今日剩余配额为零" };
    }
    if (kind === "disabled_user_rule") {
      return { done: true, status: phase === "before" ? "already_signed" : "signed", reason: "步骤动作控件确认已完成" };
    }
    if (kind === "response") {
      return { done: true, status: "signed", evidenceSource: 'status_endpoint', reason: "步骤接口确认成功" };
    }
    const explicitDailyUnsigned = Boolean(state.status === 'ready' && !state.unresolvedChallenge && evidence.loaded && !evidence.busy
      && (evidence.explicitDailyUnsigned || step.dailyCheckin && step.dailyUnsignedControl
        && Array.isArray(evidence.dailyUnsignedControls) && evidence.dailyUnsignedControls.length <= 20
        && sequentialCompletedControlMatches(evidence.dailyUnsignedControls, step.dailyUnsignedControl)));
    return { done: false, state,explicitDailyUnsigned,eligibleDailyQuota:quota.eligible };
  }

  function watchConfiguredSequentialResponses(page, step, expectedOrigin, {
    responseTimeoutMs = 10_000, stopTimeoutMs = 1000,
  } = {}) {
    const boundedTimeout = (value, fallback, maximum) => Number.isFinite(value)
      ? Math.max(1, Math.min(maximum, value)) : fallback;
    const bodyBudget = boundedTimeout(responseTimeoutMs, 10_000, 30_000);
    const stopBudget = boundedTimeout(stopTimeoutMs, 1000, 5000);
    let stopped = false, stopping;
    let confirmed = false;
    let firstSubmissionRequestAt = null, lastSubmissionResponseAt = null;
    let requestObserved = false;
    let responseStatus = null;
    let requestFailed = false;
    const submissions = new Set(), rejected = new Set(), responses = new Set(), verificationRequired = new Set();
    const failedSubmissions = new Set(), awaitingResponse = new Set(), processingSubmissions = new Set();
    const unconfirmedBodies = new Set(), timedOutBodies = new Set(), cancelBodyReads = new Set();
    const observedWrites = new Set(), observedWriteResponses = new Set();
    const rejectionRules = step.rejectionEvidence ?? [];
    const allRules = [...step.responseEvidence, ...rejectionRules];
    const pending = new Set();
    const readBody = response => new Promise(resolve => {
      let settled = false;
      const finish = value => {
        if (settled) return;
        settled = true; clearTimeout(timer); cancelBodyReads.delete(cancel); resolve(value);
      };
      const cancel = () => finish({ kind: 'stopped' });
      const timer = setTimeout(() => finish({ kind: 'timeout' }), bodyBudget);
      cancelBodyReads.add(cancel);
      try {
        Promise.resolve(response.json()).then(
          json => finish({ kind: 'ready', json }), () => finish({ kind: 'unreadable' }));
      } catch { finish({ kind: 'unreadable' }); }
    });
    const matches = request => {
      try { const url = new URL(request.url()); return url.origin === expectedOrigin && allRules.some(rule =>
        url.pathname.toLowerCase().includes(rule.urlIncludes) && rule.methods.includes(request.method().toUpperCase())); }
      catch { return false; }
    };
    const isSubmission = request => !['GET', 'HEAD', 'OPTIONS'].includes(request.method().toUpperCase()) && matches(request);
    const isSameOriginWrite = request => {
      try { return new URL(request.url()).origin === expectedOrigin && !['GET', 'HEAD', 'OPTIONS'].includes(request.method().toUpperCase()); }
      catch { return false; }
    };
    const requestHandler = request => {
      if (stopped) return;
      if (isSameOriginWrite(request)) observedWrites.add(request);
      if (isSubmission(request)) { requestObserved = true; submissions.add(request); awaitingResponse.add(request);
        firstSubmissionRequestAt ??= new Date().toISOString(); }
    };
    const failureHandler = request => {
      if (stopped) return;
      if (isSubmission(request)) { requestFailed = true; failedSubmissions.add(request); awaitingResponse.delete(request); }
    };
    const handler = (response) => {
      if (stopped) return;
      let request;
      try { request = response.request(); } catch { return; }
      if (isSameOriginWrite(request)) observedWriteResponses.add(request);
      if (!matches(request)) return;
      const task = (async () => {
        const url = response.url();
        if (isSubmission(request)) { responseStatus = response.status(); responses.add(request); awaitingResponse.delete(request);
          lastSubmissionResponseAt = new Date().toISOString(); }
        const body = await readBody(response);
        if (body.kind !== 'ready') {
          if (isSubmission(request)) {
            unconfirmedBodies.add(request);
            if (body.kind === 'timeout') timedOutBodies.add(request);
          }
          return;
        }
        const json = body.json;
        if (isSubmission(request)) for (const rule of rejectionRules) {
          if (new URL(url).pathname === rule.urlPath
            && configuredSequentialResponseProvesSuccess({ url, method: request.method(), status: response.status(), json }, rule, expectedOrigin)) {
            rejected.add(request);
            if (rule.verificationRequired) verificationRequired.add(request);
          }
        }
        confirmed ||= step.responseEvidence.some((rule) => configuredSequentialResponseProvesSuccess({
          url,
          method: request.method(),
          status: response.status(),
          json,
        }, rule, expectedOrigin));
      })().catch(() => {});
      pending.add(task);
      if (isSubmission(request)) processingSubmissions.add(task);
      void task.finally(() => { pending.delete(task); processingSubmissions.delete(task); });
    };
    page.on("response", handler);
    page.on("request", requestHandler);
    page.on("requestfailed", failureHandler);
    return {
      confirmed: () => confirmed,
      requestObserved: () => requestObserved,
      allSubmissionsRejected: () => submissions.size > 0 && !requestFailed && !unconfirmedBodies.size
        && [...submissions].every(request => rejected.has(request)),
      diagnostics: () => ({ submissionRequestObserved: requestObserved,
        sameOriginWriteRequestCount: observedWrites.size, sameOriginWriteResponseCount: observedWriteResponses.size,
        submissionEvidenceConfigured: allRules.length > 0,
        submissionRequestCount: submissions.size, submissionResponseCount: responses.size,
        submissionRejectedCount: rejected.size,
        submissionPendingResponseCount: awaitingResponse.size + processingSubmissions.size + unconfirmedBodies.size,
        submissionAwaitingResponseCount: awaitingResponse.size, submissionResponseProcessingCount: processingSubmissions.size,
        submissionBodyUnconfirmedCount: unconfirmedBodies.size, submissionBodyTimeoutCount: timedOutBodies.size,
        submissionFailedRequestCount: failedSubmissions.size,
        submissionVerificationRequiredCount: verificationRequired.size,
        submissionResponseConfirmed: confirmed,
        ...(responseStatus === null ? {} : { submissionResponseStatus: responseStatus }),
        ...(firstSubmissionRequestAt ? { firstSubmissionRequestAt } : {}),
        ...(lastSubmissionResponseAt ? { lastSubmissionResponseAt } : {}),
        ...(requestFailed ? { submissionRequestFailed: true } : {}) }),
      stop() {
        if (stopping) return stopping;
        stopped = true;
        page.off("response", handler);
        page.off("request", requestHandler);
        page.off("requestfailed", failureHandler);
        stopping = (async () => {
          const timer = setTimeout(() => { for (const cancel of [...cancelBodyReads]) cancel(); }, stopBudget);
          try { await Promise.allSettled([...pending]); }
          finally { clearTimeout(timer); }
          return confirmed;
        })();
        return stopping;
      },
    };
  }

  async function waitForConfiguredSequentialStep(page, target, config, step, watcher) {
    const allowedOrigins = target.allowedOrigins ?? [target.origin];
    const deadline = Date.now() + step.waitMs;
    let nextStatusRead = 0;
    do {
      assertBookmarkNavigation(page.url(), allowedOrigins);
      const evidence = await readConfiguredSequentialStepEvidence(page, step, "after", watcher.confirmed());
      if (evidence.done && !step.statusCheck?.reader) return evidence;
      if (step.statusCheck && Date.now() >= nextStatusRead) {
        const status = await readSequentialStatus(page.request, step.statusCheck, { page, target: { ...target, actionType: step.actionType }, config });
        if (status.status === 'already_signed') return { ...status, done: true, status: 'signed',
          evidenceSource: 'status_endpoint', reason: '步骤只读接口确认今日已签到' };
        // A slow/unavailable endpoint must not hide completion that appeared
        // while the passive request was pending.
        const afterStatus = await readConfiguredSequentialStepEvidence(page, step, 'after', watcher.confirmed());
        if (afterStatus.done && !step.statusCheck.reader) return afterStatus;
        nextStatusRead = Date.now() + 1500;
      }
      if (["login_required", "interactive_challenge", "managed_challenge", "managed_challenge_timeout", "deferred", "needs_attention"].includes(evidence.state?.status)) {
        return { done: false, terminal: evidence.state };
      }
      if (Date.now() >= deadline) break;
      await sleep(Math.max(100, Math.min(1000, Number(config.checkinStatePollMs) || 500)));
    } while (true);

    if (step.reloadOnUnconfirmed) {
      await page.reload({ waitUntil: "domcontentloaded", timeout: config.navigationTimeoutMs }).catch(() => {});
      await sleep(Math.max(500, Number(config.actionWaitMs) || 0));
      assertBookmarkNavigation(page.url(), allowedOrigins);
      const reloaded = await readConfiguredSequentialStepEvidence(page, step, "after", watcher.confirmed());
      if (reloaded.done && !step.statusCheck?.reader) return reloaded;
    }
    return { done: false };
  }

  async function verifySequentialPageFallback(page, step, allowedOrigins, { accountFingerprint } = {}) {
    if (step.statusCheck?.pageFallback !== true || !step.dailyCheckin
      || !step.completedControl && step.statusCheck.reader !== 'page_daily_rewards') return false;
    let previous = null;
    for (let observation = 0; observation < 2; observation++) {
      if (page.url() !== step.url || (await snapshotState(page)).status !== 'ready') return false;
      const session = await page.evaluate(() => {
        const visible = e => { const r = e.getBoundingClientRect(), s = getComputedStyle(e);
          return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
        return { loaded: document.readyState === 'complete',
          authenticated: [...document.querySelectorAll('a,button')].some(e => visible(e)
            && (/log[-_]?out|exit\.php/i.test(e.getAttribute('href') ?? '')
              || /^(退出|退出登录|登出|注销|Log out|Logout)$/i.test(String(e.innerText ?? '').trim()))),
          password: [...document.querySelectorAll('input[type=password]')].some(visible),
          busy: [...document.querySelectorAll('[aria-busy=true],.ant-spin-spinning')].some(visible) };
      });
      const accountConfirmed = step.statusCheck.reader === 'page_daily_rewards'
        && /^[a-f0-9]{64}$/.test(accountFingerprint ?? '');
      if (!session.loaded || !(session.authenticated || accountConfirmed) || session.password || session.busy) return false;
      const handles = await page.locator('button,a,[role="button"],input[type="button"],input[type="submit"]').elementHandles();
      let selected;
      try {
        if (handles.length > 400) return false;
        const controls = await Promise.all(handles.map(handle => handle.evaluate(inspectSequentialControl)));
        selected = selectConfiguredSequentialActionCandidate(controls, step, allowedOrigins).candidate;
      } finally { await Promise.allSettled(handles.map(handle => handle.dispose())); }
      if (!selected || page.url() !== step.url) return false;
      const signature = JSON.stringify([selected.tagName, selected.text, selected.href, selected.formAction]);
      if (previous && previous !== signature) return false;
      previous = signature;
      if (observation === 0) await page.waitForTimeout(500);
    }
    return true;
  }

  function sequentialEntryUnconfirmed() {
    return { status: 'needs_attention', reason: '未确认站点的精确签到入口或签到页面', failureCode: 'sequential_entry_unconfirmed' };
  }

  async function openConfiguredSequentialEntry(page, step, config) {
    const destination = new URL(step.url);
    const entry = step.entryNavigation;
    const initial = new URL(page.url());
    const blocked = ['login_required', 'interactive_challenge', 'managed_challenge', 'managed_challenge_timeout', 'deferred', 'needs_attention', 'not_available'];
    const state = await snapshotState(page, step.url);
    if (blocked.includes(state.status)) return state;
    if (state.unresolvedChallenge) return { status: 'interactive_challenge', reason: '签到页仍有人工验证' };
    if (page.url() !== initial.href) return sequentialEntryUnconfirmed();
    if (initial.href === destination.href) return null;
    if (initial.origin !== destination.origin || initial.pathname !== entry.homePath
      || initial.search || initial.hash) return sequentialEntryUnconfirmed();

    const entryLinks = page.getByRole('link', { name: entry.linkText, exact: true });
    const deadline = Date.now() + Math.min(step.waitMs, 3000);
    do {
      const links = await visibleCandidates([entryLinks]);
      if (page.url() !== initial.href || links.length > 1) return sequentialEntryUnconfirmed();
      if (links.length === 1) {
        const href = await links[0].getAttribute('href');
        if (!href || new URL(href, initial).href !== destination.href || page.url() !== initial.href) return sequentialEntryUnconfirmed();
        // Follow the verified destination without invoking an action or reserving a submission.
        const response = await page.goto(destination.href, { waitUntil: 'domcontentloaded', timeout: config.navigationTimeoutMs });
        if (response?.status() >= 400 || page.url() !== destination.href) {
          const next = await snapshotState(page);
          return blocked.includes(next.status) ? next : sequentialEntryUnconfirmed();
        }
        return null;
      }
      if (Date.now() < deadline) await page.waitForTimeout(100);
    } while (Date.now() < deadline);

    const login = await visibleCandidates(['link', 'button'].map(role => page.getByRole(role, { name: entry.loginText, exact: true })));
    if (login.length === 1 && (await visibleCandidates([entryLinks])).length === 0 && page.url() === initial.href) {
      return { status: 'login_required', reason: '站点首页显示登录入口，尚未出现签到入口' };
    }
    return sequentialEntryUnconfirmed();
  }

  async function tryConfiguredSequentialActions(page, target, config, { requireAuthoritativeStatus = false } = {}) {
    const rule = getConfiguredSequentialActionRule(target, config);
    if (!rule) return null;
    const allowedOrigins = target.allowedOrigins ?? [target.origin];
    const completedActions = [];
    let anyActionClicked = false;
    let completionUsesUserRule = false;
    const actionResults=[];
    const requiredActionTypes = rule.steps.map(step => step.actionType);
    let statusDiagnostics;
    const partial = (result, step) => {
      const { actionResults: nested, requiredActionTypes: ignored, ...stepResult } = result;
      return { ...result, ...(statusDiagnostics ? { statusDiagnostics } : {}), actionType: target.actionType ?? "checkin", requiredActionTypes, submissionTrackedPerAction: true,
        actionResults: [...actionResults, ...(step ? [{ ...stepResult, origin: target.origin, actionType: step.actionType }] : [])],
        action: result.action ?? (completedActions.join(" → ") || undefined),
        submissionAttempted: result.submissionAttempted ?? anyActionClicked };
    };

    let activeStep;
    try { for (const step of rule.steps) {
      activeStep = step;
      statusDiagnostics = undefined;
      const stepIdentity = {...target,actionType:step.actionType};
      const stepScope = config.submissionJournalPath ? createSubmissionScope(config.submissionJournalPath,stepIdentity,config) : null;
      const pending = await stepScope?.pending() ?? [];
      let continuationNeeded = false;
      let accountFingerprint;
      const stepEvidence = observation => bindSuccessEvidence({...observation,url:page.url(),
        ...(statusDiagnostics ? { statusDiagnostics } : {}),
        evidence:observation.evidence ?? successEvidence(observation.evidenceSource ?? (observation.reason==='步骤动作控件确认已完成'?'user_rule':'page_text'),'sequential_step_confirmed'),
      },stepIdentity,config);
      if (step.entryNavigation) {
        const blocked = await openConfiguredSequentialEntry(page, step, config);
        if (blocked) return partial(blocked, step);
      } else {
        await page.goto(assertBookmarkNavigation(step.url, allowedOrigins), {
          waitUntil: "domcontentloaded",
          timeout: config.navigationTimeoutMs,
        });
      }
      await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
      assertBookmarkNavigation(page.url(), allowedOrigins);

      if (!step.entryNavigation && !config.checkinReadOnly) await dismissConfiguredPreCheckinOverlay(page, target, new URL(page.url()).origin, config);

      let before = await readConfiguredSequentialStepEvidence(page, step, "before");
      let pageFallbackUsed = false;
      // Read authoritative daily state before touching a challenge. A widget can
      // remain visible even when the current day's reward is already recorded.
      if (step.statusCheck && (!before.done || step.statusCheck.reader)) {
        const status = await readSequentialStatus(page.request, step.statusCheck, { page, target: stepIdentity, config });
        statusDiagnostics = status.statusDiagnostics;
        accountFingerprint = status.accountFingerprint;
        if (step.statusCheck.reader === 'page_daily_rewards' && status.statusDiagnostics?.outcome === 'daily_reward_absent'
          && !config.checkinReadOnly && !before.done && ['interactive_challenge', 'managed_challenge'].includes(before.state?.status)) {
          const challenge = await runConfiguredChallengePhase(page, target, new URL(page.url()).origin, config, 'before');
          if (challenge && ['login_required', 'interactive_challenge', 'managed_challenge_timeout', 'deferred', 'needs_attention'].includes(challenge.status)) {
            return partial(reconcileSubmissionResult(challenge, pending, stepIdentity, config), step);
          }
          before = await readConfiguredSequentialStepEvidence(page, step, 'before');
        }
        if (status.status === 'already_signed') before = { ...status, done: true, status: 'already_signed',
          evidenceSource: 'status_endpoint', reason: '步骤只读接口确认今日已签到' };
        else if (status.status === 'not_signed') before = { ...before, done: false, explicitDailyUnsigned: true };
        else if (!requireAuthoritativeStatus && status.status !== 'login_required' && !before.done
          && (step.statusCheck.reader !== 'page_daily_rewards' || status.accountFingerprint)
          && await verifySequentialPageFallback(page, step, allowedOrigins, { accountFingerprint })) {
          // A reviewed visible action may be attempted with no pending intent.
          // It does not manufacture negative daily evidence or release isolation.
          pageFallbackUsed = true;
          statusDiagnostics = { ...statusDiagnostics, pageFallback: 'authenticated_unique_action' };
        } else {
          const unresolved = { status: status.status === 'login_required' ? 'login_required' : 'needs_attention',
            failureCode: status.failureCode, reason: '步骤只读状态接口未确认当前每日状态，未执行提交', submissionAttempted: false };
          return partial(reconcileSubmissionResult(unresolved, pending, stepIdentity, config), step);
        }
      }
      if (before.done) {
        completionUsesUserRule ||= before.reason==='步骤动作控件确认已完成';
        const observed=stepEvidence(before);
        await stepScope?.observe(observed);
        const reconciled=reconcileSubmissionResult(observed,await stepScope?.allPending()??[],stepIdentity,config);
        if(!["signed","already_signed"].includes(reconciled.status)) return partial(reconciled, step);
        actionResults.push(reconciled);
        completedActions.push(step.actionTexts[0]);
        continue;
      }
      if (!step.entryNavigation && !config.checkinReadOnly && ["interactive_challenge", "managed_challenge"].includes(before.state?.status)) {
        const activeOrigin = new URL(page.url()).origin;
        const challengeState = await runConfiguredChallengePhase(page, target, activeOrigin, config, "before");
        if (challengeState && ["login_required", "interactive_challenge", "managed_challenge_timeout", "deferred", "needs_attention"].includes(challengeState.status)) {
          return partial(challengeState, step);
        }
        before = await readConfiguredSequentialStepEvidence(page, step, "before");
      }
      if (pending.length) {
        const {current}=partitionSubmissions(pending,stepIdentity,config);
        const ready=(step.dailyCheckin && before.explicitDailyUnsigned) || (step.dailyQuotaPattern && before.eligibleDailyQuota);
        if(!config.checkinReadOnly && !current.length && ready) {
          continuationNeeded = true;
        } else {
          await stepScope.observe(before.state??{status:"unconfirmed"});
          return partial(reconcileSubmissionResult(before.state??{status:"unconfirmed"},pending,stepIdentity,config), step);
        }
      }
      if (["login_required", "interactive_challenge", "managed_challenge_timeout", "deferred", "needs_attention"].includes(before.state?.status)
        || (step.entryNavigation && ['managed_challenge', 'not_available'].includes(before.state?.status))) {
        return partial(before.state, step);
      }
      if(config.checkinReadOnly) return partial({status:"unconfirmed",reason:"顺序动作只读核验尚未确认全部完成"}, step);

      const expectedOrigin = new URL(step.url).origin;
      const watcher = watchConfiguredSequentialResponses(page, step, expectedOrigin);
      let submissionStarted = false;
      let stepCompleted = false;
      let actionDiagnostics;
      let firstPreDispatchFailure, preDispatchRetryCount = 0;
      const diagnostics = () => {
        const submissionDiagnostics = sanitizeSubmissionDiagnostics({ ...watcher.diagnostics(),
          intentReserved: submissionStarted, action: actionDiagnostics, preDispatchRetryCount,
          ...(firstPreDispatchFailure ? { firstPreDispatchFailure } : {}) });
        return { ...watcher.diagnostics(), actionDiagnostics, submissionDiagnostics };
      };
      let actionText = step.actionTexts[0];
      try {
        const performClick = () => clickConfiguredSequentialAction(page, step, allowedOrigins, async () => {
          if (step.entryNavigation && page.url() !== step.url) throw new Error('提交前已离开精确签到页');
          if (pageFallbackUsed && !await verifySequentialPageFallback(page, step, allowedOrigins, { accountFingerprint })) {
            throw new Error('页面后备证据已变化，取消动作');
          }
          if (pageFallbackUsed && step.statusCheck.reader === 'page_daily_rewards') {
            const fresh = await readSequentialStatus(page.request, step.statusCheck, { page, target: stepIdentity, config });
            if (fresh.status === 'already_signed' || fresh.status === 'login_required'
              || fresh.accountFingerprint !== accountFingerprint) throw new Error('当前账号或今日奖励状态已变化，取消动作');
          }
          if (continuationNeeded) {
            const fresh = await readConfiguredSequentialStepEvidence(page, step, "before");
            const endpoint = step.statusCheck ? await readSequentialStatus(page.request, step.statusCheck,
              { page, target: stepIdentity, config }) : null;
            if (accountFingerprint && endpoint?.accountFingerprint !== accountFingerprint) {
              throw new Error('只读接口账号已变化，取消动作');
            }
            if (endpoint && endpoint.status !== 'not_signed'
              && !(pageFallbackUsed && endpoint.status !== 'login_required' && fresh.explicitDailyUnsigned)) {
              throw new Error('只读接口未确认当前周期仍可提交，取消动作');
            }
            if (endpoint?.status === 'not_signed') fresh.explicitDailyUnsigned = true;
            if (fresh.done || !(step.dailyCheckin && fresh.explicitDailyUnsigned || step.dailyQuotaPattern && fresh.eligibleDailyQuota)) {
              throw new Error("当前周期动作状态已变化，取消提交");
            }
            await stepScope.beginNewCycleAfterVerifiedReadiness(dailyReadinessEvidence(stepIdentity,config,{
              ...(endpoint?.status === 'not_signed' ? { source: endpoint.evidence?.source ?? 'status_endpoint' } : {}),
              outcome:step.dailyCheckin ? "daily_checkin_not_signed" : "daily_quota_available",observedOrigin:new URL(page.url()).origin}));
          }
          attachSubmissionScope(page,stepScope??config[SUBMISSION_SCOPE]);
          await beforePageSubmission(page, accountFingerprint ? { accountFingerprint } : undefined);
          submissionStarted = true;
        }, { onProgress: value => { actionDiagnostics = value; }, expectedAccountFingerprint: accountFingerprint });
        let clicked;
        try { clicked = await performClick(); }
        catch (error) {
          const failed = error.actionDiagnostics ?? actionDiagnostics, observed = watcher.diagnostics();
          const current = partitionSubmissions(await stepScope?.pending() ?? [], stepIdentity, config).current;
          if (submissionStarted || current.length || failed?.dispatchInvoked !== false || failed.pageChanged !== false
            || !['trial_click', 'recheck_control'].includes(failed.phase)
            || !['timeout', 'context_unavailable'].includes(failed.errorKind)
            || observed.submissionRequestObserved || observed.submissionRequestCount !== 0
            || observed.sameOriginWriteRequestCount !== 0) throw error;
          // This retries control discovery, never an invoked submission. A new
          // intent is still reserved only after the second trial and recheck.
          await dismissConfiguredPreCheckinOverlay(page, target, expectedOrigin, config, { waitForAppearance: false });
          const fresh = await readConfiguredSequentialStepEvidence(page, step, 'before');
          if (fresh.done) clicked = { clicked: false, completion: fresh };
          else {
            if (fresh.state?.status !== 'ready' || fresh.state.unresolvedChallenge) throw error;
            if (step.statusCheck) {
              const status = await readSequentialStatus(page.request, step.statusCheck, { page, target: stepIdentity, config });
              if (status.status !== 'not_signed' || accountFingerprint && status.accountFingerprint !== accountFingerprint) throw error;
            }
            const final = watcher.diagnostics();
            if (final.submissionRequestObserved || final.submissionRequestCount !== 0 || final.sameOriginWriteRequestCount !== 0
              || partitionSubmissions(await stepScope?.pending() ?? [], stepIdentity, config).current.length) throw error;
            firstPreDispatchFailure = failed; preDispatchRetryCount = 1;
            clicked = await performClick();
          }
        }
        actionDiagnostics = clicked.actionDiagnostics ?? actionDiagnostics;
        if (!clicked.clicked && !clicked.completion) return partial({status:"needs_attention", submissionAttempted:false,
          ...diagnostics(), failureCode:clicked.outcome,reason:clicked.outcome === "action_not_unique" ? "顺序动作页面出现多个同名目标控件" : "顺序动作控件未达到稳定可点击状态"}, step);
        actionText = clicked.text ?? actionText;
        anyActionClicked ||= clicked.clicked;
        let confirmation = step.statusCheck?.reader
          ? await waitForConfiguredSequentialStep(page, target, config, step, watcher)
          : clicked.completion ?? await waitForConfiguredSequentialStep(page, target, config, step, watcher);
        if (!step.entryNavigation && ["interactive_challenge", "managed_challenge"].includes(confirmation.terminal?.status)) {
          const activeOrigin = new URL(page.url()).origin;
          const challengeState = await runConfiguredChallengePhase(page, target, activeOrigin, config, "after");
          if (challengeState && ["login_required", "interactive_challenge", "managed_challenge_timeout", "deferred", "needs_attention"].includes(challengeState.status)) {
            return partial({ ...challengeState, ...diagnostics(), action: [...completedActions, actionText].join(" → ") }, step);
          }
          confirmation = await waitForConfiguredSequentialStep(page, target, config, step, watcher);
        }
        if (confirmation.terminal) {
          return partial({ ...confirmation.terminal, ...diagnostics(), action: [...completedActions, actionText].join(" → ") }, step);
        }
        if (!confirmation.done) {
          return partial({
            status: "needs_attention",
            reason: "顺序动作已执行，但页面或接口未提供权威完成证据",
            action: [...completedActions, actionText].join(" → "),
            ...diagnostics(),
          }, step);
        }
        const observed=stepEvidence({ ...confirmation, ...diagnostics() });
        await stepScope?.observe(observed);
        completionUsesUserRule ||= confirmation.reason==='步骤动作控件确认已完成';
        const reconciled=reconcileSubmissionResult(observed,await stepScope?.allPending()??[],stepIdentity,config);
        if(!["signed","already_signed"].includes(reconciled.status)) return partial(reconciled, step);
        actionResults.push(reconciled);
        stepCompleted = true;
      } catch (error) {
        actionDiagnostics = error.actionDiagnostics ?? actionDiagnostics;
        return partial({status:"needs_attention",reason:submissionStarted ? "顺序动作提交未确认，保留隔离记录" : "顺序动作点击预检未通过，未执行提交",
          failureCode:submissionStarted ? "sequential_submission_unconfirmed" : "sequential_action_not_ready",
          submissionAttempted:submissionStarted,...diagnostics(),
          detail:safeErrorMessage(error)}, step);
      } finally {
        // Freeze new page submissions while finishing rejection inspection. A
        // site replay must not race with releasing the original durable intent.
        const inspectRejection = submissionStarted && !stepCompleted && step.rejectionEvidence.length > 0 && stepScope;
        if (inspectRejection) attachSubmissionScope(page, { begin: async () => { throw new Error('Submission observation finished'); } });
        await watcher.stop();
        const rejected = inspectRejection && watcher.allSubmissionsRejected();
        if (rejected) await stepScope.reject('verification_required');
        else {
          if (submissionStarted) await stepScope?.observe({status:'unconfirmed', ...diagnostics()});
          attachSubmissionScope(page,config[SUBMISSION_SCOPE]);
        }
      }
      completedActions.push(actionText);
    } } catch (error) {
      return partial({status:"needs_attention",reason:"顺序动作页面检查未完成，保留此前步骤结果",detail:safeErrorMessage(error)}, activeStep);
    }

    return {
      status: anyActionClicked ? "signed" : "already_signed",
      reason: anyActionClicked ? "全部顺序动作均获得权威完成证据" : "全部顺序动作均已完成",
      evidence: successEvidence(completionUsesUserRule?'user_rule':'page_text','all_sequential_steps_confirmed'),
      actionResults,
      requiredActionTypes,
      submissionTrackedPerAction: true,
      ...(actionResults.some(r=>r.historicalSubmissionWarning) ? {historicalSubmissionWarning:{pendingCount:actionResults.reduce((n,r)=>n+(r.historicalSubmissionWarning?.pendingCount??0),0),actionType:"sequential_actions"}} : {}),
      action: completedActions.join(" → "),
    };
  }


  return { clickConfiguredSequentialAction, readConfiguredSequentialStepEvidence, watchConfiguredSequentialResponses, verifySequentialPageFallback, tryConfiguredSequentialActions };
}
