import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { mergeManualSessionDiagnostics, sanitizeManualSessionDiagnostics, manualObservationKey } from '../src/manual-session-diagnostics.mjs';
import { continueControlledManualSession } from '../src/manual-native-continuation.mjs';
import { sanitizeForPersistence } from '../src/logger.mjs';
import { createSubmissionScope, reconcileSubmissionResult } from '../src/submission-guard.mjs';
import { resultDisplayReason } from '../src/result-presentation.mjs';
import { bindSuccessEvidence, successEvidence } from '../src/checkin-evidence.mjs';
import { readPiggoCalendarState, piggoAccountFingerprint } from '../src/piggo-calendar.mjs';
import { continueNativeSamePage } from '../src/same-page-sequential.mjs';
import { sanitizeSubmissionDiagnostics } from '../src/sequential-click-diagnostics.mjs';

const origin = 'https://calendar.example', target = { origin, actionType: 'daily_checkin' };
const initial = new Date('2026-11-28T01:43:00Z');
const click = { phase: 'completed', outcome: 'click_returned', dispatchInvoked: true, elapsedMs: 525,
  startedAt: initial.toISOString() };
const rejection = { status: 'needs_attention', failureCode: 'submission_quarantined',
  submissionObservation: { status: 'unconfirmed', failureCode: 'same_page_aliyun_verification_required' },
  submissionDiagnostics: { action: click, submissionRequestCount: 1, submissionResponseCount: 1,
    submissionResponseStatus: 422, submissionRejectedCount: 1, submissionVerificationRequiredCount: 1,
    firstSubmissionRequestAt: new Date(initial.getTime() + 1000).toISOString(),
    verification: { provider: 'aliyun', widgetStage: 'awaiting_drag', privateValue: 'PRIVATE_VALUE' } } };

test('session history retains the dispatched request and rejection across zero-count reconnects and late success', () => {
  let history = mergeManualSessionDiagnostics(null, rejection, initial);
  const first = structuredClone(history.events[0]);
  history = mergeManualSessionDiagnostics(history, { status: 'needs_attention', failureCode: 'submission_quarantined',
    submissionDiagnostics: { submissionRequestCount: 0, submissionResponseCount: 0,
      verification: { provider: 'aliyun', widgetStage: 'absent' } } }, new Date(initial.getTime() + 60000));
  history = mergeManualSessionDiagnostics(history, { status: 'needs_attention', failureCode: 'submission_quarantined',
    submissionDiagnostics: { submissionRequestCount: 0, submissionResponseCount: 1, submissionResponseStatus: 200,
      lastSubmissionResponseAt: '2026-11-28T02:14:50Z' } }, new Date('2026-11-28T02:14:55Z'));
  history = mergeManualSessionDiagnostics(history, { status: 'already_signed',
    evidence: { source: 'status_endpoint', confirmedAt: '2026-11-28T02:14:58Z' } }, new Date('2026-11-28T02:15:00Z'),
  { completionConfirmed: true });
  assert.deepEqual(history.events[0], first);
  assert.equal(first.at, '2026-11-28T01:43:01.000Z');
  assert.equal(first.submissionResponseStatus, 422);
  const late = history.events.find(e => e.submissionResponseStatus === 200);
  assert.equal(late.at, '2026-11-28T02:14:50.000Z');
  assert.equal(late.submissionRequestCount, 0, 'a late response does not invent a newly observed request');
  assert.equal(history.events.at(-1).kind, 'completion');
  assert.equal(history.events.at(-1).at, '2026-11-28T02:14:58.000Z');
  assert.doesNotMatch(JSON.stringify(history), /PRIVATE_VALUE|privateValue/);
  const safe = sanitizeForPersistence({ sessionDiagnostics: { ...history, unreviewed: 'PRIVATE_VALUE',
    events: [...history.events, { kind: 'raw_body', at: initial.toISOString(), body: 'PRIVATE_VALUE' }] } });
  assert.deepEqual(safe.sessionDiagnostics, history);
  const unbound = mergeManualSessionDiagnostics(null, { status: 'signed', evidence: { source: 'page_text' } });
  assert.equal(unbound.events.some(event => event.kind === 'completion'), false);
});

