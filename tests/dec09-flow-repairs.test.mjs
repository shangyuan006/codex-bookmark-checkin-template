import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { runConfiguredDailyFormCheckin } from '../src/daily-form-checkin.mjs';
import { recoverNativeErrorPage, mergeNativeErrorRecovery } from '../src/native-error-recovery.mjs';
import { createSubmissionScope, readSubmissionJournal, guardPageSubmissions } from '../src/submission-guard.mjs';
import { nativeReplayChallengeKey, sequentialVerificationRecoveryKey } from '../src/sequential-verification-recovery.mjs';
import { dailyReadinessEvidence } from '../src/checkin-evidence.mjs';
import { continueNativeSamePage } from '../src/same-page-sequential.mjs';
import { readSamePageReadiness } from '../src/same-page-checkin.mjs';
import { sanitizeSubmissionDiagnostics } from '../src/sequential-click-diagnostics.mjs';
import { passiveTargetIds, registerPassiveTarget, readPassiveTargetIds } from '../src/passive-target-registry.mjs';
import { inspectManualSessionPresence } from '../src/manual-target-presence.mjs';
import { resultDisplayReason } from '../src/result-presentation.mjs';

const origin = 'https://checkin.example', identity = 'a'.repeat(32);
const target = { origin, allowedOrigins: [origin], actionType: 'daily_checkin' };
const base = new Date('2026-12-09T02:00:00Z');
const parentId = '1'.repeat(32), probeId = '2'.repeat(32), duplicateId = '3'.repeat(32);
const state = { launchMarker: identity, nativeDebugPort: 23456, targets: [{ origin }] };
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dec09-flow-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  for (const name of ['tmp', 'config']) await fs.mkdir(path.join(root, name));
  await fs.writeFile(path.join(root, 'config/config.json'), '{}');
  await fs.writeFile(path.join(root, 'tmp/manual-session.json'), JSON.stringify(state));
  return root;
}
const formConfig = { preCheckinNavigationRules: { [origin]: { expectedPath: '/daily.php',
  steps: [{ role: 'link', name: 'Daily entry' }], completedTextPattern: 'Checked in today',
  dailyUnsignedForm: { visibleSelectors: ['#form'], nonEmptyValueSelectors: ['input[name=nonce]'],
    emptyValueSelectors: ['input[name=answer]'], actionText: 'Submit' } } },
  nativeChallengePreflight: [{ url: origin + '/' }] };
function sequenceConfig(root) {
  return { automationUserDataDir: path.join(root, 'profile'), submissionJournalPath: path.join(root, 'journal.json'),
    samePageManualCheckinRules: { [origin]: { browserMode: 'native', expectedPath: '/calendar', widgetSelector: '.verification',
      responseSelector: 'input[name=response]', nativeClickChallenge: true, verificationProvider: 'auto',
      sequentialActionType: 'daily_checkin', startActionBeforeChallenge: true, siteReplaysAfterChallenge: true,
      retryRejectedVerification: true, verificationTimeoutMs: 1000 } },
    sequentialActionRules: { [origin]: { steps: [{ url: origin + '/calendar', actionType: 'daily_checkin', dailyCheckin: true,
      actionTexts: ['Check in'], actionTags: ['BUTTON'], acceptGenericCheckinState: false,
      dailyUnsignedControl: { selector: 'button.daily', textPattern: '^Check in$' },
      completedControl: { selector: 'button.daily', textPattern: '^Done$' },
      rejectionEvidence: [{ urlPath: '/attendance', methods: ['POST'], statuses: [422], verificationRequired: true,
        rejectedAny: [{ path: 'msg', equals: 'Verification required' }] }] }] } } };
}
const rejection = { submissionsFrozen: true, allRejected: true, requestFailed: false, requestCount: 1,
  rejectionCount: 1, verificationRejectionCount: 1, pendingResponseCount: 0 };

