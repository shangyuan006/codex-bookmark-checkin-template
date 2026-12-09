import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { chromium } from 'playwright-core';
import { createSubmissionScope, readSubmissionJournal } from '../src/submission-guard.mjs';
import { nativeReplayChallengeKey } from '../src/sequential-verification-recovery.mjs';
import { continueNativeSamePage } from '../src/same-page-sequential.mjs';
import { clickVisibleNativeChallengeControl } from '../src/native-checkin-action.mjs';

const origin = 'https://retained.example';
const target = { origin, actionType: 'daily_checkin', allowedOrigins: [origin] };
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dec04-repair-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  return { automationUserDataDir: 'data/test-profile', submissionJournalPath: path.join(root, 'journal.json'),
    samePageManualCheckinRules: { [origin]: { browserMode: 'native', expectedPath: '/calendar',
      widgetSelector: '.verification', responseSelector: 'input[name=response]', sequentialActionType: 'daily_checkin',
      nativeClickChallenge: true, verificationProvider: 'auto', challengeFrameStableMs: 1000,
      startActionBeforeChallenge: true, siteReplaysAfterChallenge: true, verificationTimeoutMs: 12000 } },
    sequentialActionRules: { [origin]: { steps: [{ url: origin + '/calendar', actionType: 'daily_checkin',
      actionTexts: ['Check in'], actionTags: ['BUTTON'], dailyCheckin: true,
      acceptGenericCheckinState: false,
      completedControl: { selector: '.completed', textPattern: '^Done$', allowNonInteractive: true },
      rejectionEvidence: [{ urlPath: '/attendance', methods: ['POST'], statuses: [422], verificationRequired: true,
        rejectedAny: [{ path: 'msg', equals: 'verification required' }] }] }] } } };
}

async function boundIntent(config, accountFingerprint) {
  const scope = createSubmissionScope(config.submissionJournalPath, target, config);
  const details = { ruleKey: nativeReplayChallengeKey(target, config), documentStartedAt: Date.now() - 10000,
    ...(accountFingerprint ? { accountFingerprint } : {}) };
  await scope.begin({ accountFingerprint });
  await scope.bindNativeChallengeDocument(details);
  return { scope, details };
}

test('native replay policy requires exact reviewed daily verification rules', async t => {
  const config = await fixture(t);
  assert.match(nativeReplayChallengeKey(target, config), /^[a-f0-9]{64}$/);
  for (const mutate of [
    value => value.samePageManualCheckinRules[origin].nativeClickChallenge = false,
    value => value.samePageManualCheckinRules[origin].siteReplaysAfterChallenge = false,
    value => value.samePageManualCheckinRules[origin].startActionBeforeChallenge = false,
    value => value.sequentialActionRules[origin].steps[0].dailyCheckin = false,
    value => value.sequentialActionRules[origin].steps[0].rejectionEvidence[0].verificationRequired = false,
    value => value.sequentialActionRules[origin].steps[0].url += '?different=1',
  ]) {
    const changed = structuredClone(config); mutate(changed);
    assert.equal(nativeReplayChallengeKey(target, changed), null);
  }
});

test('an unused checkbox attempt survives reconnect, but reserves atomically before one click', async t => {
  const config = await fixture(t), { scope, details } = await boundIntent(config);
  const reconnected = createSubmissionScope(config.submissionJournalPath, target, config);
  assert.equal(await reconnected.nativeChallengeMayContinue(details), true);
  const reservations = await Promise.allSettled([scope.reserveNativeChallengeClick(details), reconnected.reserveNativeChallengeClick(details)]);
  assert.equal(reservations.filter(result => result.status === 'fulfilled' && result.value === true).length, 1);
  for (const result of reservations) {
    if (result.status === 'rejected') assert.match(result.reason.message, /^已有一个签到任务正在(?:运行|启动)$/);
    else assert.equal(typeof result.value, 'boolean');
  }
  assert.equal(await reconnected.nativeChallengeMayContinue(details), false);
  const journal = await readSubmissionJournal(config.submissionJournalPath);
  assert.equal(journal.entries[0].state, 'intent');
  assert.equal(journal.entries[0].history.filter(event => event.event === 'native_challenge_click_reserved').length, 1);
  assert.doesNotMatch(JSON.stringify(journal), /password|cookie|token|PRIVATE/);
});

