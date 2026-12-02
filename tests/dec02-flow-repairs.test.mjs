import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { chromium } from 'playwright-core';
import { readSamePageReadiness, getSamePageManualRule } from '../src/same-page-checkin.mjs';
import { continueNativeSamePage } from '../src/same-page-sequential.mjs';
import { watchConfiguredSequentialResponses } from '../src/browser.mjs';
import { watchVerificationDiagnostics } from '../src/verification-diagnostics.mjs';
import { sanitizeSubmissionDiagnostics } from '../src/sequential-click-diagnostics.mjs';
import { mergeManualSessionDiagnostics } from '../src/manual-session-diagnostics.mjs';
import { piggoCalendarRule, readPiggoCalendarState } from '../src/piggo-calendar.mjs';
import { submissionProtectionCause } from '../src/result-presentation.mjs';
import { createSubmissionScope } from '../src/submission-guard.mjs';

const origin = 'https://checkin.example', target = { origin, allowedOrigins: [origin] };
const rule = { browserMode: 'native', expectedPath: '/calendar', sequentialActionType: 'daily_checkin',
  actionName: 'Check in', widgetSelector: '.site-cap', responseSelector: 'input[name=cf-turnstile-response]',
  verificationProvider: 'auto', nativeClickChallenge: true, startActionBeforeChallenge: true, siteReplaysAfterChallenge: true };
const step = { url: origin + '/calendar', actionType: 'daily_checkin', actionTexts: ['Check in'],
  actionTags: ['BUTTON'], dailyCheckin: true, acceptGenericCheckinState: false,
  responseEvidence: [{ urlIncludes: '/attendance', methods: ['POST'], statuses: [200], successAny: [{ path: 'ok', equals: true }] }] };

test('auto verification records the observed provider separately from configuration', () => {
  assert.equal(getSamePageManualRule(target, { samePageManualCheckinRules: { [origin]: rule } }).verificationProvider, 'auto');
  const page = new EventEmitter(), watcher = watchVerificationDiagnostics(page, { provider: 'auto' });
  assert.equal(watcher.diagnostics().provider, 'unknown');
  watcher.observeReadiness({ verificationProvider: 'cloudflare', widgetPresent: true, verificationStage: 'visible_unknown' });
  let saved = sanitizeSubmissionDiagnostics({ verification: { ...watcher.diagnostics(), token: 'PRIVATE_VALUE' } });
  assert.equal(saved.verification.provider, 'cloudflare');
  assert.equal(saved.verification.configuredProvider, 'auto');
  assert.equal(saved.verification.manualRequired, false);
  watcher.observeReadiness({ verificationProvider: 'aliyun', widgetPresent: true, verificationStage: 'awaiting_drag' });
  saved = sanitizeSubmissionDiagnostics({ verification: watcher.diagnostics() });
  assert.equal(saved.verification.provider, 'aliyun'); assert.equal(saved.verification.manualRequired, true);
  const stages = mergeManualSessionDiagnostics(null, { status: 'needs_attention', submissionDiagnostics: saved });
  assert.deepEqual(stages.events.filter(e => e.kind === 'verification').map(e => e.provider), ['cloudflare', 'aliyun']);
  assert.doesNotMatch(JSON.stringify(saved), /PRIVATE_VALUE|token/);
  const history = mergeManualSessionDiagnostics(null, { status: 'needs_attention', readiness: {
    verificationProvider: 'mixed', verificationStage: 'visible_unknown', widgetPresent: true },
    submissionDiagnostics: { verification: { ...watcher.diagnostics(), provider: 'mixed' } } });
  assert.equal(history.events.at(-1).provider, 'mixed');
  watcher.stop(); assert.equal(page.listenerCount('requestfailed'), 0);
});