test('read-only native form inspection never follows a retained home entry', async () => {
  let navigation = 0;
  const page = { url: () => origin + '/', evaluate: async () => false,
    goto: () => { navigation++; }, getByRole: () => { navigation++; throw new Error('No navigation'); } };
  const result = await runConfiguredDailyFormCheckin(page, { origin }, { ...formConfig, checkinReadOnly: true });
  assert.equal(result.failureCode, 'daily_form_readonly_entry_required');
  assert.equal(result.actionAttempted, false); assert.equal(navigation, 0);
});

test('read-only browser error observation retains its fixed error code without recovering', async () => {
  const result = await recoverNativeErrorPage({ evaluate: async () => 'ERR_BLOCKED_BY_CLIENT',
    goto: () => assert.fail('No GET in read-only mode') }, { origin }, formConfig, { readOnly: true });
  assert.deepEqual(result, { attempted: false, recovered: false, outcome: 'readonly_observation', errorCode: 'ERR_BLOCKED_BY_CLIENT' });
  assert.deepEqual(await recoverNativeErrorPage({ evaluate: async () => 'ERR_BLOCKED_BY_CLIENT',
    goto: () => assert.fail('No GET in read-only config') }, { origin }, { ...formConfig, checkinReadOnly: true }), result);
});

test('later observations preserve the first actual browser recovery and discard unreviewed data', () => {
  const first = { attempted: true, recovered: true, outcome: 'entry_restored', errorCode: 'ERR_BLOCKED_BY_CLIENT', unreviewed: 'PRIVATE' };
  const later = { attempted: true, recovered: false, outcome: 'already_attempted', errorCode: 'ERR_CONNECTION_RESET' };
  const merged = mergeNativeErrorRecovery(first, later);
  assert.equal(merged.recovered, true); assert.equal(merged.outcome, 'entry_restored');
  assert.equal(merged.errorCode, 'ERR_BLOCKED_BY_CLIENT');
  assert.deepEqual(merged.latestObservation, later);
  assert.deepEqual(mergeNativeErrorRecovery(merged, null), merged);
  assert.equal(mergeNativeErrorRecovery(merged, { attempted: false, recovered: false, outcome: 'readonly_observation' }).outcome, 'entry_restored');
  assert.doesNotMatch(JSON.stringify(merged), /PRIVATE|unreviewed/);
});

test('a blocked action request remains protected and records only fixed request categories', async () => {
  let handler, blocked = 0;
  const page = { route: async (_matcher, callback) => { handler = callback; }, unroute: async () => {} };
  const guard = await guardPageSubmissions(page, { origin, submissionPaths: ['/attendance'] }, null, { readOnly: true });
  await handler({ request: () => ({ url: () => origin + '/attendance?secret=PRIVATE', method: () => 'POST',
    resourceType: () => 'document', isNavigationRequest: () => true }),
    abort: async () => blocked++, continue: () => assert.fail('Keep POST blocked') });
  const diagnostics = guard.diagnostics();
  assert.equal(blocked, 1); assert.equal(diagnostics.documentBlockedCount, 1);
  assert.deepEqual(diagnostics.lastBlockedRequest, { method: 'POST', resourceType: 'document', navigation: true,
    endpointKind: 'configured_submission', reason: 'read_only' });
  assert.deepEqual(sanitizeSubmissionDiagnostics({ submissionGuard: diagnostics }).submissionGuard, diagnostics);
  assert.doesNotMatch(JSON.stringify(diagnostics), /PRIVATE|secret|attendance|checkin.example/);
  await guard.stop();
});

