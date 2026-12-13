import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readSubmissionJournal, createSubmissionScope } from '../src/submission-guard.mjs';
import { checkinCycle } from '../src/checkin-cycle.mjs';

test('journal validation rereads changes without computing a new cycle for historical entries', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'journal-validation-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'journal.json'), target = { origin: 'https://checkin.example' };
  await createSubmissionScope(file, target, {}, { now: () => new Date('2026-12-01T08:00Z') }).begin();
  const original = await fs.readFile(file, 'utf8');
  const formatter = Intl.DateTimeFormat;
  try {
    Intl.DateTimeFormat = function () { assert.fail('stored identity validation must not calculate today'); };
    const journal = await readSubmissionJournal(file);
    assert.equal(journal.entries.length, 1);
    assert.equal(await fs.readFile(file, 'utf8'), original);
    journal.entries[0].identity.siteOrigin = 'http://unsafe.example';
    await fs.writeFile(file, JSON.stringify(journal));
    await assert.rejects(readSubmissionJournal(file));
    await fs.writeFile(file, original);
    assert.equal((await readSubmissionJournal(file)).entries.length, 1);
  } finally { Intl.DateTimeFormat = formatter; }
});

test('reused timezone formatter recomputes dates across midnight and both DST transitions', () => {
  const origin = 'https://checkin.example';
  const config = { siteCycleRules: { [origin]: { timeZone: 'America/New_York', resetAt: '00:00' } } };
  const before = checkinCycle(origin, config, new Date('2026-03-08T04:59Z'));
  const spring = checkinCycle(origin, config, new Date('2026-03-08T12:00Z'));
  const fall = checkinCycle(origin, config, new Date('2026-11-01T12:00Z'));
  assert.notEqual(before.id, spring.id);
  assert.equal((Date.parse(spring.endAt) - Date.parse(spring.startAt)) / 3600000, 23);
  assert.equal((Date.parse(fall.endAt) - Date.parse(fall.startAt)) / 3600000, 25);
  assert.deepEqual(checkinCycle(origin, config, new Date('2026-03-08T12:00Z')), spring);
});

test('repeated observations fold without losing time, count, state transitions or quarantine', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'journal-observations-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'journal.json'), target = { origin: 'https://checkin.example' };
  let time = Date.parse('2026-12-01T08:00Z');
  const scope = createSubmissionScope(file, target, {}, { now: () => new Date(time) });
  await scope.begin();
  for (let i = 0; i < 8; i++) { time += 5000; await scope.observe({ status: 'interactive_challenge' }); }
  let [entry] = (await readSubmissionJournal(file)).entries;
  assert.equal(entry.history.length, 2);
  assert.equal(entry.history[1].observations, 8);
  assert.equal(entry.history[1].firstAt, '2026-12-01T08:00:05.000Z');
  assert.equal(entry.history[1].at, '2026-12-01T08:00:40.000Z');
  assert.equal((await scope.pending()).length, 1);
  time += 5000; await scope.observe({ status: 'login_required' });
  time += 5000; await scope.observe({ status: 'interactive_challenge' });
  [entry] = (await readSubmissionJournal(file)).entries;
  assert.equal(entry.history.length, 4);
  entry.history[1].firstAt = '2026-12-02T08:00:00Z';
  await fs.writeFile(file, JSON.stringify({ version: 1, entries: [entry] }));
  await assert.rejects(readSubmissionJournal(file));
});

test('verification clocks fold on copies while diagnostic changes and attempt identities remain distinct', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'journal-verification-clocks-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'journal.json'), target = { origin: 'https://checkin.example' };
  let time = Date.parse('2026-12-13T08:00:00Z');
  const scope = createSubmissionScope(file, target, {}, { now: () => new Date(time) });
  await scope.begin();
  const diagnostic = { submissionRequestCount: 1, verification: { provider: 'cloudflare', widgetStage: 'checking',
    startedAt: new Date(time).toISOString(), firstWidgetAfterMs: 10,
    events: [{ kind: 'widget_checking', elapsedMs: 10, provider: 'cloudflare' }],
    errorObservations: [{ code: 600010, elapsedMs: 20, attemptId: 1, phase: 'after_click' }],
    click: { clicked: true, outcome: 'challenge_checkbox_clicked', attemptId: 1,
      startedAt: new Date(time).toISOString(), details: { frameStableMs: 3000, reservationWaitMs: 1, positionStable: true } } } };
  const observe = async value => { time += 5000; await scope.observe({ status: 'interactive_challenge', submissionDiagnostics: value }); };
  await observe(diagnostic);
  const original = (await readSubmissionJournal(file)).entries[0].history.at(-1).submissionObservation;
  const clocks = structuredClone(diagnostic);
  clocks.verification.startedAt = new Date(time).toISOString(); clocks.verification.firstWidgetAfterMs = 100;
  clocks.verification.events[0].elapsedMs = 200; clocks.verification.errorObservations[0].elapsedMs = 210;
  clocks.verification.click.startedAt = new Date(time).toISOString(); clocks.verification.click.details.frameStableMs = 4000;
  const before = structuredClone(clocks); await observe(clocks); assert.deepEqual(clocks, before);
  let history = (await readSubmissionJournal(file)).entries[0].history;
  assert.equal(history.length, 2); assert.equal(history.at(-1).observations, 2);
  assert.deepEqual(history.at(-1).submissionObservation, original, 'retain the representative diagnostic timeline');
  for (const mutate of [value => value.verification.provider = 'aliyun',
    value => value.verification.widgetStage = 'expired', value => value.verification.events[0].kind = 'widget_expired',
    value => value.verification.errorObservations[0].code++, value => value.verification.errorObservations[0].phase = 'before_click',
    value => value.verification.click.attemptId++, value => value.verification.click.details.positionStable = false,
    value => value.submissionRequestCount++]) {
    const changed = structuredClone(clocks); mutate(changed);
    const count = (await readSubmissionJournal(file)).entries[0].history.length;
    await observe(changed); await observe(clocks);
    assert.equal((await readSubmissionJournal(file)).entries[0].history.length, count + 2);
  }
  assert.equal((await scope.pending()).length, 1);
  await assert.rejects(createSubmissionScope(file, target, {}).begin());
});
