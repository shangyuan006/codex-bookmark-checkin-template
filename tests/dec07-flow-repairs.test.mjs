import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chromium } from 'playwright-core';
import { powershellExecutable } from './helpers/powershell.mjs';
import { recheckReviewedForbiddenPage } from '../src/site-availability.mjs';
import { classifyOAuthFlowPage, sanitizeOAuthPageObservation } from '../src/oauth-target-state.mjs';
import { continueRetainedNativeOAuth } from '../src/native-oauth-continuation.mjs';
import { continueOAuthProviderReturn } from '../src/oauth-provider-return.mjs';
import { createOAuthTimeBudget } from '../src/oauth-time-budget.mjs';
import { countManualTargetPages, validateTargetPresence, startManualPresenceServer, manualTargetScopeFingerprint } from '../src/manual-target-presence.mjs';
import { mergeManualSessionDiagnostics } from '../src/manual-session-diagnostics.mjs';
import { resultDisplayReason } from '../src/result-presentation.mjs';
import { bindSuccessEvidence, successEvidence } from '../src/checkin-evidence.mjs';
import { createSubmissionScope } from '../src/submission-guard.mjs';
import { processCandidate } from '../src/browser.mjs';
import { buildManualPrecheckinExtension } from '../src/manual-precheckin-extension.mjs';

const origin = 'https://checkin.example', identity = 'a'.repeat(32), now = new Date('2026-12-07T01:00:00Z');
const step = { url: origin + '/checkin', dailyCheckin: true, actionType: 'daily_checkin',
  statusCheck: { reader: 'page_personal_rank', readOnly: true } };
const pageAt = url => ({ url: () => url, isClosed: () => false });
const config = { reauthCheckinRules: { [origin]: { accountMenuSelector: '#account' } }, linuxDoLoginRecovery: { socialProvider: 'GitHub' } };

for (const [name, status, state, pending, expected] of [
  ['reviewed unsigned', 403, 'not_signed', [], true], ['unknown', 403, 'unconfirmed', [], false],
  ['pending', 403, 'not_signed', [{}], false], ['rate limit', 429, 'not_signed', [], false],
  ['server error', 503, 'not_signed', [], false], ['missing login', 403, 'login_required', [], false],
]) test(`403 recheck is bounded and preserves protection: ${name}`, async () => {
  let reads = 0, actions = 0;
  const result = await recheckReviewedForbiddenPage(status, pageAt(origin), { origin }, {}, {
    step, readStatus: async () => { reads++; return { status: state }; }, pending: async () => pending,
    continueActions: async options => { actions++; assert.equal(options.requireAuthoritativeStatus, true); return { status: 'signed' }; },
  });
  assert.equal(actions, expected ? 1 : 0); assert.equal(Boolean(result), expected);
  assert.equal(reads, status === 403 ? 1 : 0);
});

test('403 signed evidence is returned without a submission, unknown and unreviewed readers are not promoted', async () => {
  const signed = bindSuccessEvidence({ status: 'already_signed', evidence: successEvidence('page_text', 'daily_rank', now) },
    { origin, actionType: 'daily_checkin' }, {}, now);
  assert.equal(await recheckReviewedForbiddenPage(403, pageAt(origin), { origin }, {}, {
    step, readStatus: async () => signed, continueActions: () => assert.fail('No action'),
  }), signed);
  for (const raw of [{ ...step, statusCheck: { reader: 'custom', readOnly: true } }, { ...step, dailyCheckin: false }]) {
    assert.equal(await recheckReviewedForbiddenPage(403, pageAt(origin), { origin }, {}, {
      step: raw, readStatus: () => assert.fail('No read'),
    }), null);
  }
});
test('403 action failures remain action failures rather than reverting to a document error', async () => {
  await assert.rejects(recheckReviewedForbiddenPage(403, pageAt(origin), { origin }, {}, {
    step, readStatus: async () => ({ status: 'not_signed' }), continueActions: async () => { throw new Error('Unresolved dispatch'); },
  }), /Unresolved dispatch/);
});

