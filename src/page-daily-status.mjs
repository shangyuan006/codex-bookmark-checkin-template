import { createHash } from 'node:crypto';
import { checkinCycle } from './checkin-cycle.mjs';
import { bindSuccessEvidence, dailyReadinessEvidence, successEvidence } from './checkin-evidence.mjs';

const fieldPattern = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;
const field = (json, key) => key.split('.').reduce((value, part) => value && typeof value === 'object'
  && Object.hasOwn(value, part) ? value[part] : undefined, json);
const businessDate = (at, timeZone) => new Intl.DateTimeFormat('en-CA', {
  timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
}).format(at);
const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;

export function normalizePageDailyStatus(raw, stepUrl) {
  const pageUrl = new URL(stepUrl);
  if (pageUrl.protocol !== 'https:' || pageUrl.search || pageUrl.hash || pageUrl.username || pageUrl.password
    || pageUrl.pathname.includes('%') || pageUrl.pathname.length > 300
    || !['signedDateField', 'accountField', 'successField'].every(key => typeof raw[key] === 'string'
      && raw[key].length <= 120 && fieldPattern.test(raw[key]))
    || typeof raw.successValue !== 'string' || !/^[a-zA-Z0-9_]{1,24}$/.test(raw.successValue)
    || !Array.isArray(raw.sessionHandshakePaths) || raw.sessionHandshakePaths.length > 3
    || raw.sessionHandshakePaths.some(value => typeof value !== 'string' || !/^\/[a-zA-Z0-9/_-]{1,200}$/.test(value)
      || /(?:signin|checkin|logout|delete|claim|draw)/i.test(value))
    || raw.expectedAccountFingerprint != null && !/^[a-f0-9]{64}$/.test(raw.expectedAccountFingerprint)) {
    throw new Error('页面日期状态规则需要精确字段、页面和会话初始化路径');
  }
  const timeZone = raw.timeZone ?? 'Asia/Shanghai';
  businessDate(new Date(), timeZone);
  return { reader: 'page_daily_date', url: raw.url, pageUrl: pageUrl.href, readOnly: true,
    signedDateField: raw.signedDateField, accountField: raw.accountField, successField: raw.successField,
    successValue: raw.successValue, timeZone, sessionHandshakePaths: [...new Set(raw.sessionHandshakePaths)],
    ...(raw.expectedAccountFingerprint ? { expectedAccountFingerprint: raw.expectedAccountFingerprint } : {}) };
}

export function pageDailyStatusPayload(json, rule, origin, today) {
  if (field(json, rule.successField) !== rule.successValue) return null;
  const id = field(json, rule.accountField), date = field(json, rule.signedDateField);
  if (!Number.isSafeInteger(id) || id <= 0 || !validDate(date) || date > today) return null;
  const accountFingerprint = createHash('sha256').update(JSON.stringify([origin, id])).digest('hex');
  if (rule.expectedAccountFingerprint && accountFingerprint !== rule.expectedAccountFingerprint) return null;
  return { status: date === today ? 'already_signed' : 'not_signed', accountFingerprint };
}

// Observe the site's own authenticated GET. A separate tab never reloads the
// retained form or copies the site's authentication/signature headers.
export async function readPageDailyStatus(context, rule, target, config = {}, {
  retainedPage = null, now = () => new Date(), timeoutMs = 20_000,
} = {}) {
  let page, cdp, timer, stopped = false, invalid = false, login = false, observed = null;
  const started = now(), today = businessDate(started, rule.timeZone), tasks = new Set();
  const unknown = outcome => ({ status: login ? 'login_required' : 'unconfirmed',
    failureCode: login ? 'sequential_status_login_required' : 'sequential_status_unconfirmed',
    statusDiagnostics: { outcome }, submissionAttempted: false });
  const cycle = checkinCycle(target.origin, config, started);
  if (new URL(rule.url).origin !== target.origin || new URL(rule.pageUrl).origin !== target.origin) return unknown('identity_mismatch');
  if (cycle.timeZone !== rule.timeZone || cycle.resetAt !== '00:00') return unknown('incompatible_cycle');
  let resolveReady;
  const ready = new Promise(resolve => { resolveReady = resolve; });
  const observe = response => {
    try {
      if (stopped || response.url() !== rule.url || response.request().method() !== 'GET'
        || response.request().frame() !== page.mainFrame()) return;
    } catch { return; }
    const task = (async () => {
      if (response.status() === 401) { login = true; resolveReady(); return; }
      const headers = response.headers(), server = Date.parse(headers.date ?? ''), at = now();
      if (response.status() !== 200 || response.fromServiceWorker?.() === true
        || headers.age && !/^0+$/.test(headers.age) || /(?:^|[,\s])11[01]\b/.test(headers.warning ?? '')
        || !Number.isFinite(server) || server > at.getTime() + 60_000 || at.getTime() - server > 300_000
        || businessDate(new Date(server), rule.timeZone) !== today) {
        invalid = true; resolveReady(); return;
      }
      const text = await response.text();
      if (stopped) return;
      const value = Buffer.byteLength(text) <= 65_536
        ? pageDailyStatusPayload(JSON.parse(text), rule, target.origin, today) : null;
      if (!value || observed && (observed.status !== value.status
        || observed.accountFingerprint !== value.accountFingerprint)) invalid = true;
      else observed = { ...value, at: now() };
      resolveReady();
    })().catch(() => { invalid = true; resolveReady(); });
    tasks.add(task); void task.finally(() => tasks.delete(task));
  };
  try {
    page = await context.newPage();
    cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
    await cdp.send('Network.setBypassServiceWorker', { bypass: true });
    // Only explicitly reviewed session initialization POSTs are permitted.
    // All other writes, including check-in, are blocked in this passive tab.
    await page.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url());
      const safe = ['GET', 'HEAD', 'OPTIONS'].includes(request.method());
      const handshake = request.method() === 'POST' && url.origin === target.origin && !url.search
        && rule.sessionHandshakePaths.includes(url.pathname);
      if (safe || handshake) await route.fallback(); else await route.abort('blockedbyclient');
    });
    page.on('response', observe);
    timer = setTimeout(resolveReady, Math.max(100, Math.min(30_000, timeoutMs)));
    await retainedPage?.bringToFront().catch(() => {});
    await page.goto(rule.pageUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await ready;
    // ready resolves after a complete body or the overall budget; never wait
    // indefinitely for a response whose headers arrived but body stalled.
    const at = now();
    if (login) return unknown('login_required');
    if (invalid || !observed || page.url() !== rule.pageUrl
      || businessDate(at, rule.timeZone) !== today) return unknown('daily_date_unconfirmed');
    const result = observed.status === 'not_signed'
      ? dailyReadinessEvidence(target, config, { source: 'status_endpoint', now: observed.at })
      : bindSuccessEvidence({ status: observed.status, reason: '当前账号接口的最后签到日期确认今日已签到',
        evidence: successEvidence('status_endpoint', 'daily_checkin_date_confirmed', observed.at) }, target, config, at);
    return { ...result, accountFingerprint: observed.accountFingerprint, businessDate: today,
      submissionAttempted: false, statusDiagnostics: { outcome: observed.status } };
  } catch { return unknown('request_failed'); }
  finally {
    stopped = true; clearTimeout(timer); page?.off('response', observe);
    await cdp?.detach().catch(() => {});
    await page?.close().catch(() => {});
    await retainedPage?.bringToFront().catch(() => {});
  }
}
