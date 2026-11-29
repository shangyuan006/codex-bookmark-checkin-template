# Shared path and ACL checks. Never follow a junction into a personal profile.
function Resolve-CheckinPrivatePath([string]$Root, [string]$Path, [switch]$Profile) {
    $base = [IO.Path]::GetFullPath($Root).TrimEnd([IO.Path]::DirectorySeparatorChar)
    if (-not $Path) { throw 'private_path_missing' }
    $full = [IO.Path]::GetFullPath($(if ([IO.Path]::IsPathRooted($Path)) { $Path } else { Join-Path $base $Path }))
    $parent = if ($Profile) { Join-Path $base 'data' } else { $base }
    $prefix = $parent.TrimEnd([IO.Path]::DirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar
    if (-not $full.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { throw 'private_path_outside_root' }
    if (-not $Profile -and $full -notin @('data','logs','tmp','outputs' | ForEach-Object { Join-Path $base $_ })) {
        throw 'private_directory_not_allowed'
    }
    $current = $full
    while ($current) {
        if (Test-Path -LiteralPath $current) {
            $item = Get-Item -LiteralPath $current -Force
            if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'private_path_link_or_file' }
        }
        $current = Split-Path -Parent $current
    }
    return $full
}

function Get-CheckinPrivatePaths([string]$Root, [object]$Config) {
    foreach ($name in @('data','logs','tmp','outputs')) {
        [pscustomobject]@{ label = $name; path = Resolve-CheckinPrivatePath $Root $name }
    }
    $profiles = @($Config.automationUserDataDir) + @($Config.agentrouterAccounts | ForEach-Object { $_.automationUserDataDir }) `
        + @(@($Config.nativeWafPreflightUrls) + @($Config.nativeChallengePreflight) | ForEach-Object { $_.automationUserDataDir })
    $seen = @{}; $index = 0
    foreach ($profile in @($profiles | Where-Object { $_ })) {
        $full = Resolve-CheckinPrivatePath $Root ([string]$profile) -Profile
        if ($seen.ContainsKey($full)) { continue }
        $seen[$full] = $true; $index++
        [pscustomobject]@{ label = "profile_$index"; path = $full }
    }
}

function Get-CheckinPrivateTreeEntries([object[]]$Paths) {
    $seen = @{}
    foreach ($entry in $Paths) {
        if (-not (Test-Path -LiteralPath $entry.path)) { continue }
        $pending = [Collections.Generic.Stack[IO.FileSystemInfo]]::new()
        $pending.Push([IO.DirectoryInfo]::new($entry.path))
        while ($pending.Count) {
            $item = $pending.Pop()
            if ($seen.ContainsKey($item.FullName)) { continue }
            $seen[$item.FullName] = $true
            $item.Refresh()
            if (-not $item.Exists) { continue }
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'private_tree_link' }
            [pscustomobject]@{ label = $entry.label; item = $item; root = $entry.path }
            if ($item -is [IO.DirectoryInfo]) {
                foreach ($child in $item.GetFileSystemInfos()) { $pending.Push($child) }
            }
        }
    }
}

function Get-CheckinEntryAcl([IO.FileSystemInfo]$Item) {
    if ($PSVersionTable.PSEdition -eq 'Core') {
        return [IO.FileSystemAclExtensions]::GetAccessControl($Item, [Security.AccessControl.AccessControlSections]::Access)
    }
    return $Item.GetAccessControl([Security.AccessControl.AccessControlSections]::Access)
}

function Set-CheckinEntryAcl([IO.FileSystemInfo]$Item, [Security.AccessControl.FileSystemSecurity]$Acl) {
    # Recheck the entry and its ancestors immediately before writing, too.
    $current = $Item.FullName
    while ($current) {
        $checked = Get-Item -LiteralPath $current -Force -ErrorAction Stop
        if ($checked.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'private_tree_link' }
        $current = Split-Path -Parent $current
    }
    if ($PSVersionTable.PSEdition -eq 'Core') { [IO.FileSystemAclExtensions]::SetAccessControl($Item, $Acl) }
    else { $Item.SetAccessControl($Acl) }
}

function Test-CheckinPrivatePermissions([string]$Root, [object]$Config) {
    try {
        $paths = @(Get-CheckinPrivatePaths $Root $Config)
        $entries = @(Get-CheckinPrivateTreeEntries $paths)
    }
    catch { return [pscustomobject]@{ ok = $false; issues = @([pscustomobject]@{ directory = 'configuration'; reason = 'invalid_private_path' }) } }
    $userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $issues = @(@(foreach ($entry in $entries) {
        try {
            $entry.item.Refresh()
            if (-not $entry.item.Exists) { continue }
            if ($entry.item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'private_tree_link' }
            $acl = Get-CheckinEntryAcl $entry.item
            $rules = @($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
            $broad = @($rules | Where-Object {
                $_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -notin @($userSid,'S-1-5-18','S-1-5-32-544','S-1-3-0') `
                    -and ($_.FileSystemRights -band ([Security.AccessControl.FileSystemRights]::ReadData -bor [Security.AccessControl.FileSystemRights]::WriteData)) -ne 0
            })
            if ($broad.Count) { [pscustomobject]@{ directory = $entry.label; reason = 'other_principal_access' } }
        } catch { [pscustomobject]@{ directory = $entry.label; reason = 'acl_unreadable' } }
    }) | Sort-Object directory,reason -Unique)
    [pscustomobject]@{ ok = $issues.Count -eq 0; issues = $issues }
}

