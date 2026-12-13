import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { configuredRetainedLoginRule, loginRetainedPage, resumeConfiguredRetainedLogin } from '../src/retained-credential-login.mjs';
import { createSubmissionScope, readSubmissionJournal, reconcileSubmissionResult } from '../src/submission-guard.mjs';
import { checkinCycle } from '../src/checkin-cycle.mjs';
import { resultDisplayReason } from '../src/result-presentation.mjs';
import { continueNativeSamePage } from '../src/same-page-sequential.mjs';
import { validateRuntimeConfig } from '../src/runtime-config.mjs';

const origin = 'https://retained.example', target = { origin, actionType: 'daily_checkin', allowedOrigins: [origin] };
const rule = { enabled: true, kind: 'password_form', loginPath: '/login', returnPath: '/calendar',
  formSelector: 'form', usernameSelector: 'input[name=username]', passwordSelector: 'input[type=password]',
  submitText: 'Log in', sessionPath: '/v1/web/me', challengeSelector: '.challenge', waitMs: 1000 };
const configuration = () => ({ retainedLoginRules: { [origin]: { ...rule } },
  samePageManualCheckinRules: { [origin]: { expectedPath: '/calendar' } } });
const credential = { username: 'fixture-user', password: ['fixture', 'secret', 'only'].join('-') };
const browserFixtures = process.env.CHECKIN_BROWSER_FIXTURES === '1';

test('retained credential login requires a private exact rule and the configured return page', () => {
  assert.equal(configuredRetainedLoginRule(target, {}), null);
  assert.equal(configuredRetainedLoginRule(target, configuration()).loginPath, '/login');
  const landing = configuration(); landing.retainedLoginRules[origin].postLoginPath = '/';
  Object.assign(landing.samePageManualCheckinRules[origin], {
    widgetSelector: '.challenge', responseSelector: 'input.response', actionName: 'Check in',
  });
  assert.deepEqual(validateRuntimeConfig(landing, { strictUnknown: true }), { ok: true, issues: [] });
  for (const change of [{ kind: 'unknown' }, { password: credential.password }, { loginPath: '//other.example' },
    { sessionPath: '/session?token=1' }, { returnPath: '/other' }, { challengeSelector: '' },
    ...['/login', '/calendar', '//other.example', '/home?x=1', '/home#x', '/x/../'].map(postLoginPath => ({ postLoginPath }))]) {
    const config = configuration(); Object.assign(config.retainedLoginRules[origin], change);
    assert.throws(() => configuredRetainedLoginRule(target, config));
  }
});

