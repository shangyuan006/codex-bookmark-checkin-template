import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { hasCloudflareDomFrame, readCloudflareFrameEvidence } from '../src/challenge-frame-state.mjs';
import { readClosedShadowChallengeState } from '../src/closed-shadow-challenge.mjs';
import { readSamePageReadiness } from '../src/same-page-checkin.mjs';
import { continueNativeSamePage } from '../src/same-page-sequential.mjs';
import { clickVisibleNativeChallengeControl } from '../src/native-checkin-action.mjs';
import { watchVerificationDiagnostics } from '../src/verification-diagnostics.mjs';
import { sanitizeSubmissionDiagnostics } from '../src/sequential-click-diagnostics.mjs';
import { mergeManualSessionDiagnostics } from '../src/manual-session-diagnostics.mjs';
import { createSubmissionScope, readSubmissionJournal } from '../src/submission-guard.mjs';
import { resultDisplayReason } from '../src/result-presentation.mjs';

const origin = 'https://checkin.example';
const target = { origin, allowedOrigins: [origin] };
const cf = 'https://challenges.cloudflare.com/fixture';
async function directory(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'checkin-dec12-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  return root;
}

test('provider discovery uses the live frame tree when a replacement has no DOM src yet', async () => {
  for (const [url, visible, expected] of [[cf, true, true], [cf, false, false],
    ['https://challenges.cloudflare.com.example/fixture', true, false]]) {
    let owners = 0, detached = 0, documents = 0;
    const client = { send: async (method, params) => {
      if (method === 'DOM.getDocument') { documents++; return { root: { children: [{ nodeName: 'IFRAME', backendNodeId: 7 }] } }; }
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { url: origin }, childFrames: [{ frame: { id: 'fixture', url } }] } };
      if (method === 'DOM.getFrameOwner') { owners++; assert.equal(params.frameId, 'fixture'); return { backendNodeId: 7 }; }
      if (method === 'DOM.resolveNode') return { object: { objectId: 'owner' } };
      if (method === 'Runtime.callFunctionOn') return { result: { value: visible } };
      return {};
    }, detach: async () => detached++ };
    assert.equal(await hasCloudflareDomFrame({ context: () => ({ newCDPSession: async () => client }) }), expected);
    assert.equal(owners, url === cf ? 1 : 0); assert.equal(detached, 1);
    assert.equal(documents, url === cf ? 0 : 1, 'known frame owners avoid full DOM serialization');
  }
});

test('a known provider with an unreadable CDP owner cannot prove widget absence', async () => {
  let detached = 0;
  const client = { send: async method => {
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'child', url: cf } } };
    if (method === 'DOM.getFrameOwner') throw Error('replacing');
    if (method === 'DOM.getDocument') return { root: { children: [] } };
    return {};
  }, detach: async () => { detached++; } };
  assert.equal(await hasCloudflareDomFrame({ context: () => ({ newCDPSession: async () => client }) }), null);
  assert.equal(detached, 1);
});