for (const spent of ['unused', 'click', 'failure', 'timeout']) test(`retry reservation respects the durable native verification budget: ${spent}`, async t => {
  const root = await fixture(t), config = sequenceConfig(root), scope = createSubmissionScope(config.submissionJournalPath, target, config);
  const details = { ruleKey: nativeReplayChallengeKey(target, config), documentStartedAt: Date.now() - 10000 };
  await scope.begin(); await scope.bindNativeChallengeDocument(details);
  if (spent === 'click') assert.equal(await scope.reserveNativeChallengeClick(details), true);
  if (spent === 'failure' || spent === 'timeout') await scope.finishNativeChallengeAttempt(details,
    spent === 'failure' ? 'challenge_verification_failed' : 'challenge_wait_timeout');
  const retry = () => scope.beginAfterRejectedSequentialVerification(dailyReadinessEvidence(target, config),
    sequentialVerificationRecoveryKey(target, config), rejection);
  if (spent === 'unused') {
    await retry(); assert.equal((await readSubmissionJournal(config.submissionJournalPath)).entries.length, 2);
    await assert.rejects(retry());
  } else {
    await assert.rejects(retry());
    const journal = await readSubmissionJournal(config.submissionJournalPath);
    assert.equal(journal.entries.length, 1); assert.equal(journal.entries[0].state, 'intent');
    const reconnect = createSubmissionScope(config.submissionJournalPath, target, config);
    assert.equal(await reconnect.nativeChallengeMayContinue(details), false);
    assert.equal(await reconnect.reserveNativeChallengeClick(details), false);
  }
});

const record = { version: 1, identity, port: state.nativeDebugPort, origin, targetId: probeId, retainedTargetId: parentId,
  createdAt: base.toISOString(), expiresAt: new Date(base.getTime() + 60000).toISOString() };
const tabs = [{ type: 'page', id: parentId, url: origin + '/calendar' }, { type: 'page', id: probeId, url: origin + '/calendar' }];
test('only an exact live session-bound passive target can be excluded', () => {
  assert.deepEqual([...passiveTargetIds([record], tabs, state, identity, base)], [probeId]);
  for (const change of [{ identity: 'b'.repeat(32) }, { port: 34567 }, { retainedTargetId: duplicateId },
    { targetId: parentId }, { expiresAt: base.toISOString() },
    { expiresAt: new Date(base.getTime() + 60001).toISOString() }, { createdAt: new Date(base.getTime() + 1).toISOString() },
    { origin: 'https://other.example' }]) {
    assert.equal(passiveTargetIds([{ ...record, ...change }], tabs, state, identity, base).size, 0);
  }
  assert.equal(passiveTargetIds([record], tabs.slice(1), state, identity, base).size, 0);
  assert.equal(passiveTargetIds([record], tabs, { ...state, launchMarker: 'b'.repeat(32) }, identity, base).size, 0);
});

test('manual presence ignores registered passive tabs but still counts a genuine duplicate page', async t => {
  const root = await fixture(t);
  await fs.mkdir(path.join(root, 'tmp/passive-targets'));
  await fs.writeFile(path.join(root, `tmp/passive-targets/${probeId}.json`), JSON.stringify(record));
  let inventory = [...tabs];
  const inspect = () => inspectManualSessionPresence(root, 'ordinary', identity, { now: base,
    fetchImpl: async () => ({ ok: true, json: async () => inventory }) });
  assert.deepEqual(await inspect(), { counts: [1], reason: 'ready' });
  inventory.push({ type: 'page', id: duplicateId, url: origin + '/calendar' });
  assert.deepEqual(await inspect(), { counts: [2], reason: 'ready' });
  inventory = inventory.filter(tab => tab.id !== parentId);
  assert.deepEqual(await inspect(), { counts: [2], reason: 'ready' });
  await fs.writeFile(path.join(root, `tmp/passive-targets/${probeId}.json`), 'invalid');
  assert.deepEqual(await inspect(), { counts: [2], reason: 'ready' });
});

test('an exhausted verification budget has a clear manual handoff reason', () => {
  assert.match(resultDisplayReason({ failureCode: 'submission_quarantined', reason: '保留提交保护',
    submissionObservation: { failureCode: 'same_page_verification_budget_exhausted', readiness: { widgetPresent: false } } }), /额度已用完.*未再次提交/);
});

