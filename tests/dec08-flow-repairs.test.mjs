import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createSequentialVerificationRecoveryWait } from '../src/sequential-verification-recovery.mjs';
import { sanitizeSubmissionDiagnostics } from '../src/sequential-click-diagnostics.mjs';
import { inspectTargetPresence, inspectManualSessionPresence, manualTargetScopeFingerprint } from '../src/manual-target-presence.mjs';
import { powershellExecutable } from './helpers/powershell.mjs';
import { resultDisplayReason } from '../src/result-presentation.mjs';
import { chromium } from 'playwright-core';
import { continueNativeSamePage } from '../src/same-page-sequential.mjs';
import { readSamePageReadiness } from '../src/same-page-checkin.mjs';
import { readSubmissionJournal } from '../src/submission-guard.mjs';

const origin = 'https://checkin.example', identity = 'a'.repeat(32);
const base = new Date('2026-12-08T02:00:00Z');
const ready = { buttonReady: true, widgetPresent: false, responseReady: false, verificationStage: 'absent' };
const rejected = { submissionRequestCount: 1, submissionResponseCount: 1, submissionRejectedCount: 1,
  submissionVerificationRequiredCount: 1, submissionPendingResponseCount: 0,
  lastSubmissionResponseAt: base.toISOString() };

test('a delayed verification widget cannot consume the retry during a two-second empty interval', () => {
  let elapsed = 0;
  const wait = createSequentialVerificationRecoveryWait({ now: () => base.getTime() + elapsed });
  const observe = (at, state = ready, diagnostics = rejected, verification = {}) => {
    elapsed = at; return wait.observe(state, diagnostics, verification);
  };
  assert.equal(observe(0), false);
  assert.equal(observe(2000), false);
  assert.equal(wait.diagnostics().recoveryStage, 'awaiting_verification');
  assert.equal(observe(2100, { ...ready, widgetPresent: true, verificationStage: 'checking' }), false);
  assert.equal(observe(31000, { ...ready, widgetPresent: true }), false, 'a live widget outlives the waiting budget');
  assert.equal(observe(32000), false);
  assert.equal(observe(33999), false);
  assert.equal(observe(34000), true);
  assert.equal(observe(34100, { ...ready, widgetPresent: true }), false, 'a replacement widget cancels readiness');
});

test('an observed terminal verification still needs stable absence, and a later request starts a new wait', () => {
  let elapsed = 0;
  const wait = createSequentialVerificationRecoveryWait({ now: () => base.getTime() + elapsed });
  const observe = (at, state, diagnostics = rejected, verification = {}) => {
    elapsed = at; return wait.observe(state, diagnostics, verification);
  };
  observe(0, ready);
  observe(3000, { ...ready, widgetPresent: true, verificationStage: 'checking' });
  observe(4000, { ...ready, widgetPresent: true, verificationStage: 'rejected' });
  assert.equal(observe(5000, ready), false);
  assert.equal(observe(6999, ready), false);
  assert.equal(observe(7000, ready), true);
  const later = { ...rejected, submissionRequestCount: 2, submissionResponseCount: 2,
    submissionRejectedCount: 2, submissionVerificationRequiredCount: 2,
    lastSubmissionResponseAt: new Date(base.getTime() + 8000).toISOString() };
  assert.equal(observe(8000, ready, later), false);
  assert.equal(observe(10000, ready, later), false);
  assert.equal(observe(38000, ready, later), true);
  assert.equal(observe(39000, ready, { ...later, submissionPendingResponseCount: 1 }), false);
});

test('a replacement widget cannot reuse an earlier terminal result or public error', () => {
  let elapsed = 0;
  const wait = createSequentialVerificationRecoveryWait({ now: () => base.getTime() + elapsed });
  const observe = (at, state, count, codes = []) => {
    elapsed = at;
    return wait.observe(state, rejected, { challengeFrameCount: count, publicErrorCodes: codes });
  };
  observe(0, ready, 0);
  observe(1000, { ...ready, widgetPresent: true, verificationStage: 'checking' }, 1);
  observe(2000, { ...ready, widgetPresent: true, verificationStage: 'rejected' }, 1, [110600]);
  observe(3000, ready, 1, [110600]);
  observe(3500, { ...ready, widgetPresent: true, verificationStage: 'checking' }, 2, [110600]);
  assert.equal(observe(4000, ready, 2, [110600]), false);
  assert.equal(observe(6000, ready, 2, [110600]), false);
  assert.equal(wait.diagnostics().recoveryStage, 'awaiting_verification');
  assert.equal(observe(30000, ready, 2, [110600]), true);
});