for (const scenario of ['success', 'missing_home_proof', 'missing_calendar_proof', 'wrong_account', 'challenge', 'no_opt_in', 'other_route']) {
  test(`retained login follows only the reviewed authenticated landing page: ${scenario}`, { skip: !browserFixtures }, async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'retained-home-'));
    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    t.after(async () => { await browser.close(); await fs.rm(directory, { recursive: true, force: true }); });
    const page = await browser.newPage(); let logins = 0, calendarVisits = 0, accountReads = 0, checkins = 0;
    const config = { ...configuration(), automationUserDataDir: path.join(directory, 'profile'),
      submissionJournalPath: path.join(directory, 'journal.json') };
    if (scenario !== 'no_opt_in') config.retainedLoginRules[origin].postLoginPath = '/';
    await createSubmissionScope(config.submissionJournalPath, target, config).begin();
    const journalBefore = await fs.readFile(config.submissionJournalPath, 'utf8');
    await page.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url());
      assert.equal(url.origin, origin);
      if (request.method() === 'POST') {
        if (url.pathname === '/login-proof') logins++; else checkins++;
        return route.fulfill({ json: { ok: true } });
      }
      if (url.pathname === '/v1/web/me') {
        accountReads++;
        return route.fulfill({ json: { code: 0, data: { user: { id: 7,
          username: scenario === 'wrong_account' ? 'different-user' : credential.username } } } });
      }
      if (url.pathname === '/calendar') calendarVisits++;
      const session = url.pathname === '/calendar' ? scenario !== 'missing_calendar_proof' : scenario !== 'missing_home_proof';
      return route.fulfill({ contentType: 'text/html', body: url.pathname === '/login'
        ? `<form><input name="username"><input type="password"><button>Log in</button></form><script>
          document.querySelector('form').onsubmit=async e=>{e.preventDefault();await fetch('/login-proof',{method:'POST'});
          location.assign('${scenario === 'other_route' ? '/other' : '/'}');};</script>`
        : `<h1>Authenticated fixture</h1>${session ? '<script>fetch("/v1/web/me")</script>' : ''}
          ${scenario === 'challenge' && url.pathname === '/' ? '<div class="challenge">Verify</div>' : ''}` });
    });
    await page.goto(origin + '/login');
    const result = await loginRetainedPage(page, target, config, credential);
    assert.equal(result.outcome, scenario === 'success' ? 'logged_in' : scenario === 'wrong_account' ? 'account_mismatch' : 'login_unconfirmed');
    assert.equal(logins, 1); assert.equal(checkins, 0);
    assert.equal(calendarVisits, ['success', 'missing_calendar_proof'].includes(scenario) ? 1 : 0);
    if (scenario === 'success') assert.equal(accountReads, 2);
    assert.equal(await fs.readFile(config.submissionJournalPath, 'utf8'), journalBefore);
    assert.equal(page.listenerCount('response'), 0);
    assert.doesNotMatch(JSON.stringify(result), /fixture-user|different-user/);
  });
}

for (const scenario of ['success', 'rejected', 'wrong_account', 'navigation_only', 'challenge', 'missing_credential', 'read_only', 'cross_origin_form']) {
  test(`retained credential login: ${scenario}`, { skip: !browserFixtures }, async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'retained-login-'));
    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    t.after(async () => { await browser.close(); await fs.rm(directory, { recursive: true, force: true }); });
    const context = await browser.newContext(), page = await context.newPage(); let logins = 0, checkins = 0;
    const config = { ...configuration(), automationUserDataDir: path.join(directory, 'profile'),
      submissionJournalPath: path.join(directory, 'journal.json') };
    // A pending check-in must remain protected while restoring login.
    await createSubmissionScope(config.submissionJournalPath, target, config).begin();
    const before = await fs.readFile(config.submissionJournalPath, 'utf8');
    await context.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url());
      if (request.method() === 'POST') {
        if (url.pathname === '/login-proof') { logins++; return route.fulfill({ json: { ok: scenario !== 'rejected' } }); }
        checkins++; return route.fulfill({ json: {} });
      }
      if (url.pathname === '/v1/web/me') return route.fulfill({ json: { code: 0,
        data: { user: { id: 7, username: scenario === 'wrong_account' ? 'different-user' : credential.username } } } });
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: url.pathname === '/calendar'
        ? '<h1>Calendar ready</h1>' + (scenario === 'navigation_only' ? '' : '<script>fetch("/v1/web/me")</script>')
        : `<form ${scenario === 'cross_origin_form' ? 'action="https://other.example/login"' : ''}>
            <input type="text" name="username"><input type="password" name="password"><button>Log in</button></form>
          ${scenario === 'challenge' ? '<div class="challenge">Verify</div>' : ''}
          <div role="alert"></div><script>document.querySelector('form').onsubmit=async e=>{e.preventDefault();
            const v=await (await fetch('/login-proof',{method:'POST'})).json();
            if(v.ok)location.assign('/calendar');else document.querySelector('[role=alert]').textContent='incorrect password';};</script>` });
    });
    await page.goto(origin + '/login');
    const result = scenario === 'read_only'
      ? await resumeConfiguredRetainedLogin(page, target, config, { nativeDebugPort: 12345, allowSubmit: false })
      : await loginRetainedPage(page, target, config, scenario === 'missing_credential' ? null : credential);
    const expected = { success: 'logged_in', rejected: 'login_rejected', wrong_account: 'account_mismatch',
      navigation_only: 'login_unconfirmed', challenge: 'verification_required', missing_credential: 'credential_missing',
      read_only: 'manual_required', cross_origin_form: 'form_unsupported' }[scenario];
    assert.equal(result.outcome, expected);
    assert.equal(logins, ['success', 'rejected', 'wrong_account', 'navigation_only'].includes(scenario) ? 1 : 0);
    assert.equal(checkins, 0); assert.equal(result.evidence, undefined);
    assert.equal(await fs.readFile(config.submissionJournalPath, 'utf8'), before);
    assert.equal(context.pages().length, 1); assert.equal(page.listenerCount('response'), 0);
    if (scenario === 'rejected') {
      assert.equal((await loginRetainedPage(page, target, config, credential)).outcome, 'attempt_already_recorded');
      assert.equal(logins, 1); assert.equal(await page.locator('input[type=password]').inputValue(), '');
    }
    const attempts = await fs.readFile(path.join(directory, 'retained-login-attempts.json'), 'utf8').catch(() => '');
    assert.doesNotMatch(JSON.stringify(result) + attempts, /fixture-user|fixture-secret-only|different-user/);
  });
}