test('session history keeps the initial evidence bounded and excludes changing polling clocks', () => {
  let history = mergeManualSessionDiagnostics(null, rejection, initial);
  for (let i = 0; i < 100; i++) history = mergeManualSessionDiagnostics(history, { status: i % 2 ? 'unconfirmed' : 'needs_attention' },
    new Date(initial.getTime() + i * 1000));
  assert.equal(history.events.length, 64);
  assert.equal(history.events[0].submissionResponseStatus, 422);
  const left = { ...rejection, sessionDiagnostics: history };
  const right = structuredClone(left);
  right.submissionDiagnostics.action.elapsedMs += 100;
  right.submissionDiagnostics.action.startedAt = '2026-11-28T02:00:00Z';
  right.submissionDiagnostics.firstSubmissionRequestAt = '2026-11-28T02:00:01Z';
  assert.equal(manualObservationKey([left]), manualObservationKey([right]));
  right.submissionDiagnostics.submissionResponseStatus = 403;
  assert.notEqual(manualObservationKey([left]), manualObservationKey([right]));
  assert.equal(sanitizeManualSessionDiagnostics({ events: [] }), null);
});

test('verification transitions within one helper survive the following observer reconnect', () => {
  const history = mergeManualSessionDiagnostics(null, { status: 'unconfirmed', submissionDiagnostics: {
    verification: { provider: 'aliyun', startedAt: initial.toISOString(), widgetStage: 'rejected', events: [
      { kind: 'widget_awaiting_drag', elapsedMs: 100 }, { kind: 'widget_checking', elapsedMs: 200 },
      { kind: 'widget_rejected', elapsedMs: 300 },
    ] },
  } }, initial);
  const after = mergeManualSessionDiagnostics(history, { status: 'unconfirmed', submissionDiagnostics: {
    verification: { provider: 'aliyun', startedAt: new Date(initial.getTime() + 1000).toISOString(),
      widgetStage: 'rejected', events: [{ kind: 'widget_rejected', elapsedMs: 0 }] },
  } }, new Date(initial.getTime() + 1000));
  const events = after.events.filter(e => e.kind === 'verification');
  assert.deepEqual(events.map(e => e.verificationStage), ['awaiting_drag', 'checking', 'rejected']);
  assert.equal(events[2].at, '2026-11-28T01:43:00.300Z');
});

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'manual-observation-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  for (const dir of ['tmp', 'config', 'logs']) await fs.mkdir(path.join(root, dir));
  const config = { automationUserDataDir: path.join(root, 'data/profile'), submissionJournalPath: path.join(root, 'journal.json'),
    bookmarksPath: path.join(root, 'Bookmarks'), mobileFolderNames: ['Container'], targetFolderNames: ['Daily'],
    nativeChallengePreflight: [{ url: origin + '/', action: { actionTexts: ['Check in'], completedTexts: ['Done'] } }] };
  await fs.writeFile(config.bookmarksPath, JSON.stringify({ roots: { synced: { type: 'folder', name: 'Container', children: [
    { type: 'folder', name: 'Daily', children: [{ type: 'url', name: 'Fixture', url: origin + '/calendar' }] },
  ] } } }));
  await fs.writeFile(path.join(root, 'config/config.json'), JSON.stringify(config));
  const state = { mode: 'native', controlledCheckin: true, windowReady: true, profile: config.automationUserDataDir,
    nativeDebugPort: 23456, launchMarker: 'a'.repeat(32), targetCount: 1, targets: [{ origin }] };
  return { root, config, state };
}