test('missing verification waits its budget; unconfirmed, loading and response-bearing states never admit recovery', () => {
  let elapsed = 0;
  const wait = createSequentialVerificationRecoveryWait({ now: () => base.getTime() + elapsed, waitMs: 12000 });
  wait.observe(ready, rejected);
  elapsed = 11999; assert.equal(wait.observe(ready, rejected), false);
  elapsed = 12000; assert.equal(wait.observe(ready, rejected), true);
  for (const state of [{ ...ready, responseReady: true }, { ...ready, verificationLoadFailed: true }, { ...ready, buttonReady: false }]) {
    elapsed += 3000; assert.equal(wait.observe(state, rejected), false);
  }
  for (const diagnostics of [{ ...rejected, submissionResponseConfirmed: true }, { ...rejected, submissionRequestFailed: true },
    { ...rejected, submissionRejectedCount: 0 }, { ...rejected, submissionResponseCount: 0 }]) {
    elapsed += 3000; assert.equal(wait.observe(ready, diagnostics), false);
  }
  const safe = sanitizeSubmissionDiagnostics({ verification: { ...wait.diagnostics(), unreviewed: 'PRIVATE' } });
  assert.equal(safe.verification.recoveryWaitMs, 12000);
  assert.doesNotMatch(JSON.stringify(safe), /PRIVATE|unreviewed/);
});

test('a delayed or settling verification is described without claiming a retry or successful verification', () => {
  for (const [stage, pattern] of [['awaiting_verification', /等待可能延迟出现/], ['settling', /确认页面稳定/]]) {
    const result = { status: 'needs_attention', failureCode: 'submission_quarantined', reason: '存在尚未确认的提交',
      submissionObservation: { readiness: { widgetPresent: false }, submissionDiagnostics: { verification: { recoveryStage: stage } } } };
    assert.match(resultDisplayReason(result), pattern);
    assert.match(resultDisplayReason(result), /尚未重试签到/);
  }
});

test('presence diagnostics distinguish missing, expired, foreign, malformed and valid zero-count observations', () => {
  const fingerprint = manualTargetScopeFingerprint([{ origin }]);
  const value = { identity, checkedAt: base.toISOString(), counts: [1], scopeFingerprint: fingerprint };
  const inspect = v => inspectTargetPresence(v, identity, 1, base, fingerprint);
  assert.equal(inspect(null).reason, 'report_missing');
  assert.equal(inspect({ ...value, checkedAt: new Date(base.getTime() - 11000).toISOString() }).reason, 'report_expired');
  assert.equal(inspect({ ...value, identity: 'b'.repeat(32) }).reason, 'report_session_mismatch');
  assert.equal(inspect({ ...value, scopeFingerprint: 'b'.repeat(64) }).reason, 'report_scope_mismatch');
  assert.equal(inspect({ ...value, counts: ['1'] }).reason, 'report_invalid');
  assert.deepEqual(inspect({ ...value, counts: [0] }), { counts: [0], reason: 'ready' });
});

async function presenceFixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dec08-presence-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const profile = path.join(root, 'data/profile');
  for (const directory of ['tmp', 'config', 'data/profile/Default']) await fs.mkdir(path.join(root, directory), { recursive: true });
  await fs.writeFile(path.join(root, 'config/config.json'), JSON.stringify({ automationUserDataDir: profile }));
  await fs.writeFile(path.join(root, 'tmp/manual-session.json'), JSON.stringify({ launchMarker: identity, mode: 'native', targets: [{ origin }] }));
  return { root, profile, inspect: () => inspectManualSessionPresence(root, 'ordinary', identity, { now: base }) };
}

