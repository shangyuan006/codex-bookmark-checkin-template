import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { acquireRunLock, releaseRunLock } from './run-lock.mjs';
import { atomicWriteJson } from './security.mjs';
import { readSubmissionJournal, outstandingSubmissions, partitionSubmissions, submissionProfileBinding } from './submission-guard.mjs';
import { unsignedRecoveryReceipt, verificationSessionRecoveryPolicy } from './unsigned-recovery.mjs';
import { exactVerificationRejection, nativeReplayChallengeKey } from './sequential-verification-recovery.mjs';

const idle = ready => ready && !ready.responseReady && !ready.verificationLoadFailed
  && (ready.widgetPresent === false || ['expired', 'rejected'].includes(ready.verificationStage))
  && !['awaiting_trigger', 'awaiting_drag', 'checking', 'passed', 'visible_unknown'].includes(ready.verificationStage);
const lastRequests = entry => entry.history.map(event => event.submissionObservation?.submissionDiagnostics)
  .filter(value => value && (value.submissionRequestCount > 0 || value.sameOriginWriteRequestCount > 0
    || value.submissionPendingResponseCount > 0 || value.submissionFailedRequestCount > 0)).at(-1);
const exactRejection = value => exactVerificationRejection(value) && value.submissionResponseStatus === 422
  && !value.submissionFailedRequestCount && !value.submissionBodyUnconfirmedCount && !value.submissionBodyTimeoutCount
  && value.sameOriginWriteRequestCount === value.submissionRequestCount
  && value.sameOriginWriteResponseCount === value.submissionResponseCount;