test('LinuxDO GitHub classification is exact and requires the configured social channel', () => {
  const github = pageAt('https://github.com/login?private_token=secret');
  assert.equal(classifyOAuthFlowPage(github, origin, 'LinuxDO'), 'other_https');
  assert.equal(classifyOAuthFlowPage(github, origin, 'LinuxDO', { socialProvider: 'GitHub' }), 'provider_social_login');
  for (const url of ['https://github.com.evil.test/login', 'https://github.com/repository', 'http://github.com/login']) {
    assert.notEqual(classifyOAuthFlowPage(pageAt(url), origin, 'LinuxDO', { socialProvider: 'GitHub' }), 'provider_social_login');
  }
  const safe = sanitizeOAuthPageObservation({ currentPageKind: 'provider_social_login', flowPageKinds: ['provider_social_login', 'secret'],
    providerReturnDiagnostics: { outcome: 'social_login_pending' }, url: github.url() });
  assert.equal(safe.currentPageKind, 'provider_social_login'); assert.doesNotMatch(JSON.stringify(safe), /secret|private_token/);
});

function oauthFixture({ transition = true } = {}) {
  let url = 'https://github.com/login', clock = 0, calls = 0;
  const page = { url: () => url, isClosed: () => false,
    waitForTimeout: async ms => { clock += ms; if (transition && url.startsWith('https://github.com/')) url = 'https://connect.linux.do/oauth2/authorize'; },
    waitForLoadState: async () => {} };
  const run = (pages = [page], bound = true) => continueRetainedNativeOAuth({ pages: () => pages }, origin, config, {
    providerLoginSubmitted: bound, waitMs: 2000, timeBudget: createOAuthTimeBudget({ now: () => clock }),
    continueProvider: (p, target, provider, conf, opts) => continueOAuthProviderReturn(p, target, provider, conf, {
      ...opts, now: () => clock, requiresLogin: async () => false,
      recoverLogin: () => assert.fail('No credentials or repeated social click'),
      authorize: async () => { calls++; url = origin + '/callback'; return { clicked: true, outcome: 'authorization_clicked' }; },
    }), confirmTarget: async () => ({ loggedIn: true }),
  });
  return { page, run, calls: () => calls };
}
test('retained social login waits then resumes LinuxDO consent and verifies the target', async () => {
  const f = oauthFixture(); const result = await f.run();
  assert.equal(result.status, 'logged_in'); assert.equal(f.calls(), 1); assert.equal(result.evidence, undefined);
});
test('social login timeout stays at the social login stage, unrelated or multiple GitHub pages cannot be borrowed', async () => {
  const f = oauthFixture({ transition: false }); const result = await f.run();
  assert.equal(result.oauthStage, 'linuxdo_social_login'); assert.equal(result.continuationOutcome, 'provider_pending');
  assert.equal((await f.run([f.page], false)).continuationOutcome, 'page_not_found');
  assert.equal((await f.run([f.page, pageAt('https://github.com/login')])).continuationOutcome, 'page_not_unique');
  assert.equal(f.calls(), 0);
});

test('target presence is unique, fresh and identity bound, and does not treat login as daily success', () => {
  const targets = [{ origin }, { origin: 'https://missing.example' }];
  assert.deepEqual(countManualTargetPages([pageAt(origin + '/login'), pageAt('https://other.example')], targets), [1, 0]);
  assert.deepEqual(countManualTargetPages([pageAt(origin), pageAt(origin)], targets), [2, 0]);
  const value = { identity, checkedAt: now.toISOString(), counts: [1, 0] };
  assert.deepEqual(validateTargetPresence(value, identity, 2, now), [1, 0]);
  assert.equal(validateTargetPresence(value, 'b'.repeat(32), 2, now), null);
  assert.equal(validateTargetPresence(value, identity, 2, new Date(now.getTime() + 11000)), null);
  const oauthTarget = [{ origin, accountKey: 'linuxdo' }];
  assert.deepEqual(countManualTargetPages([pageAt('https://github.com/login')], oauthTarget,
    { provider: 'LinuxDO', socialProvider: 'GitHub', providerLoginSubmitted: true }), [1]);
  assert.deepEqual(countManualTargetPages([pageAt('https://github.com/login')], oauthTarget,
    { provider: 'LinuxDO', socialProvider: 'GitHub' }), [0]);
});