test('changed document, account, profile, rules and legacy intents cannot resume a checkbox attempt', async t => {
  const config = await fixture(t), { details } = await boundIntent(config, 'a'.repeat(64));
  const scope = createSubmissionScope(config.submissionJournalPath, target, config);
  assert.equal(await scope.nativeChallengeMayContinue(details), true);
  for (const change of [{ documentStartedAt: details.documentStartedAt + 1 },
    { accountFingerprint: 'b'.repeat(64) }, { accountFingerprint: undefined }, { ruleKey: 'b'.repeat(64) }]) {
    assert.equal(await scope.reserveNativeChallengeClick({ ...details, ...change }), false);
  }
  const differentProfile = { ...config, automationUserDataDir: 'data/another-profile' };
  assert.equal(await createSubmissionScope(config.submissionJournalPath, target, differentProfile).nativeChallengeMayContinue(details), false);
  const differentAccount = { ...target, accountKey: 'another' };
  assert.equal(await createSubmissionScope(config.submissionJournalPath, differentAccount, config).nativeChallengeMayContinue(details), false);
  const changed = structuredClone(config); changed.sequentialActionRules[origin].steps[0].actionTexts = ['Different'];
  assert.equal(await createSubmissionScope(config.submissionJournalPath, target, changed).nativeChallengeMayContinue(details), false);
  const legacy = await fixture(t);
  await createSubmissionScope(legacy.submissionJournalPath, target, legacy).begin();
  assert.equal(await createSubmissionScope(legacy.submissionJournalPath, target, legacy).reserveNativeChallengeClick(details), false);
});

test('a reserved verification attempt stays consumed after explicit rejection and replacement intent', async t => {
  const config = await fixture(t), { scope, details } = await boundIntent(config);
  assert.equal(await scope.reserveNativeChallengeClick(details), true);
  await scope.reject();
  const replacement = createSubmissionScope(config.submissionJournalPath, target, config);
  await replacement.begin(); await replacement.bindNativeChallengeDocument(details);
  assert.equal(await replacement.reserveNativeChallengeClick(details), false);
  assert.equal((await readSubmissionJournal(config.submissionJournalPath)).entries.length, 2);
});

test('historical cycles and malformed stored document bindings remain protected', async t => {
  const config = await fixture(t), { details } = await boundIntent(config);
  const tomorrow = new Date(Date.now() + 86400000);
  assert.equal(await createSubmissionScope(config.submissionJournalPath, target, config,
    { now: () => tomorrow }).nativeChallengeMayContinue(details), false);
  const journal = await readSubmissionJournal(config.submissionJournalPath);
  journal.entries[0].nativeChallenge.documentStartedAt = 'PRIVATE';
  await fs.writeFile(config.submissionJournalPath, JSON.stringify(journal));
  await assert.rejects(readSubmissionJournal(config.submissionJournalPath));
});

test('an explicit verification failure consumes the bounded attempt without claiming a click or releasing submission', async t => {
  const config = await fixture(t), { scope, details } = await boundIntent(config);
  await scope.finishNativeChallengeAttempt(details, 'challenge_verification_failed');
  const reconnected = createSubmissionScope(config.submissionJournalPath, target, config);
  assert.equal(await reconnected.reserveNativeChallengeClick(details), false);
  const entry = (await readSubmissionJournal(config.submissionJournalPath)).entries[0];
  assert.equal(entry.state, 'intent'); assert.equal(entry.nativeChallenge.clickReservedAt, undefined);
  assert.equal(entry.nativeChallenge.outcome, 'challenge_verification_failed');
});

