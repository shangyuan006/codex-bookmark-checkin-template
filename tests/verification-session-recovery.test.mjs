import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { recoverVerificationSession } from '../src/verification-session-recovery.mjs';
import { verificationSessionRecoveryPolicy } from '../src/unsigned-recovery.mjs';
import { createSubmissionScope, readSubmissionJournal } from '../src/submission-guard.mjs';
import { dailyReadinessEvidence } from '../src/checkin-evidence.mjs';
import { nativeReplayChallengeKey } from '../src/sequential-verification-recovery.mjs';
import { validateRuntimeConfig } from '../src/runtime-config.mjs';
import { acquireRunLock, releaseRunLock } from '../src/run-lock.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const origin = 'https://recovery.example', target = { origin, actionType: 'daily_checkin' };
const at = new Date('2026-12-13T04:00:00Z'), accountFingerprint = 'a'.repeat(64);
const unsigned = config => ({ ...dailyReadinessEvidence(target, config, { source: 'status_endpoint', now: at }),
  accountFingerprint, businessDate: '2026-12-13', passiveReader: 'piggo_calendar', passiveObservedAt: at.toISOString(),
  passiveDocumentStartedAt: at.getTime() - 100, submissionAttempted: false });
const rejection = { submissionRequestCount: 1, submissionResponseCount: 1, submissionRejectedCount: 1,
  submissionVerificationRequiredCount: 1, submissionPendingResponseCount: 0, submissionResponseStatus: 422,
  sameOriginWriteRequestCount: 1, sameOriginWriteResponseCount: 1 };

async function fixture(t, scenario = 'old_page') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'verification-session-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = { submissionJournalPath: path.join(root, 'journal.json'), automationUserDataDir: path.join(root, 'profile'),
    piggoCalendarRules: { [origin]: { enabled: true } },
    unsignedSubmissionRecoveryRules: { [origin]: { enabled: true, reader: 'piggo_calendar', actionType: target.actionType } },
    samePageManualCheckinRules: { [origin]: { browserMode: 'native', expectedPath: '/calendar',
      sequentialActionType: target.actionType, widgetSelector: '.verification', responseSelector: 'input[name=response]',
      verificationProvider: 'auto', nativeClickChallenge: true, startActionBeforeChallenge: true, siteReplaysAfterChallenge: true,
      verificationSessionRecovery: { enabled: true, minDocumentAgeMs: 300000 } } },
    sequentialActionRules: { [origin]: { steps: [{ url: origin + '/calendar', actionType: target.actionType,
      actionTexts: ['Check in'], actionTags: ['BUTTON'], dailyCheckin: true,
      rejectionEvidence: [{ urlPath: '/attendance', methods: ['POST'], statuses: [422], verificationRequired: true,
        rejectedAny: [{ path: 'msg', equals: 'verification required' }] }] }] } } };
  const page = { documentStartedAt: at.getTime() - 600000, visits: 0, routes: [],
    url: () => origin + '/calendar', evaluate: async () => page.documentStartedAt,
    route: async (match, handler) => page.routes.push({ match, handler }),
    unroute: async (match, handler) => { page.routes = page.routes.filter(value => value.match !== match || value.handler !== handler); },
    goto: async url => {
      assert.equal(url, origin + '/calendar'); page.visits++;
      if (scenario === 'get_failed') throw Error('private failure');
      page.documentStartedAt = at.getTime() - 500;
    }, waitForLoadState: async () => {},
  };
  let clock = new Date(at.getTime() - 10000);
  const scope = createSubmissionScope(config.submissionJournalPath, target, config, { now: () => clock });
  const details = { ruleKey: nativeReplayChallengeKey(target, config), documentStartedAt: page.documentStartedAt, accountFingerprint };
  if (scenario.startsWith('pending_')) {
    await scope.begin({ accountFingerprint }); await scope.bindNativeChallengeDocument(details);
    if (scenario === 'pending_clicked') await scope.reserveNativeChallengeClick(details);
    if (scenario !== 'pending_active') await scope.finishNativeChallengeAttempt(details, 'challenge_verification_failed');
    await scope.observe({ status: 'unconfirmed', submissionDiagnostics: rejection });
    if (scenario === 'pending_unknown') await scope.observe({ status: 'unconfirmed', submissionDiagnostics: {
      ...rejection, submissionRequestCount: 2, submissionPendingResponseCount: 1, sameOriginWriteRequestCount: 2 } });
  }
  clock = at;
  const ready = { widgetPresent: false, responseReady: false, verificationLoadFailed: false, verificationStage: 'absent', buttonReady: true };
  const options = { allowed: true, scope, calendar: unsigned(config), now: () => at,
    delay: async () => {}, readReady: async () => ready, readCalendar: async () => unsigned(config) };
  return { root, config, page, scope, details, ready, options,
    run: () => recoverVerificationSession(page, target, config, options) };
}

