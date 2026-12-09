import { createHash } from 'node:crypto';
import { registerPassiveTarget } from './passive-target-registry.mjs';
import { checkinCycle } from './checkin-cycle.mjs';
import { bindSuccessEvidence, dailyReadinessEvidence, successEvidence } from './checkin-evidence.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const dateKey = (at, timeZone) => new Intl.DateTimeFormat('en-CA', {
  timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
}).format(at);
export const reviewedPageStatusReaders = new Set(['page_daily_rewards', 'page_personal_rank']);

export function normalizeReviewedPageStatus(raw, stepUrl) {
  const pageUrl = new URL(stepUrl), url = new URL(raw.url);
  if (!reviewedPageStatusReaders.has(raw.reader) || raw.readOnly !== true
    || [pageUrl, url].some(value => value.protocol !== 'https:' || value.username || value.password
      || value.search || value.hash || value.pathname.includes('%') || value.pathname.length > 300)
    || url.origin !== pageUrl.origin
    || /(?:logout|sign[-_]?out|delete|revoke|claim|draw|lottery)(?:\b|_)/i.test(url.pathname)) throw new Error('Reviewed status requires exact same-origin HTTPS pages');
  const timeZone = raw.timeZone ?? 'Asia/Shanghai';
  dateKey(new Date(), timeZone);
  const result = { reader: raw.reader, url: url.href, pageUrl: pageUrl.href, readOnly: true, timeZone };
  if (raw.transport != null) {
    if (raw.reader !== 'page_daily_rewards' || raw.transport !== 'context_get') {
      throw new Error('Reviewed reward transport must use an explicit same-origin GET');
    }
    result.transport = raw.transport;
  }
  if (raw.reader === 'page_daily_rewards' && raw.pageFallback === true) result.pageFallback = true;
  if (raw.expectedAccountFingerprint != null) {
    if (!/^[a-f0-9]{64}$/.test(raw.expectedAccountFingerprint)) throw new Error('Invalid anonymous account binding');
    result.expectedAccountFingerprint = raw.expectedAccountFingerprint;
  }
  if (raw.reader === 'page_personal_rank') {
    if (url.href !== pageUrl.href) throw new Error('Personal rank requires the exact check-in page');
    for (const key of ['accountLinkSelector', 'completedSelector', 'unsignedSelector', 'rankSelector', 'todaySelector']) {
      if (typeof raw[key] !== 'string' || !raw[key].trim() || raw[key].length > 300) throw new Error('Explicit daily rank selectors required');
      result[key] = raw[key];
    }
    if (typeof raw.rankPattern !== 'string' || raw.rankPattern.length > 200 || !raw.rankPattern.startsWith('^')
      || !raw.rankPattern.endsWith('$') || new RegExp(raw.rankPattern, 'u').test('')
      || typeof raw.todayText !== 'string' || !raw.todayText || raw.todayText.length > 80) throw new Error('Exact daily personal rank text required');
    result.rankPattern = raw.rankPattern; result.todayText = raw.todayText;
    if (raw.unsignedRankPattern != null) {
      if (typeof raw.unsignedRankPattern !== 'string' || raw.unsignedRankPattern.length > 200
        || !raw.unsignedRankPattern.startsWith('^') || !raw.unsignedRankPattern.endsWith('$')
        || new RegExp(raw.unsignedRankPattern, 'u').test('')) throw new Error('Exact unsigned personal rank text required');
      result.unsignedRankPattern = raw.unsignedRankPattern;
    }
    if (raw.useUnsignedControl === true) {
      if (!result.unsignedRankPattern) throw new Error('Reviewed image action requires explicit daily unsigned text');
      result.useUnsignedControl = true;
    }
  }
  return result;
}

