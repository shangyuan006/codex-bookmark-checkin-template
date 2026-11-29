import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { configuredIdleUnlockRule, unlockRetainedPage, resumeConfiguredIdleUnlock } from '../src/idle-unlock.mjs';

const origin = 'https://unlock.example', target = { origin };
const rule = { enabled: true, kind: 'password_srp', lockedPath: '/locked', returnPath: '/calendar',
  formSelector: 'form.step-up', headingSelector: '#idle-lock-title', headingText: '页面已锁定',
  usernameSelector: 'input[name=username]', passwordSelector: 'input[type=password]', submitText: '解锁',
  successPath: '/v1/web/me/lab-unlock/srp', sessionPath: '/v1/web/me', waitMs: 1000 };
const configuration = () => ({ idleUnlockRules: { [origin]: { ...rule } },
  samePageManualCheckinRules: { [origin]: { expectedPath: '/calendar' } } });
const credential = { username: 'fixture-user', password: ['fixture', 'secret', 'only'].join('-') };

test('idle unlock requires private opt-in and an exact same-page return route', () => {
  assert.equal(configuredIdleUnlockRule(target, {}), null);
  assert.equal(configuredIdleUnlockRule(target, { idleUnlockRules: { [origin]: { enabled: false } } }), null);
  assert.equal(configuredIdleUnlockRule(target, configuration()).returnPath, '/calendar');
  for (const change of [{ kind: 'unknown' }, { password: credential.password }, { lockedPath: '//other.example/' },
    { successPath: '/proof?secret=1' }, { returnPath: '/other' }, { submitText: '' }]) {
    const config = configuration(); Object.assign(config.idleUnlockRules[origin], change);
    assert.throws(() => configuredIdleUnlockRule(target, config));
  }
});

const browserFixtures = process.env.CHECKIN_BROWSER_FIXTURES === '1';
for (const scenario of ['success', 'rejected', 'missing_credential', 'wrong_account', 'wrong_heading', 'handler_missing', 'navigation_without_proof', 'read_only']) {
  test(`retained password unlock: ${scenario}`, { skip: !browserFixtures }, async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'idle-unlock-'));
    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    t.after(async () => { await browser.close(); await fs.rm(directory, { recursive: true, force: true }); });
    const context = await browser.newContext(), page = await context.newPage();
    const config = { ...configuration(), automationUserDataDir: path.join(directory, 'profile'),
      submissionJournalPath: path.join(directory, 'submission-journal.json') };
    let submissions = 0;
    await context.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url());
      if (request.method() === 'POST') {
        submissions++;
        return route.fulfill({ json: scenario === 'rejected' ? { code: 1, msg: 'rejected' }
          : scenario === 'navigation_without_proof' ? { code: 0, data: {} } : { code: 0, data: { m2: 'fixture-proof' } } });
      }
      if (url.pathname === '/v1/web/me') return route.fulfill({ json: {code:0,data:{user:{id:7,username:'fixture-user'}}} });
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: url.pathname === '/calendar'
        ? '<h1>Calendar ready</h1>' + (scenario === 'success' ? '<script>fetch("/v1/web/me")</script>' : '') : `<h2 id="idle-lock-title">${scenario === 'wrong_heading' ? 'Other page' : '页面已锁定'}</h2>
          <form class="step-up"><input name="username" value="fixture-user" readonly>
          <input type="password" name="password" autocomplete="current-password"><button type="submit">解锁</button></form>
          <script>${scenario === 'handler_missing' ? '/* no submit handler */' : `document.querySelector('form').onsubmit=async e=>{e.preventDefault();
            const r=await fetch('/v1/web/me/lab-unlock/srp',{method:'POST'});const v=await r.json();
            if(v.code===0)location.assign('/calendar');};`}</script>` });
    });
    await page.goto(origin + '/locked');
    const result = scenario === 'read_only'
      ? await resumeConfiguredIdleUnlock(page, target, config, { nativeDebugPort: 12345, allowSubmit: false })
      : await unlockRetainedPage(page, target, config, scenario === 'missing_credential' ? null
        : scenario === 'wrong_account' ? { ...credential, username: 'different-user' } : credential);
    const expected = { success: 'unlocked', rejected: 'unlock_rejected', missing_credential: 'credential_missing',
      wrong_account: 'account_mismatch', wrong_heading: 'form_unsupported',
      handler_missing: 'form_unsupported',
      navigation_without_proof: 'unlock_unconfirmed', read_only: 'manual_required' }[scenario];
    assert.equal(result.outcome, expected);
    assert.equal(submissions, ['success', 'rejected', 'navigation_without_proof'].includes(scenario) ? 1 : 0);
    assert.equal(result.evidence, undefined);
    if (scenario === 'rejected') {
      assert.equal((await unlockRetainedPage(page, target, config, credential)).outcome, 'attempt_already_recorded');
      assert.equal(submissions, 1);
      assert.equal(await page.locator('input[type=password]').inputValue(), '');
    }
    const saved = await fs.readFile(path.join(directory, 'idle-unlock-attempts.json'), 'utf8').catch(() => '');
    assert.doesNotMatch(JSON.stringify(result) + saved, /fixture-user|fixture-secret-only|fixture-proof/);
    assert.equal(context.pages().length, 1);
    await assert.rejects(fs.access(config.submissionJournalPath), { code: 'ENOENT' });
  });
}

test('idle unlock daily cap survives new documents and never touches the check-in journal', { skip: !browserFixtures }, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'idle-unlock-budget-'));
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  t.after(async () => { await browser.close(); await fs.rm(directory, { recursive: true, force: true }); });
  const context = await browser.newContext(); let submissions = 0;
  const config = { ...configuration(), automationUserDataDir: path.join(directory, 'profile'),
    submissionJournalPath: path.join(directory, 'submission-journal.json') };
  await context.route('**/*', route => {
    if (route.request().method() === 'POST') { submissions++; return route.fulfill({ json: { code: 1 } }); }
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<h2 id="idle-lock-title">页面已锁定</h2>
      <form class="step-up"><input name="username" value="fixture-user" readonly><input type="password"><button>解锁</button></form>
      <script>document.querySelector('form').onsubmit=e=>{e.preventDefault();fetch('/v1/web/me/lab-unlock/srp',{method:'POST'});};</script>` });
  });
  for (let index = 0; index < 4; index++) {
    const page = await context.newPage(); await page.goto(origin + '/locked');
    const result = await unlockRetainedPage(page, target, config, credential);
    assert.equal(result.outcome, index < 3 ? 'unlock_rejected' : 'attempt_budget_exhausted');
    await page.close();
  }
  assert.equal(submissions, 3);
});
