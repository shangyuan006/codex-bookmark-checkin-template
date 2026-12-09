import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { chromium } from 'playwright-core';
import { dailyRewardHistoryState, personalRankState, readReviewedPageStatus, selectPersonalRankActionCandidate } from '../src/reviewed-page-status.mjs';
import { normalizeSequentialStatusCheck } from '../src/sequential-status.mjs';
import { classifyPageText } from '../src/detector.mjs';
import { readCheckinFinalState } from '../src/checkin-final-state.mjs';
import { bindSuccessEvidence, successEvidence } from '../src/checkin-evidence.mjs';
import { manualReportPublication } from '../src/manual-session-diagnostics.mjs';
import { tryConfiguredSequentialActions } from '../src/browser.mjs';
import { readSubmissionJournal } from '../src/submission-guard.mjs';

const origin = 'https://reviewed.example', target = { origin, actionType: 'daily_checkin' };
const now = new Date('2026-12-06T01:00:00Z'), day = '2026-12-06';
const rewardRaw = { reader: 'page_daily_rewards', url: origin + '/api/points', readOnly: true, timeZone: 'Asia/Shanghai' };
const reward = normalizeSequentialStatusCheck(rewardRaw, origin + '/checkin');
const rankRaw = { reader: 'page_personal_rank', url: origin + '/checkin', readOnly: true,
  accountLinkSelector: '#account a', completedSelector: '.done', unsignedSelector: '.unsigned', rankSelector: '.personal',
  todaySelector: '.active', rankPattern: '^Your rank: [1-9]\\d*$', todayText: 'Today' };
const rank = normalizeSequentialStatusCheck(rankRaw, origin + '/checkin');
const payload = (changes = {}) => ({ code: 0, history: [{ id: 1, user_id: 42, time: now.getTime() - 10000,
  business: 'daily_checkin_reward', change: '1', ...changes }] });

test('reward history proves positive current-day credit, never unsigned from absent history', () => {
  const read = body => dailyRewardHistoryState(body, origin, day, 'Asia/Shanghai', now);
  assert.equal(read(payload()).status, 'already_signed');
  assert.equal(read(payload({ time: now.getTime() - 86400000 })).status, 'unconfirmed');
  for (const body of [{ code: 0, history: [] }, payload({ user_id: '42' }), payload({ time: now.getTime() / 1000 }),
    payload({ change: true }), payload({ change: 0 }), payload({ change: -1 }), payload({ time: now.getTime() + 120000 }),
    payload({ business: 'other' }), { ...payload(), code: 200 },
    { code: 0, history: [...payload().history, ...payload({ id: 2, user_id: 43 }).history] },
    { code: 0, history: [...payload().history, ...payload().history] },
    { code: 0, history: [...payload().history, ...payload({ id: 2 }).history] }]) assert.equal(read(body), null);
  assert.doesNotMatch(JSON.stringify(read(payload())), /user_id|daily_checkin_reward|"42"/);
});

test('personal completion requires the selected account, today and both completion controls', () => {
  const state = { loaded: true, password: false, accountIds: ['42'], todayCount: 1, todayText: 'Today',
    completedCount: 1, unsignedCount: 0, ranks: ['Your rank: 7'] };
  assert.equal(personalRankState(state, origin, rank).status, 'already_signed');
  assert.equal(personalRankState({ ...state, completedCount: 0, unsignedCount: 1, ranks: [] }, origin, rank).status, 'not_signed');
  for (const changes of [{ password: true }, { loaded: false }, { accountIds: [] }, { accountIds: ['42', '43'] },
    { todayText: 'Yesterday' }, { ranks: ['Site rank: 7'] }, { unsignedCount: 1 }, { completedCount: 2 },
    { accountIds: ['9007199254740993'] }]) assert.equal(personalRankState({ ...state, ...changes }, origin, rank), null);
});