for (const provider of ['cloudflare', 'aliyun', 'unknown', 'mixed']) {
  test(`auto continuation only sends confirmed CF to the existing helper: ${provider}`, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dec02-provider-'));
    t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
    const config = { submissionJournalPath: path.join(root, 'journal.json'),
      samePageManualCheckinRules: { [origin]: rule }, sequentialActionRules: { [origin]: { steps: [step] } } };
    const page = new EventEmitter(); let clock = 0, clicks = 0, routes = 0, removed = 0;
    page.url = () => step.url; page.isClosed = () => false;
    page.route = async () => { routes++; }; page.unroute = async () => { removed++; };
    const result = await continueNativeSamePage(page, target, config, {
      now: () => clock, delay: async ms => { clock += ms; }, waitMs: 1500, dismiss: async () => {},
      readEvidence: async () => ({ done: false, state: { status: 'interactive_challenge' } }),
      readReady: async () => ({ verificationProvider: provider, widgetPresent: true, responseReady: false, buttonReady: false,
        verificationStage: 'visible_unknown', pageStatus: 'verification_required' }),
      advanceChallenge: async () => { clicks++; return { clicked: true, outcome: 'clicked' }; },
      clickAction: () => assert.fail('ordinary submission must wait'),
    });
    assert.equal(clicks, Number(provider === 'cloudflare'));
    assert.equal(result.submissionDiagnostics.verification.provider, provider);
    assert.equal(routes, 1); assert.equal(removed, 1);
    assert.deepEqual(result.submissionDiagnostics.submissionGuard,
      { blockedCount: 0, readOnlyBlockedCount: 0, intentBlockedCount: 0, documentBlockedCount: 0 });
    assert.equal(page.listenerCount('response'), 0); assert.equal(page.listenerCount('requestfailed'), 0);
    if (provider !== 'aliyun') assert.notEqual(result.failureCode, 'same_page_aliyun_verification_required');
  });
}

test('same-page setup failure removes installed diagnostic listeners', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dec02-setup-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const config = { submissionJournalPath: path.join(root, 'journal.json'),
    samePageManualCheckinRules: { [origin]: rule }, sequentialActionRules: { [origin]: { steps: [step] } } };
  const page = new EventEmitter(); page.route = async () => { throw new Error('Setup failed'); };
  await assert.rejects(continueNativeSamePage(page, target, config), /Setup failed/);
  for (const event of ['response', 'request', 'requestfailed', 'frameattached', 'console']) assert.equal(page.listenerCount(event), 0);
});

test('an existing uncertain intent cannot start another auto CF click round', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dec02-protected-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const config = { submissionJournalPath: path.join(root, 'journal.json'),
    samePageManualCheckinRules: { [origin]: rule }, sequentialActionRules: { [origin]: { steps: [step] } } };
  const scope = createSubmissionScope(config.submissionJournalPath, { ...target, actionType: step.actionType }, config);
  await scope.begin();
  const page = new EventEmitter(); let clock = 0;
  page.url = () => step.url; page.isClosed = () => false;
  page.route = () => assert.fail('pending site replay must not be intercepted');
  const result = await continueNativeSamePage(page, target, config, {
    now: () => clock, delay: async ms => { clock += ms; }, waitMs: 1000, dismiss: async () => {},
    readEvidence: async () => ({ done: false, state: { status: 'interactive_challenge' } }),
    readReady: async () => ({ verificationProvider: 'cloudflare', widgetPresent: true, responseReady: false, buttonReady: false }),
    advanceChallenge: () => assert.fail('existing intent cannot start another verification round'),
  });
  assert.equal(result.failureCode, 'submission_quarantined'); assert.equal((await scope.pending()).length, 1);
});

