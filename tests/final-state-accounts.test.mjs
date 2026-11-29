import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readCheckinFinalState } from '../src/checkin-final-state.mjs';
import { readEffectiveBookmarkPlan } from '../src/effective-bookmark-plan.mjs';
import { buildCurrentPlan } from '../src/current-plan.mjs';
import { bindSuccessEvidence, successEvidence } from '../src/checkin-evidence.mjs';

test('final completion requires every configured account, provider and action even when plan fingerprint matches',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'final-account-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  for(const dir of ['config','logs','data','tmp']) await fs.mkdir(path.join(root,dir));
  const origin='https://daily.example',now=new Date('2026-11-27T08:00:00Z');
  const config={bookmarksPath:path.join(root,'Bookmarks'),mobileFolderNames:['Container'],targetFolderNames:['Daily'],
    reauthCheckinRules:{[origin]:{provider:'GitHub'}},agentrouterAccounts:[
      {origin,accountKey:'first',provider:'GitHub'},{origin,accountKey:'second',provider:'LinuxDO'}]};
  const write=(file,value)=>fs.writeFile(path.join(root,file),JSON.stringify(value));
  await write('config/config.json',config);
  await write('Bookmarks',{roots:{synced:{type:'folder',name:'Container',children:[{type:'folder',name:'Daily',
    children:[{type:'url',name:'Daily',url:origin}]}]}}});
  const plan=await readEffectiveBookmarkPlan(config.bookmarksPath,config,path.join(root,'data/last-valid-bookmark-plan.json'));
  const makeAccount=(target)=>bindSuccessEvidence({status:'signed',provider:target.provider,
    evidence:successEvidence('reward_log','daily_reward_confirmed',now)},{...target,actionType:'reauth'},config,now);
  const accounts=config.agentrouterAccounts.map(makeAccount);
  const report={runId:'20261127-fixture',runState:'final',isComplete:true,scopeComplete:true,plannedTotal:1,
    planFingerprint:buildCurrentPlan(plan,config).planFingerprint,finishedAt:now.toISOString(),
    results:[{origin,status:'signed',actionType:'reauth',accountResults:accounts}]};
  await write('logs/latest.json',report);
  assert.equal((await readCheckinFinalState(root,{now})).allCheckinsComplete,true);
  const invalid=[accounts.slice(0,1),[accounts[0],accounts[0]],
    [accounts[0],{...accounts[1],provider:'GitHub'}],
    [accounts[0],{...accounts[1],origin:'https://other.example'}],
    [accounts[0],bindSuccessEvidence({status:'signed',provider:'LinuxDO',evidence:successEvidence('page_text','completed',now)},
      config.agentrouterAccounts[1],config,now)]];
  for(const accountResults of invalid){
    await write('logs/latest.json',{...report,results:[{...report.results[0],accountResults}]});
    const state=await readCheckinFinalState(root,{now});
    assert.equal(state.planMatches,true);assert.equal(state.readyToFinish,false);assert.equal(state.remainingTargets.length,1);
    assert.equal(state.completedCount,0);
    assert.equal(state.remainingTargets[0].status,'unconfirmed');
  }
  for(const update of [{scopeComplete:false},{results:[...report.results,...report.results]}]){
    await write('logs/latest.json',{...report,...update});
    assert.equal((await readCheckinFinalState(root,{now})).readyToFinish,false);
  }
});
