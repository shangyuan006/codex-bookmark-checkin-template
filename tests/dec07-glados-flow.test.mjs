import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { powershellExecutable } from './helpers/powershell.mjs';
import { chromium } from 'playwright-core';
import { classifyPageText } from '../src/detector.mjs';
import { normalizeSequentialStatusCheck } from '../src/sequential-status.mjs';
import { readReviewedPageStatus } from '../src/reviewed-page-status.mjs';
import { getSamePageManualRule, createSamePageReadinessReader, samePageMaySubmit } from '../src/same-page-checkin.mjs';
import { verifySequentialPageFallback, clickConfiguredSequentialAction } from '../src/browser.mjs';
import { continueNativeSamePage } from '../src/same-page-sequential.mjs';
import { recoverVerificationLoad } from '../src/verification-load-recovery.mjs';
import { createSubmissionScope, readSubmissionJournal } from '../src/submission-guard.mjs';

const origin = 'https://reward-fixture.example', target = { origin, actionType: 'daily_checkin' };
const errorText = 'Human verification failed to load — ad-blockers or privacy extensions can block it.';
const rawStatus = { reader: 'page_daily_rewards', url: origin + '/api/points', readOnly: true,
  timeZone: 'Asia/Shanghai', pageFallback: true, transport: 'context_get' };
const status = normalizeSequentialStatusCheck(rawStatus, origin + '/checkin');
const nativeRule = { expectedPath: '/checkin', widgetSelector: '.cf-turnstile', responseSelector: 'input[name=cf-turnstile-response]',
  browserMode: 'native', sequentialActionType: 'daily_checkin', authenticatedActionFallback: true,
  verificationLoadRecovery: { kind: 'retry_control', errorText, retryText: 'Retry', challengePath: '/api/challenge' } };
const payload = (at, changes = {}) => ({ code: 0, history: [{ id: 1, user_id: 42,
  time: at - 1000, business: 'checkin_reward', change: '1', ...changes }] });

test('verification loader failures never become ready, login and completed controls take precedence', () => {
  for (const bodyText of [errorText, "Human verification couldn't start — check your connection and try again.",
    'Human verification timed out.']) {
    assert.equal(classifyPageText({ bodyText }).failureCode, 'verification_load_failed');
    assert.equal(classifyPageText({ bodyText, hasPassword: true }).status, 'login_required');
    assert.equal(classifyPageText({ bodyText, confirmedCheckinControl: true }).status, 'already_signed');
  }
});

test('GET transport and authenticated action fallback require the reviewed private protocol', () => {
  assert.equal(status.transport, 'context_get');
  assert.throws(() => normalizeSequentialStatusCheck({ ...rawStatus, transport: 'post' }, status.pageUrl));
  assert.throws(() => normalizeSequentialStatusCheck({ ...rawStatus, reader: undefined, signedField: 'done' }, status.pageUrl));
  const parse = change => getSamePageManualRule(target, { samePageManualCheckinRules: { [origin]: { ...nativeRule, ...change } } });
  assert.equal(parse({}).authenticatedActionFallback, true);
  for (const change of [{ browserMode: 'playwright' }, { siteReplaysAfterChallenge: true }, { startActionBeforeChallenge: true },
    { allowSubmitWithoutChallenge: true }, { verificationLoadRecovery: { ...nativeRule.verificationLoadRecovery, challengePath: '/%61pi' } },
    { verificationLoadRecovery: { ...nativeRule.verificationLoadRecovery, challengePath: '/a/../api' } }]) assert.throws(() => parse(change));
});