const browserFixture = { skip: process.env.CHECKIN_BROWSER_FIXTURES !== '1', timeout: 30000 };
test('offline Edge read-only form inspection preserves the original document and never submits', browserFixture, async t => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true }); t.after(() => browser.close());
  const page = await browser.newPage(); let requests = 0;
  await page.route('**/*', route => {
    requests++;
    return route.fulfill({ contentType: 'text/html', body: `<a href='/logout.php'>Logout</a>
      <form id='form' method='post'><input name='nonce' value='fixture'><input name='answer'><button>Submit</button></form>` });
  });
  await page.goto(origin + '/daily.php');
  const document = await page.evaluate(() => performance.timeOrigin);
  const result = await runConfiguredDailyFormCheckin(page, { origin }, { ...formConfig, checkinReadOnly: true }, { waitMs: 0 });
  assert.equal(result.status, 'not_signed', JSON.stringify(result));
  assert.equal(requests, 1); assert.equal(await page.evaluate(() => performance.timeOrigin), document);
  assert.equal(result.formDiagnostics.submitted, false);
});

test('offline Edge retains the rejected intent after one failed checkbox without a second check-in submit', browserFixture, async t => {
  const root = await fixture(t), config = sequenceConfig(root);
  const browser = await chromium.launch({ channel: 'msedge', headless: true }); t.after(() => browser.close());
  const page = await browser.newPage(); let submissions = 0, clicks = 0, routed = false;
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: `<button class='daily'>Check in</button>
    <script>document.querySelector('button').onclick=async()=>{await fetch('/attendance',{method:'POST'});
      const w=document.createElement('div');w.className='verification';w.textContent='Verify';document.body.append(w)};</script>` }));
  await page.goto(origin + '/calendar');
  const options = { waitMs: 10000, dismiss: async () => {},
    readReady: async (...args) => {
      if (!routed) { routed = true; await page.route(origin + '/attendance', route => {
        submissions++; return route.fulfill({ status: 422, json: { msg: 'Verification required' } });
      }); }
      const value = await readSamePageReadiness(...args);
      return { ...value, verificationProvider: value.widgetPresent ? 'cloudflare' : 'unknown' };
    },
    advanceChallenge: async (_page, _origin, { beforeClick }) => {
      assert.equal(await beforeClick(), true); clicks++;
      await page.evaluate(() => document.querySelector('.verification').remove());
      return { clicked: true, outcome: 'challenge_verification_failed' };
    } };
  const result = await continueNativeSamePage(page, { origin }, config, options);
  assert.equal(submissions, 1); assert.equal(clicks, 1);
  assert.equal(result.actionResults[0].verificationRecoveryDiagnostics?.outcome, 'challenge_budget_exhausted', JSON.stringify(result));
  assert.equal(result.actionResults[0].submissionObservation.failureCode, 'same_page_verification_budget_exhausted');
  await continueNativeSamePage(page, { origin }, config, { ...options, waitMs: 500, readOnly: true, continuationOnly: true });
  await continueNativeSamePage(page, { origin }, config, { ...options, waitMs: 500 });
  assert.equal(submissions, 1); assert.equal(clicks, 1);
  assert.equal((await readSubmissionJournal(config.submissionJournalPath)).entries.length, 1);
});

test('offline Edge passive target registration binds browser inventory and unregisters on completion', browserFixture, async t => {
  const root = await fixture(t), browser = await chromium.launch({ channel: 'msedge', headless: true }); t.after(() => browser.close());
  const context = await browser.newContext(), page = await context.newPage(), probe = await context.newPage();
  await context.route('**/*', route => route.fulfill({ contentType: 'text/html', body: 'Calendar fixture' }));
  await page.goto(origin + '/calendar');
  const session = await context.newCDPSession(page);
  const inventory = async () => (await session.send('Target.getTargets')).targetInfos.map(info => ({
    type: info.type, id: info.targetId, url: info.url,
  }));
  const remove = await registerPassiveTarget(context, page, probe, origin, { root, now: base,
    fetchImpl: async () => ({ ok: true, json: inventory }) });
  await probe.goto(origin + '/calendar');
  assert.equal((await readPassiveTargetIds(root, await inventory(), state, identity, base)).size, 1);
  await remove();
  assert.equal((await readPassiveTargetIds(root, await inventory(), state, identity, base)).size, 0);
  await session.detach();
});
