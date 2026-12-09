import { normalizePageDailyStatus, readPageDailyStatus } from './page-daily-status.mjs';
import { normalizeReviewedPageStatus, readReviewedPageStatus, reviewedPageStatusReaders } from './reviewed-page-status.mjs';

// Opt-in, reviewed same-origin GET endpoints only. Values and response bodies
// stay in memory; reports contain fixed outcomes rather than private JSON.
export function normalizeSequentialStatusCheck(raw, stepUrl) {
  if (raw == null) return null;
  if (raw.transport != null && raw.reader !== 'page_daily_rewards') throw new Error('Explicit GET transport requires reviewed daily rewards');
  if (reviewedPageStatusReaders.has(raw.reader)) return normalizeReviewedPageStatus(raw, stepUrl);
  let url;
  try { url = new URL(raw.url); } catch { throw new Error('顺序动作状态接口地址无效'); }
  if (raw.readOnly !== true || url.protocol !== 'https:' || url.origin !== new URL(stepUrl).origin
    || url.username || url.password || url.search || url.hash || url.pathname.length > 300 || url.pathname.includes('%')
    || /(?:logout|sign[-_]?out|delete|revoke|claim|draw|lottery)(?:\b|_)/i.test(url.pathname)
    || raw.reader !== 'page_daily_date' && (raw.reader != null || typeof raw.signedField !== 'string'
      || !/^[A-Za-z0-9_.-]{1,120}$/.test(raw.signedField))) {
    throw new Error('顺序动作状态接口必须为已审查的同源只读接口和布尔完成字段');
  }
  if (raw.reader === 'page_daily_date') return normalizePageDailyStatus(raw, stepUrl);
  return { url: url.href, signedField: raw.signedField, readOnly: true,
    ...(raw.pageFallback === true ? { pageFallback: true } : {}) };
}

export async function readSequentialStatus(request, rule, { page, target, config } = {}) {
  if (reviewedPageStatusReaders.has(rule.reader)) {
    if (!page || !target) return { status: 'unconfirmed', failureCode: 'sequential_status_unconfirmed' };
    return readReviewedPageStatus(page.context(), rule, target, config, { retainedPage: page });
  }
  if (rule.reader === 'page_daily_date') {
    if (!page || !target) return { status: 'unconfirmed', failureCode: 'sequential_status_unconfirmed' };
    return readPageDailyStatus(page.context(), rule, target, config, { retainedPage: page });
  }
  let response;
  const unknown = code => ({ status: 'unconfirmed', failureCode: 'sequential_status_unconfirmed',
    statusDiagnostics: { outcome: code, ...(response ? { httpStatus: response.status() } : {}) } });
  try {
    response = await request.get(rule.url, { maxRedirects: 0, timeout: 5000,
      failOnStatusCode: false, headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' } });
    if (response.url() !== rule.url) return unknown('unexpected_response_url');
    if (response.status() === 401) return { status: 'login_required', failureCode: 'sequential_status_login_required',
      statusDiagnostics: { outcome: 'login_required', httpStatus: 401 } };
    if (response.status() !== 200) return unknown('http_error');
    const text = await response.text();
    if (text.length > 65536) return unknown('response_too_large');
    let json;
    try { json = JSON.parse(text); } catch { return unknown('invalid_json'); }
    const value = rule.signedField.split('.').reduce((current, key) => (
      current && typeof current === 'object' && Object.hasOwn(current, key) ? current[key] : undefined
    ), json);
    return value === true ? { status: 'already_signed' } : value === false ? { status: 'not_signed' } : unknown('boolean_field_missing');
  } catch { return unknown('request_failed'); }
  finally { await response?.dispose().catch(() => {}); }
}
