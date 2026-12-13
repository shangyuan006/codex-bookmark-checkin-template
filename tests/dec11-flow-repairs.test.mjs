import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { clickVisibleNativeChallengeControl } from '../src/native-checkin-action.mjs';
import { watchVerificationDiagnostics } from '../src/verification-diagnostics.mjs';
import { sanitizeSubmissionDiagnostics } from '../src/sequential-click-diagnostics.mjs';
import { mergeManualSessionDiagnostics } from '../src/manual-session-diagnostics.mjs';
import { createSubmissionScope, readSubmissionJournal } from '../src/submission-guard.mjs';
import { readLoopbackCdpTargets } from '../src/native-cdp.mjs';
import { inspectManualSessionPresence } from '../src/manual-target-presence.mjs';

test('verification diagnostics separate console observations from click readiness and completion', async t => {
  let clock = 0;
  const page = new EventEmitter(), watcher = watchVerificationDiagnostics(page, { now: () => clock });
  t.after(() => watcher.stop());
  const error = () => page.emit('console', { text: () => '[Cloudflare Turnstile] Error: 600010 PRIVATE_TOKEN' });
  error();
  assert.equal(watcher.beginClickAttempt(), 1);
  clock = 100; error();
  watcher.observeClickProgress({ phase: 'dispatch_click' });
  clock = 150; error();
  watcher.finishClickAttempt({ clicked: true, outcome: 'challenge_checkbox_clicked', details: {
    documentLoaded: true, controlVisible: true, controlEnabled: true, controlUnchecked: true,
    loading: false, positionStable: true, hitTarget: true, preClickRechecked: true,
    frameStableMs: 3200, reservationWaitMs: 170, recheckCount: 2, layoutChangeCount: 1,
    frameUrl: 'https://private.example/?token=PRIVATE_TOKEN', token: 'PRIVATE_TOKEN', x: 234, backendNodeId: 42,
  } });
  clock = 200; error();
  watcher.observeReadiness({ widgetPresent: true, verificationStage: 'checking' });
  clock = 300; watcher.observeReadiness({ widgetPresent: false, verificationStage: 'passed' });
  const diagnostics = sanitizeSubmissionDiagnostics({ verification: watcher.diagnostics() });
  assert.equal(diagnostics.verification.click.details.preClickRechecked, true);
  assert.equal(diagnostics.verification.click.details.layoutChangeCount, 1);
  assert.deepEqual(diagnostics.verification.errorObservations.map(error => error.phase),
    ['unassociated', 'before_click', 'dispatching', 'after_click']);
  assert.deepEqual(diagnostics.verification.errorObservations.map(error => error.attemptId), [undefined, 1, 1, 1]);
  assert.equal(diagnostics.verification.errorObservations[0].association, 'unassociated');
  assert.ok(diagnostics.verification.errorObservations.slice(1).every(error => error.association === 'temporal_only' && error.source === 'console'));
  assert.equal(diagnostics.verification.widgetStage, 'passed');
  assert.equal(diagnostics.status, undefined, 'neither a click nor a passed widget confirms check-in');
  const history = mergeManualSessionDiagnostics(null, { status: 'needs_attention', submissionDiagnostics: diagnostics });
  assert.equal(history.events.find(event => event.verificationClick)?.verificationClick.details.recheckCount, 2);
  assert.equal(history.events.filter(event => event.verificationError).length, 4);
  const nextHistory = mergeManualSessionDiagnostics(history, { status: 'needs_attention', submissionDiagnostics: diagnostics },
    new Date(Date.now() + 1000));
  assert.equal(nextHistory.events.filter(event => event.verificationError).length, 4, 'reobserving one pass must not duplicate error history');
  assert.equal(nextHistory.events.filter(event => event.verificationClick).length, 1);
  assert.doesNotMatch(JSON.stringify({ diagnostics, history }), /PRIVATE|private\.example|frameUrl|backendNodeId|"x"|token/);

  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'checkin-dec11-diagnostics-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const target = { origin: 'https://checkin.example', actionType: 'checkin' };
  const journal = path.join(directory, 'journal.json'), scope = createSubmissionScope(journal, target, {});
  await scope.begin();
  await scope.observe({ status: 'unconfirmed', submissionDiagnostics: diagnostics });
  const restarted = createSubmissionScope(journal, target, {});
  const raw = JSON.stringify(await readSubmissionJournal(journal));
  assert.match(raw, /preClickRechecked/); assert.match(raw, /temporal_only/);
  assert.doesNotMatch(raw, /PRIVATE|private\.example|backendNodeId|frameUrl/);
  await assert.rejects(restarted.begin(), /不确定提交/);
});