test('a stalled Frame owner stays unresolved and cannot delay the next readiness check', async () => {
  let resolveOwner, disposed = false;
  const frame = { url: () => cf, frameElement: () => new Promise(resolve => { resolveOwner = resolve; }) };
  const startedAt = Date.now();
  const evidence = await readCloudflareFrameEvidence({ frames: () => [frame], evaluate: async () => false }, origin);
  assert.ok(Date.now() - startedAt < 1500);
  assert.equal(evidence[0].inspectionState, 'unreadable');
  assert.equal(evidence[0].loading, true); assert.equal(evidence[0].resolvedState, false);
  resolveOwner({ isVisible: async () => false, dispose: async () => { disposed = true; } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(disposed, true, 'late owner handles must still be released');
});

test('a timed-out browser DOM probe detaches its diagnostic session', async () => {
  let rejectDocument, detached = 0;
  const client = { send: async method => method === 'DOM.getDocument'
    ? new Promise((_resolve, reject) => { rejectDocument = reject; }) : {},
  detach: async () => { detached++; rejectDocument?.(new Error('detached')); } };
  assert.equal(await hasCloudflareDomFrame({ context: () => ({ newCDPSession: async () => client }) }), null);
  assert.ok(detached > 0);
});

test('only confirmed detached frames are absent; unreadable live frames remain unresolved', async () => {
  for (const detached of [true, false]) {
    const frame = { url: () => cf, isDetached: () => detached,
      frameElement: async () => { throw new Error('unreadable'); } };
    const evidence = await readCloudflareFrameEvidence({ frames: () => [frame], evaluate: async () => false }, origin);
    assert.equal(evidence.length, detached ? 0 : 1);
    if (!detached) assert.equal(evidence[0].inspectionState, 'unreadable');
  }
});

test('post-click diagnostics distinguish a passed widget, missing replay and final request results', async t => {
  const page = new EventEmitter(), watcher = watchVerificationDiagnostics(page);
  t.after(() => watcher.stop());
  const requests = { submissionRequestCount: 1, submissionResponseCount: 1, submissionRejectedCount: 1 };
  watcher.observeSubmission(requests); watcher.beginClickAttempt();
  watcher.finishClickAttempt({ clicked: true, outcome: 'challenge_checkbox_clicked' });
  watcher.observeReadiness({ verificationStage: 'checking', widgetPresent: true });
  assert.equal(watcher.diagnostics().postClick.outcome, 'awaiting_verification');
  watcher.observeReadiness({ verificationStage: 'passed', widgetPresent: true, responseReady: true });
  assert.equal(watcher.diagnostics().postClick.outcome, 'verification_passed_without_submission');
  watcher.observeReadiness({ verificationStage: 'absent', widgetPresent: false, responseReady: false });
  assert.equal(watcher.diagnostics().postClick.outcome, 'verification_passed_without_submission');
  watcher.observeSubmission({ ...requests, submissionRequestCount: 2 });
  assert.equal(watcher.diagnostics().postClick.outcome, 'submission_observed');
  watcher.observeSubmission({ submissionRequestCount: 2, submissionResponseCount: 2, submissionRejectedCount: 2 });
  assert.equal(watcher.diagnostics().postClick.outcome, 'submission_rejected');
  watcher.observeSubmission({ submissionRequestCount: 2, submissionResponseCount: 2, submissionRejectedCount: 1,
    submissionResponseConfirmed: true });
  assert.equal(watcher.diagnostics().postClick.outcome, 'submission_confirmed');
  const raw = watcher.diagnostics();
  raw.postClick.token = 'PRIVATE'; raw.postClick.frameUrl = 'PRIVATE';
  const diagnostic = sanitizeSubmissionDiagnostics({ verification: raw });
  assert.equal(diagnostic.verification.postClick.additionalRequestCount, 1);
  assert.equal(diagnostic.verification.postClick.responseReadyObserved, true);
  const observedAt = new Date(Date.now() + 2000);
  const history = mergeManualSessionDiagnostics(null, { status: 'unconfirmed', submissionDiagnostics: diagnostic }, observedAt);
  assert.equal(history.events.find(event => event.verificationPostClick)?.verificationPostClick.outcome, 'submission_confirmed');
  assert.equal(history.events.find(event => event.verificationPostClick)?.at, observedAt.toISOString());
  const repeated = mergeManualSessionDiagnostics(history, { status: 'unconfirmed', submissionDiagnostics: diagnostic },
    new Date(observedAt.getTime() + 1000));
  assert.equal(repeated.events.filter(event => event.verificationPostClick).length, 1);
  assert.doesNotMatch(JSON.stringify({ diagnostic, history }), /PRIVATE|frameUrl|token/);

  const root = await directory(t), file = path.join(root, 'journal.json');
  const scope = createSubmissionScope(file, target, {}); await scope.begin();
  await scope.observe({ status: 'unconfirmed', submissionDiagnostics: diagnostic });
  const journal = await readSubmissionJournal(file);
  assert.match(JSON.stringify(journal), /submission_confirmed/);
  assert.equal(journal.entries[0].state, 'uncertain', 'diagnostics alone are never completion evidence');
  await assert.rejects(createSubmissionScope(file, target, {}).begin(), /不确定提交/);
});

for (const [stage, outcome] of [['rejected', 'verification_rejected'], ['expired', 'verification_expired'],
  ['absent', 'widget_disappeared']]) {
  test(`post-click ${stage} never implies a passed verification or completed check-in`, t => {
    const watcher = watchVerificationDiagnostics(new EventEmitter()); t.after(() => watcher.stop());
    watcher.beginClickAttempt(); watcher.finishClickAttempt({ clicked: true, outcome: 'challenge_checkbox_clicked' });
    watcher.observeReadiness({ verificationStage: stage, widgetPresent: stage !== 'absent' });
    const diagnostic = sanitizeSubmissionDiagnostics({ verification: watcher.diagnostics() });
    assert.equal(diagnostic.verification.postClick.outcome, outcome);
    assert.equal(diagnostic.verification.postClick.passedPanelObserved, false);
    assert.equal(diagnostic.status, undefined);
  });
}

test('passed and expired CF panels have accurate pending-result explanations', () => {
  for (const [verificationStage, pattern] of [['passed', /显示通过.*等待站点提交/], ['expired', /已过期/]]) {
    const reason = resultDisplayReason({ status: 'needs_attention', failureCode: 'submission_quarantined',
      submissionObservation: { readiness: { widgetPresent: true, verificationProvider: 'cloudflare', verificationStage } } });
    assert.match(reason, pattern);
  }
});

for (const replay of [true, false]) test(`offline Edge observes a 12-second CF flow with stalled Frame owner, replay=${replay}`, {
  skip: process.env.CHECKIN_BROWSER_FIXTURES !== '1', timeout: 60000,
}, async t => {
  const root = await directory(t), browser = await chromium.launch({ channel: 'msedge', headless: true });
  t.after(() => browser.close()); const page = await browser.newPage();
  let requests = 0, verificationClicks = 0, routed = false;
  const attendance = route => {
    requests++;
    return route.fulfill({ status: requests === 1 ? 422 : 200,
      json: requests === 1 ? { msg: 'Verification required' } : { ok: true } });
  };
  await page.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.hostname === 'challenges.cloudflare.com') return route.fulfill({ contentType: 'text/html', body: `<div id="host"></div><script>
      const root=document.querySelector('#host').attachShadow({mode:'closed'});
      root.innerHTML='<label><input type="checkbox">Verify you are human</label>';
      root.querySelector('input').addEventListener('click',()=>{
        root.innerHTML='<p>Verifying</p>';
        setTimeout(()=>{root.innerHTML='<p>Success!</p>';parent.postMessage('passed','${origin}');},200);
      });</script>` });
    assert.equal(url.origin, origin);
    if (request.method() === 'POST') return attendance(route);
    return route.fulfill({ contentType: 'text/html', body: `<button class="daily">Check in</button><script>
      const button=document.querySelector('button');window.actionClicks=0;window.timedOut=false;
      button.addEventListener('click',async()=>{
        window.actionClicks++;button.disabled=true;await fetch('/attendance',{method:'POST'});
        const host=document.createElement('div');host.className='verification';document.body.append(host);
        host.attachShadow({mode:'closed'}).innerHTML='<iframe style="border:0;width:300px;height:80px" src="${cf}"></iframe>';
        window.deadline=setTimeout(()=>{window.timedOut=true;host.remove();button.disabled=false;},12000);
      });
      addEventListener('message',event=>{if(event.origin!=='https://challenges.cloudflare.com'||event.data!=='passed')return;
        clearTimeout(window.deadline);if(!${replay})return;setTimeout(async()=>{
          const response=await fetch('/attendance',{method:'POST'});if(!response.ok)return;
          document.querySelector('.verification').remove();button.remove();
          document.body.insertAdjacentHTML('beforeend','<span class="completed">Done</span>');
        },1800);
      });</script>` });
  });
  await page.goto(origin + '/calendar');
  const frames = page.frames.bind(page);
  page.frames = () => frames().map(frame => frame.url() === cf ? new Proxy(frame, {
    get: (object, key) => key === 'frameElement' ? () => new Promise(() => {})
      : typeof object[key] === 'function' ? object[key].bind(object) : object[key],
  }) : frame);
  const config = { automationUserDataDir: path.join(root, 'profile'), submissionJournalPath: path.join(root, 'journal.json'),
    samePageManualCheckinRules: { [origin]: { browserMode: 'native', expectedPath: '/calendar',
      widgetSelector: '.verification', responseSelector: 'input[name=response]', verificationProvider: 'auto',
      sequentialActionType: 'daily_checkin', nativeClickChallenge: true, startActionBeforeChallenge: true,
      siteReplaysAfterChallenge: true, verificationTimeoutMs: 30000 } },
    sequentialActionRules: { [origin]: { steps: [{ url: origin + '/calendar', actionType: 'daily_checkin',
      actionTexts: ['Check in'], actionTags: ['BUTTON'], dailyCheckin: true, acceptGenericCheckinState: false,
      completedControl: { selector: '.completed', textPattern: '^Done$', allowNonInteractive: true },
      rejectionEvidence: [{ urlPath: '/attendance', methods: ['POST'], statuses: [422], verificationRequired: true,
        rejectedAny: [{ path: 'msg', equals: 'Verification required' }] }],
      responseEvidence: [{ urlIncludes: '/attendance', methods: ['POST'], statuses: [200], successAny: [{ path: 'ok', equals: true }] }] }] } } };
  const result = await continueNativeSamePage(page, target, config, { waitMs: replay ? 20000 : 10000,
    readReady: async (...args) => {
      // Install the offline endpoint after the production guard route, whose
      // fallback preserves the earlier offline route in the handler chain.
      if (!routed) { routed = true; await page.route(origin + '/attendance', attendance); }
      return readSamePageReadiness(...args);
    },
    advanceChallenge: async (active, expected, options) => {
      const observed = await readSamePageReadiness(active, target, { ...config.samePageManualCheckinRules[origin], actionName: 'Check in' });
      assert.equal(observed.verificationProvider, 'cloudflare');
      assert.equal((await readClosedShadowChallengeState(active, origin)).stage, 'awaiting_trigger');
      const result = await clickVisibleNativeChallengeControl(active, expected,
        { actionTexts: ['Check in'], clickChallenge: true, challengeFrameStableMs: 3000 }, options);
      verificationClicks += Number(result.clicked); return result;
    } });
  assert.equal(result.status, replay ? 'signed' : 'needs_attention', JSON.stringify(result));
  assert.equal(await page.evaluate(() => window.timedOut), false);
  assert.equal(await page.evaluate(() => window.actionClicks), 1);
  assert.equal(requests, replay ? 2 : 1, 'only the site may replay the initial request');
  assert.equal(verificationClicks, 1);
  const diagnostics = sanitizeSubmissionDiagnostics(result.submissionDiagnostics);
  assert.equal(diagnostics.verification.postClick.outcome, replay ? 'submission_confirmed' : 'verification_passed_without_submission');
  assert.equal(diagnostics.verification.postClick.additionalRequestCount, Number(replay));
  assert.equal(diagnostics.verification.postClick.passedPanelObserved, true);
  assert.ok(diagnostics.verification.events.some(event => event.kind === 'widget_passed'));
  const journal = await readSubmissionJournal(config.submissionJournalPath);
  assert.equal(journal.entries.length, 1); assert.equal(journal.entries[0].state, replay ? 'confirmed' : 'uncertain');
  if (!replay) await assert.rejects(createSubmissionScope(config.submissionJournalPath,
    { ...target, actionType: 'daily_checkin' }, config).begin(), /不确定提交/);
});