test('a visible window without the target page cannot issue a manual request; present targets remain independent',
  { skip: process.platform !== 'win32' }, async () => {
    const root = path.resolve(import.meta.dirname, '..');
    const command = `. '${root.replaceAll("'", "''")}/scripts/ManualInteraction.ps1';
      $s=[pscustomobject]@{identity=('a'*32);visible=$true;targets=@(
        [pscustomobject]@{origin='${origin}';targetPagePresent=$false},
        [pscustomobject]@{origin='https://present.example';targetPagePresent=$true})};
      Get-ManualInteractionStatus -Sessions @($s) | ConvertTo-Json -Depth 6 -Compress`;
    const { stdout } = await promisify(execFile)(powershellExecutable, ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true });
    const result = JSON.parse(stdout); assert.equal(result.mayAskUser, true);
    assert.equal(result.targets.length, 1); assert.equal(result.targets[0].origin, 'https://present.example');
    assert.equal(result.unavailableTargets[0].origin, origin);
  });

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dec07-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  await fs.mkdir(path.join(root, 'tmp')); return root;
}
test('login-only presence collector persists only bounded counts and refuses another session', async t => {
  const root = await fixture(t); await fs.writeFile(path.join(root, 'tmp/manual-session.json'), JSON.stringify({ launchMarker: identity, targets: [{ origin }] }));
  // Reserve a loopback port without selecting a fixed machine service.
  const net = await import('node:net'); const listener = net.createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port; await new Promise(resolve => listener.close(resolve));
  const server = await startManualPresenceServer(root, identity, port); t.after(() => { server.close(); server.closeAllConnections(); });
  const post = value => fetch(`http://127.0.0.1:${port}/presence`, { method: 'POST', body: JSON.stringify(value) });
  const scopeFingerprint = manualTargetScopeFingerprint([{ origin }]);
  assert.equal((await post({ identity, counts: [1], scopeFingerprint, url: 'secret' })).status, 204);
  const safe = await fs.readFile(path.join(root, 'tmp/manual-target-presence.json'), 'utf8'); assert.doesNotMatch(safe, /secret|url/);
  assert.equal((await post({ identity: 'b'.repeat(32), counts: [1], scopeFingerprint })).status, 400);
  assert.equal((await post({ identity, counts: [1], scopeFingerprint: 'b'.repeat(64) })).status, 400);
  assert.equal(await fs.readFile(path.join(root, 'tmp/manual-target-presence.json'), 'utf8'), safe);
});

test('422 and CF error history survives a zero-request reconnect without releasing the journal', async t => {
  const root = await fixture(t), scope = createSubmissionScope(path.join(root, 'journal.json'), { origin }, {});
  await scope.begin();
  let history = mergeManualSessionDiagnostics(null, { status: 'unconfirmed', failureCode: 'same_page_submission_verification_required',
    submissionDiagnostics: { submissionRequestCount: 1, submissionResponseCount: 1, submissionResponseStatus: 422,
      submissionVerificationRequiredCount: 1, verification: { provider: 'cloudflare', publicErrorCodes: [600010, 'secret', -1], click: { clicked: true, outcome: 'clicked_once' } } } }, now);
  history = mergeManualSessionDiagnostics(history, { status: 'unconfirmed', failureCode: 'same_page_inspection_failed' }, now);
  history = mergeManualSessionDiagnostics(history, { status: 'unconfirmed', failureCode: 'same_page_completion_unconfirmed',
    submissionDiagnostics: { submissionRequestCount: 0 } }, now);
  const result = { status: 'needs_attention', failureCode: 'submission_quarantined', reason: '提交受保护', sessionDiagnostics: history,
    submissionObservation: { status: 'unconfirmed', failureCode: 'same_page_completion_unconfirmed', readiness: { widgetPresent: false } } };
  assert.match(resultDisplayReason(result), /HTTP 422.*600010.*读取失败.*当前未显示验证组件/);
  assert.match(resultDisplayReason(result), /控制台记录 Cloudflare 错误码/);
  assert.doesNotMatch(JSON.stringify(history), /secret/); assert.equal((await scope.pending()).length, 1);
  await assert.rejects(createSubmissionScope(path.join(root, 'journal.json'), { origin }, {}).begin());
  const login = { ...result, submissionObservation: { status: 'login_required', readiness: { pageStatus: 'login_required' } } };
  assert.doesNotMatch(resultDisplayReason(login), /600010/);
  assert.equal(resultDisplayReason({ ...result, status: 'signed', failureCode: undefined, reason: '完成' }), '完成');
});