test('reviewed image action requires explicit unsigned text and only an inert or same-origin handler', () => {
  const imageRule = { ...rank, unsignedRankPattern: '^Not signed today$', useUnsignedControl: true };
  const state = { loaded: true, accountIds: ['42'], todayCount: 1, todayText: 'Today', completedCount: 0,
    unsignedCount: 1, ranks: ['Not signed today'] };
  assert.equal(personalRankState(state, origin, imageRule).status, 'not_signed');
  for (const change of [{ ranks: [] }, { challenge: true }, { busy: true }, { ranks: ['Other'] }]) {
    assert.equal(personalRankState({ ...state, ...change }, origin, imageRule), null);
  }
  const control = { tagName: 'A', text: '', visible: true, disabled: false, hasHandler: true, href: 'javascript:;' };
  assert.equal(selectPersonalRankActionCandidate([control], imageRule).candidate, control);
  for (const change of [{ href: 'javascript:alert(1)' }, { href: 'https://other.example/action' }, { hasHandler: false },
    { disabled: true }, { visible: false }, { tagName: 'DIV' }, { formAction: 'javascript:;' }]) {
    assert.equal(selectPersonalRankActionCandidate([{ ...control, ...change }], imageRule).candidate, null);
  }
  assert.equal(selectPersonalRankActionCandidate([control, control], imageRule).outcome, 'action_not_unique');
  assert.throws(() => normalizeSequentialStatusCheck({ ...rankRaw, useUnsignedControl: true }, rankRaw.url));
});

test('reviewed reader rules reject cross-origin, secret/query routes and ambiguous rank fields', () => {
  for (const change of [{ url: 'https://other.example/api/points' }, { url: origin + '/api/points?key=x' },
    { url: origin + '/%61pi/points' }, { readOnly: false }, { timeZone: 'bad' }, { expectedAccountFingerprint: 'bad' }]) {
    assert.throws(() => normalizeSequentialStatusCheck({ ...rewardRaw, ...change }, origin + '/checkin'));
  }
  for (const change of [{ rankPattern: 'rank' }, { rankPattern: '^.*$' }, { accountLinkSelector: '' }, { url: origin + '/other' }]) {
    assert.throws(() => normalizeSequentialStatusCheck({ ...rankRaw, ...change }, origin + '/checkin'));
  }
});

function passiveFixture(change = {}) {
  let closed = 0, pass = 0; const blocked = [];
  const context = { newPage: async () => {
    const page = new EventEmitter(), frame = {}; let route;
    const index = pass++;
    Object.assign(page, { mainFrame: () => frame, url: () => change.pageUrl ?? reward.pageUrl,
      route: async (_pattern, callback) => { route = callback; }, close: async () => { closed++; },
      goto: async () => {
        for (const method of ['POST', 'GET']) await route({ request: () => ({ method: () => method }),
          fallback: async () => blocked.push(false), abort: async () => blocked.push(true) });
        page.emit('response', { url: () => change.responseUrl ?? reward.url,
          request: () => ({ method: () => 'GET', frame: () => change.foreignFrame ? {} : frame }),
          status: () => change.status ?? 200, headers: () => ({ date: now.toUTCString(), ...change.headers }),
          fromServiceWorker: () => !!change.sw,
          text: async () => change.stall ? new Promise(() => {}) : JSON.stringify(change.body ?? payload(change.accountChanged && index ? { user_id: 43 } : {})) });
      } }); return page;
  }, newCDPSession: async () => ({ send: async () => {}, detach: async () => {} }) };
  return { context, blocked, closed: () => closed };
}
for (const [name, change, expected] of [['fresh', {}, 'already_signed'], ['old', { body: payload({ time: now.getTime() - 86400000 }) }, 'unconfirmed'],
  ['stale', { headers: { date: new Date(now - 400000).toUTCString() } }, 'unconfirmed'], ['cache', { headers: { age: '9' } }, 'unconfirmed'],
  ['service worker', { sw: true }, 'unconfirmed'], ['login', { status: 401 }, 'login_required'],
  ['redirect', { pageUrl: origin + '/login' }, 'unconfirmed'], ['wrong frame', { foreignFrame: true }, 'unconfirmed'],
  ['wrong endpoint', { responseUrl: origin + '/other' }, 'unconfirmed'], ['changed account', { accountChanged: true }, 'unconfirmed'],
  ['body timeout', { stall: true }, 'unconfirmed']]) test(`reviewed passive reads: ${name}`, async () => {
  const fixture = passiveFixture(change);
  const result = await readReviewedPageStatus(fixture.context, reward, target, {}, { now: () => now, timeoutMs: 100 });
  assert.equal(result.status, expected);
  assert.ok(fixture.closed() >= 1); assert.ok(fixture.blocked.includes(true));
  if (expected === 'already_signed') {
    assert.equal(fixture.closed(), 2); assert.equal(result.evidence.source, 'reward_log');
    assert.equal(result.evidence.binding.actionType, 'daily_checkin');
  }
});