// This reviewed protocol uses millisecond times and the same business substring
// as the site's own daily reward calendar. No response values leave memory.
export function dailyRewardHistoryState(body, origin, today, timeZone, observedAt) {
  if (body?.code !== 0 || !Array.isArray(body.history) || !body.history.length || body.history.length > 10000) return null;
  const account = body.history[0]?.user_id;
  if (!Number.isSafeInteger(account) || account <= 0
    || body.history.some(row => !row || typeof row !== 'object' || Array.isArray(row) || row.user_id !== account)) return null;
  const rows = body.history.filter(row => typeof row.business === 'string' && row.business.includes('checkin'));
  if (!rows.length || rows.some(row => !Number.isSafeInteger(row.id) || row.id <= 0
    || !Number.isSafeInteger(row.time) || row.time < 1e12 || row.time > observedAt.getTime() + 60000
    || !['number', 'string'].includes(typeof row.change) || !/^\d+(?:\.\d+)?$/.test(String(row.change))
    || !Number.isFinite(Number(row.change)) || Number(row.change) <= 0)
    || new Set(rows.map(row => row.id)).size !== rows.length) return null;
  const current = rows.filter(row => dateKey(new Date(row.time), timeZone) === today);
  if (current.length > 1) return null;
  // A history window can omit a record. Absence is never daily unsigned
  // evidence and cannot release an uncertain submission.
  return { status: current.length === 1 ? 'already_signed' : 'unconfirmed',
    accountFingerprint: digest([origin, account]),
    receiptFingerprint: digest(current.length ? current.map(row => [row.id, row.time, row.business, row.change])
      : rows.map(row => [row.id, row.time])) };
}

export function personalRankState(value, origin, rule) {
  if (!value?.loaded || value.password || value.accountIds?.length !== 1 || !/^[1-9]\d*$/.test(value.accountIds[0])
    || !Number.isSafeInteger(Number(value.accountIds[0]))
    || !Array.isArray(value.ranks) || value.ranks.some(text => typeof text !== 'string' || text.length > 120)
    || value.todayCount !== 1 || value.todayText !== rule.todayText) return null;
  const signed = value.completedCount === 1 && value.unsignedCount === 0 && value.ranks?.length === 1
    && new RegExp(rule.rankPattern, 'u').test(value.ranks[0]);
  const unsigned = !value.challenge && !value.busy && value.completedCount === 0
    && value.unsignedCount === 1 && (value.ranks.length === 0 && !rule.useUnsignedControl || value.ranks.length === 1
      && rule.unsignedRankPattern && new RegExp(rule.unsignedRankPattern, 'u').test(value.ranks[0]));
  if (!signed && !unsigned) return null;
  return { status: signed ? 'already_signed' : 'not_signed', accountFingerprint: digest([origin, value.accountIds[0]]),
    receiptFingerprint: digest([value.accountIds[0], signed, value.ranks]) };
}

