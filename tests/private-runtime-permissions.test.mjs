import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { powershellExecutable } from './helpers/powershell.mjs';
const exec=promisify(execFile), helper=path.resolve('scripts/PrivateRuntimePaths.ps1');
async function runScript(root,code,shell=powershellExecutable){
  const result=await exec(shell,['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand',Buffer.from(
    `$ErrorActionPreference='Stop'\n. $env:ACL_HELPER\n$root=$env:ACL_FIXTURE\n${code}`,'utf16le').toString('base64')],
    {env:{...process.env,ACL_HELPER:helper,ACL_FIXTURE:root},windowsHide:true});
  return JSON.parse(result.stdout);
}
test('private ACL repair is scoped and rejects sibling paths',{skip:process.platform!=='win32'},async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'private-acl-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  await fs.mkdir(path.join(root,'data/profile'),{recursive:true});
  const code=`. $env:ACL_HELPER
$root=$env:ACL_FIXTURE
$config=[pscustomobject]@{automationUserDataDir='data/profile'}
$bad=0
foreach($p in @('data-backup/profile','data','../outside')) { try { [void](Resolve-CheckinPrivatePath $root $p -Profile) } catch { $bad++ } }
$result=Set-CheckinPrivatePermissions $root $config
[pscustomobject]@{rejected=$bad; ok=$result.ok; after=(Test-CheckinPrivatePermissions $root $config).ok} | ConvertTo-Json -Compress`;
  const result=await exec(powershellExecutable,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(code,'utf16le').toString('base64')],
    {env:{...process.env,ACL_HELPER:helper,ACL_FIXTURE:root},windowsHide:true});
  assert.deepEqual(JSON.parse(result.stdout),{rejected:3,ok:true,after:true});
});

for(const [label,shell] of [['current PowerShell',powershellExecutable],['Windows PowerShell 5',
  path.join(process.env.SystemRoot??'C:\\Windows','System32/WindowsPowerShell/v1.0/powershell.exe')]]){
  test(`wide runtime ACL is detected and repaired under ${label}`,{skip:process.platform!=='win32'},async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'private-acl-wide-'));
    t.after(()=>fs.rm(root,{recursive:true,force:true}));
    const result=await runScript(root,`
$config=[pscustomobject]@{automationUserDataDir='data/profile'}
[void](Set-CheckinPrivatePermissions $root $config)
$directory=Join-Path $root 'tmp'
$acl=if($PSVersionTable.PSEdition -eq 'Core'){[IO.FileSystemAclExtensions]::GetAccessControl([IO.DirectoryInfo]::new($directory),[Security.AccessControl.AccessControlSections]::Access)}else{([IO.DirectoryInfo]::new($directory)).GetAccessControl([Security.AccessControl.AccessControlSections]::Access)}
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-1-0'),'ReadAndExecute','ContainerInherit, ObjectInherit','None','Allow'))
if($PSVersionTable.PSEdition -eq 'Core'){[IO.FileSystemAclExtensions]::SetAccessControl([IO.DirectoryInfo]::new($directory),$acl)}else{([IO.DirectoryInfo]::new($directory)).SetAccessControl($acl)}
$before=Test-CheckinPrivatePermissions $root $config
$after=Set-CheckinPrivatePermissions $root $config
[pscustomobject]@{before=$before.ok; issues=$before.issues; after=$after.ok} | ConvertTo-Json -Depth 5 -Compress`,shell);
    assert.equal(result.before,false,JSON.stringify(result));assert.equal(result.after,true);
    assert.deepEqual(result.issues,[{directory:'tmp',reason:'other_principal_access'}]);
  });
  test(`protected descendants and explicit file permissions are repaired under ${label}`,{skip:process.platform!=='win32'},async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'private-acl-child-'));
    t.after(()=>fs.rm(root,{recursive:true,force:true}));
    await fs.mkdir(path.join(root,'logs/old-run'),{recursive:true});
    await fs.writeFile(path.join(root,'logs/old-run/result.json'),'{}');
    const result=await runScript(root,`
$config=[pscustomobject]@{}
[void](Set-CheckinPrivatePermissions $root $config)
foreach($relative in @('logs/old-run','logs/old-run/result.json')) {
    $item=Get-Item -LiteralPath (Join-Path $root $relative)
    $acl=Get-CheckinEntryAcl $item
    $acl.SetAccessRuleProtection($true,$true)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-1-0'),'ReadAndExecute','Allow'))
    Set-CheckinEntryAcl $item $acl
}
$before=Test-CheckinPrivatePermissions $root $config
$after=Set-CheckinPrivatePermissions $root $config
[pscustomobject]@{before=$before.ok;after=$after.ok;fileProtected=(Get-CheckinEntryAcl (Get-Item -LiteralPath (Join-Path $root 'logs/old-run/result.json'))).AreAccessRulesProtected} | ConvertTo-Json -Compress`,shell);
    assert.deepEqual(result,{before:false,after:true,fileProtected:false});
  });
  test(`moved descendants lose stale inherited grants under ${label}`,{skip:process.platform!=='win32'},async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'private-acl-moved-'));
    t.after(()=>fs.rm(root,{recursive:true,force:true}));
    const result=await runScript(root,`
$config=[pscustomobject]@{}
[void](Set-CheckinPrivatePermissions $root $config)
$external=New-Item -ItemType Directory -Path (Join-Path $root 'external')
$acl=Get-CheckinEntryAcl $external
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-1-0'),'ReadAndExecute','ContainerInherit, ObjectInherit','None','Allow'))
Set-CheckinEntryAcl $external $acl
$child=New-Item -ItemType Directory -Path (Join-Path $external.FullName 'moved')
[void](New-Item -ItemType File -Path (Join-Path $child.FullName 'result.json'))
Move-Item -LiteralPath $child.FullName -Destination (Join-Path $root 'logs/moved')
$before=Test-CheckinPrivatePermissions $root $config
$after=Set-CheckinPrivatePermissions $root $config
[pscustomobject]@{before=$before.ok;after=$after.ok} | ConvertTo-Json -Compress`,shell);
    assert.deepEqual(result,{before:false,after:true});
  });
}

