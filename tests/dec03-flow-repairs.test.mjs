import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { hasCloudflareDomFrame } from '../src/challenge-frame-state.mjs';
import { readSamePageReadiness } from '../src/same-page-checkin.mjs';
import { samePageSequentialResult, continueNativeSamePage } from '../src/same-page-sequential.mjs';
import { bindSuccessEvidence, successEvidence } from '../src/checkin-evidence.mjs';
import { recoverMissingDailyFormChallenge } from '../src/daily-form-recovery.mjs';
import { runConfiguredDailyFormCheckin } from '../src/daily-form-checkin.mjs';
import { getConfiguredPreCheckinNavigationRule } from '../src/pre-checkin-navigation.mjs';
import { createSubmissionScope, runWithSubmissionJournal, attachSubmissionScope,
  SUBMISSION_SCOPE, readSubmissionJournal } from '../src/submission-guard.mjs';
import { clickVisibleNativeChallengeControl } from '../src/native-checkin-action.mjs';

const origin = 'https://checkin.example', target = { origin, allowedOrigins: [origin] };
const step = { url: origin + '/calendar', actionType: 'daily_checkin', actionTexts: ['Check in'],
  actionTags: ['BUTTON'], dailyCheckin: true, acceptGenericCheckinState: false };
const samePageRule = { browserMode: 'native', expectedPath: '/calendar', sequentialActionType: step.actionType,
  actionName: 'Check in', widgetSelector: '.site-cap', responseSelector: 'input[name=cf-turnstile-response]',
  verificationProvider: 'auto', nativeClickChallenge: true, verificationTimeoutMs: 30000,
  startActionBeforeChallenge: true, siteReplaysAfterChallenge: true };

for (const source of ['status_endpoint', 'page_text', 'user_rule']) {
  test(`single-step aggregation preserves ${source}, time and authority`, () => {
    const config = { sequentialActionRules: { [origin]: { steps: [step] } } };
    const at = new Date(Date.now() - 1000);
    const action = bindSuccessEvidence({ status: 'signed', evidence: successEvidence(source, 'confirmed_daily_state', at) },
      { ...target, actionType: step.actionType }, config);
    const result = samePageSequentialResult(action, target, config, step);
    assert.equal(result.status, 'signed');
    for (const key of ['source', 'outcome', 'authoritative', 'confirmedAt']) assert.equal(result.evidence[key], action.evidence[key]);
    assert.equal(result.evidence.authoritative, source !== 'user_rule');
    assert.equal(result.evidence.binding.actionType, 'checkin');
    assert.deepEqual(result.actionResults[0], action);
    assert.equal(result.actionResults[0].evidence.binding.actionType, 'daily_checkin');
  });
}

test('aggregation cannot manufacture completion from missing or mismatched step evidence', () => {
  const config = { sequentialActionRules: { [origin]: { steps: [step] } } };
  for (const action of [{ status: 'unconfirmed' }, { status: 'signed' },
    bindSuccessEvidence({ status: 'signed', evidence: successEvidence('status_endpoint', 'confirmed_daily_state') },
      { ...target, actionType: 'other_action' }, config)]) {
    const result = samePageSequentialResult(action, target, config, step);
    assert.notEqual(result.status, 'signed');
    assert.notEqual(result.evidence?.outcome, 'all_sequential_steps_confirmed');
  }
});

test('aggregation retains the actual allowed observation origin', () => {
  const related = 'https://related.example', scoped = { ...target, allowedOrigins: [origin, related] };
  const config = { sequentialActionRules: { [origin]: { steps: [step] } } };
  const action = bindSuccessEvidence({ status: 'signed', url: related + '/state',
    evidence: successEvidence('status_endpoint', 'confirmed_daily_state') },
  { ...scoped, actionType: step.actionType }, config);
  const result = samePageSequentialResult({ ...action, url: undefined }, scoped, config, step);
  assert.equal(result.status, 'signed'); assert.equal(result.evidence.binding.observedOrigin, related);
});

test('CDP provider discovery accepts only a visible exact HTTPS CF frame and cleans up', async () => {
  for (const [source, visible, expected] of [
    ['https://challenges.cloudflare.com/fixture', true, true],
    ['https://challenges.cloudflare.com/fixture', false, false],
    ['https://challenges.cloudflare.com.example/fixture', true, false],
    ['http://challenges.cloudflare.com/fixture', true, false],
  ]) {
    const calls = [];
    const client = { send: async (method, args) => {
      calls.push(method);
      if (method === 'DOM.getDocument') return { root: { shadowRoots: [{ children: [
        { nodeName: 'IFRAME', backendNodeId: 1, attributes: ['src', source] },
      ] }] } };
      if (method === 'DOM.resolveNode') return { object: { objectId: 'fixture' } };
      if (method === 'Runtime.callFunctionOn') { assert.equal(args.returnByValue, true); return { result: { value: visible } }; }
      return {};
    }, detach: async () => calls.push('detach') };
    assert.equal(await hasCloudflareDomFrame({ context: () => ({ newCDPSession: async () => client }) }), expected);
    assert.equal(calls.at(-1), 'detach'); assert.ok(calls.includes('Runtime.releaseObjectGroup'));
  }
});