test('unchanged observer passes retain history without rewriting a report for elapsed time', async t => {
  const f = await fixture(t); let elapsed = 100;
  const inspect = async () => ({ ...rejection, submissionDiagnostics: { ...rejection.submissionDiagnostics,
    action: { ...click, elapsedMs: elapsed++ }, verification: { provider: 'aliyun', widgetStage: 'awaiting_drag',
      events: [{ kind: 'widget_awaiting_drag', elapsedMs: elapsed++ }] } } });
  await continueControlledManualSession(f.root, f.config, f.state, { inspect });
  const reports = await fs.readdir(path.join(f.root, 'logs'));
  const reportPath = path.join(f.root, 'logs', reports[0], 'result.json');
  const before = await fs.readFile(reportPath, 'utf8');
  await continueControlledManualSession(f.root, f.config, f.state, { readyOnly: true, inspect });
  assert.deepEqual(await fs.readdir(path.join(f.root, 'logs')), reports);
  assert.equal(await fs.readFile(reportPath, 'utf8'), before);
  const saved = JSON.parse(await fs.readFile(path.join(f.root, 'tmp/manual-continuation-progress.json'), 'utf8'));
  assert.equal(saved.results[0].sessionDiagnostics.events.filter(e => e.kind === 'submission').length, 1);
  await continueControlledManualSession(f.root, f.config, { ...f.state, launchMarker: 'b'.repeat(32) }, {
    readyOnly: true, inspect: async () => ({ status: 'unconfirmed' }),
  });
  const other = JSON.parse(await fs.readFile(path.join(f.root, 'tmp/manual-continuation-progress.json'), 'utf8'));
  assert.equal(other.results[0].sessionDiagnostics.events.some(e => e.kind === 'submission'), false);
});

test('pending same-page observers compare persisted diagnostics and retain their submission guard', async t => {
  const f = await fixture(t), scope = createSubmissionScope(f.config.submissionJournalPath, target, f.config);
  await scope.begin();
  let transient = 0, stage = 'absent', responseStatus;
  const inspect = async (_target, rule) => {
    if (transient) assert.equal(rule.mode, 'verify-checkin');
    const pending = { status: 'needs_attention', failureCode: 'submission_quarantined',
      actionType: 'daily_checkin', actionAttempted: true, submissionAttempted: true,
      submissionDiagnostics: { clickOutcome: 'existing_intent', submissionRequestCount: 0,
        submissionResponseCount: responseStatus ? 1 : 0, ...(responseStatus ? { submissionResponseStatus: responseStatus } : {}),
        ignoredTransientCounter: transient++, verification: { provider: 'aliyun', widgetStage: stage,
          ignoredTransientCounter: transient, startedAt: new Date().toISOString() } } };
    return { ...pending, actionResults: [pending], requiredActionTypes: ['daily_checkin'] };
  };
  await continueControlledManualSession(f.root, f.config, f.state, { inspect });
  const initialReports = await fs.readdir(path.join(f.root, 'logs'));
  for (let i = 0; i < 5; i++) await continueControlledManualSession(f.root, f.config, f.state, { readyOnly: true, inspect });
  assert.deepEqual(await fs.readdir(path.join(f.root, 'logs')), initialReports);
  const saved = JSON.parse(await fs.readFile(path.join(f.root, 'tmp/manual-continuation-progress.json'), 'utf8'));
  assert.equal(saved.results[0].submissionDiagnostics.clickOutcome, 'existing_intent');
  assert.equal(saved.results[0].actionResults[0].submissionDiagnostics.clickOutcome, 'existing_intent');
  assert.doesNotMatch(JSON.stringify(saved), /ignoredTransientCounter/);
  stage = 'checking';
  await new Promise(resolve => setTimeout(resolve, 1050));
  await continueControlledManualSession(f.root, f.config, f.state, { readyOnly: true, inspect });
  assert.equal((await fs.readdir(path.join(f.root, 'logs'))).length, initialReports.length + 1);
  responseStatus = 422;
  await new Promise(resolve => setTimeout(resolve, 1050));
  await continueControlledManualSession(f.root, f.config, f.state, { readyOnly: true, inspect });
  assert.equal((await fs.readdir(path.join(f.root, 'logs'))).length, initialReports.length + 2);
  assert.equal((await scope.pending()).length, 1);
  await assert.rejects(createSubmissionScope(f.config.submissionJournalPath, target, f.config).begin());
});

test('persisted click outcomes retain known waiting phases and discard arbitrary values', () => {
  for (const clickOutcome of ['existing_intent', 'not_dispatched', 'in_progress']) {
    assert.equal(sanitizeSubmissionDiagnostics({ clickOutcome }).clickOutcome, clickOutcome);
  }
  assert.equal(sanitizeSubmissionDiagnostics({ clickOutcome: 'unreviewed_page_text' }), null);
});

