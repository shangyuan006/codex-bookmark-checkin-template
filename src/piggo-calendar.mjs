import { createHash } from 'node:crypto';
import { registerPassiveTarget } from './passive-target-registry.mjs';
import { bindSuccessEvidence, dailyReadinessEvidence, successEvidence } from './checkin-evidence.mjs';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const piggoBusinessDate = value => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date(value));

export function piggoCalendarRule(target, config = {}) {
  const raw = config.piggoCalendarRules?.[target.origin];
  if (!raw || raw.enabled === false) return null;
  if (!object(raw) || Object.keys(raw).some(key => !['enabled', 'expectedAccountFingerprint', 'timeoutMs'].includes(key))
    || raw.enabled !== true || raw.expectedAccountFingerprint != null && !/^[a-f0-9]{64}$/.test(raw.expectedAccountFingerprint)
    || raw.timeoutMs != null && (!Number.isInteger(raw.timeoutMs) || raw.timeoutMs < 100 || raw.timeoutMs > 30_000)) {
    throw new Error('Invalid private PigGo calendar rule');
  }
  return raw;
}

export function piggoApiData(value) {
  if (!object(value)) return null;
  return ['code', 'data', 'msg'].some(key => key in value)
    ? value.code === 0 && 'msg' in value && object(value.data) ? value.data : null : value;
}

export function piggoCalendarStatus(value, today) {
  const data = piggoApiData(value), detail = data?.detail, attendance = detail?.attendance;
  if (!Array.isArray(data?.cells) || !object(detail) || detail.is_today !== true
    || data.selected !== today || detail.ymd !== today || !object(attendance)) return null;
  return attendance.status === 'checked' ? 'already_signed' : attendance.status === 'today' ? 'not_signed' : null;
}

export function piggoAccountFingerprint(value, origin) {
  const id = piggoApiData(value)?.user?.id;
  return Number.isSafeInteger(id) && id > 0
    ? createHash('sha256').update(JSON.stringify([origin, id])).digest('hex') : null;
}

export function piggoResponseFresh(response, now) {
  const headers = Object.fromEntries(Object.entries(response.headers()).map(([key, value]) => [key.toLowerCase(), value]));
  const date = headers.date;
  const at = Date.parse(date ?? '');
  return (!headers.age || /^0+$/.test(headers.age)) && !/(?:^|[,\s])11[01]\b/.test(headers.warning ?? '')
    && Number.isFinite(at) && piggoBusinessDate(at) === piggoBusinessDate(now)
    && at <= now.getTime() + 60_000 && now.getTime() - at <= 300_000;
}

function calendarResponseUrl(value, origin, today) {
  try {
    const url = new URL(value);
    const values = { year: String(Number(today.slice(0, 4))), month: String(Number(today.slice(5, 7))), day: String(Number(today.slice(8, 10))) };
    return url.origin === origin && !url.username && !url.password && !url.hash && url.pathname === '/v1/web/calendar'
      && [...url.searchParams].every(([key, value]) => key in values && value === values[key] && url.searchParams.getAll(key).length === 1);
  } catch { return false; }
}

async function boundedJson(response, timeoutMs) {
  let timer;
  try {
    const text = await Promise.race([response.text(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Response timeout')), timeoutMs);
    })]);
    return Buffer.byteLength(text) <= 1_000_000 ? JSON.parse(text) : null;
  } finally { clearTimeout(timer); }
}

async function createPassiveCalendarPage(context, retainedPage) {
  if (!retainedPage) return context.newPage();
  // context.newPage() selects its tab in a visible Edge window. Create an
  // explicitly background target in the same browser context instead.
  const session = await context.newCDPSession(retainedPage);
  let targetId, resolveTarget;
  const targetReady = new Promise(resolve => { resolveTarget = resolve; });
  try {
    const { targetInfo } = await session.send('Target.getTargetInfo');
    const pending = context.waitForEvent('page', { timeout: 5000, predicate: async candidate => {
      const expected = await targetReady;
      if (!expected) return false;
      const probe = await context.newCDPSession(candidate);
      try { return (await probe.send('Target.getTargetInfo')).targetInfo.targetId === expected; }
      finally { await probe.detach().catch(() => {}); }
    } });
    void pending.catch(() => {});
    const created = await session.send('Target.createTarget', { url: 'about:blank', background: true,
      ...(targetInfo.browserContextId ? { browserContextId: targetInfo.browserContextId } : {}) });
    targetId = created.targetId; resolveTarget(targetId);
    return await pending;
  } catch (error) {
    if (targetId) await session.send('Target.closeTarget', { targetId }).catch(() => {});
    throw error;
  } finally { resolveTarget(null); await session.detach().catch(() => {}); }
}

