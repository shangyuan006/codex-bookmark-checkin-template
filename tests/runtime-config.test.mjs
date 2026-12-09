import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { validateRuntimeConfig, loadRuntimeConfig, validateRuntimePaths } from '../src/runtime-config.mjs';

test('defaults and public rules share the schema; diagnostics contain no values',async()=>{
  for (const file of ['defaults.json','site-rules.public.json']) {
    const config=JSON.parse(await fs.readFile(new URL('../config/'+file,import.meta.url),'utf8'));
    assert.deepEqual(validateRuntimeConfig(config,{strictUnknown:true}),{ok:true,issues:[]});
  }
  for (const config of [null,false,0,'',{headless:'false'},{retryCount:-1},{schedule:'28:00'},{newApiCheckinOrigins:['https://user:PRIVATE@example.com']},
    {configSchemaVersion:2},JSON.parse('{"constructor":{"value":"PRIVATE"}}')]) {
    const result=validateRuntimeConfig(config);assert.equal(result.ok,false);assert.doesNotMatch(JSON.stringify(result),/PRIVATE|example.com/);
  }
  assert.equal(validateRuntimeConfig({navigatonTimeoutMs:100}).issues[0].severity,'warning');
  assert.equal(validateRuntimeConfig({navigatonTimeoutMs:100},{strictUnknown:true}).ok,false);
});
test('loader freezes configuration and blocks sibling and linked profiles',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'runtime-config-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  await fs.mkdir(path.join(root,'config'));await fs.mkdir(path.join(root,'data'));
  await fs.writeFile(path.join(root,'config/config.json'),JSON.stringify({automationUserDataDir:'data/profile',retryCount:1}));
  const config=await loadRuntimeConfig(root);
  assert.equal(config.automationUserDataDir,path.join(root,'data/profile'));
  assert.equal(config.submissionJournalPath,path.join(root,'data/submission-journal.json'));
  assert.throws(()=>{config.retryCount=99});
  for (const value of ['data-backup/profile','data','../profile']) await assert.rejects(validateRuntimePaths({automationUserDataDir:value},root));
  await fs.mkdir(path.join(root,'outside'));
  await fs.symlink(path.join(root,'outside'),path.join(root,'data/link'),process.platform==='win32'?'junction':'dir');
  await assert.rejects(validateRuntimePaths({automationUserDataDir:'data/link/profile'},root));
});

test('relative profiles use the project root even from a different working directory',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'runtime-relative-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  await fs.mkdir(path.join(root,'config'));
  await fs.writeFile(path.join(root,'config/config.json'),JSON.stringify({automationUserDataDir:'data/main',
    agentrouterAccounts:[{automationUserDataDir:'data/account'}],nativeChallengePreflight:[{automationUserDataDir:'data/challenge'}],
    nativeWafPreflightUrls:['https://daily.example',{automationUserDataDir:'data/waf'}]}));
  const moduleUrl=new URL('../src/runtime-config.mjs',import.meta.url).href;
  const script=`import {loadRuntimeConfig} from ${JSON.stringify(moduleUrl)};console.log(JSON.stringify(await loadRuntimeConfig(process.argv[1])));`;
  const {stdout}=await promisify(execFile)(process.execPath,['--input-type=module','-e',script,root],{cwd:os.tmpdir(),windowsHide:true});
  const config=JSON.parse(stdout);
  assert.equal(config.automationUserDataDir,path.join(root,'data/main'));
  assert.equal(config.agentrouterAccounts[0].automationUserDataDir,path.join(root,'data/account'));
  assert.equal(config.nativeChallengePreflight[0].automationUserDataDir,path.join(root,'data/challenge'));
  assert.equal(config.nativeWafPreflightUrls[1].automationUserDataDir,path.join(root,'data/waf'));
  assert.equal(config.nativeWafPreflightUrls[0],'https://daily.example');
});

test('preflight rejects false and null configuration instead of treating it as absent',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'preflight-config-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  await fs.mkdir(path.join(root,'config'));
  await fs.copyFile(new URL('../config/defaults.json',import.meta.url),path.join(root,'config/defaults.json'));
  for(const value of [false,null,{piggoCalendarRules:{'https://private.example':{enabled:true,timeoutMs:'PRIVATE'}}}]){
    await fs.writeFile(path.join(root,'config/config.json'),JSON.stringify(value));
    const result=await promisify(execFile)(process.execPath,[path.resolve('src/preflight.mjs'),'--root',root,'--browser','Edge'],
      {env:{...process.env,LOCALAPPDATA:root},windowsHide:true}).catch(error=>({stdout:error.stdout}));
    const report=JSON.parse(result.stdout);
    assert.equal(report.configValidation.ok,false);assert.equal(report.checks.runtimeConfigValid,false);assert.equal(report.ready,false);
    assert.doesNotMatch(JSON.stringify(report.configValidation),/PRIVATE|private\.example/);
  }
});