test('failed report creation does not acknowledge publication or suppress the next observer report', async t => {
  const f = await fixture(t), logs = path.join(f.root, 'logs');
  await fs.rmdir(logs); await fs.writeFile(logs, 'fixture');
  const inspect = async () => ({ status: 'unconfirmed', readiness: { buttonVisible: true, buttonEnabled: false } });
  await assert.rejects(continueControlledManualSession(f.root, f.config, f.state, { inspect }));
  const saved = JSON.parse(await fs.readFile(path.join(f.root, 'tmp/manual-continuation-progress.json'), 'utf8'));
  assert.equal(saved.reportPublication, undefined);
  await fs.unlink(logs); await fs.mkdir(logs);
  await continueControlledManualSession(f.root, f.config, f.state, { readyOnly: true, inspect });
  assert.equal((await fs.readdir(logs)).length, 1);
  const after = JSON.parse(await fs.readFile(path.join(f.root, 'tmp/manual-continuation-progress.json'), 'utf8'));
  assert.match(after.reportPublication.key, /^[a-f0-9]{64}$/);
});

for (const stage of ['rejected', 'checking', 'passed', 'awaiting_drag', 'absent']) {
  test(`submission protection reports the current Aliyun state without changing the lock: ${stage}`, async t => {
    const f = await fixture(t), scope = createSubmissionScope(f.config.submissionJournalPath, target, f.config);
    await scope.begin();
    const guarded = reconcileSubmissionResult({ status: 'unconfirmed', failureCode: 'same_page_completion_unconfirmed',
      submissionDiagnostics: { verification: { provider: 'aliyun', widgetStage: stage } } }, await scope.pending(), target, f.config);
    assert.equal(guarded.failureCode, 'submission_quarantined');
    assert.equal(guarded.status, 'needs_attention');
    assert.equal((await scope.pending()).length, 1);
    const reason = resultDisplayReason(guarded);
    assert.match(reason, stage === 'rejected' ? /验证显示失败/ : stage === 'checking' ? /正在检查/
      : stage === 'passed' ? /验证已通过.*等待服务端/ : stage === 'awaiting_drag' ? /验证尚未通过/ : /继续只读核验/);
    assert.equal(resultDisplayReason({ ...guarded, reason }), reason);
    await assert.rejects(createSubmissionScope(f.config.submissionJournalPath, target, f.config).begin());
  });
}

test('calendar probe cooldown survives observer restarts but expires and cannot cross a session', async t => {
  const f = await fixture(t), now = new Date();
  f.config.samePageManualCheckinRules = { [origin]: { browserMode: 'native', expectedPath: '/calendar',
    sequentialActionType: 'daily_checkin', widgetSelector: '.cap', responseSelector: 'input[name=response]' } };
  f.config.sequentialActionRules = { [origin]: { steps: [{ url: origin + '/calendar', actionType: 'daily_checkin', actionTexts: ['Check in'] }] } };
  const waiting = { status: 'needs_attention', submissionAttempted: true, calendarProbe: { checkedAt: now.toISOString(), status: 'not_signed' } };
  await continueControlledManualSession(f.root, f.config, f.state, { now, inspect: async () => waiting });
  for (const [seconds, expected] of [[10, true], [61, false]]) {
    await continueControlledManualSession(f.root, f.config, f.state, { now: new Date(now.getTime() + seconds * 1000), readyOnly: true,
      inspect: async (_target, rule, options) => {
        assert.equal(rule.mode, 'verify-same-page'); assert.equal(options.deferCalendarProbe, expected);
        return { status: 'needs_attention', submissionAttempted: true };
      } });
  }
  await continueControlledManualSession(f.root, f.config, { ...f.state, launchMarker: 'c'.repeat(32) }, { now, readyOnly: true,
    inspect: async (_target, _rule, options) => { assert.equal(options.deferCalendarProbe, false); return { status: 'unconfirmed' }; } });
});

