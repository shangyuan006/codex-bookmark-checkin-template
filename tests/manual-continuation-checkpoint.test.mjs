import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { powershellExecutable } from './helpers/powershell.mjs';

const exec = promisify(execFile), windows = process.platform === 'win32';
const shells = [['PowerShell 7', powershellExecutable], ['Windows PowerShell 5',
  path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')]];
const cases = {
  completed: ['session_closed', 'session_completed', true],
  external_close: ['session_closed', 'session_not_active', false],
  wrong_history: ['session_closed', 'session_not_active', false],
  incomplete_history: ['session_closed', 'session_not_active', false],
  replaced: ['session_changed', 'session_identity_changed', false],
  mutated: ['session_changed', 'session_identity_changed', false],
  query_error: ['observation_unavailable', 'process_query_failed', false],
  missing: ['observation_unavailable', 'browser_not_found', false],
  wrong_pid: ['identity_mismatch', 'browser_identity_mismatch', false],
  wrong_port: ['identity_mismatch', 'browser_identity_mismatch', false],
  wrong_start: ['identity_mismatch', 'process_identity_mismatch', false],
  unreadable: ['observation_unavailable', 'session_state_unreadable', false],
  process_closed: ['session_closed', 'session_completed', true],
  helper_closed: ['session_closed', 'session_completed', true],
  helper_failed: ['observation_unavailable', 'continuation_helper_failed', false],
  helper_invalid: ['observation_unavailable', 'continuation_helper_failed', false],
  active: ['continued', undefined, undefined],
};

for (const [name, shell] of shells) test(`manual continuation separates closure, query failure and identity mismatch on ${name}`,
  { skip: !windows }, async t => {
    for (const [scenario, expected] of Object.entries(cases)) {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'continuation-checkpoint-'));
      t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
      for (const dir of ['scripts', 'config', 'src', 'tmp']) await fs.mkdir(path.join(root, dir));
      await fs.copyFile(new URL('../scripts/Resume-ManualCheckin.ps1', import.meta.url), path.join(root, 'scripts/Resume-ManualCheckin.ps1'));
      const marker = randomBytes(16).toString('hex');
      await fs.writeFile(path.join(root, 'config/config.json'), JSON.stringify({ runMutexName: 'Local\\Checkpoint_' + marker }));
      await fs.writeFile(path.join(root, 'tmp/manual-session.json'), JSON.stringify({
        launchMarker: marker, targetCount: 1, mode: 'native', controlledCheckin: true, windowReady: true,
        nativeDebugPort: 23456, pid: 123, processStartedAt: '2026-01-01T00:00:00Z',
      }));
      const journal = '{"unconfirmedSubmission":"retained"}';
      await fs.writeFile(path.join(root, 'tmp/journal.json'), journal);
      await fs.writeFile(path.join(root, 'src/manual-native-continuation.mjs'),
        `import fs from 'node:fs';
if(process.env.CHECKPOINT_CASE==='helper_closed'){
 const state=JSON.parse(fs.readFileSync('tmp/manual-session.json','utf8'));
 fs.writeFileSync('tmp/manual-session-history.json',JSON.stringify({schemaVersion:1,sessions:[{identity:state.launchMarker,state:'closed',closeReason:'completed',completionConfirmed:true,handledConfirmed:true,targets:[{status:'signed'}]}]}));
 fs.unlinkSync('tmp/manual-session.json');process.exit(1);
}
if(process.env.CHECKPOINT_CASE==='helper_failed')process.exit(1);
if(process.env.CHECKPOINT_CASE==='helper_invalid'){console.log('{}');process.exit(0);}
fs.appendFileSync('tmp/calls','1');console.log(JSON.stringify({processedCount:1,completedCount:0,unresolvedCount:1}));`);
      await fs.writeFile(path.join(root, 'scripts/Resolve-Runtime.ps1'), `
function Finish-FixtureSession {
 $state=Get-Content $statePath -Raw | ConvertFrom-Json
 $identity=if($env:CHECKPOINT_CASE -eq 'wrong_history'){'b'*32}else{$state.launchMarker}
 $confirmed=$env:CHECKPOINT_CASE -ne 'external_close'
 $history=@{schemaVersion=1;sessions=@(@{identity=$identity;state='closed';closeReason=$(if($confirmed){'completed'}else{'external_close'});completionConfirmed=$confirmed;handledConfirmed=$confirmed;targets=@(@{status=$(if($confirmed -and $env:CHECKPOINT_CASE -ne 'incomplete_history'){'signed'}else{'unconfirmed'})})})}
 [IO.File]::WriteAllText((Join-Path $root 'tmp/manual-session-history.json'),($history | ConvertTo-Json -Depth 8))
 Remove-Item -LiteralPath $statePath
}
function Get-CheckinManualSessionBrowserProcesses {
 param($Config,$ProfilePath,$State)
 switch($env:CHECKPOINT_CASE){
  {$_ -in @('completed','external_close','wrong_history','incomplete_history')} {Finish-FixtureSession;return}
  'replaced' {$s=Get-Content $statePath -Raw|ConvertFrom-Json;$s.launchMarker='c'*32;[IO.File]::WriteAllText($statePath,($s|ConvertTo-Json));return}
  'mutated' {$s=Get-Content $statePath -Raw|ConvertFrom-Json;$s.nativeDebugPort=23457;[IO.File]::WriteAllText($statePath,($s|ConvertTo-Json));return}
  'query_error' {throw 'PRIVATE_QUERY_DETAIL'}
  'missing' {return}
  'unreadable' {[IO.File]::WriteAllText($statePath,'{');return}
 }
 [pscustomobject]@{ProcessId=$(if($env:CHECKPOINT_CASE -eq 'wrong_pid'){456}else{123});CommandLine=$(if($env:CHECKPOINT_CASE -eq 'wrong_port'){'--remote-debugging-port=23457 --remote-debugging-address=127.0.0.1'}else{'--remote-debugging-port=23456 --remote-debugging-address=127.0.0.1'})}
}
function Get-Process {
 param($Id,$ErrorAction)
 if($env:CHECKPOINT_CASE -eq 'process_closed'){Finish-FixtureSession;throw 'PRIVATE_QUERY_DETAIL'}
 [pscustomobject]@{Id=123;StartTime=[datetime]'2026-01-01T00:00:00Z'}
}
function Test-CheckinProcessStartIdentity {param($Process,$RecordedStart,$ToleranceSeconds) $env:CHECKPOINT_CASE -ne 'wrong_start'}
function ConvertTo-CheckinUtcDateTime {param($Value) [datetime]$Value}
function Resolve-CheckinNode {param($Config) $env:CHECKPOINT_NODE}
`);
      const { stdout } = await exec(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
        path.join(root, 'scripts/Resume-ManualCheckin.ps1'), '-Json', '-ReadyOnly'], {
        cwd: root, windowsHide: true, timeout: 20000,
        env: { ...process.env, CHECKPOINT_CASE: scenario, CHECKPOINT_NODE: process.execPath },
      });
      const result = JSON.parse(stdout);
      assert.equal(result.state, expected[0], scenario);
      assert.equal(result.reason, expected[1], scenario);
      assert.equal(result.completionConfirmed, expected[2], scenario);
      assert.doesNotMatch(stdout, /PRIVATE_QUERY_DETAIL/);
      const called = await fs.readFile(path.join(root, 'tmp/calls'), 'utf8').catch(() => '');
      assert.equal(called, scenario === 'active' ? '1' : '', scenario);
      assert.equal(await fs.readFile(path.join(root, 'tmp/journal.json'), 'utf8'), journal);
      if (['observation_unavailable', 'identity_mismatch'].includes(result.state)) {
        assert.equal(result.unresolvedCount, 1);
        assert.equal(result.retryable, result.state === 'observation_unavailable');
        await fs.access(path.join(root, 'tmp/manual-session.json'));
      }
    }
  });