const browserFixtures = process.env.CHECKIN_BROWSER_FIXTURES === '1';
test('offline Edge login-only extension confirms target tabs without a browser debug port', { skip: !browserFixtures, timeout: 20000 }, async t => {
  const root = await fixture(t);
  await fs.mkdir(path.join(root, 'config'));
  const bookmarksPath = path.join(root, 'Bookmarks');
  await fs.writeFile(bookmarksPath, JSON.stringify({ roots: { synced: { type: 'folder', name: 'Container', children: [
    { type: 'folder', name: 'Daily', children: [{ type: 'url', name: 'Fixture', url: origin + '/login' }] },
  ] } } }));
  await fs.writeFile(path.join(root, 'config/config.json'), JSON.stringify({ bookmarksPath, mobileFolderNames: ['Container'], targetFolderNames: ['Daily'] }));
  await fs.writeFile(path.join(root, 'tmp/manual-session.json'), JSON.stringify({ launchMarker: identity, targets: [{ origin }] }));
  const net = await import('node:net'); const listener = net.createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port; await new Promise(resolve => listener.close(resolve));
  const inputPath = path.join(root, 'tmp/input.json');
  await fs.writeFile(inputPath, JSON.stringify({ targets: [{ origin, url: origin + '/login' }], presence: { identity, port } }));
  const output = await buildManualPrecheckinExtension({ rootDirectory: root, inputPath }); assert.equal(output.enabled, true);
  const extension = path.join(root, 'tmp/manual-precheckin-extension');
  const manifest = JSON.parse(await fs.readFile(path.join(extension, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.permissions, ['tabs']); assert.equal(manifest.content_scripts, undefined);
  const server = await startManualPresenceServer(root, identity, port); t.after(() => { server.close(); server.closeAllConnections(); });
  t.diagnostic('Launching isolated Edge extension fixture');
  const context = await chromium.launchPersistentContext(path.join(root, 'profile'), { channel: 'msedge', headless: true, timeout: 10000,
    ignoreDefaultArgs: ['--disable-extensions'], args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`] });
  t.after(() => context.close());
  t.diagnostic('Edge launched; checking presence report');
  await context.route(origin + '/**', route => route.fulfill({ contentType: 'text/html', body: '<input type=password>' }));
  const page = await context.newPage(); await page.goto(origin + '/login');
  const read = () => fs.readFile(path.join(root, 'tmp/manual-target-presence.json'), 'utf8').then(JSON.parse).catch(() => null);
  let state, deadline = Date.now() + 8000;
  while ((state = await read())?.counts?.[0] !== 1 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual(validateTargetPresence(state, identity, 1), [1]);
  await page.close(); deadline = Date.now() + 8000;
  while ((state = await read())?.counts?.[0] !== 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual(validateTargetPresence(state, identity, 1), [0]);
  await context.close();
  t.diagnostic('Edge extension fixture closed');
});
test('offline Edge first-document 403 recovers through reviewed personal-rank evidence only', { skip: !browserFixtures, timeout: 60000 }, async t => {
  const root = await fixture(t), browser = await chromium.launch({ channel: 'msedge', headless: true }); t.after(() => browser.close());
  const context = await browser.newContext(); let gets = 0, posts = 0, signed = false;
  await context.route('**/*', route => {
    if (route.request().method() === 'POST') { posts++; signed = true; return route.fulfill({ json: { ok: true } }); }
    gets++;
    return route.fulfill({ status: gets === 1 ? 403 : 200, headers: { date: new Date().toUTCString() }, contentType: 'text/html; charset=utf-8',
      body: gets === 1 ? 'Denied' : '<a class=account href=/uid-42>Account</a><p class=today>Today</p>'
        + (signed ? '<span class=done>Done</span><p class=rank>Your rank: 7</p>'
          : '<p class=rank>Not signed today</p><button class=unsigned onclick="fetch(\'/sign\',{method:\'POST\'}).then(()=>{this.className=\'done\';this.innerText=\'Done\';document.querySelector(\'.rank\').innerText=\'Your rank: 7\'})">Check in</button>') });
  });
  const statusCheck = { reader: 'page_personal_rank', readOnly: true, url: origin + '/checkin',
    accountLinkSelector: '.account', completedSelector: '.done', unsignedSelector: '.unsigned', rankSelector: '.rank', todaySelector: '.today',
    todayText: 'Today', rankPattern: '^Your rank: [1-9][0-9]*$', unsignedRankPattern: '^Not signed today$', useUnsignedControl: true };
  const conf = { navigationTimeoutMs: 5000, submissionJournalPath: path.join(root, 'journal.json'),
    sequentialActionRules: { [origin]: { steps: [{ ...step, actionTexts: ['Check in'], actionTags: ['BUTTON'], statusCheck, waitMs: 10000 }] } } };
  const result = await processCandidate(await context.newPage(), { origin, candidates: [origin + '/checkin'] }, origin + '/checkin', conf);
  assert.equal(result.status, 'signed', JSON.stringify(result)); assert.equal(posts, 1);
});