test('refresh policy requires the reviewed private calendar and native replay contract', async t => {
  const f = await fixture(t);
  assert.equal(verificationSessionRecoveryPolicy(target, f.config).minDocumentAgeMs, 300000);
  const { submissionJournalPath: _journal, ...fileConfig } = f.config;
  assert.deepEqual(validateRuntimeConfig(fileConfig, { strictUnknown: true }), { ok: true, issues: [] });
  for (const mutate of [value => value.samePageManualCheckinRules[origin].verificationSessionRecovery.minDocumentAgeMs = 1000,
    value => value.samePageManualCheckinRules[origin].verificationProvider = 'aliyun',
    value => value.sequentialActionRules[origin].steps[0].rejectionEvidence = [],
    value => value.unsignedSubmissionRecoveryRules = {},
    value => value.sequentialActionRules[origin].steps[0].url += '?x=1']) {
    const changed = structuredClone(f.config); mutate(changed);
    assert.throws(() => verificationSessionRecoveryPolicy(target, changed));
  }
});

test('an old unsigned document gets one durable GET preparation and never clicks or releases an intent', async t => {
  const f = await fixture(t), result = await f.run();
  assert.equal(result.recovered, true); assert.equal(result.outcome, 'reloaded'); assert.equal(f.page.visits, 1);
  assert.equal((await readSubmissionJournal(f.config.submissionJournalPath)).entries.length, 0);
  assert.equal(f.page.routes.length, 0);
  f.page.documentStartedAt = at.getTime() - 600001;
  const repeated = await f.run();
  assert.equal(repeated.outcome, 'already_reserved'); assert.equal(repeated.attempted, false); assert.equal(f.page.visits, 1);
  const saved = await fs.readFile(path.join(f.root, 'verification-session-recovery.json'), 'utf8');
  assert.doesNotMatch(saved, /recovery\.example|aaaaaaaa|calendar/);
});

for (const scenario of ['not_explicit', 'young_page', 'wrong_account', 'stale_proof', 'active_widget', 'response_ready',
  'unknown_widget', 'pending_active', 'pending_clicked', 'pending_unknown']) {
  test(`unsafe verification session preparation stays blocked: ${scenario}`, async t => {
    const f = await fixture(t, scenario);
    if (scenario === 'not_explicit') f.options.allowed = false;
    if (scenario === 'young_page') f.page.documentStartedAt = at.getTime() - 1000;
    if (scenario === 'wrong_account') f.options.readCalendar = async () => ({ ...unsigned(f.config), accountFingerprint: 'b'.repeat(64) });
    if (scenario === 'stale_proof') f.options.calendar.evidence.confirmedAt = new Date(at.getTime() - 31000).toISOString();
    if (scenario === 'active_widget') Object.assign(f.ready, { widgetPresent: true, verificationStage: 'checking' });
    if (scenario === 'unknown_widget') Object.assign(f.ready, { widgetPresent: true, verificationStage: 'visible_unknown' });
    if (scenario === 'response_ready') f.ready.responseReady = true;
    const before = await readSubmissionJournal(f.config.submissionJournalPath);
    await f.run();
    assert.equal(f.page.visits, 0); assert.equal(f.page.routes.length, 0);
    assert.deepEqual(await readSubmissionJournal(f.config.submissionJournalPath), before);
  });
}

test('a late write or journal change invalidates preparation without consuming the refresh budget', async t => {
  for (const change of ['write', 'journal']) {
    const f = await fixture(t);
    f.options.delay = async () => {
      if (change === 'journal') await f.scope.begin({ accountFingerprint });
      else await f.page.routes[0].handler({ request: () => ({ method: () => 'POST' }), abort: async () => {} });
    };
    const result = await f.run();
    assert.equal(result.attempted, false); assert.equal(f.page.visits, 0); assert.equal(f.page.routes.length, 0);
    await assert.rejects(fs.access(path.join(f.root, 'verification-session-recovery.json')), { code: 'ENOENT' });
  }
});