export async function inspectPersonalRankPage(page, rule) {
  return page.evaluate(rule => {
    const visible = e => { const r = e.getBoundingClientRect(), s = getComputedStyle(e);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
    const nodes = selector => [...document.querySelectorAll(selector)].filter(visible);
    const ids = nodes(rule.accountLinkSelector).map(e => {
      const url = new URL(e.href, location.href);
      return url.origin === location.origin ? url.href.match(/uid[-=]([1-9]\d*)/)?.[1] : null;
    });
    const today = nodes(rule.todaySelector);
    return { loaded: document.readyState === 'complete', documentStartedAt: performance.timeOrigin,
      busy: nodes('[aria-busy="true"],.ant-spin-spinning').length > 0,
      challenge: nodes('.cf-turnstile,.h-captcha,.g-recaptcha,iframe').some(e => e.tagName !== 'IFRAME'
        || (() => { try { return ['challenges.cloudflare.com', 'hcaptcha.com', 'newassets.hcaptcha.com', 'www.google.com'].includes(new URL(e.src).hostname); } catch { return false; } })()),
      password: nodes('input[type=password]').length > 0,
      accountIds: [...new Set(ids.filter(Boolean))], completedCount: nodes(rule.completedSelector).length,
      unsignedCount: nodes(rule.unsignedSelector).length, ranks: nodes(rule.rankSelector).map(e => e.innerText.trim()),
      todayCount: today.length, todayText: today.length === 1 ? today[0].innerText.trim() : '' };
  }, rule);
}

export function selectPersonalRankActionCandidate(candidates, rule) {
  const origin = new URL(rule.pageUrl).origin;
  const matched = candidates.filter(candidate => candidate.visible && !candidate.disabled
    && ['A', 'BUTTON'].includes(candidate.tagName) && candidate.hasHandler
    && [candidate.href, candidate.formAction].every((destination, index) => !destination
      || index === 0 && /^javascript:(?:;|void\(0\);?)$/i.test(destination)
      || (() => { try { return new URL(destination).origin === origin; } catch { return false; } })()));
  return { candidate: matched.length === 1 ? matched[0] : null,
    outcome: matched.length > 1 ? 'action_not_unique' : matched.length ? 'ready' : 'action_not_found' };
}

async function passivePage(context, retainedPage, timeoutMs) {
  if (!retainedPage) return context.newPage();
  const session = await context.newCDPSession(retainedPage);
  let targetId, resolveTarget;
  const targetReady = new Promise(resolve => { resolveTarget = resolve; });
  try {
    const { targetInfo } = await session.send('Target.getTargetInfo');
    const pending = context.waitForEvent('page', { timeout: Math.min(5000, timeoutMs), predicate: async candidate => {
      const expected = await targetReady;
      if (!expected) return false;
      const probe = await context.newCDPSession(candidate);
      try { return (await probe.send('Target.getTargetInfo')).targetInfo.targetId === expected; }
      finally { await probe.detach().catch(() => {}); }
    } });
    void pending.catch(() => {});
    ({ targetId } = await session.send('Target.createTarget', { url: 'about:blank', background: true,
      ...(targetInfo.browserContextId ? { browserContextId: targetInfo.browserContextId } : {}) }));
    resolveTarget(targetId); return await pending;
  } catch (error) {
    if (targetId) await session.send('Target.closeTarget', { targetId }).catch(() => {});
    throw error;
  } finally { resolveTarget(null); await session.detach().catch(() => {}); }
}

export async function readReviewedPageStatus(context, rule, target, config = {}, {
  retainedPage = null, now = () => new Date(), timeoutMs = 30000,
} = {}) {
  const started = now(), cycle = checkinCycle(target.origin, config, started), today = dateKey(started, rule.timeZone);
  const deadline = performance.now() + Math.max(100, Math.min(30000, timeoutMs));
  const remaining = () => Math.max(1, Math.ceil(deadline - performance.now()));
  const unknown = outcome => ({ status: 'unconfirmed', failureCode: 'sequential_status_unconfirmed',
    submissionAttempted: false, statusDiagnostics: { outcome } });
  if (new URL(rule.pageUrl).origin !== target.origin || new URL(rule.url).origin !== target.origin
    || cycle.timeZone !== rule.timeZone || cycle.resetAt !== '00:00') return unknown('identity_mismatch');
  const observations = [];
  const fresh = response => {
    const headers = response.headers(), server = Date.parse(headers.date ?? ''), at = now();
    return response.status() === 200 && !response.fromServiceWorker?.()
      && (!headers.age || /^0+$/.test(headers.age)) && !/(?:hit|stale)/i.test(headers['cf-cache-status'] ?? '')
      && !/(?:^|[,\s])11[01]\b/.test(headers.warning ?? '') && Number.isFinite(server)
      && Math.abs(server - at.getTime()) < 120000 && dateKey(new Date(server), rule.timeZone) === today;
  };
  try {
    // Some pages allocate a new verification challenge on each page load.
    // Opt-in GETs reuse the context's cookies without copying auth values or
    // opening another check-in document. Both fresh receipts must still agree.
    const retainedDocument = rule.transport === 'context_get' && retainedPage
      ? await retainedPage.evaluate(() => performance.timeOrigin) : null;
    for (let pass = 0; pass < 2; pass++) {
      if (performance.now() >= deadline) return unknown('response_timeout');
      if (rule.transport === 'context_get') {
        if (rule.reader !== 'page_daily_rewards' || !retainedPage || retainedPage.url() !== rule.pageUrl
          || !Number.isFinite(retainedDocument)) return unknown('identity_mismatch');
        let response;
        try {
          response = await context.request.get(rule.url, { maxRedirects: 0, timeout: remaining(),
            headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' } });
          if (response.status() === 401) return { status: 'login_required', failureCode: 'sequential_status_login_required' };
          if (response.url() !== rule.url || !fresh(response)) return unknown('stale_response');
          let bodyTimer;
          const text = await Promise.race([response.text(), new Promise(resolve => {
            bodyTimer = setTimeout(() => resolve(null), remaining());
          })]).finally(() => clearTimeout(bodyTimer));
          if (text === null) return unknown('body_timeout');
          if (performance.now() >= deadline) return unknown('response_timeout');
          if (Buffer.byteLength(text) > 1000000) return unknown('response_too_large');
          const value = dailyRewardHistoryState(JSON.parse(text), target.origin, today, rule.timeZone, now());
          if (!value || rule.expectedAccountFingerprint && value.accountFingerprint !== rule.expectedAccountFingerprint) {
            return unknown('daily_state_unconfirmed');
          }
          if (retainedPage.url() !== rule.pageUrl
            || await retainedPage.evaluate(() => performance.timeOrigin) !== retainedDocument) return unknown('identity_mismatch');
          observations.push(value);
        } finally { await response?.dispose().catch(() => {}); }
        continue;
      }
      let page, cdp, timer, unregisterPassive, stopped = false;
      try {
        page = await passivePage(context, retainedPage, remaining());
        unregisterPassive = await registerPassiveTarget(context, retainedPage, page, target.origin);
        cdp = await context.newCDPSession(page);
        await cdp.send('Network.enable');
        await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
        await cdp.send('Network.setBypassServiceWorker', { bypass: true });
        await page.route('**/*', route => ['GET', 'HEAD', 'OPTIONS'].includes(route.request().method())
          ? route.fallback() : route.abort('blockedbyclient'));
        let observedResponse;
        const ready = new Promise(resolve => {
          if (rule.reader !== 'page_daily_rewards') return resolve(null);
          page.on('response', response => {
            try {
              if (stopped || response.url() !== rule.url || response.request().method() !== 'GET'
                || response.request().frame() !== page.mainFrame()) return;
              observedResponse = response;
              void (async () => {
                if (!fresh(response)) return resolve(null);
                const text = await response.text();
                if (!stopped && Buffer.byteLength(text) <= 1000000) resolve(JSON.parse(text));
                else resolve(null);
              })().catch(() => resolve(null));
            } catch { resolve(null); }
          });
          timer = setTimeout(() => resolve(null), remaining());
        });
        const document = await page.goto(rule.pageUrl, { waitUntil: 'load', timeout: remaining() });
        let value;
        if (rule.reader === 'page_daily_rewards') {
          const body = await ready;
          if (observedResponse?.status() === 401) return { status: 'login_required', failureCode: 'sequential_status_login_required' };
          value = dailyRewardHistoryState(body, target.origin, today, rule.timeZone, now());
        } else {
          if (!document || !fresh(document) || document.url() !== rule.pageUrl) return unknown('stale_document');
          const inspect = () => inspectPersonalRankPage(page, rule);
          let first = await inspect(), stable = false;
          const stabilityDeadline = Math.min(deadline, performance.now() + 10000);
          while (performance.now() + 2000 < stabilityDeadline) {
            await page.waitForTimeout(2000);
            const second = await inspect();
            if (JSON.stringify(first) === JSON.stringify(second)) { stable = true; value = personalRankState(second, target.origin, rule); break; }
            first = second;
          }
          if (!stable) return unknown('daily_state_changed');
        }
        if (!value || page.url() !== rule.pageUrl || rule.expectedAccountFingerprint
          && value.accountFingerprint !== rule.expectedAccountFingerprint) return unknown('daily_state_unconfirmed');
        observations.push(value);
      } finally {
        stopped = true; clearTimeout(timer);
        await cdp?.detach().catch(() => {}); await page?.close().catch(() => {});
        await unregisterPassive?.();
      }
    }
    if (checkinCycle(target.origin, config, now()).id !== cycle.id
      || JSON.stringify(observations[0]) !== JSON.stringify(observations[1])) return unknown('daily_state_changed');
    const value = observations[0], at = now();
    if (value.status === 'unconfirmed') return { ...unknown('daily_reward_absent'),
      accountFingerprint: value.accountFingerprint };
    const result = value.status === 'not_signed' ? dailyReadinessEvidence(target, config, {
      source: rule.reader === 'page_personal_rank' ? 'page_text' : 'status_endpoint', now: at })
      : bindSuccessEvidence({ status: 'already_signed', url: rule.pageUrl,
        reason: rule.reader === 'page_daily_rewards' ? '两次独立读取均确认当前账号当日签到奖励已入账'
          : '两次独立读取均确认当前账号今日签到排名及完成控件',
        evidence: successEvidence(rule.reader === 'page_daily_rewards' ? 'reward_log' : 'page_text',
          rule.reader === 'page_daily_rewards' ? 'daily_checkin_points_history_confirmed' : 'daily_personal_rank_and_completed_control', at),
      }, target, config, at);
    return { ...result, accountFingerprint: value.accountFingerprint, submissionAttempted: false,
      statusDiagnostics: { outcome: value.status } };
  } catch { return unknown('request_failed'); }
}