test('bare rate-limit menu text is not a rejection, visible alerts and explicit errors remain failures', () => {
  assert.equal(classifyPageText({ bodyText: 'Console Rate Limit Checkin' }).status, 'ready');
  for (const value of [{ bodyText: 'Rate limit exceeded' }, { bodyText: 'Too many requests' },
    { bodyText: 'Console', rateLimitText: 'Rate Limit' }]) assert.equal(classifyPageText(value).status, 'deferred');
});

async function diskFixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dec06-flow-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const write = async (relative, value) => { const file = path.join(root, relative);
    await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, JSON.stringify(value)); };
  await write('config/config.json', {});
  await write('data/last-valid-bookmark-plan.json', { targets: [{ origin }, { origin: 'https://other.example' }] });
  return { root, write };
}
const completion = (changes = {}) => bindSuccessEvidence({ status: 'already_signed',
  evidence: successEvidence('reward_log', 'daily_credit', now), ...changes }, { origin }, {}, now);
const scopedReport = (runId, results) => ({ runId, startedAt: new Date(now - 5000).toISOString(), finishedAt: now.toISOString(),
  runState: 'final', isComplete: true, scopeComplete: false, plannedTotal: results.length, processedTotal: results.length,
  selectedTotal: results.length, selectedProcessedTotal: results.length, selectedOrigins: results.map(result => result.origin), results });

test('today scoped completion supplements yesterday latest without claiming a full daily pass', async t => {
  const f = await diskFixture(t);
  await f.write('logs/latest.json', { runId: '20261205-230000', runState: 'final', isComplete: true, results: [] });
  const report = scopedReport('20261206-085900', [completion()]);
  await f.write('logs/20261206-085900/result.json', report);
  const before = await fs.readFile(path.join(f.root, 'logs/latest.json'), 'utf8');
  const result = await readCheckinFinalState(f.root, { now });
  assert.equal(result.completedCount, 1); assert.equal(result.reportFinal, false); assert.equal(result.readyToFinish, false);
  assert.equal(result.remainingTargets.length, 1);
  assert.equal(await fs.readFile(path.join(f.root, 'logs/latest.json'), 'utf8'), before);
});

for (const [name, mutate] of [['future', report => { report.finishedAt = new Date(now.getTime() + 1000).toISOString(); }],
  ['scope', report => { report.selectedOrigins = ['https://other.example']; }],
  ['duplicate', report => { report.results.push(report.results[0]); }],
  ['identity', report => { report.results[0].accountKey = 'other'; }],
  ['action', report => { report.results[0].actionType = 'other'; }],
  ['binding', report => { report.results[0].evidence.binding.cycleId = 'old'; }]]) {
  test(`scoped reports refuse invalid ${name}`, async t => {
    const f = await diskFixture(t), report = scopedReport('20261206-085900', [completion()]); mutate(report);
    await f.write('logs/20261206-085900/result.json', report);
    assert.equal((await readCheckinFinalState(f.root, { now })).completedCount, 0);
  });
}

test('a late scoped failure cannot downgrade bound completion or requeue it', async t => {
  const f = await diskFixture(t), report = scopedReport('20261206-085900', [completion()]);
  await f.write('logs/latest.json', { ...report, scopeComplete: true, results: [completion(),
    bindSuccessEvidence({ status: 'signed', evidence: successEvidence('page_text', 'done', now) }, { origin: 'https://other.example' }, {}, now)] });
  await f.write('logs/20261206-085901/result.json', scopedReport('20261206-085901', [{ origin, status: 'needs_attention' }]));
  await f.write('tmp/manual-handoff.json', { sourceRunId: '20261206-085900', state: 'awaiting_manual_handoff', targets: [{ origin }] });
  const result = await readCheckinFinalState(f.root, { now });
  assert.equal(result.completedCount, 2); assert.equal(result.pendingHandoffCount, 0); assert.equal(result.readyToFinish, true);
});