test('sequential requests distinguish no headers, body processing and failed requests', async () => {
  const page = new EventEmitter(), watcher = watchConfiguredSequentialResponses(page, step, origin);
  const request = () => ({ url: () => origin + '/attendance', method: () => 'POST' });
  const first = request(); page.emit('request', first);
  assert.equal(watcher.diagnostics().submissionPendingResponseCount, 1);
  assert.equal(watcher.diagnostics().submissionAwaitingResponseCount, 1);
  let finish;
  page.emit('response', { request: () => first, url: first.url, status: () => 200,
    json: () => new Promise(resolve => { finish = resolve; }) });
  assert.equal(watcher.diagnostics().submissionAwaitingResponseCount, 0);
  assert.equal(watcher.diagnostics().submissionResponseProcessingCount, 1);
  assert.equal(watcher.diagnostics().submissionPendingResponseCount, 1);
  finish({ ok: true }); await new Promise(resolve => setImmediate(resolve));
  assert.equal(watcher.diagnostics().submissionPendingResponseCount, 0);
  const second = request(); page.emit('request', second); page.emit('requestfailed', second);
  assert.equal(watcher.diagnostics().submissionFailedRequestCount, 1);
  assert.equal(watcher.diagnostics().submissionPendingResponseCount, 0);
  page.emit('response', { request: () => ({ url: () => origin + '/unrelated', method: () => 'GET' }),
    json: () => assert.fail('unrelated body must not be read') });
  assert.equal(watcher.diagnostics().submissionResponseProcessingCount, 0);
  await watcher.stop(); assert.equal(page.listenerCount('response'), 0);
  const fixed = sanitizeSubmissionDiagnostics({ ...watcher.diagnostics(), submissionGuard: {
    blockedCount: 1, intentBlockedCount: 1, privateField: 'PRIVATE' } });
  assert.equal(fixed.submissionFailedRequestCount, 1); assert.equal(fixed.submissionGuard.blockedCount, 1);
  assert.doesNotMatch(JSON.stringify(fixed), /PRIVATE|privateField/);
});

test('current CF or unknown panels are not described as Aliyun', () => {
  for (const provider of ['cloudflare', 'unknown', 'mixed']) {
    const cause = submissionProtectionCause({ failureCode: 'submission_quarantined', submissionObservation: {
      status: 'unconfirmed', readiness: { widgetPresent: true, verificationStage: 'visible_unknown', verificationProvider: provider },
      submissionDiagnostics: { verification: { provider: 'aliyun' } } } });
    assert.doesNotMatch(cause, /阿里云/);
    assert.match(cause, provider === 'cloudflare' ? /Cloudflare/ : /类型尚未确定/);
  }
});

const at = new Date('2026-12-02T02:00:00Z'), today = '2026-12-02';
const envelope = data => ({ code: 0, msg: '', data });
function calendarContext(t, scenario, delayMs = 0) {
  const frame = {}, listeners = new Map(); let url = 'about:blank', closed = false;
  const respond = (endpoint, data, status = 200) => ({ url: () => origin + endpoint,
    request: () => ({ method: () => 'GET', frame: () => frame }), status: () => status,
    headers: () => ({ date: at.toUTCString() }), fromServiceWorker: () => false,
    text: async () => scenario === 'body' && endpoint.endsWith('/calendar') ? new Promise(() => {}) : JSON.stringify(data) });
  const page = { mainFrame: () => frame, on: (name, fn) => listeners.set(name, fn), off: name => listeners.delete(name),
    route: async () => {}, url: () => url, evaluate: async () => at.getTime() - 1, close: async () => { closed = true; },
    goto: async next => {
      url = next;
      if (scenario === 'navigation') throw new Error('Timeout PRIVATE');
      listeners.get('response')(respond('/v1/web/me', envelope({ user: { id: 7 } }), scenario === 'http' ? 500 : 200));
      if (scenario === 'missing') return;
      const timer = setTimeout(() => listeners.get('response')?.(respond('/v1/web/calendar', envelope({ cells: [], selected: today,
        detail: { is_today: true, ymd: scenario === 'invalid' ? '2026-12-01' : today, attendance: { status: 'checked' } } }))), delayMs);
      t.after(() => clearTimeout(timer));
    } };
  return { newPage: async () => page, newCDPSession: async () => ({ send: async () => {}, detach: async () => {} }),
    closed: () => closed };
}