// This durable GET preparation never clears an intent or clicks an action.
// Submission recovery independently validates the fresh new-document proof.
export async function recoverVerificationSession(page, target, config, {
  allowed = false, scope, calendar, readReady, readCalendar, now = () => new Date(),
  delay = ms => page.waitForTimeout(ms),
} = {}) {
  const policy = verificationSessionRecoveryPolicy(target, config);
  if (!allowed || !policy || !config.submissionJournalPath) return null;
  const profile = submissionProfileBinding(target, config), at = now();
  const proof = unsignedRecoveryReceipt(calendar, target, config, profile, at);
  if (!proof) return null;
  const url = config.sequentialActionRules[target.origin].steps[0].url;
  if (page.url() !== url) return null;
  const documentStartedAt = await page.evaluate(() => document.readyState === 'complete' ? performance.timeOrigin : null);
  if (!Number.isFinite(documentStartedAt) || !idle(await readReady())) return null;
  const journal = await readSubmissionJournal(config.submissionJournalPath);
  const relevant = journal => journal.entries.filter(entry => entry.cycleId === proof.identity.cycleId
    && entry.identity.siteOrigin === target.origin && entry.identity.accountKey === proof.identity.accountKey
    && entry.identity.actionType === target.actionType);
  const entries = relevant(journal);
  const current = partitionSubmissions(outstandingSubmissions(journal, proof.identity), target, config, at).current;
  if (entries.some(entry => entry.nativeChallenge?.clickReservedAt || entry.unsignedRecovery)) return null;
  if (current.length > 1 || current.some(entry => entry.accountFingerprint !== calendar.accountFingerprint
    || entry.profileBinding !== profile)) return null;
  const rejected = current.length === 1 && current[0].nativeChallenge?.endedAt
    && current[0].nativeChallenge.documentStartedAt === documentStartedAt
    && current[0].nativeChallenge.ruleKey === nativeReplayChallengeKey(target, config)
    && exactRejection(lastRequests(current[0]));
  if (current.length && !rejected || !rejected && at.getTime() - documentStartedAt < policy.minDocumentAgeMs) return null;
  let writeObserved = false;
  const matches = value => value.origin === target.origin;
  const freeze = async route => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(route.request().method())) {
      writeObserved = true; await route.abort('blockedbyclient');
    } else await route.fallback();
  };
  const result = { attempted: false, recovered: false, outcome: 'not_ready' };
  await page.route(matches, freeze);
  try {
    await delay(2000);
    if (writeObserved || page.url() !== url || !idle(await readReady())
      || await page.evaluate(() => performance.timeOrigin) !== documentStartedAt) return result;
    const fresh = await readCalendar();
    if (fresh?.status !== 'not_signed' || fresh.accountFingerprint !== calendar.accountFingerprint
      || !unsignedRecoveryReceipt(fresh, target, config, profile, now()) || writeObserved
      || !idle(await readReady()) || page.url() !== url
      || await page.evaluate(() => performance.timeOrigin) !== documentStartedAt) return result;
    const file = path.join(path.dirname(config.submissionJournalPath), 'verification-session-recovery.json');
    // Lock order: journal, then recovery budget. No browser/network reads while
    // locked. Unrelated targets may change without invalidating this proof.
    const journalLease = await acquireRunLock(config.submissionJournalPath + '.lock');
    try {
      if (writeObserved || JSON.stringify(relevant(await readSubmissionJournal(config.submissionJournalPath)))
        !== JSON.stringify(entries)) return result;
      const lease = await acquireRunLock(file + '.lock');
      try {
        const stored = await fs.readFile(file, 'utf8').then(JSON.parse).catch(error => {
          if (error.code === 'ENOENT') return { version: 1, entries: [] }; throw error;
        });
        if (stored?.version !== 1 || !Array.isArray(stored.entries) || stored.entries.length > 2048
          || stored.entries.some(entry => typeof entry?.key !== 'string' || !/^[a-f0-9]{64}$/.test(entry.key)
            || typeof entry.reservedAt !== 'string' || !Number.isFinite(Date.parse(entry.reservedAt))
            || !Number.isFinite(entry.documentStartedAt) || entry.documentStartedAt <= 0
            || entry.documentStartedAt > Date.parse(entry.reservedAt))
          || new Set(stored.entries.map(entry => entry.key)).size !== stored.entries.length) {
          throw new Error('Invalid verification session recovery state');
        }
        const key = createHash('sha256').update(JSON.stringify([proof.identity, profile, calendar.accountFingerprint])).digest('hex');
        if (stored.entries.some(entry => entry.key === key)) return { ...result, outcome: 'already_reserved' };
        const reservedAt = now();
        const retained = stored.entries.filter(entry => Date.parse(entry.reservedAt) >= reservedAt.getTime() - 30 * 86400000);
        if (retained.length >= 2048) return { ...result, outcome: 'budget_full' };
        if (writeObserved || !unsignedRecoveryReceipt(fresh, target, config, profile, reservedAt)) return result;
        await atomicWriteJson(file, { version: 1, entries: [...retained,
          { key, reservedAt: reservedAt.toISOString(), documentStartedAt }] });
      } finally { await releaseRunLock(lease); }
    } finally { await releaseRunLock(journalLease); }
    result.attempted = true; result.outcome = 'reload_unconfirmed';
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: config.navigationTimeoutMs ?? 30000 });
    if (writeObserved || page.url() !== url) return result;
    await page.waitForLoadState('load', { timeout: 10000 });
    const after = await readCalendar();
    if (!writeObserved && page.url() === url && ['signed', 'already_signed'].includes(after?.status)
      && after.accountFingerprint === calendar.accountFingerprint) {
      return { ...result, recovered: true, outcome: 'already_signed', calendar: after };
    }
    if (writeObserved || page.url() !== url || !idle(await readReady())
      || await page.evaluate(() => performance.timeOrigin) <= documentStartedAt
      || after?.status !== 'not_signed' || after.accountFingerprint !== calendar.accountFingerprint
      || !unsignedRecoveryReceipt(after, target, config, profile, now())) return result;
    return { ...result, recovered: true, outcome: 'reloaded', calendar: after };
  } catch { return { ...result, outcome: result.attempted ? 'reload_failed' : 'preparation_failed' }; }
  finally { await page.unroute(matches, freeze); }
}
