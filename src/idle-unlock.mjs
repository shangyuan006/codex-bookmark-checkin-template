import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { atomicWriteJson } from './security.mjs';
import { acquireRunLock, releaseRunLock } from './run-lock.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const execute = promisify(execFile);
const outcomes = new Set(['unlocked', 'not_locked', 'manual_required', 'credential_missing', 'account_mismatch',
  'form_unsupported', 'attempt_already_recorded', 'attempt_budget_exhausted', 'unlock_rejected',
  'unlock_unconfirmed', 'helper_failed', 'native_port_missing']);
const result = (outcome, attempted = false) => ({ outcome, attempted });
const exactPath = value => typeof value === 'string' && /^\/(?!\/)[^?#]*$/.test(value);

export function configuredIdleUnlockRule(target, config = {}) {
  const rule = config.idleUnlockRules?.[target.origin];
  if (!rule || rule.enabled === false) return null;
  const keys = ['enabled', 'kind', 'lockedPath', 'returnPath', 'formSelector', 'headingSelector', 'headingText',
    'usernameSelector', 'passwordSelector', 'submitText', 'successPath', 'sessionPath', 'waitMs'];
  if (rule.enabled !== true || rule.kind !== 'password_srp' || Object.keys(rule).some(key => !keys.includes(key))
    || !['lockedPath', 'returnPath', 'successPath', 'sessionPath'].every(key => exactPath(rule[key]))
    || rule.lockedPath === rule.returnPath
    || !['formSelector', 'headingSelector', 'headingText', 'usernameSelector', 'passwordSelector', 'submitText']
      .every(key => typeof rule[key] === 'string' && rule[key].trim() && rule[key].length <= 300)
    || config.samePageManualCheckinRules?.[target.origin]?.expectedPath !== rule.returnPath
    || new URL(target.origin).protocol !== 'https:') throw new Error('Invalid private idle unlock rule');
  return { ...rule, waitMs: Math.max(1000, Math.min(30000, Number(rule.waitMs) || 15000)) };
}

export async function inspectIdleUnlockForm(page, target, rule) {
  const url = new URL(page.url());
  if (url.origin !== target.origin) return { locked: false, supported: false };
  if (url.pathname !== rule.lockedPath) return { locked: false, supported: false };
  const documentStartedAt = await page.evaluate(() => performance.timeOrigin);
  const heading = page.locator(rule.headingSelector);
  const form = page.locator(rule.formSelector);
  const password = form.locator(rule.passwordSelector), username = form.locator(rule.usernameSelector);
  const submit = form.getByRole('button', { name: rule.submitText, exact: true });
  const supported = await heading.count() === 1 && await heading.isVisible()
    && (await heading.innerText()).trim() === rule.headingText
    && await form.count() === 1 && await form.isVisible()
    && await password.count() === 1 && await password.isVisible() && await password.isEnabled()
    && await password.getAttribute('type') === 'password'
    && await username.count() === 1
    && await submit.count() === 1 && await submit.isVisible() && await submit.isEnabled();
  const clientSubmit = supported && await form.evaluate(element => {
    if (typeof element.onsubmit === 'function') return true;
    const maps = [element._vei, ...Object.getOwnPropertySymbols(element)
      .filter(key => key.description === '_vei').map(key => element[key])];
    return maps.some(map => map && Object.entries(map).some(([key, value]) => /^onSubmit/.test(key) && typeof value === 'function'));
  });
  return { locked: true, supported: supported && clientSubmit, documentStartedAt };
}

async function reserveUnlockAttempt(config, target, documentStartedAt, now) {
  const file = path.join(path.dirname(config.submissionJournalPath ?? path.join(root, 'data/submission-journal.json')),
    'idle-unlock-attempts.json');
  await fs.mkdir(path.dirname(file), { recursive: true });
  const lease = await acquireRunLock(file + '.lock');
  try {
    const stored = await fs.readFile(file, 'utf8').then(JSON.parse).catch(error => {
      if (error.code === 'ENOENT') return { entries: [] }; throw error;
    });
    if (!Array.isArray(stored.entries)) throw new Error('Invalid unlock attempt state');
    const key = createHash('sha256').update(JSON.stringify([target.origin, path.resolve(config.automationUserDataDir)])).digest('hex');
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(now);
    const entries = stored.entries.filter(entry => entry.date === date).slice(-200);
    const matching = entries.filter(entry => entry.key === key);
    if (matching.some(entry => entry.documentStartedAt === documentStartedAt)) return 'attempt_already_recorded';
    if (matching.length >= 3) return 'attempt_budget_exhausted';
    entries.push({ id: randomUUID(), key, date, documentStartedAt, submittedAt: now.toISOString() });
    await atomicWriteJson(file, { version: 1, entries });
    return null;
  } finally { await releaseRunLock(lease); }
}

// The site owns its password proof and navigation. Never replay its SRP API,
// change lock settings, invoke passkeys, or count an unlock as check-in success.
export async function unlockRetainedPage(page, target, config, credential, { now = () => new Date() } = {}) {
  const rule = configuredIdleUnlockRule(target, config);
  if (!rule) return result('not_locked');
  const before = await inspectIdleUnlockForm(page, target, rule);
  if (!before.locked) return result('not_locked');
  if (!before.supported) return result('form_unsupported');
  if (typeof credential?.username !== 'string' || !credential.username
    || typeof credential.password !== 'string' || !credential.password || credential.password.length > 1024) return result('credential_missing');
  const form = page.locator(rule.formSelector), password = form.locator(rule.passwordSelector);
  if (!await form.locator(rule.usernameSelector).evaluate((element, expected) => element.value === expected, credential.username)) {
    return result('account_mismatch');
  }
  let filled = false, attempted = false, responseAccepted = false, responseRejected = false;
  let successHttpObserved = false, sessionConfirmed = false;
  const observe = async response => {
    try {
      const url = new URL(response.url()), request = response.request();
      if (url.origin !== target.origin || request.frame() !== page.mainFrame()) return;
      if (url.pathname === rule.sessionPath && request.method() === 'GET' && response.status() === 200) {
        const body = await response.json(), user = body?.data?.user;
        sessionConfirmed = body?.code === 0 && Number.isSafeInteger(user?.id) && user.id > 0
          && user.username === credential.username;
        return;
      }
      if (url.pathname !== rule.successPath || request.method() !== 'POST') return;
      successHttpObserved = response.status() === 200;
      if (response.status() >= 400) { responseRejected = true; return; }
      const body = await response.json();
      responseAccepted = response.status() === 200 && body?.code === 0 && typeof body?.data?.m2 === 'string' && body.data.m2.length > 0;
      responseRejected = Number.isInteger(body?.code) && body.code !== 0;
    } catch { /* Navigation can retire the proof body; require a fresh bound session instead. */ }
  };
  page.on('response', observe);
  try {
    await password.fill(credential.password); filled = true;
    const submit = form.getByRole('button', { name: rule.submitText, exact: true });
    await submit.click({ trial: true, timeout: 5000 });
    const fresh = await inspectIdleUnlockForm(page, target, rule);
    if (!fresh.locked || !fresh.supported || fresh.documentStartedAt !== before.documentStartedAt) return result('form_unsupported');
    const blocked = await reserveUnlockAttempt(config, target, before.documentStartedAt, now());
    if (blocked) return result(blocked);
    attempted = true;
    await submit.click({ timeout: 5000 });
    const deadline = Date.now() + rule.waitMs;
    while (Date.now() < deadline && !page.isClosed()) {
      if (responseRejected) return result('unlock_rejected', true);
      const url = new URL(page.url());
      if ((responseAccepted || successHttpObserved && sessionConfirmed) && url.origin === target.origin && url.pathname === rule.returnPath
        && await page.locator('input[type=password]:visible').count() === 0) return result('unlocked', true);
      await page.waitForTimeout(200);
    }
    return result('unlock_unconfirmed', true);
  } catch { return result('unlock_unconfirmed', attempted); }
  finally {
    page.off('response', observe);
    if (filled && !page.isClosed() && new URL(page.url()).origin === target.origin
      && new URL(page.url()).pathname === rule.lockedPath) await password.fill('').catch(() => {});
  }
}

export async function resumeConfiguredIdleUnlock(page, target, config, { nativeDebugPort, allowSubmit = true } = {}) {
  const rule = configuredIdleUnlockRule(target, config);
  if (!rule) return null;
  const form = await inspectIdleUnlockForm(page, target, rule);
  if (!form.locked) return null;
  if (!form.supported) return result('form_unsupported');
  if (!allowSubmit) return result('manual_required');
  if (!Number.isInteger(nativeDebugPort) || nativeDebugPort < 1024 || nativeDebugPort > 65535) return result('native_port_missing');
  try {
    const { stdout } = await execute(config.powershellExecutable || 'pwsh.exe', ['-NoProfile', '-NonInteractive',
      '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts/Resume-ProtectedIdleUnlock.ps1'),
      '-Origin', target.origin, '-Port', String(nativeDebugPort), '-DocumentStartedAt', String(form.documentStartedAt)],
    { cwd: root, windowsHide: true, timeout: 60000, maxBuffer: 16384 });
    const value = JSON.parse(stdout.trim());
    return outcomes.has(value?.outcome) ? result(value.outcome, value.attempted === true) : result('helper_failed');
  } catch { return result('helper_failed'); }
}