test('the exact disabled project extension is diagnosed, while a fresh bound report takes precedence', async t => {
  const f = await presenceFixture(t);
  await fs.writeFile(path.join(f.profile, 'Default/Secure Preferences'), JSON.stringify({
    privateValue: 'PRIVATE', extensions: { settings: {
      other: { path: path.join(f.root, 'tmp/another-extension'), disable_reasons: [1] },
    } },
  }));
  assert.equal((await f.inspect()).reason, 'report_missing');
  const preferences = { extensions: { settings: { exact: { path: path.join(f.root, 'tmp/manual-precheckin-extension'), disable_reasons: [16777216] } } } };
  await fs.writeFile(path.join(f.profile, 'Default/Secure Preferences'), JSON.stringify(preferences));
  assert.deepEqual(await f.inspect(), { counts: null, reason: 'extension_disabled' });
  await fs.writeFile(path.join(f.root, 'tmp/manual-target-presence.json'), JSON.stringify({ identity, checkedAt: base.toISOString(), counts: [1],
    scopeFingerprint: manualTargetScopeFingerprint([{ origin }]) }));
  assert.deepEqual(await f.inspect(), { counts: [1], reason: 'ready' }, 'on-disk preferences may lag a successful extension callback');
  assert.doesNotMatch(JSON.stringify(await f.inspect()), /PRIVATE|preferences|disable_reasons/);
});

test('developer-mode and browser-inventory failures remain distinct from a closed window', async t => {
  const f = await presenceFixture(t);
  await fs.writeFile(path.join(f.profile, 'Default/Preferences'), JSON.stringify({ extensions: { ui: { developer_mode: false } } }));
  assert.equal((await f.inspect()).reason, 'developer_mode_disabled');
  await fs.writeFile(path.join(f.root, 'tmp/manual-session.json'), JSON.stringify({ launchMarker: identity, nativeDebugPort: 12345, targets: [{ origin }] }));
  const result = await inspectManualSessionPresence(f.root, 'ordinary', identity, { fetchImpl: async () => { throw new Error('PRIVATE'); } });
  assert.deepEqual(result, { counts: null, reason: 'inventory_unavailable' });
  assert.equal((await inspectManualSessionPresence(f.root, 'ordinary', 'b'.repeat(32))).reason, 'session_changed');
});

const exec = promisify(execFile);
const quote = value => `'${value.replaceAll("'", "''")}'`;
test('manual handoff retains actual window state and reports fixed per-target causes without issuing a request',
  { skip: process.platform !== 'win32' }, async () => {
    const cases = ['extension_disabled', 'developer_mode_disabled', 'report_missing', 'report_expired', 'page_missing', 'page_ambiguous', 'inventory_unavailable'];
    const sessions = cases.map((reason, index) => ({ identity, visible: true, windowState: 'visible',
      targets: [{ origin: `https://target${index}.example`, targetPagePresent: false, presenceReason: reason }] }));
    sessions.push({ identity, visible: false, windowState: 'window_closed', targets: [{ origin: 'https://closed.example' }] });
    const command = `[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);
      . ${quote(path.resolve('scripts/ManualInteraction.ps1'))};
      $sessions=ConvertFrom-Json ${quote(JSON.stringify(sessions))};
      $result=Get-ManualInteractionStatus -Sessions @($sessions);
      $closed=Get-ManualInteractionStatus -Sessions @($sessions[-1]);
      @{result=$result;closed=$closed} | ConvertTo-Json -Depth 8 -Compress`;
    const { stdout } = await exec(powershellExecutable, ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true });
    const { result, closed } = JSON.parse(stdout);
    assert.equal(result.mayAskUser, false); assert.equal(result.requestState, 'observation_unavailable');
    assert.deepEqual(result.unavailableDiagnostics.map(entry => entry.reason), [...cases, 'window_closed']);
    assert.match(result.unavailableDiagnostics[0].message, /扩展已禁用/);
    assert.match(result.unavailableDiagnostics[3].message, /回报已过期/);
    assert.equal(closed.requestState, 'window_closed');
  });

test('launch checks wait for the real extension callback and report a disabled extension immediately',
  { skip: process.platform !== 'win32' }, async () => {
    const command = `[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);
      . ${quote(path.resolve('scripts/ManualInteraction.ps1'))};
      $script:attempt=0;
      function Read-FixturePresence { $script:attempt++; $global:LASTEXITCODE=0;
        if ($script:attempt -eq 1) { '{"counts":null,"reason":"report_missing"}' } else { '{"counts":[1],"reason":"ready"}' } }
      $ready=Wait-ManualPresenceAfterLaunch -Node Read-FixturePresence -Root 'fixture' -Kind ordinary -Identity ('a'*32) -TimeoutMilliseconds 1500;
      function Read-DisabledPresence { $global:LASTEXITCODE=0; '{"counts":null,"reason":"extension_disabled"}' }
      $disabled=Wait-ManualPresenceAfterLaunch -Node Read-DisabledPresence -Root 'fixture' -Kind ordinary -Identity ('a'*32);
      @{ready=$ready;disabled=$disabled;attempts=$script:attempt} | ConvertTo-Json -Depth 5 -Compress`;
    const { stdout } = await exec(powershellExecutable, ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true });
    const result = JSON.parse(stdout);
    assert.equal(result.ready.reason, 'ready'); assert.equal(result.attempts, 2);
    assert.equal(result.disabled.reason, 'extension_disabled');
  });

