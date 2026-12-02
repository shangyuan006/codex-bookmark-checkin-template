[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$Origin,
    [Parameter(Mandatory=$true)][ValidateRange(1024,65535)][int]$Port,
    [Parameter(Mandatory=$true)][double]$DocumentStartedAt,
    [ValidateSet('idle_unlock','retained_login')][string]$Mode = 'idle_unlock'
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$process = $null
$processStarted = $false
$usernamePlain = $null
$passwordPlain = $null
try {
    . (Join-Path $PSScriptRoot 'Resolve-Runtime.ps1')
    $config = Get-Content -Raw -Encoding utf8 -LiteralPath (Join-Path $root 'config\config.json') | ConvertFrom-Json
    $uri = [uri]$Origin
    if ($uri.Scheme -ne 'https' -or $uri.GetLeftPart([System.UriPartial]::Authority) -cne $Origin) { throw 'Invalid origin' }
    $owners = @(Get-CheckinProfileBrowserProcesses -Config $config -ProfilePath ([string]$config.automationUserDataDir) | Where-Object {
        $_.CommandLine -match "(?:^|\s)--remote-debugging-port=$Port(?:\s|$)" -and
        $_.CommandLine -match '(?:^|\s)--remote-debugging-address=127\.0\.0\.1(?:\s|$)'
    })
    if ($owners.Count -ne 1) { throw 'Profile and port do not match' }
    $hostKey = ($uri.DnsSafeHost -replace '[^a-z0-9.-]', '_').ToLowerInvariant()
    $credentialPath = Join-Path $root "data\credentials\$hostKey.json"
    if (-not (Test-Path -LiteralPath $credentialPath)) {
        Write-Output '{"outcome":"credential_missing","attempted":false}'
        return
    }
    $stored = Get-Content -Raw -Encoding utf8 -LiteralPath $credentialPath | ConvertFrom-Json
    if ([string]$stored.origin -cne $Origin) { throw 'Credential origin does not match' }
    function Unprotect-Text([string]$Value) {
        $secure = ConvertTo-SecureString $Value
        $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
        try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) }
        finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
    }
    $usernamePlain = Unprotect-Text ([string]$stored.usernameProtected)
    $passwordPlain = Unprotect-Text ([string]$stored.passwordProtected)
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = Resolve-CheckinNode $config
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $helper = if ($Mode -eq 'retained_login') { Join-Path $root 'src\protected-retained-login.mjs' } else { Join-Path $root 'src\protected-idle-unlock.mjs' }
    Set-CheckinProcessArguments $start @($helper, [string]$Port, $Origin,
        $DocumentStartedAt.ToString('R', [Globalization.CultureInfo]::InvariantCulture))
    $process = [Diagnostics.Process]::new()
    $process.StartInfo = $start
    [void]$process.Start()
    $processStarted = $true
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    $process.StandardInput.WriteLine((@{username=$usernamePlain;password=$passwordPlain}|ConvertTo-Json -Compress))
    $process.StandardInput.Close()
    if (-not $process.WaitForExit(55000)) { Stop-CheckinHelperProcess $process; throw 'Helper timeout' }
    $value = $stdoutTask.GetAwaiter().GetResult() | ConvertFrom-Json
    $null = $stderrTask.GetAwaiter().GetResult()
    $allowed = if ($Mode -eq 'retained_login') {
        @('logged_in','not_login','credential_missing','account_mismatch','form_unsupported','verification_required',
          'attempt_already_recorded','attempt_budget_exhausted','login_rejected','login_unconfirmed','helper_failed')
    } else {
        @('unlocked','not_locked','credential_missing','account_mismatch','form_unsupported',
          'attempt_already_recorded','attempt_budget_exhausted','unlock_rejected','unlock_unconfirmed','helper_failed')
    }
    if ([string]$value.outcome -notin $allowed) { throw 'Invalid helper result' }
    @{outcome=[string]$value.outcome;attempted=($value.attempted -eq $true)} | ConvertTo-Json -Compress
} catch { Write-Output '{"outcome":"helper_failed","attempted":false}' }
finally {
    $usernamePlain=$null; $passwordPlain=$null
    if ($process) {
        try { if ($processStarted) { Stop-CheckinHelperProcess $process } }
        finally { $process.Dispose() }
    }
}
