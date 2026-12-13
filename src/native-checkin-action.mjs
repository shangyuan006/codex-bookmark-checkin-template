import { normalizeText } from "./detector.mjs";
import { assertBookmarkNavigation } from "./security.mjs";
import { beforePageSubmission } from './submission-guard.mjs';
import { readChallengeWidgetReadiness, challengePointIsUnobstructed } from './challenge-widget-readiness.mjs';
import { normalizeNativeVerificationRecovery } from './native-checkin-recovery.mjs';
import { clickClosedShadowChallengeControl } from './closed-shadow-challenge.mjs';

const ACTION_SELECTOR = 'button, a, [role="button"], input[type="button"], input[type="submit"]';

function isTransientNavigationError(error) {
  const message = String(error?.message ?? error ?? "");
  return /execution context was destroyed|frame was detached|target page, context or browser has been closed|navigation/i.test(message);
}

async function confirmSameOriginAfterChallengeClick(page, expectedOrigin) {
  try {
    assertBookmarkNavigation(page.url(), [expectedOrigin]);
    return true;
  } catch (error) {
    if (!isTransientNavigationError(error)) throw error;
    await page.waitForTimeout(250).catch(() => {});
    assertBookmarkNavigation(page.url(), [expectedOrigin]);
    return true;
  }
}

function normalizedStringArray(values, label, maximum) {
  if (values == null) return [];
  if (!Array.isArray(values)) throw new Error(`${label} must be an array`);
  const normalized = [...new Set(values.map((value) => normalizeText(value)).filter(Boolean))];
  if (normalized.length > maximum) throw new Error(`${label} contains too many entries`);
  if (normalized.some((value) => value.length > 120)) throw new Error(`${label} contains an oversized entry`);
  return normalized;
}

export function normalizeNativeCheckinActionRule(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("native check-in action rule must be an object");
  }
  const actionTexts = normalizedStringArray(raw.actionTexts, "actionTexts", 10);
  const dismissButtonTexts = normalizedStringArray(raw.dismissButtonTexts, "dismissButtonTexts", 10);
  const dismissSelectors = normalizedStringArray(raw.dismissSelectors, "dismissSelectors", 10);
  if (actionTexts.length === 0) throw new Error("native check-in action rule requires actionTexts");
  let dailyUnsignedTextPattern;
  if (raw.dailyUnsignedTextPattern != null) {
    if (typeof raw.dailyUnsignedTextPattern !== "string" || !raw.dailyUnsignedTextPattern.trim()
      || raw.dailyUnsignedTextPattern.length > 300) throw new Error("daily unsigned pattern must be bounded and non-empty");
    dailyUnsignedTextPattern = raw.dailyUnsignedTextPattern;
    if (new RegExp(dailyUnsignedTextPattern, "iu").test("")) throw new Error("daily unsigned pattern must not match empty text");
  }
  return {
    actionTexts,
    dismissButtonTexts,
    dismissSelectors,
    maxDismissals: Math.max(0, Math.min(5, Number(raw.maxDismissals) || 3)),
    dismissWaitMs: Math.max(250, Math.min(10_000, Number(raw.dismissWaitMs) || 3000)),
    clickChallenge: raw.clickChallenge === true,
    challengeFrameStableMs: Math.max(3000, Math.min(5000, Number(raw.challengeFrameStableMs) || 4000)),
    ...(dailyUnsignedTextPattern ? { dailyUnsignedTextPattern } : {}),
    ...(raw.verificationRecovery ? { verificationRecovery: normalizeNativeVerificationRecovery(raw.verificationRecovery) } : {}),
  };
}

export function nativeChallengeFrameIsAllowed(rawUrl, expectedOrigin) {
  try {
    const url = new URL(rawUrl);
    return url.protocol === "https:"
      && url.origin !== expectedOrigin
      && (url.hostname === "challenges.cloudflare.com"
        || url.hostname.endsWith(".challenges.cloudflare.com"));
  } catch {
    return false;
  }
}

