import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { powershellExecutable } from './helpers/powershell.mjs';

const exec = promisify(execFile);
const windows = process.platform === 'win32';
const shells = [['PowerShell 7', powershellExecutable], ['Windows PowerShell 5',
  path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')]];
async function runShell(shell, code, env = {}, cwd) {
  const { stdout } = await exec(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-EncodedCommand', Buffer.from(code, 'utf16le').toString('base64')], {
    cwd, env: { ...process.env, IDENTITY_HELPER: path.resolve('scripts/Resolve-Runtime.ps1'), ...env },
    windowsHide: true, timeout: 30000,
  });
  return stdout;
}

for (const [name, shell] of shells) test(`native launch identity follows a unique successor and rejects unrelated processes on ${name}`,
  { skip: !windows }, async () => {
    const stdout = await runShell(shell, `
$ErrorActionPreference='Stop'
. $env:IDENTITY_HELPER
$profile=Join-Path $env:TEMP 'native identity fixture'
$marker='a'*32
$reference=[datetime]'2026-01-01T00:00:00Z'
$state=[pscustomobject]@{profile=$profile;pid=101;processStartedAt=$reference.ToString('o');launchMarker=$marker;nativeDebugPort=23456}
$line='--user-data-dir="'+$profile+'" --checkin-launch='+$marker+' --remote-debugging-port=23456 --remote-debugging-address=127.0.0.1'
$script:rows=@()
$script:starts=@{202=$reference.AddMilliseconds(40);203=$reference.AddMilliseconds(50)}
function Resolve-CheckinBrowser { param($Config,[switch]$OptionalExecutable) [pscustomobject]@{ProcessName='msedge.exe'} }
function Get-CheckinCimProcesses { param($Filter) $script:rows }
function Get-Process { param($Id,$ErrorAction) if($script:starts.ContainsKey([int]$Id)){[pscustomobject]@{Id=[int]$Id;StartTime=$script:starts[[int]$Id]}} }
function Row($id,$command,$name='msedge.exe'){[pscustomobject]@{ProcessId=$id;Name=$name;CommandLine=$command}}
$script:rows=@((Row 202 $line),(Row 203 ($line+' --type=renderer')))
$valid=Resolve-CheckinNativeBrowserIdentity -Config @{} -ProfilePath $profile -State $state -TimeoutSeconds 1
$blocked=@()
foreach($case in @('marker','port','address','duplicate_port','different_profile','different_browser','two_roots','reused_pid','late_start')){
 $bad=$line
 switch($case){
  marker {$bad=$line.Replace($marker,('b'*32))}
  port {$bad=$line.Replace('23456','23457')}
  address {$bad=$line.Replace('127.0.0.1','0.0.0.0')}
  duplicate_port {$bad=$line+' --remote-debugging-port=23457'}
  different_profile {$bad=$line.Replace($profile,($profile+'-other'))}
 }
 $script:rows=@((Row 202 $bad))
 if($case -eq 'different_browser'){$script:rows=@((Row 202 $bad 'chrome.exe'))}
 if($case -eq 'two_roots'){$script:rows+=Row 203 $line}
 if($case -in @('reused_pid','late_start')){$script:starts[202]=$reference.AddMinutes(1)}
 if($case -eq 'reused_pid'){$state.pid=202}
 $found=Resolve-CheckinNativeBrowserIdentity -Config @{} -ProfilePath $profile -State $state -TimeoutSeconds 1
 if($null -ne $found){throw ('unsafe identity accepted: '+$case)}
 $blocked+=$case
 $script:starts[202]=$reference.AddMilliseconds(40);$state.pid=101
}
$script:rows=@()
$absent=$null -eq (Resolve-CheckinNativeBrowserIdentity -Config @{} -ProfilePath $profile -State $state -TimeoutSeconds 0)
$script:readCount=0
function Get-CheckinCimProcesses { param($Filter)
 $script:readCount++
 if($script:readCount -gt 1){Row 202 $line}
}
$delayed=Resolve-CheckinNativeBrowserIdentity -Config @{} -ProfilePath $profile -State $state -TimeoutSeconds 2 -WaitForLaunch
$invalid=$false;$state.profile=$profile+'-other'
try {Resolve-CheckinNativeBrowserIdentity -Config @{} -ProfilePath $profile -State $state -TimeoutSeconds 0}catch{$invalid=$true}
[pscustomobject]@{pid=$valid.ProcessId;startedAt=$valid.ProcessStartedAt;blocked=$blocked;absent=$absent;invalid=$invalid;delayedPid=$delayed.ProcessId} | ConvertTo-Json -Compress
`);
    const result = JSON.parse(stdout);
    assert.equal(result.pid, 202);
    assert.equal(result.startedAt, '2026-01-01T00:00:00.0400000Z');
    assert.equal(result.blocked.length, 9);
    assert.equal(result.absent, true);
    assert.equal(result.invalid, true);
    assert.equal(result.delayedPid, 202);
  });

async function nativeFixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'native-browser-identity-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));
  for (const dir of ['scripts', 'config', 'src', 'tmp', 'data/profile']) await fs.mkdir(path.join(root, dir), { recursive: true });
  for (const name of ['Resolve-Runtime.ps1', 'AgentRouterAccount.ps1', 'Invoke-AgentRouterNativeRecovery.ps1', 'Resume-AgentRouterNativeWindow.ps1']) {
    await fs.copyFile(new URL('../scripts/' + name, import.meta.url), path.join(root, 'scripts', name));
  }
  await fs.writeFile(path.join(root, 'config/config.json'), JSON.stringify({ agentrouterAccounts: [{
    origin: 'https://agentrouter.org', accountKey: 'linuxdo', provider: 'LinuxDO',
    linuxDoSessionStrategy: 'target_oauth', automationUserDataDir: 'data/profile',
  }] }));
  await fs.writeFile(path.join(root, 'src/prepare-native-browser-profile.mjs'), 'process.exitCode=0;');
  await fs.writeFile(path.join(root, 'src/probe-agentrouter-session.mjs'), 'console.log(JSON.stringify({action:"resume",nativeAllowed:true}));');
  const mock = `
function Resolve-CheckinNode {param($Config) $env:IDENTITY_NODE}
function Resolve-CheckinBrowser {param($Config,[switch]$OptionalExecutable) [pscustomobject]@{Executable='fixture';ProcessName='msedge.exe'}}
$script:browserOpen=$true
$script:profile=Join-Path (Split-Path -Parent $PSScriptRoot) 'data/profile'
$script:reference=[datetime]::UtcNow
function Start-Process {
 param($FilePath,$ArgumentList,$WindowStyle,[switch]$PassThru)
 $script:launchArgs=$ArgumentList -join ' '
 Add-Content -LiteralPath (Join-Path (Split-Path -Parent $PSScriptRoot) 'tmp/launches.txt') -Value 'launch'
 [pscustomobject]@{Id=101;StartTime=$script:reference}
}
function Get-CheckinCimProcesses {
 param($Filter)
 if($script:browserOpen){[pscustomobject]@{ProcessId=202;Name='msedge.exe';CommandLine=$script:launchArgs}}
}
function Get-Process {
 param($Id,$ErrorAction)
 if([int]$Id -ne 202 -or -not $script:browserOpen){return}
 $p=[pscustomobject]@{Id=202;StartTime=$script:reference.AddMilliseconds(40)}
 $p | Add-Member -MemberType ScriptMethod -Name CloseMainWindow -Value {
  $script:browserOpen=$false
  Add-Content -LiteralPath (Join-Path (Split-Path -Parent $PSScriptRoot) 'tmp/closed.txt') -Value '202'
  return $true
 }
 $p
}
`;
  await fs.appendFile(path.join(root, 'scripts/Resolve-Runtime.ps1'), mock);
  return root;
}