function directFixture(change = {}) {
  const at = new Date('2026-12-07T01:00:00Z'); let calls = 0, disposed = 0, documentAt = 10;
  const page = { url: () => change.pageUrl ?? status.pageUrl, evaluate: async () => documentAt };
  const context = { newPage: () => assert.fail('No probe page'), newCDPSession: () => assert.fail('No browser navigation'), request: {
    get: async (url, options) => {
      const index = calls++; assert.equal(url, status.url); assert.equal(options.maxRedirects, 0);
      assert.deepEqual(Object.keys(options.headers).sort(), ['Accept', 'Cache-Control']);
      if (change.documentChanged && index) documentAt++;
      return { status: () => change.http ?? 200, url: () => change.responseUrl ?? status.url,
        headers: () => ({ date: at.toUTCString(), ...change.headers }),
        text: async () => change.stall ? new Promise(() => {}) : change.invalid ? 'not json' : JSON.stringify(payload(at.getTime(), {
          ...(change.old ? { time: at.getTime() - 86400000 } : {}), ...(change.accountChanged && index ? { user_id: 43 } : {}) })),
        dispose: async () => { disposed++; } };
    } } };
  return { context, page, at, calls: () => calls, disposed: () => disposed };
}
for (const [name, change, expected] of [['fresh', {}, 'already_signed'], ['absent today', { old: true }, 'unconfirmed'],
  ['stale date', { headers: { date: 'Mon, 07 Dec 2026 00:00:00 GMT' } }, 'unconfirmed'],
  ['cache', { headers: { age: '1' } }, 'unconfirmed'], ['cache hit', { headers: { 'cf-cache-status': 'HIT' } }, 'unconfirmed'],
  ['redirect', { http: 302 }, 'unconfirmed'], ['wrong URL', { responseUrl: origin + '/other' }, 'unconfirmed'],
  ['changed account', { accountChanged: true }, 'unconfirmed'], ['changed document', { documentChanged: true }, 'unconfirmed'],
  ['wrong page', { pageUrl: origin + '/other' }, 'unconfirmed'], ['invalid body', { invalid: true }, 'unconfirmed'],
  ['body timeout', { stall: true }, 'unconfirmed'], ['login', { http: 401 }, 'login_required']]) {
  test('reward context GET: ' + name, async () => {
    const f = directFixture(change);
    const result = await readReviewedPageStatus(f.context, status, target, {}, { retainedPage: f.page, now: () => f.at, timeoutMs: 100 });
    assert.equal(result.status, expected); assert.equal(f.disposed(), f.calls());
    if (expected === 'already_signed') { assert.equal(f.calls(), 2); assert.equal(result.evidence.source, 'reward_log');
      assert.equal(result.evidence.authoritative, true); }
    if (change.old) { assert.match(result.accountFingerprint, /^[a-f0-9]{64}$/); assert.equal(result.dailyReadiness, undefined); }
    if (change.stall) assert.equal(result.statusDiagnostics.outcome, 'body_timeout');
    assert.doesNotMatch(JSON.stringify(result), /user_id|checkin_reward/);
  });
}
test('reward GET rejects a cycle boundary between the two reads', async () => {
  const f = directFixture();
  const result = await readReviewedPageStatus(f.context, status, target, {}, { retainedPage: f.page,
    now: () => f.calls() >= 2 ? new Date(f.at.getTime() + 86400000) : f.at });
  assert.equal(result.status, 'unconfirmed');
});

test('authenticated action readiness requires two stable seconds in the same document', async () => {
  let at = 0, ready = { buttonReady: true, authenticatedActionCandidate: true, documentStartedAt: 1 };
  const read = createSamePageReadinessReader({}, target, nativeRule, { now: () => at, readReady: async () => ready });
  assert.equal(samePageMaySubmit(await read(), nativeRule), false);
  at = 2000; assert.equal(samePageMaySubmit(await read(), nativeRule), true);
  ready = { ...ready, documentStartedAt: 2 }; assert.equal(samePageMaySubmit(await read(), nativeRule), false);
  at += 2000; assert.equal(samePageMaySubmit(await read(), nativeRule), true);
  for (const change of [{ buttonReady: false }, { verificationLoadFailed: true }, { authenticatedActionReady: false }]) {
    assert.equal(samePageMaySubmit({ buttonReady: true, authenticatedActionReady: true, ...change }, nativeRule), false);
  }
});