test('late CF reconnect clicks only verification; observers, duplicate attempts and completed actions never click', async t => {
  const config = await fixture(t), page = new EventEmitter();
  const documentStartedAt = Date.now() - 10000;
  let clock = 0, actionClicks = 0, verificationClicks = 0, provider = 'unknown', done = false;
  page.url = () => origin + '/calendar'; page.isClosed = () => false;
  page.route = async () => {}; page.unroute = async () => {};
  page.evaluate = async () => documentStartedAt;
  const options = { now: () => clock, delay: async ms => { clock += ms; }, waitMs: 1500,
    dismiss: async () => {},
    readEvidence: async () => ({ done, status: done ? 'signed' : 'ready', state: { status: 'ready' } }),
    readReady: async () => ({ buttonReady: !actionClicks, widgetPresent: actionClicks > 0,
      responseReady: false, verificationProvider: provider, pageStatus: actionClicks ? 'verification_required' : 'ready' }),
    clickAction: async (_page, _step, _origins, before) => { await before(); actionClicks++; return { clicked: true }; },
    advanceChallenge: async (_page, _origin, { beforeClick }) => {
      if (await beforeClick() !== true) return { clicked: false, outcome: 'challenge_attempt_blocked' };
      verificationClicks++; return { clicked: true, outcome: 'challenge_checkbox_clicked' };
    } };
  const pending = await continueNativeSamePage(page, { origin, allowedOrigins: [origin] }, config, options);
  assert.equal(pending.submissionAttempted, true); assert.equal(actionClicks, 1); assert.equal(verificationClicks, 0);
  provider = 'cloudflare';
  await continueNativeSamePage(page, { origin, allowedOrigins: [origin] }, config, { ...options, continuationOnly: true });
  await continueNativeSamePage(page, { origin, allowedOrigins: [origin] }, config, { ...options, readOnly: true });
  assert.equal(verificationClicks, 0);
  await continueNativeSamePage(page, { origin, allowedOrigins: [origin] }, config, options);
  assert.equal(verificationClicks, 1); assert.equal(actionClicks, 1);
  await continueNativeSamePage(page, { origin, allowedOrigins: [origin] }, config, options);
  assert.equal(verificationClicks, 1); assert.equal(actionClicks, 1);
  done = true;
  const completed = await continueNativeSamePage(page, { origin, allowedOrigins: [origin] }, config, { ...options, readOnly: true });
  assert.equal(completed.status, 'signed');
  assert.equal((await readSubmissionJournal(config.submissionJournalPath)).entries[0].state, 'confirmed');
});

const browserFixture = { skip: process.env.CHECKIN_BROWSER_FIXTURES !== '1', timeout: 45000 };
test('offline Edge resumes the delayed closed-root iframe after reconnect without another check-in click', browserFixture, async t => {
  const config = await fixture(t), browser = await chromium.launch({ channel: 'msedge', headless: true });
  t.after(() => browser.close()); const page = await browser.newPage();
  let verificationClicks = 0;
  const mouseClick = page.mouse.click.bind(page.mouse);
  page.mouse.click = async (...args) => { verificationClicks++; return mouseClick(...args); };
  await page.route('**/*', route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== origin) return route.fulfill({ contentType: 'text/html',
      body: '<input type="checkbox" onclick="parent.postMessage(\'done\',\'*\')">' });
    if (request.method() === 'POST') return route.fulfill({ status: 422, contentType: 'application/json',
      body: JSON.stringify({ msg: 'verification required' }) });
    return route.fulfill({ contentType: 'text/html', body: `<button onclick="this.disabled=true;
      window.actionClicks=(window.actionClicks||0)+1;fetch('/attendance',{method:'POST'});
      const host=document.createElement('div');host.className='verification';document.body.append(host);
      setTimeout(()=>{const frame=document.createElement('iframe');frame.width='300';frame.height='80';
        frame.src='https://challenges.cloudflare.com/fixture';host.attachShadow({mode:'closed'}).append(frame);
        window.widgetVisible=true;},2200);">Check in</button>
      <script>addEventListener('message',e=>{if(e.origin==='https://challenges.cloudflare.com'&&e.data==='done'){
        document.querySelector('.verification').remove();document.body.insertAdjacentHTML('beforeend','<p class="completed">Done</p>');}});</script>` });
  });
  await page.goto(origin + '/calendar');
  const ordinaryTarget = { origin, allowedOrigins: [origin] };
  const pending = await continueNativeSamePage(page, ordinaryTarget, config, { waitMs: 1000 });
  assert.notEqual(pending.status, 'signed');
  await page.waitForFunction(() => window.widgetVisible === true);
  const completed = await continueNativeSamePage(page, ordinaryTarget, config, { waitMs: 12000,
    advanceChallenge: (active, expected, options) => clickVisibleNativeChallengeControl(active, expected,
      { actionTexts: ['Check in'], clickChallenge: true, challengeFrameStableMs: 1000 }, options) });
  assert.equal(completed.status, 'signed', JSON.stringify(completed));
  assert.equal(await page.evaluate(() => window.actionClicks), 1);
  assert.equal(verificationClicks, 1);
  const journal = await readSubmissionJournal(config.submissionJournalPath);
  assert.equal(journal.entries.length, 1); assert.equal(journal.entries[0].state, 'confirmed');
  assert.ok(journal.entries[0].nativeChallenge.clickReservedAt);
});