test('a failed GET consumes its one preparation without releasing the journal', async t => {
  const f = await fixture(t, 'get_failed'), result = await f.run();
  assert.equal(result.outcome, 'reload_failed'); assert.equal(result.recovered, false); assert.equal(result.attempted, true);
  assert.equal((await f.run()).outcome, 'already_reserved'); assert.equal(f.page.visits, 1);
});

for (const other of [{ origin: 'https://other.example' }, { accountKey: 'another' },
  { actionType: 'another_action' }, { priorCycle: true }]) {
  test(`unrelated journal updates do not cancel preparation: ${JSON.stringify(other)}`, async t => {
    const f = await fixture(t);
    const otherScope = createSubmissionScope(f.config.submissionJournalPath, { ...target, ...other }, f.config,
      { now: () => other.priorCycle ? new Date(at.getTime() - 86400000) : at });
    await otherScope.begin();
    f.options.delay = () => otherScope.observe({ status: 'interactive_challenge' });
    assert.equal((await f.run()).outcome, 'reloaded');
    assert.equal(f.page.visits, 1);
    const journal = await readSubmissionJournal(f.config.submissionJournalPath);
    assert.equal(journal.entries.length, 1);
    assert.equal(journal.entries[0].state, 'uncertain');
  });
}

test('journal lock contention cannot reserve a budget or reload a document', async t => {
  const f = await fixture(t), lease = await acquireRunLock(f.config.submissionJournalPath + '.lock');
  try {
    assert.equal((await f.run()).attempted, false);
    assert.equal(f.page.visits, 0);
    await assert.rejects(fs.access(path.join(f.root, 'verification-session-recovery.json')), { code: 'ENOENT' });
  } finally { await releaseRunLock(lease); }
  assert.equal((await f.run()).outcome, 'reloaded');
});

test('competing preparations can consume the durable budget at most once', async t => {
  const f = await fixture(t);
  const results = await Promise.all([f.run(), f.run()]);
  assert.equal(results.filter(result => result.attempted).length, 1);
  assert.equal(f.page.visits, 1);
  assert.equal(JSON.parse(await fs.readFile(path.join(f.root, 'verification-session-recovery.json'))).entries.length, 1);
  assert.equal(f.page.routes.length, 0);
});

test('separate processes cannot renew the same session preparation budget', async t => {
  const f = await fixture(t);
  const source = `
    import { recoverVerificationSession } from './src/verification-session-recovery.mjs';
    const { config, calendar, target, at } = JSON.parse(process.argv[1]);
    let documentStartedAt = Date.parse(at) - 600000;
    const ready = { widgetPresent: false, responseReady: false, verificationLoadFailed: false, verificationStage: 'absent' };
    const page = { url: () => target.origin + '/calendar', evaluate: async () => documentStartedAt,
      route: async () => {}, unroute: async () => {}, waitForLoadState: async () => {},
      goto: async () => { documentStartedAt = Date.parse(at) - 500; } };
    const result = await recoverVerificationSession(page, target, config, {
      allowed: true, calendar, now: () => new Date(at), delay: async () => {},
      readReady: async () => ready, readCalendar: async () => calendar,
    });
    process.stdout.write(JSON.stringify(result));
  `;
  const args = JSON.stringify({ config: f.config, calendar: f.options.calendar, target, at: at.toISOString() });
  const results = await Promise.all([0, 1].map(async () => JSON.parse((await promisify(execFile)(process.execPath,
    ['--input-type=module', '-e', source, args], { windowsHide: true })).stdout)));
  assert.equal(results.filter(result => result.attempted).length, 1);
  const saved = JSON.parse(await fs.readFile(path.join(f.root, 'verification-session-recovery.json')));
  assert.equal(saved.entries.length, 1);
  assert.equal((await f.run()).outcome, 'already_reserved');
});

const budgetEntry = i => ({ key: i.toString(16).padStart(64, '0'), reservedAt: at.toISOString(),
  documentStartedAt: at.getTime() - 600000 });
