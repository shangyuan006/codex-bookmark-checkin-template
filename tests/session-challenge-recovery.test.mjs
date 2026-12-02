import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { configuredSessionChallengeRecovery } from '../src/session-challenge-recovery.mjs';
import { configuredSavedLoginSessionRule, verifyConfiguredSavedLoginSession } from '../src/saved-login-session.mjs';
import { readNativeCheckinState } from '../src/native-checkin-state.mjs';

const origin = 'https://session.example.test';
const recovery = { provider: 'aliyun_esa', path: '/api/status', timeoutMs: 1000 };
const config = enabled => ({ savedLoginSessionRules: { [origin]: {
  type: 'bearer_refresh', refreshPath: '/api/user/auth/refresh', selfPath: '/api/user/self',
  ...(enabled ? { challengeRecovery: recovery } : {}),
} } });

test('session protection recovery is explicit, exact, same-origin and bounded', () => {
  assert.equal(configuredSessionChallengeRecovery(origin), null);
  assert.equal(configuredSavedLoginSessionRule(origin, config(true)).challengeRecovery.url, origin + '/api/status');
  for (const change of [null, { provider: 'other' }, { path: '//other.test/status' },
    { path: 'https://other.test/status' }, { path: '/api/status?secret=value' }, { path: '/api/status#value' },
    { timeoutMs: 0 }, { timeoutMs: 16000 }, { extra: true }]) {
    assert.throws(() => configuredSessionChallengeRecovery(origin, change === null ? null : { ...recovery, ...change }));
  }
});

const browserFixtures = process.env.CHECKIN_BROWSER_FIXTURES === '1';
for (const scenario of ['success', 'no_opt_in', 'blocked', 'redirect', 'writes', 'unauthorized', 'retained_changed']) {
  test(`session protection recovers through one background browser document: ${scenario}`, { skip: !browserFixtures }, async t => {
    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    t.after(() => browser.close());
    const context = await browser.newContext(), page = await context.newPage();
    let statusLoads = 0, refreshes = 0, checkinWrites = 0, otherOriginLoads = 0, creates = 0, foreground = 0;
    const originalSession = context.newCDPSession.bind(context);
    context.newCDPSession = async target => {
      const session = await originalSession(target), send = session.send.bind(session);
      session.send = async (method, args) => {
        if (method === 'Target.createTarget') { creates++; assert.equal(args.background, true); }
        if (method === 'Page.bringToFront' || method === 'Target.activateTarget') foreground++;
        return send(method, args);
      };
      return session;
    };
    await context.route('**/*', async route => {
      const r = route.request(), u = new URL(r.url());
      if (u.origin !== origin) { otherOriginLoads++; return route.abort(); }
      if (u.pathname === '/dashboard/overview') return route.fulfill({ contentType: 'text/html',
        body: '<a href="/logout">退出登录</a><p>' + '已登录控制台。'.repeat(30) + '</p>' });
      const passed = (await r.allHeaders()).cookie?.includes('fixture_passed=1');
      if (u.pathname === '/api/status') {
        statusLoads++;
        if (scenario === 'redirect') return route.fulfill({ status: 302, headers: { location: 'https://other.example.test/' } });
        if (scenario === 'retained_changed') await page.evaluate(() => history.pushState(null, '', '/dashboard/changed'));
        if (passed) return route.fulfill({ json: { success: true, data: {} } });
        const write = scenario === 'writes' ? "fetch('/api/user/checkin',{method:'POST'}).catch(()=>{});" : '';
        return route.fulfill({ contentType: 'text/html', body: '<script>var arg1="fixture";/* acw_sc__v2 */'
          + (scenario === 'blocked' ? '' : write + "document.cookie=['fixture_passed=1','path=/'].join(';');location.reload();") + '</script>' });
      }
      if (u.pathname === '/api/user/auth/refresh') {
        refreshes++;
        assert.equal(r.method(), 'POST');
        if (!passed) return route.fulfill({ contentType: 'text/html', body: '<script>var arg1="fixture";/* acw_sc__v2 */</script>' });
        if (scenario === 'unauthorized') return route.fulfill({ status: 401, json: { success: false } });
        return route.fulfill({ json: { success: true, data: { access_token: '<fixture-token>', token_type: 'Bearer' } } });
      }
      if (u.pathname === '/api/user/self') {
        assert.equal((await r.allHeaders()).authorization, 'Bearer <fixture-token>');
        return route.fulfill({ json: { success: true, data: { id: 7 } } });
      }
      if (r.method() === 'POST') checkinWrites++;
      return route.abort();
    });
    await page.goto(origin + '/dashboard/overview');
    page.goto = page.reload = () => assert.fail('the retained page must not reload or navigate');
    const result = await verifyConfiguredSavedLoginSession(page, origin, config(scenario !== 'no_opt_in'));
    const valid = ['success', 'writes'].includes(scenario);
    assert.equal(result.status, valid ? 'valid' : scenario === 'unauthorized' ? 'invalid' : 'unknown');
    assert.equal(page.url(), origin + (scenario === 'retained_changed' ? '/dashboard/changed' : '/dashboard/overview'));
    assert.equal(context.pages().length, 1);
    assert.equal(creates, scenario === 'no_opt_in' ? 0 : 1);
    assert.equal(foreground, 0); assert.equal(checkinWrites, 0); assert.equal(otherOriginLoads, 0);
    assert.ok(refreshes <= 2);
    if (scenario === 'blocked') {
      const firstLoads = statusLoads;
      const again = await verifyConfiguredSavedLoginSession(page, origin, config(true));
      assert.equal(again.status, 'unknown');
      assert.equal(statusLoads, firstLoads, 'reconnecting must honor the document cooldown');
      const native = await readNativeCheckinState(page, origin, config(true));
      assert.equal(native.state.status, 'interactive_challenge');
      assert.equal(native.state.failureCode, 'session_challenge');
      assert.equal(statusLoads, firstLoads);
    }
    assert.doesNotMatch(JSON.stringify(result), /fixture-token|access_token|arg1|acw_sc__v2/);
  });
}