export function nativeChallengeFrameGeometryMatches(previous, current, tolerance = 2) {
  if (!previous || !current) return false;
  return Math.abs(Number(previous.x) - Number(current.x)) < tolerance
    && Math.abs(Number(previous.y) - Number(current.y)) < tolerance
    && Math.abs(Number(previous.width) - Number(current.width)) < tolerance
    && Math.abs(Number(previous.height) - Number(current.height)) < tolerance;
}

export function nativeActionCandidateIsSafe(candidate, expectedOrigin) {
  if (!candidate?.visible || candidate.disabled) return false;
  for (const rawDestination of [candidate.href, candidate.formAction]) {
    if (!rawDestination) continue;
    try {
      if (new URL(rawDestination, `${expectedOrigin}/`).origin !== expectedOrigin) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export function matchesNativeCompletedControlText(value) {
  return /^(?:(?:今日|今天|当日|當日)\s*)?已\s*(?:签到|簽到)$/.test(normalizeText(value));
}

function isNativeSafeLinePrompt(value) {
  return /客户端异常.*确认.*合法用户/.test(normalizeText(value));
}

// SafeLine renders a same-origin confirmation button instead of a Cloudflare
// iframe.  Treat the button as a bounded interaction only; the caller still
// has to read an authoritative signed/already-signed state afterwards.
export async function clickVisibleNativeSafeLineControl(page, expectedOrigin, { waitMs = 30_000 } = {}) {
  const deadline = Date.now() + Math.max(0, Math.min(30_000, Number(waitMs) || 0));
  assertBookmarkNavigation(page.url(), [expectedOrigin]);
  const button = page.locator("button#sl-check");
  const description = page.locator("#sl-text");
  if (await button.count().catch(() => 0) !== 1 || await description.count().catch(() => 0) !== 1) {
    return { attempted: false, resolved: false, outcome: "safeline_not_found" };
  }
  if (!await button.isVisible().catch(() => false) || !await description.isVisible().catch(() => false)) {
    return { attempted: false, resolved: false, outcome: "safeline_not_visible" };
  }
  const initialText = await description.innerText({ timeout: Math.max(1, deadline - Date.now()) }).catch(() => "");
  if (!isNativeSafeLinePrompt(initialText)) {
    return { attempted: false, resolved: false, outcome: "safeline_not_active" };
  }
  if (Date.now() >= deadline) {
    return { attempted: false, resolved: false, outcome: "safeline_deadline_expired" };
  }

  try {
    await button.click({ timeout: Math.max(1, Math.min(10_000, deadline - Date.now())) });
  } catch {
    return { attempted: true, resolved: false, outcome: "safeline_click_failed" };
  }

  while (Date.now() < deadline) {
    await page.waitForTimeout(Math.min(500, deadline - Date.now())).catch(() => {});
    assertBookmarkNavigation(page.url(), [expectedOrigin]);
    const visible = await button.isVisible().catch(() => false);
    if (!visible) {
      return { attempted: true, resolved: true, outcome: "safeline_resolved" };
    }
    const currentText = await description.innerText({ timeout: Math.max(1, deadline - Date.now()) }).catch(() => "");
    const stillPrompt = isNativeSafeLinePrompt(currentText);
    const explicitFailure = /失败|错误|异常/.test(normalizeText(currentText)) && !stillPrompt;
    if (explicitFailure) {
      return { attempted: true, resolved: false, outcome: "safeline_rejected" };
    }
    if (!stillPrompt) {
      return { attempted: true, resolved: true, outcome: "safeline_resolved" };
    }
  }
  return { attempted: true, resolved: false, outcome: "safeline_timeout" };
}

export async function waitForNativeCheckinAction(page, expectedOrigin, rule, {
  readState, timeoutMs, now = Date.now,
  click = clickUniqueNativeCheckinAction,
  prepare = dismissNativeCheckinOverlays,
}) {
  const deadline = now() + Math.max(0, Math.min(120000, Number(timeoutMs) || 0));
  let prepared = false;
  let last = { clicked: false, outcome: 'not_attempted' };
  do {
    assertBookmarkNavigation(page.url(), [expectedOrigin]);
    const state = await readState(page);
    if (['signed', 'already_signed'].includes(state.status)) return { clicked: false, outcome: 'already_completed' };
    if (['login_required', 'interactive_challenge', 'needs_attention', 'deferred'].includes(state.status)) return last;
    if (state.status === 'ready') {
      if (!prepared) { await prepare(page, expectedOrigin, rule); prepared = true; }
      last = await click(page, expectedOrigin, rule);
      if (last.clicked || last.outcome !== 'action_not_found') return last;
    }
    if (now() >= deadline) return last;
    await page.waitForTimeout(250);
  } while (true);
}

async function visibleLocators(locators) {
  const visible = [];
  for (const locator of locators) {
    const count = Math.min(20, await locator.count());
    for (let index = 0; index < count; index += 1) {
      const candidate = locator.nth(index);
      if (await candidate.isVisible().catch(() => false)) visible.push(candidate);
    }
  }
  return visible;
}

async function visibleChallengeFrame(frameElement, box) {
  if (!frameElement) return true;
  if (typeof frameElement.isVisible === "function"
    && !await frameElement.isVisible().catch(() => false)) return false;
  return !box || (box.width > 0 && box.height > 0);
}

// Chromium can expose a Turnstile iframe through a closed Shadow DOM before
// Playwright has attached the corresponding Frame object. Use CDP only to
// inspect the DOM geometry; the click remains a normal page.mouse click and
// is still guarded by the same origin, size, uniqueness, and stability checks.
async function inspectClosedShadowChallengeFrames(page, expectedOrigin, addFrameClickCandidate) {
  let client;
  try {
    if (typeof page.context()?.newCDPSession !== "function") return 0;
    client = await page.context().newCDPSession(page);
    const { root } = await client.send("DOM.getDocument", { depth: -1, pierce: true });
    const matches = [];
    const walk = (node) => {
      const attributes = node.attributes || [];
      const sourceIndex = attributes.indexOf("src");
      const source = sourceIndex >= 0 ? attributes[sourceIndex + 1] : "";
      if (node.nodeName === "IFRAME"
        && nativeChallengeFrameIsAllowed(source, expectedOrigin)) matches.push(node.backendNodeId);
      for (const child of node.children || []) walk(child);
      for (const shadowRoot of node.shadowRoots || []) walk(shadowRoot);
      if (node.contentDocument) walk(node.contentDocument);
    };
    walk(root);
    if (matches.length === 0) return 0;
    for (const backendNodeId of matches) {
      const { model } = await client.send("DOM.getBoxModel", { backendNodeId });
      const [x, y] = model.content;
      addFrameClickCandidate({ x, y, width: model.width, height: model.height });
    }
    return matches.length;
  } catch {
    return 0;
  } finally {
    await client?.detach().catch(() => {});
  }
}

async function waitForDismissCandidate(page, rule) {
  const deadline = Date.now() + rule.dismissWaitMs;
  do {
    let candidates = await visibleLocators(rule.dismissSelectors.map((selector) => page.locator(selector)));
    if (candidates.length === 0) {
      candidates = await visibleLocators(rule.dismissButtonTexts.map((text) => (
        page.getByRole("button", { name: text, exact: true })
      )));
    }
    if (candidates.length > 0 || Date.now() >= deadline) return candidates.at(-1) ?? null;
    await page.waitForTimeout(250);
  } while (true);
}

export async function dismissNativeCheckinOverlays(page, expectedOrigin, rawRule) {
  const rule = normalizeNativeCheckinActionRule(rawRule);
  let dismissed = 0;
  while (dismissed < rule.maxDismissals) {
    assertBookmarkNavigation(page.url(), [expectedOrigin]);
    const candidate = await waitForDismissCandidate(page, rule);
    if (!candidate) break;
    await candidate.click({ timeout: 10_000 });
    dismissed += 1;
    await page.waitForTimeout(500);
  }
  return dismissed;
}

export async function clickUniqueNativeCheckinAction(page, expectedOrigin, rawRule) {
  const rule = normalizeNativeCheckinActionRule(rawRule);
  assertBookmarkNavigation(page.url(), [expectedOrigin]);
  const raw = await page.locator(ACTION_SELECTOR).evaluateAll((elements) => elements.slice(0, 400).map((element, index) => {
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return {
      index,
      text: String(element.innerText || element.value || element.getAttribute("aria-label") || "")
        .replace(/\s+/g, " ").trim(),
      visible: style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0,
      disabled: Boolean(element.disabled || element.getAttribute("aria-disabled") === "true"),
      href: element instanceof HTMLAnchorElement ? element.href : null,
      formAction: element.form ? element.form.action : null,
    };
  }));
  const candidates = raw.filter((candidate) => rule.actionTexts.includes(normalizeText(candidate.text)))
    .filter((candidate) => nativeActionCandidateIsSafe(candidate, expectedOrigin));
  if (candidates.length !== 1) {
    return { clicked: false, outcome: candidates.length === 0 ? "action_not_found" : "action_not_unique" };
  }
  // Keep the inspected element: an announcement inserted during the trial
  // must not shift an indexed locator onto a different button.
  const action = await page.locator(ACTION_SELECTOR).nth(candidates[0].index).elementHandle();
  if (!action) return { clicked: false, outcome: "action_not_found" };
  try {
    // A visible, enabled button may still be covered by an announcement. Trial
    // clicks never submit: reserve only after Playwright confirms actionability.
    try {
      await action.click({ trial: true, timeout: 10_000 });
    } catch {
      return { clicked: false, outcome: "action_not_actionable" };
    }
    assertBookmarkNavigation(page.url(), [expectedOrigin]);
    await beforePageSubmission(page);
    await action.click({ timeout: 10_000 });
    assertBookmarkNavigation(page.url(), [expectedOrigin]);
    return { clicked: true, outcome: "clicked" };
  } finally {
    await action.dispose().catch(() => {});
  }
}

async function inspectNativeChallengeControls(page, expectedOrigin) {
  const directCandidates = [];
  const labelCandidates = [];
  const frameClickCandidates = [];
  const addFrameClickCandidate = (frameBox) => {
    if (!frameBox
      || frameBox.width < 180 || frameBox.width > 500
      || frameBox.height < 40 || frameBox.height > 180) return;
    const duplicate = frameClickCandidates.some((candidate) => (
      Math.abs(candidate.x - frameBox.x) < 2
      && Math.abs(candidate.y - frameBox.y) < 2
      && Math.abs(candidate.width - frameBox.width) < 2
      && Math.abs(candidate.height - frameBox.height) < 2
    ));
    if (!duplicate) frameClickCandidates.push(frameBox);
  };
  let allowedFrameCount = 0;
  let readyFrameCount = 0, failedFrameCount = 0, loadingFrameCount = 0;
  let unreadableFrameCount = 0, notReadyFrameCount = 0;
  let loadedFrameCount = 0, emptyFrameCount = 0, missingCheckboxFrameCount = 0;
  let readyFrameElement = null, readyFrame = null;
  for (const frame of page.frames()) {
    if (!nativeChallengeFrameIsAllowed(frame.url(), expectedOrigin)) continue;
    const frameElement = await frame.frameElement().catch(() => null);
    const frameBox = await frameElement?.boundingBox().catch(() => null);
    if (!await visibleChallengeFrame(frameElement, frameBox)) continue;
    allowedFrameCount += 1;
    addFrameClickCandidate(frameBox);
    const readiness = await readChallengeWidgetReadiness(frame, { includeDiagnostics: true });
    loadedFrameCount += Number(readiness.documentLoaded === true);
    emptyFrameCount += Number(readiness.documentEmpty === true);
    missingCheckboxFrameCount += Number(readiness.documentLoaded === true && readiness.checkboxCandidateCount === 0);
    failedFrameCount += Number(readiness.failed);
    loadingFrameCount += Number(readiness.loading);
    unreadableFrameCount += Number(readiness.inspectionState === 'unreadable');
    notReadyFrameCount += Number(readiness.inspectionState === 'not_ready');
    if (!readiness.checkboxReady || readiness.documentLoaded !== true) continue;
    readyFrameCount += 1;
    readyFrameElement = frameElement;
    readyFrame = frame;
    const controls = frame.locator([
      'input[type="checkbox"]',
      '[role="checkbox"]',
      '[aria-checked][tabindex]',
    ].join(", "));
    const count = Math.min(20, await controls.count());
    for (let index = 0; index < count; index += 1) {
      const candidate = controls.nth(index);
      if (await candidate.isVisible().catch(() => false)
        && await candidate.isEnabled().catch(() => true)) {
        directCandidates.push(candidate);
      }
    }

    const labels = frame.locator('label:has(input[type="checkbox"]), label[for]');
    const labelCount = Math.min(20, await labels.count());
    for (let index = 0; index < labelCount; index += 1) {
      const candidate = labels.nth(index);
      const associatedWithChallengeControl = await candidate.evaluate((label) => {
        const control = label.control
          || (label.htmlFor ? document.getElementById(label.htmlFor) : null)
          || label.querySelector('input[type="checkbox"], [role="checkbox"], [aria-checked]');
        return Boolean(control?.matches?.('input[type="checkbox"], [role="checkbox"], [aria-checked]'));
      }).catch(() => false);
      if (associatedWithChallengeControl
        && await candidate.isVisible().catch(() => false)
        && await candidate.isEnabled().catch(() => true)) {
        labelCandidates.push(candidate);
      }
    }
  }

  const parentFrames = page.locator('iframe[src]');
  const parentFrameCount = Math.min(20, await parentFrames.count());
  let allowedParentFrameCount = 0;
  for (let index = 0; index < parentFrameCount; index += 1) {
    const candidate = parentFrames.nth(index);
    const src = await candidate.getAttribute('src').catch(() => null);
    if (!nativeChallengeFrameIsAllowed(src, expectedOrigin)
      || !await candidate.isVisible().catch(() => false)) continue;
    allowedParentFrameCount += 1;
    addFrameClickCandidate(await candidate.boundingBox().catch(() => null));
  }

  const closedShadowFrameCount = await inspectClosedShadowChallengeFrames(
    page,
    expectedOrigin,
    addFrameClickCandidate,
  );

  const candidates = directCandidates.length > 0 ? directCandidates : labelCandidates;
  const details = {
    allowedFrameCount,
    allowedParentFrameCount,
    closedShadowFrameCount,
    directCandidateCount: directCandidates.length,
    labelCandidateCount: labelCandidates.length,
    frameClickCandidateCount: frameClickCandidates.length,
    readyFrameCount, failedFrameCount, loadingFrameCount, unreadableFrameCount, notReadyFrameCount,
    loadedFrameCount, emptyFrameCount, missingCheckboxFrameCount,
  };
  return { candidates, frameClickCandidates, details, readyFrameElement, readyFrame };
}

export async function clickVisibleNativeChallengeControl(page, expectedOrigin, rawRule, { beforeClick, onProgress } = {}) {
  const rule = normalizeNativeCheckinActionRule(rawRule);
  if (!rule.clickChallenge) return { clicked: false, outcome: "challenge_not_configured" };
  assertBookmarkNavigation(page.url(), [expectedOrigin]);

  const closedShadow = await clickClosedShadowChallengeControl(page, expectedOrigin, { stableMs: rule.challengeFrameStableMs, beforeClick, onProgress });
  if (closedShadow) {
    if (closedShadow.clicked) await confirmSameOriginAfterChallengeClick(page, expectedOrigin);
    return closedShadow;
  }

  const deadline = Date.now() + rule.challengeFrameStableMs + 5000;
  let previousBox = null;
  let previousFrame = null;
  let stableSince = 0;
  let sawFrameCandidate = false;
  let latestDetails = null;
  let reserved = !beforeClick, recheckCount = 0, layoutChangeCount = 0, reservationWaitMs = 0;
  do {
    let inspection;
    try {
      assertBookmarkNavigation(page.url(), [expectedOrigin]);
      inspection = await inspectNativeChallengeControls(page, expectedOrigin);
    } catch {
      assertBookmarkNavigation(page.url(), [expectedOrigin]);
      await new Promise((resolve) => setTimeout(resolve, 250));
      continue;
    }
    const { candidates, frameClickCandidates, details } = inspection;
    latestDetails = details;
    if (details.failedFrameCount > 0) return { clicked: false, outcome: 'challenge_verification_failed', details };
    if (details.allowedFrameCount > 1 || details.allowedParentFrameCount > 1) {
      return { clicked: false, outcome: "challenge_frame_not_unique", details };
    }
    if (candidates.length > 1) {
      return { clicked: false, outcome: "challenge_not_unique", details };
    }

    const box = frameClickCandidates.length === 1 ? frameClickCandidates[0] : null;
    sawFrameCandidate ||= Boolean(box);
    const allowedFramePresent = details.allowedFrameCount === 1 || details.allowedParentFrameCount === 1;
    if (!box && !sawFrameCandidate && !allowedFramePresent) {
      return { clicked: false, outcome: "challenge_not_found", details };
    }
    if (!box || details.readyFrameCount !== 1) {
      previousBox = null;
      stableSince = 0;
    } else if (previousFrame !== inspection.readyFrame || !nativeChallengeFrameGeometryMatches(previousBox, box)) {
      previousFrame = inspection.readyFrame;
      previousBox = box;
      stableSince = Date.now();
    } else if (Date.now() - stableSince >= rule.challengeFrameStableMs) {
      const stableDetails = { ...details, frameStableMs: Date.now() - stableSince,
        documentLoaded: details.loadedFrameCount === 1, controlVisible: true, controlEnabled: true,
        controlUnchecked: true, loading: false, positionStable: true };
      if (!await challengePointIsUnobstructed(page, box, inspection.readyFrameElement)) {
        return { clicked: false, outcome: 'challenge_obstructed', details: stableDetails };
      }
      try {
        if (candidates.length === 1) {
          const control = await candidates[0].elementHandle();
          if (!control) return { clicked: false, outcome: 'challenge_control_unreadable', details: stableDetails };
          try {
            if (!reserved) {
              const reservationStarted = Date.now();
              if (await beforeClick() !== true) return { clicked: false, outcome: 'challenge_attempt_blocked', details: stableDetails };
              reservationWaitMs = Date.now() - reservationStarted; reserved = true;
            }
            const fresh = await inspectNativeChallengeControls(page, expectedOrigin);
            recheckCount++;
            const finalDetails = { ...stableDetails, recheckCount, layoutChangeCount, reservationWaitMs, preClickRechecked: true };
            latestDetails = finalDetails;
            if (fresh.details.failedFrameCount) return { clicked: false, outcome: 'challenge_verification_failed', details: finalDetails };
            if (fresh.candidates.length !== 1 || fresh.details.readyFrameCount !== 1
              || fresh.readyFrame !== inspection.readyFrame
              || fresh.frameClickCandidates.length !== 1
              || !nativeChallengeFrameGeometryMatches(box, fresh.frameClickCandidates[0])
              || !await fresh.candidates[0].evaluate((element, original) => element === original, control).catch(() => false)) {
              layoutChangeCount++; previousBox = null; stableSince = 0;
              await page.waitForTimeout(250);
              continue;
            }
            finalDetails.hitTarget = await challengePointIsUnobstructed(page, fresh.frameClickCandidates[0], fresh.readyFrameElement);
            if (!finalDetails.hitTarget) return { clicked: false, outcome: 'challenge_obstructed', details: finalDetails };
            assertBookmarkNavigation(page.url(), [expectedOrigin]);
            try { onProgress?.({ phase: 'dispatch_click', details: finalDetails }); } catch { /* diagnostic only */ }
            await control.click({ timeout: 5_000 });
            await confirmSameOriginAfterChallengeClick(page, expectedOrigin);
            return { clicked: true, outcome: "challenge_clicked", details: finalDetails };
          } finally { await control.dispose().catch(() => {}); }
        }
        return { clicked: false, outcome: 'challenge_control_unreadable', details: stableDetails };
      } catch {
        return { clicked: false, outcome: "challenge_click_failed", details: stableDetails };
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  } while (Date.now() < deadline);

  return {
    clicked: false,
    outcome: latestDetails?.unreadableFrameCount > 0 ? 'challenge_frame_unreadable'
      : latestDetails?.loadingFrameCount > 0 ? 'challenge_loading'
      : sawFrameCandidate && latestDetails?.readyFrameCount !== 1 ? 'challenge_not_ready'
      : sawFrameCandidate ? "challenge_frame_not_stable" : "challenge_not_found",
    details: latestDetails,
  };
}