test('native preflight stays off-screen by default and opens visibly only when opted in', async () => {
  const source = await fs.readFile(new URL('../scripts/Prepare-NativeWafSession.ps1', import.meta.url), 'utf8');
  const launch = source.split('\n').find(line => line.includes('Open-PlainLoginChrome.ps1') && line.includes('-Offscreen:'));
  assert.ok(launch); assert.match(source, /nativeVisible = \[bool\]\$_\.nativeVisible/);
  const call = launch.replace(/& \(Join-Path \$PSScriptRoot 'Open-PlainLoginChrome.ps1'\)/, 'Capture-Launch');
  const code = 'function Capture-Launch { param([switch]$Offscreen,[switch]$NativeMinimal,[int]$RemoteDebuggingPort,[string]$UserDataDirOverride,[string[]]$Urls); [int][bool]$Offscreen };'
    + '$debugPort=13000;$profilePath="fixture";$url="https://reward-fixture.example/checkin";'
    + '$item=[pscustomobject]@{nativeMinimal=$true};' + call
    + ';$item=[pscustomobject]@{nativeMinimal=$true;nativeVisible=$false};' + call
    + ';$item=[pscustomobject]@{nativeMinimal=$true;nativeVisible=$true};' + call;
  const { stdout } = await promisify(execFile)(powershellExecutable, ['-NoProfile', '-NonInteractive', '-Command', code],
    { windowsHide: true, timeout: 10000 });
  assert.deepEqual(stdout.trim().split(/\s+/), ['1', '1', '0']);
});

async function privateFixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'reward-native-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return { automationUserDataDir: path.join(root, 'profile'), submissionJournalPath: path.join(root, 'journal.json'),
    samePageManualCheckinRules: { [origin]: nativeRule }, sequentialActionRules: { [origin]: { steps: [{
      url: status.pageUrl, actionType: 'daily_checkin', actionTexts: ['Checkin'], actionTags: ['BUTTON'], dailyCheckin: true,
      acceptGenericCheckinState: false, statusCheck: rawStatus, waitMs: 5000 }] } } };
}
function recoveryPage(change = {}) {
  let clicks = 0, trials = 0, removed = 0, freeze;
  const page = { url: () => change.pageUrl ?? status.pageUrl, mainFrame: () => page,
    evaluate: async (_fn, args) => args ? !change.notReady : 1,
    getByRole: (_role, options) => { assert.equal(options.name, 'Retry'); return {
      count: async () => change.multiple ? 2 : 1, isVisible: async () => !change.hidden, isEnabled: async () => !change.disabled,
      click: async options => { if (options.trial) { trials++; return; } clicks++;
        if (change.write) await freeze({ request: () => ({ url: () => origin + '/sign', method: () => 'POST' }),
          abort: async () => {}, fallback: () => assert.fail('Cannot write') }); } }; },
    route: async (_pattern, callback) => { freeze = callback; }, unroute: async () => { removed++; },
    waitForResponse: async predicate => {
      const response = { url: () => origin + '/api/challenge', status: () => change.failed ? 503 : 200,
        request: () => ({ method: () => 'GET', frame: () => page }) };
      assert.equal(predicate(response), true); return response;
    } };
  return { page, clicks: () => clicks, trials: () => trials, removed: () => removed };
}
for (const [name, change, options, pending] of [['read-only', {}, { allowed: false }, false],
  ['pending intent', {}, {}, true], ['wrong account', {}, { accountFingerprint: 'b'.repeat(64) }, false],
  ['already signed', {}, { readStatus: async () => ({ status: 'already_signed', accountFingerprint: 'a'.repeat(64) }) }, false],
  ['wrong page', { pageUrl: origin + '/other' }, {}, false], ['no visible error', { notReady: true }, {}, false],
  ['ambiguous Retry', { multiple: true }, {}, false], ['hidden Retry', { hidden: true }, {}, false]]) {
  test('Retry recovery refuses ' + name, async t => {
    const config = await privateFixture(t), f = recoveryPage(change);
    const result = await recoverVerificationLoad(f.page, target, config, nativeRule,
      { allPending: async () => pending ? [{}] : [] }, { accountFingerprint: 'a'.repeat(64),
        readStatus: async () => ({ status: 'unconfirmed', accountFingerprint: 'a'.repeat(64) }), ...options });
    assert.equal(result.attempted, false); assert.equal(f.clicks(), 0);
    await assert.rejects(fs.stat(path.join(path.dirname(config.submissionJournalPath), 'verification-load-recovery.json')));
  });
}
for (const [name, change, outcome] of [['success', {}, 'verification_reloaded'], ['failed GET', { failed: true }, 'reload_unconfirmed'],
  ['attempted write', { write: true }, 'write_blocked']]) test('Retry budget persists across reconnect: ' + name, async t => {
  const config = await privateFixture(t), f = recoveryPage(change), scope = { allPending: async () => [] };
  const options = { accountFingerprint: 'a'.repeat(64), readStatus: async () => ({ status: 'unconfirmed', accountFingerprint: 'a'.repeat(64) }) };
  const first = await recoverVerificationLoad(f.page, target, config, nativeRule, scope, options);
  assert.equal(first.attempted, true); assert.equal(first.outcome, outcome); assert.equal(f.clicks(), 1); assert.equal(f.removed(), 1);
  const second = await recoverVerificationLoad(f.page, target, config, nativeRule, scope, options);
  assert.equal(second.attempted, false); assert.equal(f.clicks(), 1); assert.equal(f.removed(), 2);
  const budget = JSON.parse(await fs.readFile(path.join(path.dirname(config.submissionJournalPath), 'verification-load-recovery.json'), 'utf8'));
  assert.equal(budget.entries.length, 1); assert.doesNotMatch(JSON.stringify(budget), /reward-fixture|checkin|a{64}/);
});