function Set-CheckinPrivatePermissions([string]$Root, [object]$Config) {
    # Validate every target before changing any ACL.
    $paths = @(Get-CheckinPrivatePaths $Root $Config)
    $entries = @(Get-CheckinPrivateTreeEntries $paths)
    $userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    foreach ($entry in $paths) {
        if (-not (Test-Path -LiteralPath $entry.path)) {
            if ($entry.label -like 'profile_*') { continue }
            New-Item -ItemType Directory -Path $entry.path -Force | Out-Null
        }
        # A new DACL object avoids requesting changes to owner/group or SACL.
        $acl = [Security.AccessControl.DirectorySecurity]::new()
        $acl.SetAccessRuleProtection($true,$false)
        foreach ($sid in @($userSid, [Security.Principal.SecurityIdentifier]::new('S-1-5-18'))) {
            $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit, ObjectInherit','None','Allow'))
        }
        Set-CheckinEntryAcl ([IO.DirectoryInfo]::new($entry.path)) $acl
    }
    # Root inheritance does not replace protected or explicit descendant ACLs.
    foreach ($entry in $entries) {
        if ($entry.item.FullName -in $paths.path) { continue }
        $old = Get-CheckinEntryAcl $entry.item
        $broad = @($old.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | Where-Object {
            $_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -notin @($userSid.Value,'S-1-5-18','S-1-5-32-544','S-1-3-0') `
                -and ($_.FileSystemRights -band ([Security.AccessControl.FileSystemRights]::ReadData -bor [Security.AccessControl.FileSystemRights]::WriteData)) -ne 0
        })
        # Moved directories can retain inherited grants from an old parent even
        # though inheritance is enabled and there are no explicit entries.
        if (-not $old.AreAccessRulesProtected -and $old.GetAccessRules($true,$false,[Security.Principal.SecurityIdentifier]).Count -eq 0 -and $broad.Count -eq 0) { continue }
        $acl = if ($entry.item -is [IO.DirectoryInfo]) { [Security.AccessControl.DirectorySecurity]::new() }
            else { [Security.AccessControl.FileSecurity]::new() }
        # Descendants inherit the restricted parent ACL; discard old explicit grants.
        $acl.SetAccessRuleProtection($false,$false)
        Set-CheckinEntryAcl $entry.item $acl
    }
    $result = Test-CheckinPrivatePermissions $Root $Config
    if (-not $result.ok) { throw 'private_permissions_verification_failed' }
    return $result
}