test('offline Edge waits for a delayed widget and follows the site replay without a second check-in click', {
  skip: process.env.CHECKIN_BROWSER_FIXTURES !== '1', timeout: 20000,
}, async t => {
  const f = await presenceFixture(t);
  const browser = await chromium.launch({ channel: 'msedge', headless: true }); t.after(() => browser.close());
  const page = await browser.newPage();
  let requests = 0, checkinClicks = 0, verificationClicks = 0, routed = false;
  await page.exposeFunction('recordCheckinClick', () => checkinClicks++);
  await page.route('**/*', route => {
    if (new URL(route.request().url()).pathname === '/attendance') {
      requests++;
      return route.fulfill({ status: requests === 1 ? 422 : 200, json: { msg: requests === 1 ? 'Verification required' : 'Done' } });
    }
    return route.fulfill({ contentType: 'text/html', body: `<a href="/logout">Logout</a><button class="daily">Check in</button>
      <script>const b=document.querySelector('button');
      b.onclick=async()=>{await recordCheckinClick();const r=await fetch('/attendance',{method:'POST'});
        if(!r.ok)setTimeout(()=>{const w=document.createElement('div');w.className='verification';w.textContent='Fixture';document.body.append(w)},3000)};
      window.completeVerification=async()=>{const r=await fetch('/attendance',{method:'POST'});if(r.ok){document.querySelector('.verification').remove();b.textContent='Done'}};
      </script>` });
  });
  await page.goto(origin + '/calendar');
  const config = { automationUserDataDir: f.profile, submissionJournalPath: path.join(f.root, 'journal.json'),
    samePageManualCheckinRules: { [origin]: { browserMode: 'native', expectedPath: '/calendar', widgetSelector: '.verification',
      responseSelector: 'input[name=response]', verificationProvider: 'auto', nativeClickChallenge: true,
      sequentialActionType: 'daily_checkin', startActionBeforeChallenge: true, siteReplaysAfterChallenge: true,
      retryRejectedVerification: true, verificationTimeoutMs: 5000 } },
    sequentialActionRules: { [origin]: { steps: [{ url: origin + '/calendar', actionType: 'daily_checkin', dailyCheckin: true,
      actionTexts: ['Check in'], actionTags: ['BUTTON'], waitMs: 100, acceptGenericCheckinState: false,
      dailyUnsignedControl: { selector: 'button.daily', textPattern: '^Check in$' },
      completedControl: { selector: 'button.daily', textPattern: '^Done$' },
      rejectionEvidence: [{ urlPath: '/attendance', methods: ['POST'], statuses: [422], verificationRequired: true,
        rejectedAny: [{ path: 'msg', equals: 'Verification required' }] }] }] } } };
  const result = await continueNativeSamePage(page, { origin }, config, { waitMs: 10000, dismiss: async () => {},
    readReady: async (...args) => {
      if (!routed) {
        routed = true;
        await page.route(origin + '/attendance', route => {
          requests++;
          return route.fulfill({ status: requests === 1 ? 422 : 200, json: { msg: requests === 1 ? 'Verification required' : 'Done' } });
        });
      }
      const readiness = await readSamePageReadiness(...args);
      return { ...readiness, verificationProvider: readiness.widgetPresent ? 'cloudflare' : 'unknown' };
    },
    advanceChallenge: async (_page, _origin, options) => {
      assert.equal(requests, 1, 'the delayed widget must appear before any retry');
      assert.equal(await options.beforeClick(), true);
      verificationClicks++;
      await page.evaluate(() => window.completeVerification());
      return { clicked: true, outcome: 'challenge_checkbox_clicked' };
    } });
  assert.equal(result.status, 'signed', JSON.stringify(result));
  assert.equal(checkinClicks, 1); assert.equal(verificationClicks, 1); assert.equal(requests, 2);
  const entries = (await readSubmissionJournal(config.submissionJournalPath)).entries;
  assert.equal(entries.length, 1); assert.equal(entries[0].state, 'confirmed');
});
