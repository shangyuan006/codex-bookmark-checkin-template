import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { validatePostCloseScope, verifyClosedManualSession } from '../src/manual-post-close-verification.mjs';
import { localRunDate } from '../src/retry-policy.mjs';
import { bindSuccessEvidence, successEvidence } from '../src/checkin-evidence.mjs';
import { closeAutomationContext } from '../src/automation-context-close.mjs';
import { acquireRunLock } from '../src/run-lock.mjs';

const origin = 'https://daily.example', target = { origin, candidates: [origin + '/'] }, marker = 'a'.repeat(32);
const now = new Date(), runId = localRunDate(now) + '-120000';
const document = { state: 'pending_verification', authoritativeEvidenceRequired: true, sourceRunId: runId,
  manualSessionId: marker, manualSessionClosedAt: now.toISOString(), createdAt: now.toISOString(),
  targets: [{ origin, previousStatus: 'needs_attention', verificationStatus: 'pending_verification' }] };
const report = { runId, runState: 'final', isComplete: true, scopeComplete: true, plannedTotal: 1,
  processedTotal: 1, finishedAt: now.toISOString(), results: [{ origin, status: 'needs_attention' }] };
const plan = { targets: [target] };

test('post-close scope rejects stale, different, login, account and incomplete work', () => {
  assert.deepEqual(validatePostCloseScope(document, report, plan, [origin], marker, {}, now), [target]);
  const cases = [
    [{ ...document, sourceRunId: '20200101-120000' }, report, plan, [origin], marker, {}],
    [{ ...document, manualSessionId: 'b'.repeat(32) }, report, plan, [origin], marker, {}],
    [{ ...document, manualSessionClosedAt: new Date(now.getTime() + 1000).toISOString() }, report, plan, [origin], marker, {}],
    [{ ...document, targets: [{ ...document.targets[0], manualSessionId: 'b'.repeat(32) }] }, report, plan, [origin], marker, {}],
    [{ ...document, targets: [{ ...document.targets[0], previousStatus: 'login_required' }] }, report, plan, [origin], marker, {}],
    [document, { ...report, scopeComplete: false }, plan, [origin], marker, {}],
    [document, report, { targets: [] }, [origin], marker, {}],
    [document, report, plan, [origin, origin], marker, {}],
    [document, report, plan, [origin], marker, { reauthCheckinRules: { [origin]: {} } }],
  ];
  for (const args of cases) assert.throws(() => validatePostCloseScope(...args, now));
});

for(const fallbackSucceeds of [true,false]){
  test(`post-close cleanup ${fallbackSucceeds?'recovers before releasing':'retains a durable lock after'} browser failure`,async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'post-close-failure-'));
    t.after(()=>fs.rm(root,{recursive:true,force:true}));
    for(const dir of ['logs','tmp'])await fs.mkdir(path.join(root,dir));
    await fs.writeFile(path.join(root,'logs/latest.json'),JSON.stringify(report));
    await fs.writeFile(path.join(root,'tmp/manual-verification.json'),JSON.stringify(document));
    let fallbacks=0;
    await assert.rejects(verifyClosedManualSession(root,{},[origin],marker,{
      readPlan:async()=>plan,launch:async()=>({close:async()=>{throw new Error('close failed');}}),
      inspect:async()=>{throw new Error('observation failed');},close:closeAutomationContext,
      fallback:async()=>{fallbacks++;if(!fallbackSucceeds)throw new Error('browser still alive');},
    }));
    assert.equal(fallbacks,1);
    const lockPath=path.join(root,'tmp/run.lock');
    if(fallbackSucceeds)await assert.rejects(fs.access(lockPath),{code:'ENOENT'});
    else {
      assert.equal(JSON.parse(await fs.readFile(lockPath)).cleanupRequired,true);
      await assert.rejects(acquireRunLock(lockPath,{inspectProcess:async()=>({alive:false})}),/Close-RecoveryBrowser/);
    }
    assert.equal(JSON.parse(await fs.readFile(path.join(root,'tmp/manual-verification.json'))).state,'pending_verification');
  });
}

test('only read-only inspection runs after close and reconciles completion without an action', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'post-close-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const write = async (filename, value) => {
    await fs.mkdir(path.dirname(path.join(root, filename)), { recursive: true });
    await fs.writeFile(path.join(root, filename), JSON.stringify(value));
  };
  await write('logs/latest.json', report); await write('tmp/manual-verification.json', document);
  let launched = 0, inspected = 0, closed = 0;
  const result = await verifyClosedManualSession(root, {}, [origin], marker, {
    readPlan: async () => plan,
    launch: async config => { launched++; assert.equal(config.checkinReadOnly, true); return {}; },
    inspect: async (_context, actualTarget, config) => {
      inspected++; assert.equal(config.checkinReadOnly, true); assert.equal(config.retryCount, 0);
      assert.equal(config.failureScreenshots, false); assert.deepEqual(actualTarget, target);
      return bindSuccessEvidence({ status: 'already_signed',
        evidence: successEvidence('status_endpoint', 'daily_checkin_date_confirmed') }, target, config);
    }, close: async () => { closed++; return { closed: true }; },
  });
  assert.deepEqual(result, { checkedCount: 1, completedCount: 1 });
  assert.equal(launched, 1); assert.equal(inspected, 1); assert.equal(closed, 1);
  assert.equal(JSON.parse(await fs.readFile(path.join(root, 'tmp/manual-verification.json'))).state, 'verification_complete');
  await write('tmp/manual-session.json', {});
  await assert.rejects(verifyClosedManualSession(root, {}, [origin], marker, { readPlan: async () => plan,
    launch: () => assert.fail('active session must not launch'), close: async () => ({ closed: true }) }));
});
