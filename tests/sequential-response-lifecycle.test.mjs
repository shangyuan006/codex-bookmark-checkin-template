import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { watchConfiguredSequentialResponses } from '../src/browser.mjs';
import { sanitizeSubmissionDiagnostics } from '../src/sequential-click-diagnostics.mjs';
import { mergeManualSessionDiagnostics } from '../src/manual-session-diagnostics.mjs';

const origin = 'https://checkin.example';
const step = {
  responseEvidence: [{ urlIncludes: '/attendance', methods: ['POST'], statuses: [200], successAny: [{ path: 'ok', equals: true }] }],
  rejectionEvidence: [{ urlIncludes: '/attendance', urlPath: '/attendance', methods: ['POST'], statuses: [422], successAny: [{ path: 'rejected', equals: true }] }],
};
function observe(json, status = 200, options = {}) {
  const page = new EventEmitter();
  const watcher = watchConfiguredSequentialResponses(page, step, origin, options);
  const request = { url: () => origin + '/attendance', method: () => 'POST' };
  const response = { request: () => request, url: request.url, status: () => status, json };
  page.emit('request', request); page.emit('response', response);
  return { page, watcher, request, response };
}

for (const status of [200, 422]) {
  test(`body timeout preserves uncertainty even after a late ${status} body`, { timeout: 5000 }, async () => {
    let finish;
    const { watcher } = observe(() => new Promise(resolve => { finish = resolve; }), status,
      { responseTimeoutMs: 20, stopTimeoutMs: 100 });
    await delay(60);
    const diagnostics = watcher.diagnostics();
    assert.equal(diagnostics.submissionResponseProcessingCount, 0);
    assert.equal(diagnostics.submissionBodyTimeoutCount, 1);
    assert.equal(diagnostics.submissionBodyUnconfirmedCount, 1);
    assert.equal(diagnostics.submissionPendingResponseCount, 1);
    finish(status === 200 ? { ok: true } : { rejected: true });
    await delay(0);
    assert.equal(watcher.confirmed(), false);
    assert.equal(watcher.allSubmissionsRejected(), false);
    assert.equal(await watcher.stop(), false);
    assert.equal(sanitizeSubmissionDiagnostics(diagnostics).submissionBodyTimeoutCount, 1);
    const history = mergeManualSessionDiagnostics(null, { status: 'unconfirmed', submissionDiagnostics: diagnostics });
    const submission = history.events.find(event => event.kind === 'submission');
    assert.equal(submission.submissionBodyTimeoutCount, 1);
    assert.equal(submission.submissionBodyUnconfirmedCount, 1);
  });
}

test('stop cancels a hung body, is idempotent, and detaches only its listeners', { timeout: 5000 }, async () => {
  let finish;
  const { page, watcher, request, response } = observe(() => new Promise(resolve => { finish = resolve; }), 200,
    { responseTimeoutMs: 30000, stopTimeoutMs: 20 });
  const otherListener = () => {}; page.on('response', otherListener);
  const first = watcher.stop(); assert.equal(watcher.stop(), first);
  assert.equal(await first, false);
  assert.equal(watcher.diagnostics().submissionBodyUnconfirmedCount, 1);
  assert.equal(watcher.diagnostics().submissionBodyTimeoutCount, 0);
  assert.equal(page.listenerCount('request'), 0); assert.equal(page.listenerCount('requestfailed'), 0);
  assert.deepEqual(page.listeners('response'), [otherListener]);
  finish({ ok: true }); page.emit('request', request); page.emit('response', response);
  await delay(0);
  assert.equal(watcher.confirmed(), false);
  assert.equal(watcher.diagnostics().submissionRequestCount, 1);
});

test('stop allows a timely body to finish before its budget expires', { timeout: 5000 }, async () => {
  let finish;
  const { watcher } = observe(() => new Promise(resolve => { finish = resolve; }), 200,
    { responseTimeoutMs: 1000, stopTimeoutMs: 1000 });
  const stopped = watcher.stop(); finish({ ok: true });
  assert.equal(await stopped, true);
  assert.equal(watcher.diagnostics().submissionPendingResponseCount, 0);
});

for (const json of [() => Promise.reject(new Error('private response')), () => { throw new Error('private response'); }]) {
  test('unreadable body remains unknown and cannot authorize a retry', async () => {
    const { watcher } = observe(json, 422);
    assert.equal(await watcher.stop(), false);
    assert.equal(watcher.allSubmissionsRejected(), false);
    assert.equal(watcher.diagnostics().submissionBodyUnconfirmedCount, 1);
    assert.doesNotMatch(JSON.stringify(watcher.diagnostics()), /private response/);
  });
}