test('account-scoped supplements require each configured identity and provider exactly once', async t => {
  const f = await diskFixture(t), config = { reauthCheckinRules: { [origin]: { provider: 'GitHub' } },
    agentrouterAccounts: [{ origin, accountKey: 'one', provider: 'GitHub' }, { origin, accountKey: 'two', provider: 'LinuxDO' }] };
  await f.write('config/config.json', config);
  const accountResult = (accountKey, provider) => bindSuccessEvidence({ status: 'signed', provider,
    evidence: successEvidence('reward_log', 'daily_credit', now) }, { origin, accountKey, actionType: 'reauth' }, config, now);
  await f.write('logs/20261206-085900/result.json', scopedReport('20261206-085900', [accountResult('one', 'GitHub')]));
  assert.equal((await readCheckinFinalState(f.root, { now })).completedCount, 0);
  await f.write('logs/20261206-085901/result.json', scopedReport('20261206-085901', [accountResult('two', 'GitHub')]));
  assert.equal((await readCheckinFinalState(f.root, { now })).completedCount, 0, 'wrong provider cannot complete another account');
  await f.write('logs/20261206-085902/result.json', scopedReport('20261206-085902', [accountResult('two', 'LinuxDO')]));
  const result = await readCheckinFinalState(f.root, { now });
  assert.equal(result.completedCount, 1); assert.equal(result.reportFinal, false);
});

test('stale, malformed and linked supplemental reports cannot import completion', async t => {
  const f = await diskFixture(t);
  await f.write('logs/20261205-085900/result.json', scopedReport('20261205-085900', [completion()]));
  await f.write('logs/20261206-085900/result.json', scopedReport('20261206-085900', [completion()]));
  await fs.writeFile(path.join(f.root, 'logs/20261206-085900/result.json'), '{broken');
  assert.equal((await readCheckinFinalState(f.root, { now })).completedCount, 0);
  await fs.rm(path.join(f.root, 'logs/20261206-085900'), { recursive: true });
  await f.write('external/result.json', scopedReport('20261206-085900', [completion()]));
  await fs.symlink(path.join(f.root, 'external'), path.join(f.root, 'logs/20261206-085900'), process.platform === 'win32' ? 'junction' : 'dir');
  const state = await readCheckinFinalState(f.root, { now });
  assert.equal(state.completedCount, 0); assert.ok(state.readErrors.includes('scoped_report'));
});

test('report publication debounces transient readiness but immediately preserves real events', () => {
  const result = { origin, status: 'needs_attention', failureCode: 'submission_quarantined',
    readiness: { buttonVisible: true, buttonEnabled: false, pageStatus: 'ready' },
    submissionDiagnostics: { verification: { provider: 'cloudflare', widgetStage: 'absent' } } };
  let decision = manualReportPublication([result], null, now); assert.equal(decision.publish, true);
  for (let second = 5; second <= 100; second += 5) {
    const transient = { ...result, readiness: { ...result.readiness, buttonEnabled: second % 10 === 0 } };
    decision = manualReportPublication([transient], decision.state, new Date(now.getTime() + second * 1000));
    assert.equal(decision.publish, false);
  }
  const stable = { ...result, readiness: { ...result.readiness, buttonEnabled: true } };
  decision = manualReportPublication([stable], decision.state, new Date(now.getTime() + 105000)); assert.equal(decision.publish, false);
  decision = manualReportPublication([stable], decision.state, new Date(now.getTime() + 120000)); assert.equal(decision.publish, true);
  for (const change of [{ status: 'login_required' }, { status: 'signed', evidence: { source: 'reward_log' } },
    { submissionDiagnostics: { submissionRequestCount: 1, submissionResponseCount: 1, submissionResponseStatus: 422 } },
    { submissionDiagnostics: { verification: { provider: 'cloudflare', widgetStage: 'checking' } } }]) {
    assert.equal(manualReportPublication([{ ...stable, ...change }], decision.state, new Date(now.getTime() + 121000)).publish, true);
  }
});

