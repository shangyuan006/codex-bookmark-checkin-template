import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { evidenceBinding } from './checkin-evidence.mjs';
import { createSubmissionScope, partitionSubmissions } from './submission-guard.mjs';
import { acquireRunLock, releaseRunLock } from './run-lock.mjs';
import { atomicWriteJson } from './security.mjs';
import { classifyPageText } from './detector.mjs';
import { hasCloudflareDomFrame } from './challenge-frame-state.mjs';
import { ALIYUN_WIDGET_SELECTOR } from './verification-providers.mjs';

async function missingChallengeForm(page, target, rule) {
  const url = new URL(page.url());
  if (url.origin !== target.origin || url.pathname !== rule.expectedPath || url.search || url.hash
    || url.username || url.password || page.frames().length !== 1) return false;
  const snapshot = await page.evaluate(({ form: rule, expectedPath, aliyunSelector }) => {
    const visible = el => { const r = el.getBoundingClientRect(), s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
    const forms = [...document.forms];
    const form = forms.length === 1 ? forms[0] : null;
    const fields = rule.nonEmptyValueSelectors.map(selector => {
      const matches = document.querySelectorAll(selector);
      return matches.length === 1 ? matches[0] : null;
    });
    const destination = form && new URL(form.action, location.href);
    const challenge = document.querySelector('iframe,.cf-turnstile,[data-sitekey],.h-captcha,.g-recaptcha,altcha-widget,'
      + '#sl-check,.site-cap,' + aliyunSelector + ','
      + 'input[name*=captcha i],textarea[name*=captcha i],input[name*=turnstile i],textarea[name*=turnstile i]');
    return { bodyText: String(document.body?.innerText ?? ''),
      loaded: document.readyState === 'complete',
      authenticated: [...document.querySelectorAll('a[href]')].some(el => visible(el)
        && /log[-_]?out|exit\.php/i.test(el.getAttribute('href'))),
      hasPassword: !!document.querySelector('input[type=password]'),
      shellOnly: !!form && form.method.toLowerCase() === 'post' && destination.origin === location.origin
        && destination.pathname === expectedPath && !destination.search && !destination.hash
        && !destination.username && !destination.password && !challenge
        && rule.emptyValueSelectors.every(selector => !document.querySelector(selector))
        && rule.visibleSelectors.every(selector => !document.querySelector(selector))
        && (!rule.pendingAction || !document.querySelector(rule.pendingAction.selector))
        && fields.every(el => el instanceof HTMLInputElement && el.type === 'hidden'
          && el.form === form && String(el.value).trim().length > 0)
        && new Set(fields).size === fields.length && form.elements.length === fields.length,
    };
  }, { form: rule.dailyUnsignedForm, expectedPath: rule.expectedPath, aliyunSelector: ALIYUN_WIDGET_SELECTOR });
  return snapshot.loaded && snapshot.authenticated && !snapshot.hasPassword && snapshot.shellOnly
    && classifyPageText({ url: url.href, ...snapshot }).status === 'ready'
    && (!rule.completedTextPattern || !new RegExp(rule.completedTextPattern, 'iu').test(snapshot.bodyText))
    && await hasCloudflareDomFrame(page, { visibleOnly: false }) === false && page.url() === url.href;
}

// Persist the budget before GET, including failures and helper restarts. This
// record is preparation only; it cannot release a submission intent.
async function reserveRecovery(config, target, scope) {
  const file = path.join(path.dirname(config.submissionJournalPath), 'daily-form-recovery.json');
  const lease = await acquireRunLock(file + '.lock');
  try {
    const stored = await fs.readFile(file, 'utf8').then(JSON.parse).catch(error => {
      if (error.code === 'ENOENT') return { version: 1, entries: [] };
      throw error;
    });
    if (stored?.version !== 1 || !Array.isArray(stored.entries) || stored.entries.length > 1024
      || stored.entries.some(entry => typeof entry?.key !== 'string' || !/^[a-f0-9]{64}$/.test(entry.key)
        || typeof entry.at !== 'string' || !Number.isFinite(Date.parse(entry.at)))
      || new Set(stored.entries.map(entry => entry.key)).size !== stored.entries.length) {
      throw new Error('Invalid daily form recovery record');
    }
    const key = createHash('sha256').update(JSON.stringify(evidenceBinding(target, config))).digest('hex');
    if (stored.entries.some(entry => entry.key === key)
      || partitionSubmissions(await scope.pending(), target, config).current.length) return false;
    const at = new Date();
    const entries = stored.entries.filter(entry => Date.parse(entry.at) >= at.getTime() - 30 * 86400000);
    if (entries.length >= 1024) return false;
    await atomicWriteJson(file, { version: 1, entries: [...entries, { key, at: at.toISOString() }] });
    return true;
  } finally { await releaseRunLock(lease); }
}

export async function recoverMissingDailyFormChallenge(page, target, config, rule, {
  allowed = config.checkinReadOnly !== true, retainedOnly = false,
} = {}) {
  if (!allowed || retainedOnly || rule.dailyUnsignedForm?.reloadMissingChallengeOnce !== true
    || rule.dailyUnsignedForm.pendingChallenge !== 'turnstile' || !config.submissionJournalPath) return null;
  const result = { attempted: false, recovered: false, outcome: 'not_eligible' };
  const scope = createSubmissionScope(config.submissionJournalPath, target, config);
  if (partitionSubmissions(await scope.pending(), target, config).current.length
    || !await missingChallengeForm(page, target, rule)) return result;
  const url = page.url(), document = await page.evaluateHandle(() => window.document);
  let blocked = false;
  const matches = '**/*';
  const freeze = async route => {
    const request = route.request();
    if (new URL(request.url()).origin === target.origin && !['GET', 'HEAD', 'OPTIONS'].includes(request.method())
      || request.isNavigationRequest() && request.frame() === page.mainFrame() && request.url() !== url) {
      blocked = true; await route.abort('blockedbyclient');
    } else await route.fallback();
  };
  let installed = false;
  try {
    await page.route(matches, freeze); installed = true;
    await page.waitForTimeout(2000);
    if (blocked || page.url() !== url || !await document.evaluate(original => original === window.document).catch(() => false)
      || !await missingChallengeForm(page, target, rule)) return result;
    if (!await reserveRecovery(config, target, scope)) return { ...result, outcome: 'budget_or_submission_blocked' };
    result.attempted = true;
    // Explicit GET avoids browser reload semantics that can resend an old POST.
    const response = await page.goto(url, { waitUntil: 'load', timeout: config.navigationTimeoutMs ?? 15000 }).catch(() => null);
    result.recovered = !blocked && page.url() === url && response?.status() === 200 && response.request().method() === 'GET'
      && !partitionSubmissions(await scope.pending(), target, config).current.length;
    result.outcome = blocked ? 'request_blocked' : result.recovered ? 'document_reloaded' : 'reload_unconfirmed';
    return result;
  } finally {
    try { if (installed) await page.unroute(matches, freeze); }
    finally { await document.dispose(); }
  }
}
