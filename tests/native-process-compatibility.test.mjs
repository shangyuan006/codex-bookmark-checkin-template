import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { powershellExecutable } from './helpers/powershell.mjs';

const exec=promisify(execFile);
for(const [name,shell] of [['PowerShell 7',powershellExecutable],['Windows PowerShell 5',
  path.join(process.env.SystemRoot??'C:\\Windows','System32/WindowsPowerShell/v1.0/powershell.exe')]]){
  test(`unlock helper arguments and bounded termination work on ${name}`,{skip:process.platform!=='win32'},async()=>{
    const values=['with space','中文参数','quote"inside','C:\\folder with space\\','',String(1700000000.25)];
    const code=`$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
. $env:PROCESS_HELPER
$start=[Diagnostics.ProcessStartInfo]::new()
$start.FileName=$env:PROCESS_NODE
$start.UseShellExecute=$false
$start.CreateNoWindow=$true
$start.RedirectStandardOutput=$true
$start.StandardOutputEncoding=[Text.UTF8Encoding]::new($false)
[string[]]$values=ConvertFrom-Json -InputObject $env:PROCESS_ARGUMENTS
Set-CheckinProcessArguments $start (@('-e','process.stdout.write(JSON.stringify(process.argv.slice(1)))','--') + $values)
$process=[Diagnostics.Process]::new();$process.StartInfo=$start
try {
    [void]$process.Start();$text=$process.StandardOutput.ReadToEnd();[void]$process.WaitForExit(5000)
    [string[]]$actual=ConvertFrom-Json -InputObject $text
} finally {Stop-CheckinHelperProcess $process;$process.Dispose()}
$idle=[Diagnostics.ProcessStartInfo]::new();$idle.FileName=$env:PROCESS_NODE;$idle.UseShellExecute=$false;$idle.CreateNoWindow=$true
Set-CheckinProcessArguments $idle @('-e','setInterval(()=>{},1000)')
$process=[Diagnostics.Process]::new();$process.StartInfo=$idle
try {[void]$process.Start();Stop-CheckinHelperProcess $process;$stopped=$process.HasExited}
finally {$process.Dispose()}
[pscustomobject]@{arguments=$actual;stopped=$stopped} | ConvertTo-Json -Compress`;
    const {stdout}=await exec(shell,['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand',Buffer.from(code,'utf16le').toString('base64')],
      {env:{...process.env,PROCESS_HELPER:path.resolve('scripts/Resolve-Runtime.ps1'),PROCESS_NODE:process.execPath,
        PROCESS_ARGUMENTS:JSON.stringify(values)},windowsHide:true,timeout:20000});
    const result=JSON.parse(stdout);assert.deepEqual(result.arguments,values);assert.equal(result.stopped,true);
  });
}
