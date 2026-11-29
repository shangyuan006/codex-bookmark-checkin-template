import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { normalizeSequentialStatusCheck } from '../src/sequential-status.mjs';
import { pageDailyStatusPayload, readPageDailyStatus } from '../src/page-daily-status.mjs';
import { tryConfiguredSequentialActions } from '../src/browser.mjs';
import { createSubmissionScope, readSubmissionJournal } from '../src/submission-guard.mjs';

const origin = 'https://daily.example', target = { origin, actionType: 'daily_checkin' };
const raw = { reader: 'page_daily_date', url: origin + '/api/portal/me', readOnly: true,
  signedDateField: 'user.last_signin_date', accountField: 'user.id', successField: 'code', successValue: 'ok',
  timeZone: 'Asia/Shanghai', sessionHandshakePaths: ['/api/portal/auth/browser-session'] };
const rule = normalizeSequentialStatusCheck(raw, origin + '/me/signin');
const now = new Date('2026-11-26T04:00:00Z');
const payload = (date = '2026-11-26', id = 42) => ({ code: 'ok', user: { id, last_signin_date: date }, private: 'never-persist' });

test('page date rules reject unsafe initialization paths and invalid field contracts', () => {
  for (const change of [{ accountField: '' }, { signedDateField: 'a[0]' }, { successValue: true },
    { sessionHandshakePaths: ['/api/checkin'] }, { sessionHandshakePaths: ['//outside.example/session'] },
    { sessionHandshakePaths: ['/api/session?secret=x'] }, { timeZone: 'invalid' },
    { expectedAccountFingerprint: 'bad' }, { url: 'https://other.example/api/me' }]) {
    assert.throws(() => normalizeSequentialStatusCheck({ ...raw, ...change }, origin + '/me/signin'));
  }
});

test('strict daily dates and anonymous accounts distinguish signed from unknown', () => {
  assert.equal(pageDailyStatusPayload(payload(), rule, origin, '2026-11-26').status, 'already_signed');
  assert.equal(pageDailyStatusPayload(payload('2026-11-25'), rule, origin, '2026-11-26').status, 'not_signed');
  for (const value of [payload('2026-11-27'), payload('2026-02-30'), payload(null), payload('', 42),
    payload('2026-11-26', '42'), payload('2026-11-26', -1), { ...payload(), code: 'OK' }]) {
    assert.equal(pageDailyStatusPayload(value, rule, origin, '2026-11-26'), null);
  }
  assert.equal(pageDailyStatusPayload(payload(), { ...rule, expectedAccountFingerprint: 'a'.repeat(64) }, origin, '2026-11-26'), null);
});

function passiveFixture(change = {}) {
  const page = new EventEmitter(), frame = {}, requests = [], commands = [];
  let routing, closed = false;
  Object.assign(page, { mainFrame: () => frame, url: () => change.pageUrl ?? rule.pageUrl,
    route: async (_pattern, fn) => { routing = fn; }, close: async () => { closed = true; },
    goto: async () => {
      for (const [method, pathname] of [['POST', '/api/portal/auth/browser-session'], ['POST', '/api/checkin'], ['POST', '/outside']]) {
        const request = { method: () => method, url: () => (pathname === '/outside' ? 'https://outside.example' : origin) + pathname };
        await routing({ request: () => request, fallback: async () => requests.push('allowed'), abort: async () => requests.push('blocked') });
      }
      page.emit('response', { url: () => change.responseUrl ?? rule.url, request: () => ({ method: () => 'GET',
        frame: () => change.foreignFrame ? {} : frame }), status: () => change.status ?? 200,
        headers: () => ({ date: now.toUTCString(), ...change.headers }), fromServiceWorker: () => !!change.sw,
        text: async () => change.stall ? new Promise(() => {}) : JSON.stringify(change.body ?? payload()) });
    } });
  const context = { newPage: async () => page, newCDPSession: async () => ({
    send: async name => { commands.push(name); }, detach: async () => {} }) };
  return { context, requests, commands, closed: () => closed };
}