const browserFixtures = process.env.CHECKIN_BROWSER_FIXTURES === '1';
test('offline Edge signs one reviewed image control and confirms the personal daily rank', {
  skip: !browserFixtures, timeout: 35000,
}, async t => {
  const fixture = await diskFixture(t), browser = await chromium.launch({ channel: 'msedge', headless: true });
  t.after(() => browser.close()); const context = await browser.newContext(), page = await context.newPage();
  let signed = false, submits = 0;
  await context.route('**/*', route => {
    if (route.request().method() === 'POST') { signed = true; submits++; return route.fulfill({ json: { ok: true } }); }
    return route.fulfill({ headers: { Date: new Date().toUTCString() }, contentType: 'text/html; charset=utf-8', body:
      '<div id="account"><a href="/uid-42">Account</a></div><div class="active">Today</div>'
      + `<div class="personal">${signed ? 'Your rank: 7' : 'Not signed today'}</div>`
      + (signed ? '<span class="done">Done</span>' : '<a class="unsigned" href="javascript:;" style="display:block;width:120px;height:30px;background:green" onclick="fetch(\'/sign\',{method:\'POST\'}).then(()=>{this.className=\'done\';this.outerHTML=\'<span class=done>Done</span>\';document.querySelector(\'.personal\').innerText=\'Your rank: 7\'})"></a>') });
  });
  const statusCheck = { ...rankRaw, unsignedRankPattern: '^Not signed today$', useUnsignedControl: true };
  const config = { navigationTimeoutMs: 5000, submissionJournalPath: path.join(fixture.root, 'journal.json'),
    sequentialActionRules: { [origin]: { steps: [{ url: rankRaw.url, actionType: 'daily_checkin', actionTexts: ['Check in'],
      actionTags: ['A'], dailyCheckin: true, acceptGenericCheckinState: false, statusCheck, waitMs: 10000 }] } } };
  const result = await tryConfiguredSequentialActions(page, { origin }, config);
  assert.equal(result.status, 'signed', JSON.stringify(result)); assert.equal(submits, 1);
  assert.equal(result.actionResults[0].evidence.source, 'page_text');
  const journal = await readSubmissionJournal(config.submissionJournalPath);
  assert.equal(journal.entries.length, 1); assert.equal(journal.entries[0].state, 'confirmed');
  assert.match(journal.entries[0].accountFingerprint, /^[a-f0-9]{64}$/);
});

for (const reader of ['page_daily_rewards', 'page_personal_rank']) test(`offline Edge confirms ${reader} before any challenge input`, {
  skip: !browserFixtures, timeout: 35000,
}, async t => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true }); t.after(() => browser.close());
  const context = await browser.newContext(), page = await context.newPage(); let writes = 0, clicks = 0, backgrounds = 0;
  const rewardAt = Date.now() - 1000;
  await context.route('**/*', route => {
    const request = route.request(), url = new URL(request.url());
    if (request.method() === 'POST') { writes++; return route.fulfill({ json: {} }); }
    if (url.pathname === '/api/points') return route.fulfill({ headers: { Date: new Date().toUTCString() },
      json: { code: 0, history: [{ id: 1, user_id: 42, time: rewardAt, business: 'checkin_reward', change: '1' }] } });
    return route.fulfill({ headers: { Date: new Date().toUTCString() }, contentType: 'text/html; charset=utf-8',
      body: '<div id="account"><a href="/uid-42">Account</a></div><span class="done">Done</span><div class="personal">Your rank: 7</div><div class="active">Today</div><button>Checkin</button><div class="cf-turnstile">Verification required</div><script>fetch("/api/points");fetch("/write",{method:"POST"});</script>' });
  });
  const session = context.newCDPSession.bind(context);
  context.newCDPSession = async p => { const cdp = await session(p), send = cdp.send.bind(cdp);
    cdp.send = async (method, params) => { if (method === 'Target.createTarget') { assert.equal(params.background, true); backgrounds++; }
      return send(method, params); }; return cdp; };
  page.mouse.click = async () => { clicks++; assert.fail('completed day cannot click validation'); };
  const config = { navigationTimeoutMs: 10000, checkinReadOnly: true, sequentialActionRules: { [origin]: { steps: [{
    url: origin + '/checkin', actionType: 'daily_checkin', actionTexts: ['Checkin'], dailyCheckin: true,
    acceptGenericCheckinState: false, statusCheck: reader === 'page_daily_rewards' ? rewardRaw : rankRaw,
  }] } } };
  const result = await tryConfiguredSequentialActions(page, { origin }, config);
  assert.equal(result.status, 'already_signed'); assert.equal(result.actionResults.length, 1);
  assert.equal(result.actionResults[0].evidence.source, reader === 'page_daily_rewards' ? 'reward_log' : 'page_text');
  assert.equal(clicks, 0); assert.equal(writes, 1, 'original document fixture write only; passive probe writes must be blocked');
  assert.equal(backgrounds, 2); assert.equal(context.pages().length, 1);
});