test('an unreadable browser DOM is unknown rather than proof of widget absence', async () => {
  assert.equal(await hasCloudflareDomFrame({}), null);
  assert.equal(await hasCloudflareDomFrame({ context: () => ({ newCDPSession: async () => {
    throw new Error('fixture');
  } }) }, { visibleOnly: false }), null);
});

const formConfig = { preCheckinNavigationRules: { [origin]: {
  expectedPath: '/daily.php', steps: [{ role: 'link', name: '签到赚魔力' }],
  completedTextPattern: '连续签到\\s*\\d+\\s*天[\\s\\S]{0,120}获得[\\s\\S]{0,30}魔力',
  dailyUnsignedForm: { visibleSelectors: ['form button[type=submit]'],
    nonEmptyValueSelectors: ['input[name=sign_token]', 'input[name=sign_submit]'],
    emptyValueSelectors: ['input[name=cf-turnstile-response]'], actionText: '提交签到',
    pendingAction: { selector: 'form button[type=submit]', text: '提交签到', disabled: true },
    pendingChallenge: 'turnstile', reloadMissingChallengeOnce: true },
} }, navigationTimeoutMs: 5000, checkinStateWaitMs: 2000 };
const formRule = config => getConfiguredPreCheckinNavigationRule(target, origin, config);
const shell = '<a href="/logout.php">退出</a><form method="post" action="/daily.php">'
  + '<input type="hidden" name="sign_token" value="fixture"><input type="hidden" name="sign_submit" value="1"></form>';
const loadedForm = shell.replace('</form>', '<input type="hidden" name="cf-turnstile-response" value="">'
  + '<div class="cf-turnstile"><iframe width="300" height="80" src="https://challenges.cloudflare.com/fixture"></iframe></div>'
  + '<button type="submit" disabled>提交签到</button></form>');
const completed = '<a href="/logout.php">退出</a><p>连续签到 12 天，获得 100 魔力</p>';
const fixture = { skip: process.env.CHECKIN_BROWSER_FIXTURES !== '1', timeout: 30000 };

async function privateConfig(t, prefix = 'dec03-repair-') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  return { ...formConfig, submissionJournalPath: path.join(root, 'journal.json') };
}
async function offlineBrowser(t) {
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  t.after(() => browser.close()); return browser;
}

test('new recovery configuration requires a boolean and an explicit Turnstile form', () => {
  for (const change of [{ reloadMissingChallengeOnce: 'true' }, { reloadMissingChallengeOnce: 1 },
    { pendingChallenge: undefined, reloadMissingChallengeOnce: true }]) {
    const config = structuredClone(formConfig);
    Object.assign(config.preCheckinNavigationRules[origin].dailyUnsignedForm, change);
    assert.throws(() => formRule(config), /explicit Turnstile boolean/);
  }
});

for (const historical of [false, true]) {
  test(`empty daily form GET recovery then one verified submit, historical isolation=${historical}`, fixture, async t => {
    const config = await privateConfig(t), browser = await offlineBrowser(t), page = await browser.newPage();
    let gets = 0, posts = 0;
    await page.route('**/*', route => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin !== origin) return route.fulfill({ contentType: 'text/html', body: '<input type="checkbox">' });
      if (request.method() === 'POST') { posts++; return route.fulfill({ contentType: 'text/html; charset=utf-8', body: completed }); }
      gets++; return route.fulfill({ contentType: 'text/html; charset=utf-8', body: gets === 1 ? shell : loadedForm });
    });
    await page.goto(origin + '/daily.php');
    let old;
    if (historical) {
      await createSubmissionScope(config.submissionJournalPath, target, config,
        { now: () => new Date(Date.now() - 86400000) }).begin();
      old = structuredClone((await readSubmissionJournal(config.submissionJournalPath)).entries[0]);
    }
    const result = await runWithSubmissionJournal(config.submissionJournalPath, target, config, async active => {
      attachSubmissionScope(page, active[SUBMISSION_SCOPE]);
      return runConfiguredDailyFormCheckin(page, target, active, { waitMs: 100, allowMissingChallengeRecovery: true,
        advanceChallenge: async () => {
          if (await page.locator('input[name=cf-turnstile-response]').count() !== 1) return { clicked: false, outcome: 'challenge_not_found' };
          await page.evaluate(() => {
            document.querySelector('input[name=cf-turnstile-response]').value = 'fixture';
            document.querySelector('.cf-turnstile').remove(); document.querySelector('button').disabled = false;
          });
          return { clicked: true, outcome: 'challenge_clicked' };
        } });
    });
    assert.equal(result.status, 'signed', JSON.stringify(result)); assert.equal(gets, 2); assert.equal(posts, 1);
    const journal = await readSubmissionJournal(config.submissionJournalPath);
    if (historical) assert.deepEqual(journal.entries[0], old);
    assert.equal(journal.entries.at(-1).state, 'confirmed');
    const budget = JSON.parse(await fs.readFile(path.join(path.dirname(config.submissionJournalPath), 'daily-form-recovery.json')));
    assert.equal(budget.entries.length, 1); assert.doesNotMatch(JSON.stringify(budget), /sign_token|fixture|https:/);
  });
}

