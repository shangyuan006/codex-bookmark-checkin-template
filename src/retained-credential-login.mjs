import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { atomicWriteJson } from './security.mjs';
import { acquireRunLock, releaseRunLock } from './run-lock.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const execute = promisify(execFile);
const result = (outcome, attempted = false) => ({ outcome, attempted });
const outcomes = new Set(['logged_in', 'not_login', 'manual_required', 'credential_missing', 'account_mismatch',
  'form_unsupported', 'verification_required', 'attempt_already_recorded', 'attempt_budget_exhausted',
  'login_rejected', 'login_unconfirmed', 'helper_failed', 'native_port_missing']);
const exactPath = value => typeof value === 'string' && /^\/(?!\/)[^?#]*$/.test(value);

export function configuredRetainedLoginRule(target, config = {}) {
  const rule = config.retainedLoginRules?.[target.origin];
  if (!rule || rule.enabled === false) return null;
  const keys = ['enabled', 'kind', 'loginPath', 'returnPath', 'formSelector', 'usernameSelector',
    'passwordSelector', 'submitText', 'sessionPath', 'challengeSelector', 'waitMs', 'postLoginPath'];
  if (rule.enabled !== true || rule.kind !== 'password_form' || Object.keys(rule).some(key => !keys.includes(key))
    || !['loginPath', 'returnPath', 'sessionPath'].every(key => exactPath(rule[key]))
    || rule.loginPath === rule.returnPath || config.samePageManualCheckinRules?.[target.origin]?.expectedPath !== rule.returnPath
    || rule.postLoginPath != null && (!exactPath(rule.postLoginPath) || rule.postLoginPath === rule.loginPath
      || rule.postLoginPath === rule.returnPath || new URL(rule.postLoginPath, target.origin).pathname !== rule.postLoginPath
      || new URL(rule.postLoginPath, target.origin).origin !== target.origin)
    || !['formSelector', 'usernameSelector', 'passwordSelector', 'submitText', 'challengeSelector']
      .every(key => typeof rule[key] === 'string' && rule[key].trim() && rule[key].length <= 300)
    || new URL(target.origin).protocol !== 'https:') throw new Error('Invalid private retained login rule');
  return { ...rule, waitMs: Math.max(1000, Math.min(30000, Number(rule.waitMs) || 15000)) };
}

export async function inspectRetainedLoginForm(page, target, rule) {
  const url = new URL(page.url());
  if (url.origin !== target.origin || url.pathname !== rule.loginPath) return { login: false, supported: false };
  const documentStartedAt = await page.evaluate(() => performance.timeOrigin);
  const form = page.locator(rule.formSelector), username = form.locator(rule.usernameSelector);
  const password = form.locator(rule.passwordSelector), submit = form.getByRole('button', { name: rule.submitText, exact: true });
  const challengeVisible = await page.locator(rule.challengeSelector).evaluateAll(elements => elements.some(element => {
    const box = element.getBoundingClientRect(), style = getComputedStyle(element);
    return box.width > 0 && box.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
  }));
  const supported = await form.count() === 1 && await form.isVisible()
    && await username.count() === 1 && await username.isVisible() && await username.isEnabled()
    && ['text', 'email'].includes(await username.getAttribute('type') ?? 'text')
    && await password.count() === 1 && await password.isVisible() && await password.isEnabled()
    && await password.getAttribute('type') === 'password'
    && await submit.count() === 1 && await submit.isVisible() && await submit.isEnabled()
    && await page.evaluate(() => document.readyState === 'complete')
    && await form.evaluate(element => new URL(element.action).origin === location.origin);
  return { login: true, supported, challengeVisible, documentStartedAt };
}

async function reserveLoginAttempt(config, target, documentStartedAt, now) {
  const file = path.join(path.dirname(config.submissionJournalPath ?? path.join(root, 'data/submission-journal.json')),
    'retained-login-attempts.json');
  await fs.mkdir(path.dirname(file), { recursive: true });
  const lease = await acquireRunLock(file + '.lock');
  try {
    const stored = await fs.readFile(file, 'utf8').then(JSON.parse).catch(error => {
      if (error.code === 'ENOENT') return { entries: [] }; throw error;
    });
    if (!Array.isArray(stored.entries)) throw new Error('Invalid retained login attempt state');
    const key = createHash('sha256').update(JSON.stringify([target.origin, path.resolve(config.automationUserDataDir)])).digest('hex');
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(now);
    const entries = stored.entries.filter(entry => entry.date === date).slice(-200);
    const matching = entries.filter(entry => entry.key === key);
    if (matching.some(entry => entry.documentStartedAt === documentStartedAt)) return 'attempt_already_recorded';
    if (matching.length >= 3) return 'attempt_budget_exhausted';
    entries.push({ key, date, documentStartedAt, submittedAt: now.toISOString() });
    await atomicWriteJson(file, { version: 1, entries });
    return null;
  } finally { await releaseRunLock(lease); }
}

// Use the site's own form and password proof. Login never confirms daily check-in.
export async function loginRetainedPage(page, target, config, credential, { now = () => new Date() } = {}) {
  const rule = configuredRetainedLoginRule(target, config);
  if (!rule) return result('not_login');
  const before = await inspectRetainedLoginForm(page, target, rule);
  if (!before.login) return result('not_login');
  if (before.challengeVisible) return result('verification_required');
  if (!before.supported) return result('form_unsupported');
  if (typeof credential?.username !== 'string' || !credential.username || credential.username.length > 320
    || typeof credential.password !== 'string' || !credential.password || credential.password.length > 1024) return result('credential_missing');
  const form = page.locator(rule.formSelector), password = form.locator(rule.passwordSelector);
  let attempted = false, filled = false, sessionConfirmed = false, accountMismatch = false, attemptStartedAt = Infinity;
  let returnNavigationStarted = false;
  const observe = async response => {
    try {
      const url = new URL(response.url()), request = response.request();
      if (!attempted || url.origin !== target.origin || url.pathname !== rule.sessionPath
        || request.method() !== 'GET' || request.frame() !== page.mainFrame() || response.status() !== 200
        || response.fromServiceWorker?.() === true || request.timing().startTime < attemptStartedAt) return;
      const observedAttempt = attemptStartedAt;
      const body = await response.json(), user = body?.data?.user;
      if (observedAttempt !== attemptStartedAt || request.timing().startTime < attemptStartedAt) return;
      if (body?.code === 0 && Number.isSafeInteger(user?.id) && user.id > 0) {
        sessionConfirmed = user.username === credential.username;
        accountMismatch ||= !sessionConfirmed;
      }
    } catch { /* Only a fresh account-bound session can confirm login. */ }
  };
  page.on('response', observe);
  try {
    await form.locator(rule.usernameSelector).fill(credential.username);
    await password.fill(credential.password); filled = true;
    const submit = form.getByRole('button', { name: rule.submitText, exact: true });
    await submit.click({ trial: true, timeout: 5000 });
    const fresh = await inspectRetainedLoginForm(page, target, rule);
    if (!fresh.login || !fresh.supported || fresh.challengeVisible || fresh.documentStartedAt !== before.documentStartedAt) return result('form_unsupported');
    const blocked = await reserveLoginAttempt(config, target, before.documentStartedAt, now());
    if (blocked) return result(blocked);
    attempted = true; attemptStartedAt = Date.now();
    await submit.click({ timeout: 5000 });
    const deadline = Date.now() + rule.waitMs;
    while (Date.now() < deadline && !page.isClosed()) {
      if (accountMismatch) return result('account_mismatch', true);
      const url = new URL(page.url());
      if (url.origin !== target.origin) return result('login_unconfirmed', true);
      if (sessionConfirmed && url.pathname === rule.returnPath
        && await page.locator('input[type=password]:visible').count() === 0) return result('logged_in', true);
      if (sessionConfirmed && rule.postLoginPath && url.pathname === rule.postLoginPath && !url.search && !url.hash
        && !returnNavigationStarted) {
        const ready = await page.evaluate(challengeSelector => document.readyState === 'complete'
          && ![...document.querySelectorAll(`input[type=password], ${challengeSelector}`)].some(element => {
            const box = element.getBoundingClientRect(), style = getComputedStyle(element);
            return box.width > 0 && box.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
          }), rule.challengeSelector);
        if (ready && page.url() === url.href) {
          returnNavigationStarted = true;
          // A successful login can land on a reviewed home route. Reconfirm
          // the account from the destination's own fresh GET after navigating.
          sessionConfirmed = false; attemptStartedAt = Date.now();
          await page.goto(new URL(rule.returnPath, target.origin).href, {
            waitUntil: 'domcontentloaded', timeout: Math.max(1, deadline - Date.now()),
          });
          continue;
        }
      }
      if (url.pathname === rule.loginPath) {
        // The successful submit can replace this document between URL and DOM
        // reads. Do not wait on form locators that belong to the old document.
        const state = await page.evaluate(({ loginPath, challengeSelector }) => {
          if (location.pathname !== loginPath) return {};
          return { challengeVisible: [...document.querySelectorAll(challengeSelector)].some(element => {
            const box = element.getBoundingClientRect(), style = getComputedStyle(element);
            return box.width > 0 && box.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
          }), rejected: [...document.querySelectorAll('[role=alert]')].some(element =>
            /密码错误|账号或密码|invalid credentials|incorrect password/i.test(element.innerText)) };
        }, rule).catch(() => ({}));
        if (state.challengeVisible) return result('verification_required', true);
        if (state.rejected) return result('login_rejected', true);
      }
      await page.waitForTimeout(200);
    }
    return result('login_unconfirmed', true);
  } catch { return result('login_unconfirmed', attempted); }
  finally {
    page.off('response', observe);
    if (filled && !page.isClosed() && new URL(page.url()).origin === target.origin
      && new URL(page.url()).pathname === rule.loginPath) await password.fill('', { timeout: 1000 }).catch(() => {});
  }
}

export async function resumeConfiguredRetainedLogin(page, target, config, { nativeDebugPort, allowSubmit = true } = {}) {
  const rule = configuredRetainedLoginRule(target, config);
  if (!rule) return null;
  const form = await inspectRetainedLoginForm(page, target, rule);
  if (!form.login) return null;
  if (form.challengeVisible) return result('verification_required');
  if (!form.supported) return result('form_unsupported');
  if (!allowSubmit) return result('manual_required');
  if (!Number.isInteger(nativeDebugPort) || nativeDebugPort < 1024 || nativeDebugPort > 65535) return result('native_port_missing');
  try {
    const { stdout } = await execute(config.powershellExecutable || 'pwsh.exe', ['-NoProfile', '-NonInteractive',
      '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts/Resume-ProtectedIdleUnlock.ps1'),
      '-Origin', target.origin, '-Port', String(nativeDebugPort), '-DocumentStartedAt', String(form.documentStartedAt),
      '-Mode', 'retained_login'], { cwd: root, windowsHide: true, timeout: 60000, maxBuffer: 16384 });
    const value = JSON.parse(stdout.trim());
    return outcomes.has(value?.outcome) ? result(value.outcome, value.attempted === true) : result('helper_failed');
  } catch { return result('helper_failed'); }
}