test('PigGo defaults to 30 seconds and validates private bounded budgets', async t => {
  const config = { piggoCalendarRules: { [origin]: { enabled: true } } };
  const context = calendarContext(t, 'signed');
  const result = await readPiggoCalendarState(context, target, config, { now: () => at });
  assert.equal(result.status, 'already_signed'); assert.equal(result.calendarDiagnostics.budgetMs, 30000);
  assert.equal(context.closed(), true);
  for (const timeoutMs of [0, 99, 30001, '30000', 1.5]) {
    assert.throws(() => piggoCalendarRule(target, { piggoCalendarRules: { [origin]: { enabled: true, timeoutMs } } }));
  }
});

for (const [scenario, outcome] of [['missing', 'calendar_missing'], ['http', 'http_error'],
  ['invalid', 'invalid_calendar'], ['body', 'body_timeout'], ['navigation', 'navigation_timeout'], ['signed', 'confirmed']]) {
  test(`PigGo passive diagnostics distinguish ${scenario}`, async t => {
    const config = { piggoCalendarRules: { [origin]: { enabled: true, timeoutMs: 250 } } };
    const context = calendarContext(t, scenario, 150);
    const result = await readPiggoCalendarState(context, target, config, { now: () => at });
    assert.equal(result.calendarDiagnostics.outcome, outcome);
    assert.equal(result.calendarDiagnostics.budgetMs, 250);
    assert.equal(result.status === 'already_signed', scenario === 'signed');
    assert.equal(context.closed(), true); assert.doesNotMatch(JSON.stringify(result), /PRIVATE|"id":7/);
  });
}

for (const scenario of ['cloudflare', 'closed_shadow', 'hidden_cf', 'aliyun', 'mixed', 'sdk_only', 'unknown', 'spoofed']) {
  test(`visible browser verification classification: ${scenario}`, {
    skip: process.env.CHECKIN_BROWSER_FIXTURES !== '1', timeout: 30000,
  }, async t => {
    const browser = await chromium.launch({ channel: 'msedge', headless: true }); t.after(() => browser.close());
    const page = await browser.newPage();
    await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<button>Check in</button>' }));
    await page.goto(origin + '/calendar');
    await page.evaluate(scenario => {
      const cf = ['cloudflare', 'closed_shadow', 'hidden_cf', 'mixed', 'spoofed'].includes(scenario);
      if (cf) {
        const frame = document.createElement('iframe'); frame.width = '300'; frame.height = '80';
        if (scenario === 'hidden_cf') frame.style.display = 'none';
        frame.src = scenario === 'spoofed' ? 'https://challenges.cloudflare.com.example/fixture' : 'https://challenges.cloudflare.com/fixture';
        if (scenario === 'closed_shadow') { const host = document.createElement('div'); document.body.append(host); host.attachShadow({ mode: 'closed' }).append(frame); }
        else document.body.append(frame);
      }
      if (['aliyun', 'mixed', 'sdk_only'].includes(scenario)) {
        const panel = document.createElement('div'); panel.id = 'aliyunCaptcha-window-embed'; panel.textContent = '拖动图块';
        if (scenario === 'sdk_only') { panel.style.display = 'none'; window.initAliyunCaptcha = () => {}; }
        document.body.append(panel);
      }
      if (scenario === 'unknown') { const panel = document.createElement('div'); panel.className = 'site-cap'; panel.textContent = 'Verify'; document.body.append(panel); }
    }, scenario);
    if (['cloudflare', 'closed_shadow', 'hidden_cf', 'mixed', 'spoofed'].includes(scenario)) await page.waitForEvent('framenavigated', {
      predicate: frame => frame.url().includes('/fixture'), timeout: 2000,
    }).catch(() => {});
    const ready = await readSamePageReadiness(page, target, rule);
    assert.equal(ready.verificationProvider, ['cloudflare', 'closed_shadow'].includes(scenario) ? 'cloudflare'
      : scenario === 'aliyun' ? 'aliyun' : scenario === 'mixed' ? 'mixed' : 'unknown');
    assert.equal(ready.widgetPresent, !['sdk_only', 'spoofed', 'hidden_cf'].includes(scenario));
    if (scenario === 'aliyun') assert.equal(ready.verificationStage, 'awaiting_drag');
  });
}