const browserFixture = { skip: process.env.CHECKIN_BROWSER_FIXTURES !== '1', timeout: 35000 };

test('Retry budget capacity never evicts live reservations and only expires old entries', async t => {
  const config = await privateFixture(t), f = recoveryPage(), scope = { allPending: async () => [] };
  const file = path.join(path.dirname(config.submissionJournalPath), 'verification-load-recovery.json');
  const entries = Array.from({ length: 2048 }, (_, i) => ({ key: i.toString(16).padStart(64, '0'), at: new Date().toISOString() }));
  await fs.writeFile(file, JSON.stringify({ version: 1, entries }));
  const options = { accountFingerprint: 'a'.repeat(64), readStatus: async () => ({ status: 'unconfirmed', accountFingerprint: 'a'.repeat(64) }) };
  assert.equal((await recoverVerificationLoad(f.page, target, config, nativeRule, scope, options)).attempted, false);
  assert.equal(f.clicks(), 0); assert.deepEqual(JSON.parse(await fs.readFile(file)).entries, entries);
  entries[0].at = new Date(Date.now() - 31 * 86400000).toISOString();
  await fs.writeFile(file, JSON.stringify({ version: 1, entries }));
  assert.equal((await recoverVerificationLoad(f.page, target, config, nativeRule, scope, options)).recovered, true);
  const saved = JSON.parse(await fs.readFile(file)).entries;
  assert.equal(saved.length, 2048); assert.deepEqual(saved.slice(0, -1), entries.slice(1));
});