test('offline Edge reads final closed-root CF panels without any mouse input', {
  skip: process.env.CHECKIN_BROWSER_FIXTURES !== '1', timeout: 30000,
}, async t => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true }); t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: new URL(route.request().url()).origin === origin
    ? `<div id="host"></div><script>document.querySelector('#host').attachShadow({mode:'closed'}).innerHTML=
      '<iframe style="border:0;width:300px;height:80px" src="${cf}"></iframe>';</script>`
    : '<div id="host"></div><script>window.root=document.querySelector("#host").attachShadow({mode:"closed"});</script>' }));
  await page.goto(origin + '/calendar');
  const frame = page.frames().find(frame => frame.url() === cf);
  assert.ok(frame); await frame.waitForLoadState('load');
  page.mouse.click = () => assert.fail('read-only widget observations cannot send input');
  for (const [html, stage] of [['<p>Verifying</p>', 'checking'], ['<p>Verification failed</p>', 'rejected'],
    ['<p>Verification expired</p>', 'expired'], ['<p>Success!</p>', 'passed'],
    ['<label><input type="checkbox" checked>Verify you are human</label>', 'visible_unknown']]) {
    await frame.evaluate(html => { window.root.innerHTML = html; }, html);
    assert.equal((await readClosedShadowChallengeState(page, origin))?.stage, stage);
  }
});