test('automatic native recovery saves the actual browser identity and closes only that successor', { skip: !windows }, async t => {
  const root = await nativeFixture(t);
  await fs.writeFile(path.join(root, 'src/oauth-login.mjs'), `
import fs from 'node:fs';
const s=JSON.parse(fs.readFileSync('tmp/agentrouter-native-state.json','utf8'));
if(s.pid!==202||!s.launchProcessStartedAt)throw Error('launcher identity was not rebound');
console.log(JSON.stringify({status:'logged_in',oauthStage:'completed'}));`);
  const stdout = await runShell(powershellExecutable,
    `& ./scripts/Invoke-AgentRouterNativeRecovery.ps1 -AccountKey linuxdo`, { IDENTITY_NODE: process.execPath }, root);
  assert.equal(JSON.parse(stdout).status, 'logged_in');
  assert.equal((await fs.readFile(path.join(root, 'tmp/launches.txt'), 'utf8')).trim(), 'launch');
  assert.equal((await fs.readFile(path.join(root, 'tmp/closed.txt'), 'utf8')).trim(), '202');
  await assert.rejects(fs.access(path.join(root, 'tmp/agentrouter-native-state.json')), { code: 'ENOENT' });
});

for (const tracked of [false, true]) test(`retained native recovery rebinds legacy launcher state without starting another login (tracked=${tracked})`, { skip: !windows }, async t => {
  const root = await nativeFixture(t), reference = new Date(), marker = 'c'.repeat(32);
  await fs.writeFile(path.join(root, 'tmp/agentrouter-native-state.json'), JSON.stringify({
    schemaVersion: 1, stage: 'automatic_native', accountKey: 'linuxdo', profile: path.join(root, 'data/profile'),
    pid: 101, processStartedAt: reference.toISOString(), launchMarker: marker, nativeDebugPort: 23456,
  }));
  if (tracked) {
    const state = JSON.parse(await fs.readFile(path.join(root, 'tmp/agentrouter-native-state.json'), 'utf8'));
    await fs.writeFile(path.join(root, 'tmp/agentrouter-manual-state.json'), JSON.stringify({ ...state, stage: 'agentrouter' }));
  }
  await fs.appendFile(path.join(root, 'scripts/Resolve-Runtime.ps1'), `
$script:reference=[datetime]'${reference.toISOString()}'
$script:launchArgs='--user-data-dir="'+$script:profile+'" --checkin-launch=${marker} --remote-debugging-port=23456 --remote-debugging-address=127.0.0.1'
`);
  await fs.writeFile(path.join(root, 'src/native-oauth-continuation.mjs'), `
import fs from 'node:fs';
const s=JSON.parse(fs.readFileSync('tmp/agentrouter-manual-state.json','utf8'));
if(s.pid!==202||!s.launchProcessStartedAt)throw Error('stale retained identity');
console.log(JSON.stringify({status:'logged_in',oauthStage:'completed'}));`);
  await fs.writeFile(path.join(root, 'scripts/Complete-AgentRouterLogin.ps1'), `param($AccountKey,$ExpectedLaunchMarker)
$state=Get-Content tmp/agentrouter-manual-state.json -Raw | ConvertFrom-Json
if($state.pid -ne 202 -or $state.launchMarker -cne $ExpectedLaunchMarker){throw 'wrong completion identity'}
Remove-Item tmp/agentrouter-manual-state.json
'reward verification queued'
`);
  const stdout = await runShell(powershellExecutable, `& ./scripts/Resume-AgentRouterNativeWindow.ps1 -AccountKey linuxdo`, { IDENTITY_NODE: process.execPath }, root);
  assert.match(stdout, /reward verification queued/);
  await assert.rejects(fs.access(path.join(root, 'tmp/launches.txt')), { code: 'ENOENT' });
  await assert.rejects(fs.access(path.join(root, 'tmp/agentrouter-native-state.json')), { code: 'ENOENT' });
});