test('fresh login state supersedes old Aliyun diagnostics without releasing a pending action', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fresh-login-state-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const now = new Date(), file = path.join(directory, 'journal.json'), config = { submissionJournalPath: file };
  const scope = createSubmissionScope(file, target, config, { now: () => now }); await scope.begin();
  await scope.observe({ status: 'unconfirmed', failureCode: 'same_page_aliyun_verification_required',
    submissionDiagnostics: { submissionRequestCount: 1, submissionResponseCount: 1, submissionResponseStatus: 422,
      verification: { provider: 'aliyun', startedAt: new Date(now.getTime() - 86400000).toISOString(), widgetStage: 'awaiting_drag' } } });
  const before = await fs.readFile(file, 'utf8');
  const pending = await scope.allPending();
  for (const observed of [
    { status: 'login_required' },
    { status: 'login_required', failureCode: 'same_page_login_required', readiness: { pageStatus: 'login_required', widgetPresent: false } },
    { status: 'unconfirmed', failureCode: 'piggo_calendar_unconfirmed', readiness: { pageStatus: 'ready', widgetPresent: false } },
  ]) {
    const result = reconcileSubmissionResult(observed, pending, target, config, now);
    assert.equal(result.failureCode, 'submission_quarantined');
    assert.equal(result.submissionObservation.submissionDiagnostics.submissionRequestCount, 1);
    assert.equal(result.submissionObservation.submissionDiagnostics.verification, undefined);
    assert.doesNotMatch(resultDisplayReason(result), /阿里云验证尚未通过/);
    assert.match(result.reason, observed.status === 'login_required' ? /恢复登录|登录状态尚未恢复/ : /当日日历状态尚未确认/);
  }
  assert.equal(await fs.readFile(file, 'utf8'), before);
  assert.equal((await readSubmissionJournal(file)).entries[0].cycleId, checkinCycle(origin, config, now).id);
});

test('current login and absent-widget observations take precedence over inherited verification labels', () => {
  const diagnostic = { provider: 'aliyun', widgetStage: 'awaiting_drag' };
  const protectedResult = observation => ({ status: 'needs_attention', failureCode: 'submission_quarantined',
    reason: '提交结果未确认', submissionObservation: observation });
  const login = protectedResult({ status: 'login_required', failureCode: 'same_page_login_required',
    submissionDiagnostics: { verification: diagnostic } });
  assert.match(resultDisplayReason(login), /恢复登录/); assert.doesNotMatch(resultDisplayReason(login), /阿里云/);
  assert.doesNotMatch(resultDisplayReason(protectedResult({ ...login.submissionObservation,
    failureCode: 'same_page_aliyun_verification_required' })), /阿里云/);
  const absent = protectedResult({ status: 'unconfirmed', failureCode: 'same_page_verification_unresolved',
    readiness: { pageStatus: 'ready', widgetPresent: false, verificationStage: 'absent' },
    submissionDiagnostics: { submissionVerificationRequiredCount: 1, verification: diagnostic } });
  assert.match(resultDisplayReason(absent), /当前页面未显示验证组件/);
});

