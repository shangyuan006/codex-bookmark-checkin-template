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