test('manual page inventory uses IPv6 fallback and preserves the session identity check', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'checkin-dec11-presence-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.mkdir(path.join(directory, 'config')); await fs.mkdir(path.join(directory, 'tmp'));
  const identity = 'a'.repeat(32), origin = 'https://checkin.example';
  await fs.writeFile(path.join(directory, 'config/config.json'), '{}');
  const statePath = path.join(directory, 'tmp/manual-session.json');
  const state = { launchMarker: identity, nativeDebugPort: 12345, targets: [{ origin }] };
  await fs.writeFile(statePath, JSON.stringify(state));
  const endpoints = [];
  const fetchImpl = async endpoint => {
    endpoints.push(endpoint);
    if (endpoint.includes('127.0.0.1')) throw new Error('ECONNREFUSED');
    return { ok: true, json: async () => [{ type: 'page', url: origin + '/calendar', id: 'b'.repeat(32) }] };
  };
  assert.deepEqual(await inspectManualSessionPresence(directory, 'ordinary', identity, { fetchImpl }), { reason: 'ready', counts: [1] });
  assert.deepEqual(endpoints, ['http://127.0.0.1:12345/json/list', 'http://[::1]:12345/json/list']);
  assert.deepEqual(await inspectManualSessionPresence(directory, 'ordinary', identity, { fetchImpl: async endpoint => {
    await fs.writeFile(statePath, JSON.stringify({ ...state, launchMarker: 'c'.repeat(32) }));
    return fetchImpl(endpoint);
  } }), { counts: null, reason: 'session_changed' });
  await assert.rejects(readLoopbackCdpTargets(0), /参数无效/);
});