for (const [name, change, expected] of [
  ['fresh', {}, 'already_signed'], ['unsigned', { body: payload('2026-11-25') }, 'not_signed'],
  ['expired', { headers: { date: new Date(now - 400000).toUTCString() } }, 'unconfirmed'],
  ['cached', { headers: { age: '1' } }, 'unconfirmed'], ['sw', { sw: true }, 'unconfirmed'],
  ['warning', { headers: { warning: '110 stale' } }, 'unconfirmed'], ['login', { status: 401 }, 'login_required'],
  ['foreign frame', { foreignFrame: true }, 'unconfirmed'], ['foreign url', { responseUrl: origin + '/other' }, 'unconfirmed'],
  ['navigation', { pageUrl: origin + '/login' }, 'unconfirmed'], ['future', { body: payload('2026-11-27') }, 'unconfirmed'],
  ['stalled body', { stall: true }, 'unconfirmed'],
]) test(`passive daily reader: ${name}`, async () => {
  const view = passiveFixture(change);
  const result = await readPageDailyStatus(view.context, rule, target, {}, { now: () => now, timeoutMs: 100 });
  assert.equal(result.status, expected);
  assert.deepEqual(view.requests, ['allowed', 'blocked', 'blocked']);
  assert.ok(view.commands.includes('Network.setCacheDisabled'));
  assert.equal(view.closed(), true);
  assert.doesNotMatch(JSON.stringify(result), /never-persist|last_signin_date|browser-session/);
  if (expected === 'already_signed') assert.equal(result.evidence.binding.actionType, 'daily_checkin');
});

test('incompatible reset cycles cannot reuse a calendar date', async () => {
  const view = passiveFixture();
  assert.equal((await readPageDailyStatus(view.context, rule, target,
    { siteCycleRules: { [origin]: { resetAt: '12:00' } } }, { now: () => now })).status, 'unconfirmed');
  assert.equal(view.requests.length, 0);
});

test('offline Edge initializes the session, ignores the stale button and confirms one real action by date', {
  skip: process.env.CHECKIN_BROWSER_FIXTURES !== '1', timeout: 30000,
}, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'page-date-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext(), page = await context.newPage();
  let signed = true, submits = 0, handshakes = 0;
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/portal/auth/browser-session') {
      handshakes++; return route.fulfill({ contentType: 'application/json', body: '{}' });
    }
    if (url.pathname === '/api/checkin') { signed = true; submits++; return route.fulfill({ contentType: 'application/json', body: '{}' }); }
    if (url.pathname === '/api/portal/me') return route.fulfill({ contentType: 'application/json',
      headers: { Date: new Date().toUTCString() }, body: JSON.stringify(payload(signed ? today : '2020-01-01')) });
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<script>
      fetch('/api/portal/auth/browser-session',{method:'POST'}).then(()=>fetch('/api/portal/me'));
      </script><button onclick="fetch('/api/checkin',{method:'POST'})">普通签到</button>` });
  });
  const step = { url: rule.pageUrl, actionType: 'daily_checkin', dailyCheckin: true, actionTexts: ['普通签到'],
    actionTags: ['BUTTON'], acceptGenericCheckinState: false, statusCheck: raw, waitMs: 1000,
    entryNavigation: { homePath: '/', linkText: '签到', loginText: '登录' } };
  const config = { navigationTimeoutMs: 3000, submissionJournalPath: path.join(directory, 'journal.json'),
    sequentialActionRules: { [origin]: { steps: [step] } } };
  await createSubmissionScope(config.submissionJournalPath, target, config).begin();
  await page.goto(rule.pageUrl);
  assert.equal((await tryConfiguredSequentialActions(page, { origin }, config)).status, 'already_signed');
  assert.equal(submits, 0);
  assert.equal((await readSubmissionJournal(config.submissionJournalPath)).entries[0].state, 'confirmed');
  signed = false;
  config.submissionJournalPath = path.join(directory, 'new-journal.json');
  const result = await tryConfiguredSequentialActions(page, { origin }, config);
  assert.equal(result.status, 'signed'); assert.equal(submits, 1); assert.ok(handshakes >= 3);
  const entry = (await readSubmissionJournal(config.submissionJournalPath)).entries[0];
  assert.equal(entry.state, 'confirmed'); assert.match(entry.accountFingerprint, /^[a-f0-9]{64}$/);
  assert.equal(entry.history.at(-1).submissionDiagnostics.action.dispatchInvoked, true);
  assert.equal(result.actionResults[0].submissionDiagnostics.action.dispatchInvoked, true);
});
