import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { guardPageSubmissions } from '../src/submission-guard.mjs';

const origin = 'https://route.example', endpoint = origin + '/attendance';
const fixture = { skip: process.env.CHECKIN_BROWSER_FIXTURES !== '1', timeout: 20000 };
for (const order of ['guard_first', 'freeze_first', 'context_freeze']) {
  test(`submission guard composes with a frozen endpoint: ${order}`, fixture, async t => {
    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    t.after(() => browser.close());
    const context = await browser.newContext(), page = await context.newPage();
    let delivered = 0, frozen = 0, begun = 0;
    await context.route('**/*', route => {
      if (route.request().method() === 'POST') delivered++;
      return route.fulfill({ contentType: 'text/html', body: '<main>Fixture</main>' });
    });
    await page.goto(origin + '/');
    const scope = { begin: async () => { begun++; } };
    const freeze = async route => { frozen++; await route.abort('blockedbyclient'); };
    const surface = order === 'context_freeze' ? context : page;
    let guard;
    if (order === 'guard_first') guard = await guardPageSubmissions(page, { origin }, scope);
    await surface.route(endpoint, freeze);
    if (!guard) guard = await guardPageSubmissions(page, { origin }, scope);
    const post = () => page.evaluate(url => fetch(url, { method: 'POST' }).then(() => true, () => false), endpoint);
    assert.equal(await post(), false); assert.equal(frozen, 1); assert.equal(delivered, 0);
    assert.equal(begun, order === 'guard_first' ? 0 : 1);
    await surface.unroute(endpoint, freeze);
    const prior = begun;
    assert.equal(await post(), true); assert.equal(delivered, 1); assert.equal(begun, prior + 1);
    await guard.stop();
    assert.equal(await post(), true); assert.equal(delivered, 2); assert.equal(begun, prior + 1);
    const readOnly = await guardPageSubmissions(page, { origin }, scope, { readOnly: true });
    assert.equal(await post(), false); assert.equal(delivered, 2); assert.equal(begun, prior + 1);
    await readOnly.stop();
    const pending = await guardPageSubmissions(page, { origin }, { begin: async () => { throw Error('pending'); } });
    assert.equal(await post(), false); assert.equal(delivered, 2);
    await pending.stop();
  });
}