test('Retry rejects corrupt, duplicate and oversized budgets without changing them', async t => {
  const config = await privateFixture(t), f = recoveryPage(), file = path.join(path.dirname(config.submissionJournalPath), 'verification-load-recovery.json');
  const entry = { key: '0'.repeat(64), at: new Date().toISOString() };
  for (const source of ['{broken', 'null', JSON.stringify({ version: 1, entries: [entry, entry] }),
    JSON.stringify({ version: 1, entries: [{ ...entry, at: 123 }] }),
    JSON.stringify({ version: 1, entries: Array.from({ length: 2049 }, (_, i) => ({ ...entry, key: i.toString(16).padStart(64, '0') })) })]) {
    await fs.writeFile(file, source);
    const result = await recoverVerificationLoad(f.page, target, config, nativeRule, { allPending: async () => [] },
      { accountFingerprint: 'a'.repeat(64), readStatus: async () => ({ status: 'unconfirmed', accountFingerprint: 'a'.repeat(64) }) });
    assert.equal(result.attempted, false); assert.equal(f.clicks(), 0);
    assert.equal(await fs.readFile(file, 'utf8'), source);
  }
});
async function offlinePage(t, signed = false, change = {}) {
  const config = await privateFixture(t), browser = await chromium.launch({ channel: 'msedge', headless: true });
  t.after(() => browser.close()); const context = await browser.newContext(), page = await context.newPage();
  let submits = 0, clicks = 0, gets = 0, accountChanged = false;
  const rewardAt = Date.now() - 1000;
  await context.route('**/*', async route => {
    if (route.request().method() === 'POST') { submits++; signed = !change.rewardMissing; return route.fulfill({ json: { ok: true } }); }
    return route.fulfill({ contentType: 'text/html', body: '<div class="cf-turnstile">Verification required</div>'
      + '<input name="cf-turnstile-response" type="hidden"><button disabled onclick="fetch(\'/sign\',{method:\'POST\'}).then(()=>{document.body.dataset.done=\'true\';})">Checkin</button>' });
  });
  context.request.get = async url => {
    assert.equal(url, status.url); gets++;
    return { url: () => url, status: () => 200, headers: () => ({ date: new Date().toUTCString() }),
      text: async () => JSON.stringify(payload(rewardAt, { time: rewardAt - (signed ? 0 : 86400000),
        ...(change.accountChanged && clicks || accountChanged ? { user_id: 43 } : {}) })), dispose: async () => {} };
  };
  await page.goto(status.pageUrl);
  const documentAt = await page.evaluate(() => performance.timeOrigin);
  page.reload = () => assert.fail('No reload'); page.goto = () => assert.fail('No navigation');
  context.newPage = () => assert.fail('No passive check-in document');
  return { config, page, context, documentAt, submits: () => submits, gets: () => gets, clicks: () => clicks,
    changeAccount: () => { accountChanged = true; },
    advance: async () => { clicks++; await page.evaluate(() => { document.querySelector('button').disabled = false;
      document.querySelector('input').value = 'fixture'; document.querySelector('.cf-turnstile').remove(); });
      return { clicked: true, outcome: 'challenge_clicked' }; } };
}
test('native completed rewards skip all challenge and action clicks', browserFixture, async t => {
  const f = await offlinePage(t, true);
  const result = await continueNativeSamePage(f.page, target, f.config, { waitMs: 3000,
    advanceChallenge: () => assert.fail('No verification input'), clickAction: () => assert.fail('No check-in') });
  assert.equal(result.status, 'already_signed'); assert.equal(result.actionResults[0].evidence.source, 'reward_log');
  assert.equal(f.submits(), 0); assert.equal(f.gets(), 2);
});
for (const [name, change, expected, submits] of [['signed', {}, 'already_signed', 1],
  ['reward missing', { rewardMissing: true }, 'needs_attention', 1], ['account changed', { accountChanged: true }, 'login_required', 0]]) {
  test('native verification-first no Logout flow: ' + name, browserFixture, async t => {
    const f = await offlinePage(t, false, change);
    f.config.samePageManualCheckinRules[origin] = { ...nativeRule, nativeClickChallenge: true, verificationProvider: 'cloudflare' };
    const result = await continueNativeSamePage(f.page, target, f.config, { waitMs: 5000,
      advanceChallenge: f.advance, dismiss: async () => {}, readEvidence: async () => ({
        done: await f.page.evaluate(() => document.body.dataset.done === 'true'), status: 'signed', state: { status: 'ready' } }) });
    assert.equal(result.status, expected, JSON.stringify(result)); assert.equal(f.submits(), submits); assert.equal(f.clicks(), 1);
    assert.equal(await f.page.evaluate(() => performance.timeOrigin), f.documentAt);
    if (submits) { const journal = await readSubmissionJournal(f.config.submissionJournalPath);
      assert.equal(journal.entries.length, 1);
      if (change.rewardMissing) assert.equal((await createSubmissionScope(f.config.submissionJournalPath, target, f.config).pending()).length, 1);
      else assert.equal(journal.entries[0].state, 'confirmed'); }
  });
}
test('native reward account change in the pre-dispatch check stops without an intent or POST', browserFixture, async t => {
  const f = await offlinePage(t);
  f.config.samePageManualCheckinRules[origin] = { ...nativeRule, nativeClickChallenge: true, verificationProvider: 'cloudflare' };
  let actions = 0;
  const result = await continueNativeSamePage(f.page, target, f.config, { waitMs: 5000,
    advanceChallenge: f.advance, dismiss: async () => {},
    readEvidence: async () => ({ done: false, state: { status: 'ready' } }),
    clickAction: async (...args) => { actions++; f.changeAccount(); return clickConfiguredSequentialAction(...args); } });
  assert.equal(result.status, 'login_required'); assert.equal(result.failureCode, 'reward_account_changed');
  assert.equal(result.submissionAttempted, false); assert.equal(result.actionAttempted, false);
  assert.equal(actions, 1); assert.equal(f.submits(), 0);
  assert.equal((await readSubmissionJournal(f.config.submissionJournalPath)).entries.length, 0);
});