test('offline Edge rechecks loaded CF controls after reservation before dispatching one click', {
  skip: process.env.CHECKIN_BROWSER_FIXTURES !== '1', timeout: 120000,
}, async t => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const origin = 'https://checkin.example';
  const rule = { actionTexts: ['签到'], clickChallenge: true, challengeFrameStableMs: 3000 };
  let slowResource = false, closedWidget = true;
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin === origin) return route.fulfill({ contentType: 'text/html', body: '<div id="host"></div>' });
    assert.equal(url.hostname, 'challenges.cloudflare.com');
    if (url.pathname === '/slow.css') {
      await new Promise(resolve => setTimeout(resolve, 1800));
      return route.fulfill({ contentType: 'text/css', body: 'body{background:white}' });
    }
    return route.fulfill({ contentType: 'text/html', body: `<div id="widget"></div><script>
      window.root=${closedWidget ? "document.querySelector('#widget').attachShadow({mode:'closed'})" : "document.querySelector('#widget')"};
      window.install=()=>{
        root.innerHTML='<label for="check"><input id="check" type="checkbox">Verify you are human</label>';
        root.querySelector('input').addEventListener('click',()=>parent.postMessage({kind:'checked',loaded:document.readyState==='complete'},'${origin}'));
      }; install();
      </script>${slowResource ? '<link rel="stylesheet" href="/slow.css">' : ''}` });
  });
  const mount = async () => {
    await page.goto(origin + '/calendar');
    await page.evaluate(() => {
      window.clicks = 0; window.loadedOnClick = false;
      window.addEventListener('message', event => {
        if (event.data?.kind === 'checked') { window.clicks++; window.loadedOnClick = event.data.loaded; }
      });
      document.querySelector('#host').attachShadow({ mode: 'closed' }).innerHTML =
        '<iframe style="border:0;width:300px;height:70px" src="https://challenges.cloudflare.com/widget"></iframe>';
    });
  };
  const widget = () => page.frames().find(frame => frame.url().startsWith('https://challenges.cloudflare.com/'));
  const assertOneClick = async result => {
    assert.equal(result.clicked, true, JSON.stringify(result));
    assert.equal(result.details.documentLoaded, true); assert.equal(result.details.preClickRechecked, true);
    assert.equal(result.details.hitTarget, true); assert.ok(result.details.frameStableMs >= 3000);
    await page.waitForFunction(() => window.clicks === 1);
    assert.equal(await page.evaluate(() => window.loadedOnClick), true);
  };
  await t.test('a visible checkbox waits for its document to finish loading', async () => {
    slowResource = true; await mount();
    const startedAt = Date.now();
    const result = await clickVisibleNativeChallengeControl(page, origin, rule);
    await assertOneClick(result);
    assert.ok(Date.now() - startedAt >= 4500, 'must wait for the pending stylesheet and then the stability interval');
    slowResource = false;
  });
  await t.test('moving the iframe during reservation uses its new location after another stability interval', async () => {
    await mount(); let reservations = 0, movedAt;
    const result = await clickVisibleNativeChallengeControl(page, origin, rule, { beforeClick: async () => {
      reservations++; movedAt = Date.now();
      await page.evaluate(() => { document.querySelector('#host').style.transform = 'translate(170px,110px)'; });
      return true;
    } });
    await assertOneClick(result); assert.equal(reservations, 1);
    assert.ok(result.details.layoutChangeCount >= 1); assert.ok(Date.now() - movedAt >= 3000);
  });
  await t.test('replacing a checkbox during reservation reacquires the new control without another reservation', async () => {
    await mount(); let reservations = 0;
    const result = await clickVisibleNativeChallengeControl(page, origin, rule, { beforeClick: async () => {
      reservations++; await widget().evaluate(() => window.install()); return true;
    } });
    await assertOneClick(result); assert.equal(reservations, 1); assert.ok(result.details.controlReplacementCount >= 1);
  });
  await t.test('an overlay added during reservation blocks the real mouse click', async () => {
    await mount();
    const result = await clickVisibleNativeChallengeControl(page, origin, rule, { beforeClick: async () => {
      await page.evaluate(() => {
        const overlay = document.createElement('div'); overlay.style = 'position:fixed;inset:0;z-index:999;background:white';
        document.body.append(overlay);
      });
      return true;
    } });
    assert.equal(result.clicked, false); assert.equal(result.outcome, 'challenge_obstructed', JSON.stringify(result));
    assert.equal(result.details.preClickRechecked, true); assert.equal(result.details.hitTarget, false);
    assert.equal(await page.evaluate(() => window.clicks), 0);
  });
  await t.test('a loading panel appearing during reservation is allowed to settle before a fresh wait', async () => {
    await mount();
    const result = await clickVisibleNativeChallengeControl(page, origin, rule, { beforeClick: async () => {
      await widget().evaluate(() => {
        const loading = document.createElement('p'); loading.id = 'loading'; loading.textContent = 'Verifying'; root.append(loading);
        setTimeout(() => root.querySelector('#loading').remove(), 500);
      });
      return true;
    } });
    await assertOneClick(result); assert.ok(result.details.layoutChangeCount >= 1);
  });
  await t.test('a page reload during reservation stops without clicking the replacement document', async () => {
    await mount();
    const result = await clickVisibleNativeChallengeControl(page, origin, rule, { beforeClick: async () => {
      await page.reload(); return true;
    } });
    assert.equal(result.clicked, false); assert.equal(result.outcome, 'challenge_document_changed');
  });
  await t.test('a visible busy indicator without text also prevents an early click', async () => {
    await mount();
    const result = await clickVisibleNativeChallengeControl(page, origin, rule, { beforeClick: async () => {
      await widget().evaluate(() => {
        const loading = document.createElement('div'); loading.setAttribute('aria-busy', 'true');
        loading.style = 'width:20px;height:20px'; root.append(loading);
        setTimeout(() => loading.remove(), 500);
      });
      return true;
    } });
    await assertOneClick(result); assert.ok(result.details.layoutChangeCount >= 1);
  });
  await t.test('the ordinary iframe fallback also rechecks after reservation', async () => {
    const frameReady = page.waitForEvent('framenavigated', { predicate: frame => frame.url() === 'https://challenges.cloudflare.com/widget' });
    closedWidget = false; await mount(); await frameReady; await widget().waitForLoadState('load');
    const context = page.context();
    const fallbackContext = new Proxy(context, { get: (object, property) => property === 'newCDPSession' ? undefined
      : typeof object[property] === 'function' ? object[property].bind(object) : object[property] });
    const fallbackPage = new Proxy(page, { get: (object, property) => property === 'context' ? () => fallbackContext
      : typeof object[property] === 'function' ? object[property].bind(object) : object[property] });
    let reservations = 0;
    const result = await clickVisibleNativeChallengeControl(fallbackPage, origin, rule, { beforeClick: async () => {
      reservations++; await page.evaluate(() => { document.querySelector('#host').style.transform = 'translate(170px,110px)'; });
      return true;
    } });
    await assertOneClick(result); assert.equal(reservations, 1); assert.ok(result.details.layoutChangeCount >= 1);
    closedWidget = true;
  });
});