for (const invalid of [null, { version: 2, entries: [] }, { version: 1, entries: [null] },
  { version: 1, entries: [{ ...budgetEntry(1), key: 'bad' }] },
  { version: 1, entries: [{ ...budgetEntry(1), reservedAt: 'bad' }] },
  { version: 1, entries: [{ ...budgetEntry(1), documentStartedAt: at.getTime() + 1 }] },
  { version: 1, entries: [budgetEntry(1), budgetEntry(1)] },
  { version: 1, entries: Array.from({ length: 2049 }, (_, i) => budgetEntry(i)) }]) {
  test(`invalid session budget fails closed: ${invalid === null ? 'null' : JSON.stringify(invalid).slice(0, 100)}`, async t => {
    const f = await fixture(t), file = path.join(f.root, 'verification-session-recovery.json');
    const source = JSON.stringify(invalid); await fs.writeFile(file, source);
    assert.equal((await f.run()).outcome, 'preparation_failed');
    assert.equal(f.page.visits, 0); assert.equal(await fs.readFile(file, 'utf8'), source);
  });
}

test('session budget capacity preserves live reservations and prunes only expired entries', async t => {
  const f = await fixture(t), file = path.join(f.root, 'verification-session-recovery.json');
  const entries = Array.from({ length: 2048 }, (_, i) => budgetEntry(i));
  await fs.writeFile(file, JSON.stringify({ version: 1, entries }));
  assert.equal((await f.run()).outcome, 'budget_full'); assert.equal(f.page.visits, 0);
  assert.deepEqual(JSON.parse(await fs.readFile(file)).entries, entries);
  entries[0].reservedAt = new Date(at.getTime() - 31 * 86400000).toISOString();
  entries[0].documentStartedAt = Date.parse(entries[0].reservedAt) - 1;
  await fs.writeFile(file, JSON.stringify({ version: 1, entries }));
  assert.equal((await f.run()).outcome, 'reloaded');
  const saved = JSON.parse(await fs.readFile(file)).entries;
  assert.equal(saved.length, 2048);
  assert.deepEqual(saved.slice(0, -1), entries.slice(1));
});

test('a no-click terminal attempt can recover once, but its replacement cannot renew an actual click budget', async t => {
  const f = await fixture(t, 'pending_rejected'), before = await readSubmissionJournal(f.config.submissionJournalPath);
  const result = await f.run(); assert.equal(result.recovered, true);
  assert.deepEqual(await readSubmissionJournal(f.config.submissionJournalPath), before);
  const restarted = createSubmissionScope(f.config.submissionJournalPath, target, f.config, { now: () => at });
  await restarted.reserveUnsignedRecovery(result.calendar, { documentStartedAt: f.page.documentStartedAt });
  const details = { ...f.details, documentStartedAt: f.page.documentStartedAt };
  await restarted.bindNativeChallengeDocument(details);
  assert.equal(await restarted.nativeChallengeMayContinue(details), true);
  assert.equal(await restarted.reserveNativeChallengeClick(details), true);
  assert.equal(await restarted.reserveNativeChallengeClick(details), false);
  await restarted.finishNativeChallengeAttempt(details, 'challenge_checkbox_clicked');
  assert.equal(await restarted.nativeChallengeMayContinue(details), false);
  const saved = await readSubmissionJournal(f.config.submissionJournalPath);
  assert.equal(saved.entries.length, 2); assert.equal(saved.entries[0].state, 'uncertain');
  assert.equal(saved.entries[1].unsignedRecovery.originalOutcome, 'unknown');
});

test('even a refreshed replacement with no click cannot renew its own ended attempt', async t => {
  const f = await fixture(t, 'pending_rejected'), result = await f.run();
  const restarted = createSubmissionScope(f.config.submissionJournalPath, target, f.config, { now: () => at });
  await restarted.reserveUnsignedRecovery(result.calendar, { documentStartedAt: f.page.documentStartedAt });
  const details = { ...f.details, documentStartedAt: f.page.documentStartedAt };
  await restarted.bindNativeChallengeDocument(details);
  await restarted.finishNativeChallengeAttempt(details, 'challenge_verification_failed');
  assert.equal(await restarted.reserveNativeChallengeClick(details), false);
});
