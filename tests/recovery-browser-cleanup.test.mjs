import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { powershellExecutable } from './helpers/powershell.mjs';

test('browser cleanup releases only a retained cleanup lock after its owner exits', {skip:process.platform!=='win32'},async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'recovery-cleanup-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  for(const dir of ['scripts','config','tmp'])await fs.mkdir(path.join(root,dir));
  await fs.copyFile(new URL('../scripts/Close-RecoveryBrowser.ps1',import.meta.url),path.join(root,'scripts/Close-RecoveryBrowser.ps1'));
  await fs.writeFile(path.join(root,'scripts/Resolve-Runtime.ps1'),'function Get-CheckinAutomationBrowserProcesses { param($Config) @() }');
  await fs.writeFile(path.join(root,'scripts/Invoke-PendingAccountVerification.ps1'),"throw 'must not dispatch during cleanup'");
  await fs.writeFile(path.join(root,'config/config.json'),'{}');
  const run=()=>promisify(execFile)(powershellExecutable,['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',
    path.join(root,'scripts/Close-RecoveryBrowser.ps1'),'-SkipPendingAccountVerification'],{windowsHide:true});
  const lockPath=path.join(root,'tmp/run.lock');
  const owner={pid:process.pid,nonce:'fixture',cleanupRequired:true,processStartedAt:new Date(Date.now()-process.uptime()*1000).toISOString()};
  await fs.writeFile(lockPath,JSON.stringify(owner));
  await assert.rejects(run());assert.equal(JSON.parse(await fs.readFile(lockPath)).nonce,'fixture');
  await fs.writeFile(lockPath,JSON.stringify({...owner,pid:2147483647}));
  await run();await assert.rejects(fs.access(lockPath),{code:'ENOENT'});
  await fs.writeFile(lockPath,JSON.stringify({...owner,pid:2147483647,cleanupRequired:false}));
  await run();assert.equal(JSON.parse(await fs.readFile(lockPath)).nonce,'fixture');
});