const browserFixtures = process.env.CHECKIN_BROWSER_FIXTURES === '1';
for (const scenario of ['waiting', 'completed', 'wrong_account', 'periodic', 'periodic_signed', 'stale_page', 'unbound']) {
  test(`retained Aliyun observer probes in the background without another click: ${scenario}`, { skip: !browserFixtures }, async t => {
    const f = await fixture(t), browser = await chromium.launch({ channel: 'msedge', headless: true });
    t.after(() => browser.close());
    const context = await browser.newContext(), date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
    const fingerprint = piggoAccountFingerprint({ user: { id: 7 } }, origin);
    let loads = 0, posts = 0, backgroundCreates = 0, foregroundCalls = 0;
    f.config.piggoCalendarRules = { [origin]: { enabled: true } };
    f.config.samePageManualCheckinRules = { [origin]: { browserMode: 'native', expectedPath: '/calendar',
      sequentialActionType: 'daily_checkin', widgetSelector: '.cap', responseSelector: 'input[name=response]',
      verificationProvider: 'aliyun', startActionBeforeChallenge: true, siteReplaysAfterChallenge: true } };
    f.config.sequentialActionRules = { [origin]: { steps: [{ url: origin + '/calendar', actionType: 'daily_checkin',
      dailyCheckin: true, actionTexts: ['Check in'], actionTags: ['BUTTON'], acceptGenericCheckinState: false,
      completedControl: { selector: 'button.daily', textPattern: '^Checked in today$' } }] } };
    await context.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url());
      if (request.method() === 'POST') { posts++; return route.fulfill({ json: {} }); }
      if (url.pathname.startsWith('/v1/')) return route.fulfill({ headers: { date: new Date().toUTCString() }, json: {
        code: 0, msg: '', data: url.pathname.endsWith('/me') ? { user: { id: scenario === 'wrong_account' ? 8 : 7 } }
          : { cells: [], selected: date, detail: { is_today: true, ymd: date,
            attendance: { status: ['completed', 'wrong_account', 'periodic_signed'].includes(scenario) ? 'checked' : 'today' } } },
      } });
      loads++;
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<a href="/logout.php">退出</a><p>${'已登录日历。'.repeat(30)}</p>
        <button class="daily">${['completed', 'wrong_account', 'stale_page'].includes(scenario) ? 'Checked in today' : 'Check in'}</button>
        <div class="cap">拖动图块</div><script>fetch('/v1/web/me');fetch('/v1/web/calendar');</script>` });
    });
    const page = await context.newPage(); await page.goto(origin + '/calendar');
    await createSubmissionScope(f.config.submissionJournalPath, target, f.config).begin(
      scenario === 'unbound' ? {} : { accountFingerprint: fingerprint });
    page.bringToFront = async () => { foregroundCalls++; assert.fail('observer must not focus the retained page'); };
    const originalSession = context.newCDPSession.bind(context);
    context.newCDPSession = async p => {
      const session = await originalSession(p), send = session.send.bind(session);
      session.send = async (method, params) => {
        if (method === 'Target.createTarget') { assert.equal(params.background, true); backgroundCreates++; }
        return send(method, params);
      };
      return session;
    };
    const result = await continueNativeSamePage(page, { origin }, f.config, {
      readOnly: true, continuationOnly: true, deferCalendarProbe: !scenario.startsWith('periodic'), waitMs: 500,
      dismiss: async () => {}, clickAction: async () => assert.fail('observer must not repeat submission'),
    });
    const completed = ['completed', 'periodic_signed'].includes(scenario);
    assert.equal(['signed', 'already_signed'].includes(result.status), completed, JSON.stringify(result));
    assert.equal(backgroundCreates, scenario === 'waiting' ? 0 : 1);
    assert.equal(loads, scenario === 'waiting' ? 1 : 2);
    assert.equal(posts, 0); assert.equal(foregroundCalls, 0);
    assert.equal(context.pages().length, 1); assert.equal(page.url(), origin + '/calendar');
    if (completed) assert.equal(result.actionResults[0].evidence.source, 'status_endpoint');
    else assert.equal((await createSubmissionScope(f.config.submissionJournalPath, target, f.config).pending()).length, 1);
  });
}