test('missing challenge recovery is once per cycle even after helper reconnect or GET failure', fixture, async t => {
  const config = await privateConfig(t), browser = await offlineBrowser(t), page = await browser.newPage();
  let gets = 0;
  await page.route('**/*', route => { gets++; return route.fulfill({ status: gets === 1 ? 200 : 503,
    contentType: 'text/html', body: shell }); });
  await page.goto(origin + '/daily.php');
  const first = await recoverMissingDailyFormChallenge(page, target, config, formRule(config));
  assert.equal(first.attempted, true); assert.equal(first.recovered, false);
  const second = await recoverMissingDailyFormChallenge(page, target, config, formRule(config));
  assert.equal(second.attempted, false); assert.equal(second.outcome, 'budget_or_submission_blocked');
  assert.equal(gets, 2);
});

test('daily form budget preserves live capacity, refuses corruption and only removes expired reservations', fixture, async t => {
  const config = await privateConfig(t), browser = await offlineBrowser(t), page = await browser.newPage();
  let gets = 0;
  await page.route('**/*', route => { gets++; return route.fulfill({ contentType: 'text/html', body: shell }); });
  await page.goto(origin + '/daily.php');
  const file = path.join(path.dirname(config.submissionJournalPath), 'daily-form-recovery.json');
  const entries = Array.from({ length: 1024 }, (_, i) => ({ key: i.toString(16).padStart(64, '0'), at: new Date().toISOString() }));
  const run = () => recoverMissingDailyFormChallenge(page, target, config, formRule(config));
  await fs.writeFile(file, JSON.stringify({ version: 1, entries }));
  assert.equal((await run()).attempted, false); assert.equal(gets, 1);
  assert.deepEqual(JSON.parse(await fs.readFile(file)).entries, entries);
  for (const source of ['null', '{broken', JSON.stringify({ version: 1, entries: [entries[0], entries[0]] }),
    JSON.stringify({ version: 1, entries: [{ ...entries[0], at: 123 }] })]) {
    await fs.writeFile(file, source); await assert.rejects(run());
    assert.equal(gets, 1); assert.equal(await fs.readFile(file, 'utf8'), source);
  }
  entries[0].at = new Date(Date.now() - 31 * 86400000).toISOString();
  await fs.writeFile(file, JSON.stringify({ version: 1, entries }));
  assert.equal((await run()).attempted, true); assert.equal(gets, 2);
  const saved = JSON.parse(await fs.readFile(file)).entries;
  assert.equal(saved.length, 1024); assert.deepEqual(saved.slice(0, -1), entries.slice(1));
});

test('read-only, observer and missing opt-in never reload an empty form', fixture, async t => {
  const config = await privateConfig(t), browser = await offlineBrowser(t), page = await browser.newPage();
  let gets = 0;
  await page.route('**/*', route => { gets++; return route.fulfill({ contentType: 'text/html', body: shell }); });
  await page.goto(origin + '/daily.php');
  for (const options of [{ allowed: false }, { retainedOnly: true }]) {
    assert.equal(await recoverMissingDailyFormChallenge(page, target, config, formRule(config), options), null);
  }
  const disabled = structuredClone(config); delete disabled.preCheckinNavigationRules[origin].dailyUnsignedForm.reloadMissingChallengeOnce;
  assert.equal(await recoverMissingDailyFormChallenge(page, target, disabled, formRule(disabled)), null);
  assert.equal(await recoverMissingDailyFormChallenge(page, target, { ...config, checkinReadOnly: true }, formRule(config)), null);
  assert.equal(gets, 1);
});