test('junction profiles are rejected before any permission or directory changes',{skip:process.platform!=='win32'},async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'private-acl-link-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  await fs.mkdir(path.join(root,'data'));await fs.mkdir(path.join(root,'external'));
  await fs.symlink(path.join(root,'external'),path.join(root,'data/link'),'junction');
  const result=await runScript(root,`
$rejected=$false
try { [void](Set-CheckinPrivatePermissions $root ([pscustomobject]@{automationUserDataDir='data/link/profile'})) } catch { $rejected=$true }
[pscustomobject]@{rejected=$rejected; logsCreated=(Test-Path -LiteralPath (Join-Path $root 'logs'))} | ConvertTo-Json -Compress`);
  assert.deepEqual(result,{rejected:true,logsCreated:false});
});

test('a nested junction is rejected before changing any root ACL',{skip:process.platform!=='win32'},async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'private-acl-nested-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  await fs.mkdir(path.join(root,'logs'));await fs.mkdir(path.join(root,'external'));
  await fs.symlink(path.join(root,'external'),path.join(root,'logs/link'),'junction');
  const result=await runScript(root,`
$item=Get-Item -LiteralPath (Join-Path $root 'logs')
$before=(Get-CheckinEntryAcl $item).Sddl
$rejected=$false
try { [void](Set-CheckinPrivatePermissions $root ([pscustomobject]@{})) } catch { $rejected=$true }
[pscustomobject]@{rejected=$rejected;unchanged=($before -eq (Get-CheckinEntryAcl $item).Sddl);dataCreated=(Test-Path -LiteralPath (Join-Path $root 'data'))} | ConvertTo-Json -Compress`);
  assert.deepEqual(result,{rejected:true,unchanged:true,dataCreated:false});
});