test('retained login daily cap survives replacement documents', { skip: !browserFixtures }, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'retained-login-budget-'));
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  t.after(async () => { await browser.close(); await fs.rm(directory, { recursive: true, force: true }); });
  const context = await browser.newContext(); let logins = 0;
  const config = { ...configuration(), automationUserDataDir: path.join(directory, 'profile'),
    submissionJournalPath: path.join(directory, 'journal.json') };
  await context.route('**/*', route => {
    if (route.request().method() === 'POST') { logins++; return route.fulfill({ json: {} }); }
    return route.fulfill({ contentType: 'text/html', body: `<form><input name="username"><input type="password"><button>Log in</button></form>
      <div role="alert"></div><script>document.querySelector('form').onsubmit=async e=>{e.preventDefault();
        await fetch('/login-proof',{method:'POST'});document.querySelector('[role=alert]').textContent='incorrect password';};</script>` });
  });
  for (let index = 0; index < 4; index++) {
    const page = await context.newPage(); await page.goto(origin + '/login');
    assert.equal((await loginRetainedPage(page, target, config, credential)).outcome,
      index < 3 ? 'login_rejected' : 'attempt_budget_exhausted');
    await page.close();
  }
  assert.equal(logins, 3);
  await assert.rejects(fs.access(config.submissionJournalPath), { code: 'ENOENT' });
});

test('passive calendar failure cannot conceal the retained login page behind an old verification', { skip: !browserFixtures }, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'retained-login-observation-'));
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  t.after(async () => { await browser.close(); await fs.rm(directory, { recursive: true, force: true }); });
  const context = await browser.newContext(), page = await context.newPage(); let posts = 0;
  const config = { ...configuration(), automationUserDataDir: path.join(directory, 'profile'),
    submissionJournalPath: path.join(directory, 'journal.json'), piggoCalendarRules: { [origin]: { enabled: true } },
    samePageManualCheckinRules: { [origin]: { browserMode: 'native', expectedPath: '/calendar',
      sequentialActionType: 'daily_checkin', widgetSelector: '.challenge', responseSelector: 'input[name=response]', verificationProvider: 'aliyun' } },
    sequentialActionRules: { [origin]: { steps: [{ url: origin + '/calendar', actionType: 'daily_checkin', dailyCheckin: true,
      actionTexts: ['Check in'], actionTags: ['BUTTON'], acceptGenericCheckinState: false }] } } };
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (route.request().method() === 'POST') { posts++; return route.fulfill({ json: {} }); }
    if (url.pathname === '/v1/web/me') return route.fulfill({ status: 401, json: {} });
    return route.fulfill({ contentType: 'text/html', body: url.pathname === '/login'
      ? '<form><input name="username"><input type="password"><button>Log in</button></form>'
      : '<script>fetch("/v1/web/me")</script><h1>Calendar loading</h1>' });
  });
  await page.goto(origin + '/login');
  const scope = createSubmissionScope(config.submissionJournalPath, target, config); await scope.begin();
  await scope.observe({ status: 'unconfirmed', failureCode: 'same_page_aliyun_verification_required',
    submissionDiagnostics: { verification: { provider: 'aliyun', widgetStage: 'awaiting_drag' } } });
  const result = await continueNativeSamePage(page, target, config, { readOnly: true, continuationOnly: true, waitMs: 500 });
  assert.equal(result.submissionObservation.failureCode, 'same_page_login_required');
  assert.equal(result.submissionObservation.readiness.pageStatus, 'login_required');
  assert.match(result.reason, /恢复登录/); assert.doesNotMatch(result.reason, /阿里云验证尚未通过/);
  assert.equal(posts, 0); assert.equal(page.url(), origin + '/login'); assert.equal(context.pages().length, 1);
  assert.equal((await scope.pending()).length, 1);
});