test('current intent and incomplete or already active forms never permit recovery', fixture, async t => {
  const config = await privateConfig(t), browser = await offlineBrowser(t), page = await browser.newPage();
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: shell }));
  await page.goto(origin + '/daily.php');
  for (const mutate of [
    () => document.querySelector('a').remove(),
    () => document.body.insertAdjacentHTML('beforeend', '<input type="password">'),
    () => document.querySelector('form').insertAdjacentHTML('beforeend', '<input type="hidden" name="cf-turnstile-response">'),
    () => document.querySelector('form').insertAdjacentHTML('beforeend', '<button type="submit" disabled>提交签到</button>'),
    () => document.body.insertAdjacentHTML('beforeend', '<div class="cf-turnstile"></div>'),
    () => document.querySelector('input').value = '',
    () => document.body.insertAdjacentHTML('beforeend', '<form></form>'),
    () => document.querySelector('form').action = 'https://elsewhere.example/daily.php',
    () => document.querySelector('form').insertAdjacentHTML('beforeend', '<input name="extra">'),
    () => document.body.insertAdjacentHTML('beforeend', '<p>连续签到 12 天，获得 100 魔力</p>'),
  ]) {
    await page.evaluate(mutate);
    const result = await recoverMissingDailyFormChallenge(page, target, config, formRule(config));
    assert.equal(result.attempted, false); assert.equal(result.outcome, 'not_eligible');
    await page.goto(origin + '/daily.php');
  }
  const scope = createSubmissionScope(config.submissionJournalPath, target, config); await scope.begin();
  assert.equal((await recoverMissingDailyFormChallenge(page, target, config, formRule(config))).attempted, false);
  assert.equal((await scope.pending()).length, 1);
});

test('a late write cancels preparation without reloading or leaking its body', fixture, async t => {
  const config = await privateConfig(t), browser = await offlineBrowser(t), page = await browser.newPage();
  let gets = 0, writes = 0;
  await page.route('**/*', route => { if (route.request().method() === 'POST') writes++; else gets++;
    return route.fulfill({ contentType: 'text/html', body: shell }); });
  await page.goto(origin + '/daily.php');
  await page.evaluate(() => setTimeout(() => fetch('/daily.php', { method: 'POST', body: 'fixture' }).catch(() => {}), 200));
  const result = await recoverMissingDailyFormChallenge(page, target, config, formRule(config));
  assert.equal(result.attempted, false); assert.equal(gets, 1); assert.equal(writes, 0);
  assert.doesNotMatch(JSON.stringify(result), /fixture|daily.php/);
});

test('delayed closed-root CF is classified before Frame attachment and the site replays after one click', fixture, async t => {
  const config = { ...await privateConfig(t), samePageManualCheckinRules: { [origin]: samePageRule },
    sequentialActionRules: { [origin]: { steps: [step] } } };
  const browser = await offlineBrowser(t), page = await browser.newPage();
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body:
    new URL(route.request().url()).origin !== origin ? '<input type="checkbox" onclick="parent.postMessage(\'done\',\'*\')">'
      : `<button onclick="window.actionClicks=(window.actionClicks||0)+1;
        const host=document.createElement('div');host.className='site-cap';document.body.append(host);
        setTimeout(()=>{const frame=document.createElement('iframe');frame.width='300';frame.height='80';
          frame.src='https://challenges.cloudflare.com/fixture';host.attachShadow({mode:'closed'}).append(frame);},800);">Check in</button>
        <script>addEventListener('message',event=>{if(event.origin==='https://challenges.cloudflare.com'&&event.data==='done'){
          document.body.dataset.done='true';document.querySelector('.site-cap').remove();}});</script>` }));
  await page.goto(step.url);
  // Reproduce the brief gap where the DOM has the iframe but the frame tree
  // exposed to readiness inspection has not attached it yet.
  const readinessPage = { url: () => page.url(), frames: () => [page.mainFrame()],
    evaluate: page.evaluate.bind(page),
    context: () => ({ newCDPSession: () => page.context().newCDPSession(page) }),
    getByRole: page.getByRole.bind(page) };
  let challengeClicks = 0;
  const result = await continueNativeSamePage(page, target, config, { waitMs: 12000, dismiss: async () => {},
    readReady: () => readSamePageReadiness(readinessPage, target, samePageRule),
    readEvidence: async () => ({ status: 'signed', done: await page.evaluate(() => document.body.dataset.done === 'true'), state: { status: 'ready' } }),
    clickAction: async (_page, _step, _allowed, reserve) => { await reserve(); await page.getByRole('button').click(); return { clicked: true }; },
    advanceChallenge: async () => {
      const result = await clickVisibleNativeChallengeControl(page, origin, { actionTexts: ['Check in'],
        clickChallenge: true, challengeFrameStableMs: 3000 });
      challengeClicks += Number(result.clicked); return result;
    } });
  assert.equal(result.status, 'signed', JSON.stringify(result)); assert.equal(challengeClicks, 1);
  assert.equal(await page.evaluate(() => window.actionClicks), 1);
  assert.equal(result.submissionDiagnostics.verification.provider, 'cloudflare');
});