// A separate passive tab lets the site's own HTTP client supply authentication.
// Never copy storage, cookies or headers; never reload the retained check-in tab.
export async function readPiggoCalendarState(context, target, config = {}, {
  now = () => new Date(), timeoutMs, retainedPage = null,
} = {}) {
  const rule = piggoCalendarRule(target, config);
  if (!rule) return null;
  const budgetMs = Math.max(100, Math.min(30_000, Number(timeoutMs ?? rule.timeoutMs) || 30_000));
  const began = performance.now();
  const remainingMs = () => Math.max(1, Math.ceil(budgetMs - (performance.now() - began)));
  const started = now(), today = piggoBusinessDate(started), url = target.origin + '/calendar';
  let page, cdp, timer, unregisterPassive, stopped = false, invalid = false, account = null, status = null, lock = false, login = false;
  let failure = null, accountResponseObserved = false, calendarResponseObserved = false;
  const tasks = new Set();
  let resolveReady;
  const ready = new Promise(resolve => { resolveReady = resolve; });
  const diagnostics = outcome => ({ budgetMs, elapsedMs: Math.max(0, Math.round(performance.now() - began)),
    outcome, accountResponseObserved, calendarResponseObserved });
  const fail = outcome => { invalid = true; failure ??= outcome; resolveReady(); };
  const unavailable = failureCode => ({ status: lock || login ? 'login_required' : 'unconfirmed', failureCode,
    reason: lock ? 'PigGo 会话因闲置锁定，需要解锁后在原标签接续'
      : login ? 'PigGo 当前登录会话需要恢复' : 'PigGo 尚未取得当前账号当日日历的权威状态',
    retryable: false, submissionAttempted: false,
    calendarDiagnostics: diagnostics(lock ? 'idle_locked' : login ? 'login_required' : failure
      ?? (!accountResponseObserved ? 'account_missing' : !calendarResponseObserved ? 'calendar_missing' : 'unconfirmed')) });
  const observe = response => {
    if (stopped) return;
    const request = response.request();
    let isMe = false, isCalendar = false;
    try {
      if (request.method() !== 'GET' || request.frame() !== page.mainFrame()) return;
      isMe = response.url() === target.origin + '/v1/web/me';
      isCalendar = calendarResponseUrl(response.url(), target.origin, today);
      if (!isMe && !isCalendar) return;
      accountResponseObserved ||= isMe;
      calendarResponseObserved ||= isCalendar;
    } catch { return; }
    const task = (async () => {
      const code = response.status();
      if (code === 401) { login = true; resolveReady(); return; }
      if (code !== 200 && code !== 423) { fail('http_error'); return; }
      const data = await boundedJson(response, remainingMs());
      if (stopped) return;
      if (code === 423 && (data?.code === 'idle_locked' || data?.data?.code === 'idle_locked')) {
        lock = true; resolveReady(); return;
      }
      if (code !== 200) { fail('http_error'); return; }
      if (response.fromServiceWorker?.() === true || !piggoResponseFresh(response, now())) { fail('stale_response'); return; }
      if (isMe) {
        const next = piggoAccountFingerprint(data, target.origin);
        if (!next) { fail('invalid_account'); return; }
        if (account && account !== next || rule.expectedAccountFingerprint && next !== rule.expectedAccountFingerprint) { fail('account_mismatch'); return; }
        account = next;
      } else {
        const next = piggoCalendarStatus(data, today);
        if (!next || status && status !== next) { fail('invalid_calendar'); return; }
        status = next;
      }
      if (invalid || account && status) resolveReady();
    })().catch(error => fail(error?.message === 'Response timeout' ? 'body_timeout' : 'invalid_response'));
    tasks.add(task); void task.finally(() => tasks.delete(task));
  };
  try {
    timer = setTimeout(resolveReady, budgetMs);
    page = await createPassiveCalendarPage(context, retainedPage);
    unregisterPassive = await registerPassiveTarget(context, retainedPage, page, target.origin);
    cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
    await cdp.send('Network.setBypassServiceWorker', { bypass: true });
    // Restrict writes only in this passive same-origin tab. Verification assets
    // and foreign requests are untouched, as are all other project tabs.
    await page.route(url => url.origin === target.origin, async route => {
      if (!['GET', 'HEAD', 'OPTIONS'].includes(route.request().method())
        || new URL(route.request().url()).pathname === '/v1/web/calendar/attendance') await route.abort('blockedbyclient');
      else await route.fallback();
    });
    page.on('response', observe);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: remainingMs() });
    const currentPath = new URL(page.url()).pathname;
    lock ||= currentPath === '/locked'; login ||= currentPath === '/login';
    if (!lock && !login) await ready;
    await Promise.allSettled([...tasks]);
    const observedAt = now();
    if (lock) return unavailable('piggo_idle_locked');
    if (login) return unavailable('piggo_login_required');
    if (page.url() !== url) failure ??= 'document_changed';
    if (piggoBusinessDate(observedAt) !== today) failure ??= 'date_changed';
    if (invalid || !account || !status || page.url() !== url || piggoBusinessDate(observedAt) !== today) {
      return unavailable('piggo_calendar_unconfirmed');
    }
    const observation = { accountFingerprint: account, businessDate: today,
      passiveObservedAt: observedAt.toISOString(), passiveDocumentStartedAt: await page.evaluate(() => performance.timeOrigin),
      passiveReader: 'piggo_calendar', submissionAttempted: false,
      calendarDiagnostics: diagnostics(status === 'not_signed' ? 'not_signed' : 'confirmed') };
    return { ...(status === 'not_signed'
      ? dailyReadinessEvidence(target, config, { source: 'status_endpoint', now: observedAt })
      : bindSuccessEvidence({ status, reason: '当前账号当日日历接口确认已签到',
        evidence: successEvidence('status_endpoint', 'piggo_calendar_signed', observedAt) }, target, config, observedAt)), ...observation };
  } catch (error) {
    failure ??= /timeout/i.test(String(error?.message ?? '')) ? 'navigation_timeout' : 'probe_failed';
    return unavailable('piggo_calendar_unconfirmed');
  }
  finally {
    stopped = true; clearTimeout(timer); page?.off('response', observe);
    await cdp?.detach().catch(() => {});
    await page?.close().catch(() => {});
    await unregisterPassive?.();
  }
}