test('ordinary fallback authenticates without Logout only with a bound reward account', browserFixture, async t => {
  const f = await offlinePage(t);
  await f.advance(); const step = { ...f.config.sequentialActionRules[origin].steps[0], statusCheck: status };
  assert.equal(await verifySequentialPageFallback(f.page, step, [origin]), false);
  assert.equal(await verifySequentialPageFallback(f.page, step, [origin], { accountFingerprint: 'a'.repeat(64) }), true);
  for (const html of ['<input type="password">', '<div aria-busy="true">Loading</div>', '<button>Checkin</button>']) {
    await f.page.evaluate(html => document.body.insertAdjacentHTML('beforeend', html), html);
    assert.equal(await verifySequentialPageFallback(f.page, step, [origin], { accountFingerprint: 'a'.repeat(64) }), false);
    await f.page.evaluate(() => document.body.lastElementChild.remove());
  }
});
test('existing native intent is never released by an enabled generic action', browserFixture, async t => {
  const f = await offlinePage(t); await f.advance();
  const scope = createSubmissionScope(f.config.submissionJournalPath, target, f.config); await scope.begin();
  const result = await continueNativeSamePage(f.page, target, f.config, { waitMs: 700,
    advanceChallenge: () => assert.fail('Pending intent'), clickAction: () => assert.fail('No duplicate') });
  assert.notEqual(result.status, 'signed'); assert.equal((await scope.pending()).length, 1); assert.equal(f.submits(), 0);
});

test('native Retry reloads only the verification GET on the retained document', browserFixture, async t => {
  const f = await offlinePage(t); let retries = 0;
  await f.context.route(origin + '/api/challenge', route => { retries++; return route.fulfill({ json: { ready: true } }); });
  await f.page.evaluate(error => {
    const message = document.createElement('div'); message.setAttribute('role', 'status'); message.innerText = error;
    document.body.append(message);
    const retry = document.createElement('button'); retry.innerText = 'Retry';
    retry.onclick = () => { fetch('/api/challenge').then(() => message.remove()); }; document.body.append(retry);
  }, errorText);
  const options = { accountFingerprint: 'a'.repeat(64), readStatus: async () => ({ status: 'unconfirmed', accountFingerprint: 'a'.repeat(64) }) };
  const scope = createSubmissionScope(f.config.submissionJournalPath, target, f.config);
  const result = await recoverVerificationLoad(f.page, target, f.config, nativeRule, scope, options);
  assert.equal(result.recovered, true); assert.equal(retries, 1); assert.equal(f.submits(), 0);
  assert.equal(await f.page.evaluate(() => performance.timeOrigin), f.documentAt); assert.equal((await scope.pending()).length, 0);
});

test('native read-only and observer passes never Retry or submit', browserFixture, async t => {
  const f = await offlinePage(t);
  await f.page.evaluate(error => { document.body.insertAdjacentHTML('beforeend', '<div role="status"></div><button onclick="window.retried=true">Retry</button>');
    document.querySelector('[role=status]').innerText = error; }, errorText);
  for (const options of [{ readOnly: true }, { continuationOnly: true }]) {
    const result = await continueNativeSamePage(f.page, target, f.config, { waitMs: 500, ...options,
      advanceChallenge: () => assert.fail('No verification input'), clickAction: () => assert.fail('No check-in') });
    assert.equal(result.failureCode, 'verification_load_failed');
  }
  assert.equal(await f.page.evaluate(() => window.retried === true), false); assert.equal(f.submits(), 0);
});
