import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { evidenceBinding } from './checkin-evidence.mjs';
import { submissionProfileBinding } from './submission-guard.mjs';
import { acquireRunLock, releaseRunLock } from './run-lock.mjs';
import { atomicWriteJson } from './security.mjs';

async function reserve(config, target, rule, accountFingerprint, scope) {
  const file = path.join(path.dirname(config.submissionJournalPath), 'verification-load-recovery.json');
  const lease = await acquireRunLock(file + '.lock');
  try {
    const stored = await fs.readFile(file, 'utf8').then(JSON.parse).catch(error => {
      if (error.code === 'ENOENT') return { version: 1, entries: [] };
      throw error;
    });
    if (stored?.version !== 1 || !Array.isArray(stored.entries) || stored.entries.length > 2048
      || stored.entries.some(e => typeof e?.key !== 'string' || !/^[a-f0-9]{64}$/.test(e.key)
        || typeof e.at !== 'string' || !Number.isFinite(Date.parse(e.at)))
      || new Set(stored.entries.map(e => e.key)).size !== stored.entries.length) {
      throw new Error('Invalid verification recovery budget');
    }
    const key = createHash('sha256').update(JSON.stringify([evidenceBinding(target, config),
      submissionProfileBinding(target, config), accountFingerprint, rule.expectedPath])).digest('hex');
    if (stored.entries.some(e => e.key === key) || (await scope.allPending()).length) return false;
    const at = new Date();
    const entries = stored.entries.filter(e => Date.parse(e.at) >= at.getTime() - 30 * 86400000);
    if (entries.length >= 2048) return false;
    await atomicWriteJson(file, { version: 1, entries: [...entries, { key, at: at.toISOString() }] });
    return true;
  } finally { await releaseRunLock(lease); }
}

// The reviewed Retry is verification preparation only. It cannot release an
// intent, navigate/reload, log out, click a challenge or submit check-in.
export async function recoverVerificationLoad(page, target, config, rule, scope, {
  accountFingerprint, readStatus, allowed = config.checkinReadOnly !== true,
} = {}) {
  const recovery = rule.verificationLoadRecovery;
  const result = { attempted: false, recovered: false, outcome: 'not_eligible' };
  if (!allowed || !recovery || !config.submissionJournalPath || !submissionProfileBinding(target, config)
    || !/^[a-f0-9]{64}$/.test(accountFingerprint ?? '') || typeof readStatus !== 'function'
    || (await scope.allPending()).length) return result;
  const url = new URL(page.url());
  if (url.origin !== target.origin || url.pathname !== rule.expectedPath || url.search || url.hash) return result;
  const documentAt = await page.evaluate(() => performance.timeOrigin);
  const ready = async () => page.url() === url.href && await page.evaluate(({ errorText, documentAt }) => {
    const visible = e => { const r = e.getBoundingClientRect(), s = getComputedStyle(e);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
    return document.readyState === 'complete' && performance.timeOrigin === documentAt
      && ![...document.querySelectorAll('input[type=password]')].some(visible)
      && [...document.querySelectorAll('[role=status],[role=alert]')].filter(visible)
        .some(e => e.innerText.trim() === errorText);
  }, { errorText: recovery.errorText, documentAt });
  if (!await ready()) return result;
  const button = page.getByRole('button', { name: recovery.retryText, exact: true });
  if (await button.count() !== 1 || !await button.isVisible() || !await button.isEnabled()) return result;
  let blocked = false, navigationBlocked = false, installed = false;
  const pattern = '**/*';
  const freeze = async route => {
    const request = route.request();
    if (request.isNavigationRequest?.() && request.frame() === page.mainFrame()) {
      blocked = true; navigationBlocked = true; await route.abort('blockedbyclient'); return;
    }
    if (new URL(request.url()).origin === target.origin && !['GET', 'HEAD', 'OPTIONS'].includes(request.method())) {
      blocked = true; await route.abort('blockedbyclient');
    } else await route.fallback();
  };
  try {
    await page.route(pattern, freeze); installed = true;
    await button.click({ trial: true, timeout: 3000 });
    const account = await readStatus();
    if (blocked || account?.status === 'already_signed' || account?.status === 'login_required'
      || account?.accountFingerprint !== accountFingerprint || !await ready() || (await scope.allPending()).length) return result;
    if (!await reserve(config, target, rule, accountFingerprint, scope)) return { ...result, outcome: 'budget_or_submission_blocked' };
    result.attempted = true;
    if (blocked || !await ready() || !await button.isEnabled() || (await scope.allPending()).length) {
      return { ...result, outcome: 'readiness_changed' };
    }
    const responseReady = page.waitForResponse(response => response.url() === target.origin + recovery.challengePath
      && response.request().method() === 'GET' && response.request().frame() === page.mainFrame(), { timeout: 5000 }).catch(() => null);
    await button.click({ timeout: 3000 });
    const response = await responseReady;
    result.recovered = !blocked && response?.status() === 200 && page.url() === url.href
      && await page.evaluate(() => performance.timeOrigin) === documentAt && !(await scope.allPending()).length;
    result.outcome = navigationBlocked ? 'navigation_blocked' : blocked ? 'write_blocked'
      : result.recovered ? 'verification_reloaded' : 'reload_unconfirmed';
    return result;
  } catch { return { ...result, outcome: 'recovery_failed' }; }
  finally { if (installed) await page.unroute(pattern, freeze); }
}
