param([string]$JobPath = '')

$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$utf8 = [Console]::OutputEncoding
$script:clientsToRestart = @()
$script:clientsStopped = $false

function Test-AccountFile($path) {
    if (-not (Test-Path -LiteralPath $path)) { return $false }
    $item = Get-Item -LiteralPath $path -Force
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Invalid account file'
    }
    return $true
}

function Write-AccountFile($path, [byte[]]$bytes) {
    $temp = Join-Path ([IO.Path]::GetDirectoryName($path)) ([guid]::NewGuid().ToString() + '.tmp')
    try {
        [IO.File]::WriteAllBytes($temp, $bytes)
        if (Test-AccountFile $path) {
            for ($attempt = 0; $attempt -lt 6; $attempt++) {
                try {
                    [IO.File]::Replace($temp, $path, [NullString]::Value)
                    break
                } catch [IO.IOException] {
                    if ($attempt -ge 5 -or -not ([IO.File]::Exists($temp))) { throw }
                    [Threading.Thread]::Sleep(15 * ($attempt + 1))
                }
            }
        } else {
            [IO.File]::Move($temp, $path)
        }
    } finally {
        [IO.File]::Delete($temp)
    }
}

function Ensure-VaultDirectory($path) {
    $dir = [IO.Path]::GetDirectoryName($path)
    if (-not $dir) { return }
    [void][IO.Directory]::CreateDirectory($dir)
    if ([IO.Path]::GetFileName($dir) -ieq 'AntigravityUsageMonitor') {
        try {
            $secMod = [IO.Path]::Combine($PSHOME, 'Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1')
            if (Test-Path -LiteralPath $secMod) {
                Import-Module $secMod -ErrorAction SilentlyContinue
            }
            $acl = Get-Acl -LiteralPath $dir
            if (-not $acl.AreAccessRulesProtected) {
                $userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
                $sysSid = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
                $admSid = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
                $inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
                $prop = [Security.AccessControl.PropagationFlags]::None
                $right = [Security.AccessControl.FileSystemRights]::FullControl
                $allow = [Security.AccessControl.AccessControlType]::Allow
                $acl.SetAccessRuleProtection($true, $false)
                foreach ($rule in @($acl.Access)) { [void]$acl.RemoveAccessRule($rule) }
                foreach ($sid in @($userSid, $sysSid, $admSid)) {
                    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, $right, $inherit, $prop, $allow))
                }
                Set-Acl -LiteralPath $dir -AclObject $acl
            }
        } catch {}
    }
    try {
        $cutoff = [DateTime]::UtcNow.AddMinutes(-10)
        Get-ChildItem -LiteralPath $dir -Filter 'switch-*.dpapi' -File -ErrorAction SilentlyContinue |
            Where-Object { $_.LastWriteTimeUtc -lt $cutoff } |
            ForEach-Object { [IO.File]::Delete($_.FullName) }
    } catch {}
}

function Save-Vault($path, $vault) {
    $bytes = $utf8.GetBytes((ConvertTo-Json -InputObject $vault -Depth 10 -Compress))
    try {
        $encrypted = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, 'CurrentUser')
        Ensure-VaultDirectory $path
        Write-AccountFile $path $encrypted
    } finally {
        if ($bytes) { [Array]::Clear($bytes, 0, $bytes.Length) }
    }
}

function Write-SwitchState($request, $state, $errorCode = '') {
    $data = @{ email = $request.email; state = $state; error = $errorCode; updatedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }
    Write-AccountFile $request.statusFile ($utf8.GetBytes((ConvertTo-Json -InputObject $data -Compress)))
}

function Test-OwnedProcess($proc, $sessionId, $userSid) {
    if (-not $proc -or $proc.SessionId -ne $sessionId -or -not $proc.ExecutablePath) { return $false }
    try {
        $owner = Invoke-CimMethod -InputObject $proc -MethodName GetOwnerSid -ErrorAction Stop
        return ($null -ne $owner -and $owner.Sid -eq $userSid)
    } catch {
        return $false
    }
}

function Get-AntigravityProductName($exePath) {
    try {
        return [string][Diagnostics.FileVersionInfo]::GetVersionInfo($exePath).ProductName
    } catch {
        return ''
    }
}

function Get-AccountClients {
    $sessionId = (Get-Process -Id $PID).SessionId
    $userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $candidates = @(Get-CimInstance Win32_Process -Filter "Name = 'Antigravity.exe' OR Name = 'Antigravity IDE.exe' OR Name = 'agy.exe' OR Name LIKE 'language_server%.exe'")
    $owned = @($candidates | Where-Object { Test-OwnedProcess $_ $sessionId $userSid })
    $roots = @($owned | Where-Object {
        $_.Name -in @('Antigravity.exe', 'Antigravity IDE.exe') -and
        $_.CommandLine -notmatch '(?:^|\s)(?:--type|--import|--inspect|--inspect-brk|--ms-enable-electron-run-as-node)(?:=|\s)' -and
        $_.CommandLine -notmatch 'sidecar_sdk[\\/]register_loader\.js' -and
        (Get-AntigravityProductName $_.ExecutablePath) -like 'Antigravity*'
    })
    $installDirectories = @($roots | ForEach-Object { [IO.Path]::GetDirectoryName($_.ExecutablePath) + [IO.Path]::DirectorySeparatorChar } | Select-Object -Unique)
    $agyCliHubPath = [IO.Path]::GetFullPath((Join-Path $env:USERPROFILE '.gemini\bin\agy.exe'))
    $hubs = @($owned | Where-Object {
        $candidate = $_
        $trustedPath = [string]::Equals($candidate.ExecutablePath, $agyCliHubPath, [StringComparison]::OrdinalIgnoreCase) -or
            @($installDirectories | Where-Object { $candidate.ExecutablePath.StartsWith($_, [StringComparison]::OrdinalIgnoreCase) }).Count -gt 0
        ($candidate.Name -like 'language_server*.exe' -or
         ($candidate.Name -eq 'agy.exe' -and $candidate.CommandLine -match '(?:^|\s)--hub(?:\s|$)')) -and $trustedPath
    })
    return @{ roots = $roots; hubs = $hubs; sessionId = $sessionId; userSid = $userSid; installDirectories = $installDirectories }
}

function Get-LiveSwitchTargets($sessionId, $userSid, $clientPaths, $installDirectories) {
    $agyCliHubPath = [IO.Path]::GetFullPath((Join-Path $env:USERPROFILE '.gemini\bin\agy.exe'))
    $clientPathSet = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($p in @($clientPaths)) {
        if ($p) { [void]$clientPathSet.Add([string]$p) }
    }
    $installDirList = @($installDirectories | Where-Object { $_ })

    $candidates = @(Get-CimInstance Win32_Process -Filter "Name = 'Antigravity.exe' OR Name = 'Antigravity IDE.exe' OR Name = 'agy.exe' OR Name LIKE 'language_server%.exe' OR Name = 'cmd.exe'")
    $hubs = @()
    $clients = @()
    $cmdCandidates = @()

    foreach ($proc in $candidates) {
        if (-not $proc -or $proc.ProcessId -eq $PID -or $proc.SessionId -ne $sessionId -or -not $proc.ExecutablePath) {
            continue
        }
        if ($proc.Name -ieq 'cmd.exe') {
            $cmdCandidates += $proc
            continue
        }
        if (-not (Test-OwnedProcess $proc $sessionId $userSid)) {
            continue
        }
        if ($clientPathSet.Count -gt 0 -and $clientPathSet.Contains([string]$proc.ExecutablePath)) {
            $clients += $proc
            continue
        }
        $isHubProc = ($proc.Name -like 'language_server*.exe') -or
            ($proc.Name -ieq 'agy.exe' -and $proc.CommandLine -match '(?:^|\s)--hub(?:\s|$)')
        if ($isHubProc) {
            $trustedPath = [string]::Equals($proc.ExecutablePath, $agyCliHubPath, [StringComparison]::OrdinalIgnoreCase) -or
                @($installDirList | Where-Object { $proc.ExecutablePath.StartsWith($_, [StringComparison]::OrdinalIgnoreCase) }).Count -gt 0
            if ($trustedPath) {
                $hubs += $proc
            }
        }
    }

    $hubPidSet = [System.Collections.Generic.HashSet[int]]::new()
    foreach ($h in $hubs) { [void]$hubPidSet.Add([int]$h.ProcessId) }

    $wrappers = @()
    foreach ($cmdProc in $cmdCandidates) {
        $cmdLine = [string]$cmdProc.CommandLine
        if (-not $cmdLine) { continue }
        $isAgyNodeWrapper = $cmdLine -match '(?:^|[\s"''\\/])agy-node\.cmd(?:$|[\s"''\\/])'
        $isHubSidecarWrapper = $hubPidSet.Contains([int]$cmdProc.ParentProcessId) -and ($cmdLine -match 'Antigravity|sidecar_sdk|usage-monitor')
        if (-not ($isAgyNodeWrapper -or $isHubSidecarWrapper)) { continue }
        if (Test-OwnedProcess $cmdProc $sessionId $userSid) {
            $wrappers += $cmdProc
        }
    }

    return @{ hubs = $hubs; wrappers = $wrappers; clients = $clients }
}

function Stop-AccountClients {
    $snapshot = Get-AccountClients
    $roots = $snapshot.roots
    $hubs = $snapshot.hubs
    $sessionId = $snapshot.sessionId
    $userSid = $snapshot.userSid
    $installDirectories = @($snapshot.installDirectories)
    $byExe = @{}
    $launch = @()
    foreach ($root in $roots) {
        $exeKey = $root.ExecutablePath.ToLowerInvariant()
        $hasDebugPort = $root.CommandLine -match '(?:^|\s)--remote-debugging-port(?:=|\s)'
        if (-not $byExe.ContainsKey($exeKey)) {
            $entry = @{ path = $root.ExecutablePath; useDebugPort = [bool]$hasDebugPort }
            $byExe[$exeKey] = $entry
            $launch += $entry
        } elseif ($hasDebugPort) {
            $byExe[$exeKey].useDebugPort = $true
        }
    }
    $script:clientsToRestart = $launch
    $script:clientsStopped = $true
    $clientPaths = @($launch | ForEach-Object { $_.path })
    if ($clientPaths.Count -eq 0 -and $hubs.Count -eq 0) {
        return
    }

    # Request graceful shutdown only on visible GUI main windows so Electron flushes cleanly.
    $guiRootIds = @()
    foreach ($root in $roots) {
        $process = Get-Process -Id $root.ProcessId -ErrorAction SilentlyContinue
        if ($process -and $process.MainWindowHandle -ne 0) {
            [void]$process.CloseMainWindow()
            $guiRootIds += $process.Id
        }
    }
    if ($guiRootIds.Count -gt 0) {
        for ($i = 0; $i -lt 10; $i++) {
            $aliveGui = @(Get-Process -Id $guiRootIds -ErrorAction SilentlyContinue)
            if ($aliveGui.Count -eq 0) { break }
            Start-Sleep -Milliseconds 150
        }
    }

    # Bounded multi-round spawner-first termination loop:
    # Kill live hubs (language_server*.exe / agy --hub) and agy-node.cmd wrappers before target
    # Antigravity.exe processes, re-enumerating live processes on every round to eliminate races
    # where language_server respawns Sidecar Antigravity.exe or main Antigravity respawns a hub.
    $maxRounds = 16
    $cleanPasses = 0
    for ($round = 0; $round -lt $maxRounds; $round++) {
        $live = Get-LiveSwitchTargets $sessionId $userSid $clientPaths $installDirectories
        $liveHubs = @($live.hubs)
        $liveWrappers = @($live.wrappers)
        $liveClients = @($live.clients)

        if ($liveHubs.Count -eq 0 -and $liveWrappers.Count -eq 0 -and $liveClients.Count -eq 0) {
            $cleanPasses++
            if ($cleanPasses -ge 2) { break }
            Start-Sleep -Milliseconds 150
            continue
        }

        $cleanPasses = 0
        foreach ($hub in $liveHubs) {
            Stop-Process -Id $hub.ProcessId -Force -ErrorAction SilentlyContinue
        }
        foreach ($wrapper in $liveWrappers) {
            Stop-Process -Id $wrapper.ProcessId -Force -ErrorAction SilentlyContinue
        }
        foreach ($client in $liveClients) {
            Stop-Process -Id $client.ProcessId -Force -ErrorAction SilentlyContinue
        }
        Start-Sleep -Milliseconds 250
    }

    # Final settle wait in case any process was still tearing down on the last round.
    $finalLive = Get-LiveSwitchTargets $sessionId $userSid $clientPaths $installDirectories
    $remainingIds = @(
        @($finalLive.hubs | ForEach-Object { $_.ProcessId }) +
        @($finalLive.wrappers | ForEach-Object { $_.ProcessId }) +
        @($finalLive.clients | ForEach-Object { $_.ProcessId })
    ) | Where-Object { $_ } | Select-Object -Unique
    if ($remainingIds.Count -gt 0) {
        foreach ($procId in $remainingIds) {
            Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
        }
        foreach ($procId in $remainingIds) {
            Wait-Process -Id $procId -Timeout 5 -ErrorAction SilentlyContinue
        }
        $finalLive = Get-LiveSwitchTargets $sessionId $userSid $clientPaths $installDirectories
    }

    if (@($finalLive.clients).Count -gt 0 -or @($finalLive.hubs).Count -gt 0) {
        throw 'clientCloseFailed'
    }
    $procNames = @($clientPaths | ForEach-Object { [IO.Path]::GetFileNameWithoutExtension($_) } | Where-Object { $_ } | Select-Object -Unique)
    if ($procNames.Count -gt 0) {
        $stillRunningClients = @(Get-Process -Name $procNames -ErrorAction SilentlyContinue | Where-Object {
            $_.Id -ne $PID -and $_.SessionId -eq $sessionId -and $_.Path -in $clientPaths
        })
        if ($stillRunningClients.Count -gt 0) {
            throw 'clientCloseFailed'
        }
    }
}

function Start-AccountClients {
    foreach ($envVar in @('ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ATTACH_CONSOLE', 'VSCODE_IPC_HOOK', 'CHROME_CRASHPAD_PIPE_NAME')) {
        Remove-Item -Path ("Env:\" + $envVar) -ErrorAction SilentlyContinue
    }
    foreach ($client in $script:clientsToRestart) {
        $start = @{ FilePath = $client.path; WorkingDirectory = [IO.Path]::GetDirectoryName($client.path) }
        if ($client.useDebugPort) { $start.ArgumentList = '--remote-debugging-port=0' }
        [void](Start-Process @start -PassThru)
    }
    $script:clientsToRestart = @()
    $script:clientsStopped = $false
}

function Sync-OnboardingAppStorage($email) {
    if ([string]::IsNullOrWhiteSpace($email)) { return }
    $appData = if ($env:APPDATA) { $env:APPDATA } else { Join-Path $env:USERPROFILE 'AppData\Roaming' }
    foreach ($dirName in @('Antigravity', 'Antigravity IDE')) {
        $storagePath = Join-Path (Join-Path $appData $dirName) 'app_storage.json'
        try {
            if (-not (Test-AccountFile $storagePath)) { continue }
            $raw = [IO.File]::ReadAllText($storagePath, $utf8)
            $obj = ConvertFrom-Json -InputObject $raw
            if ($null -eq $obj) { continue }
            $existingProp = $obj.PSObject.Properties['agy.onboarding.lastLoginUsername']
            if ($existingProp -and [string]$existingProp.Value -ieq $email) { continue }
            $obj | Add-Member -NotePropertyName 'agy.onboarding.lastLoginUsername' -NotePropertyValue $email -Force
            $jsonBytes = $utf8.GetBytes(($obj | ConvertTo-Json -Depth 50))
            Write-AccountFile $storagePath $jsonBytes
        } catch {}
    }
}

function Invoke-HiddenWmiProcess($commandLine) {
    $startup = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly
    $started = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
        CommandLine = $commandLine
        ProcessStartupInformation = $startup
    }
    return [bool]($started -and $started.ReturnValue -eq 0)
}

function Schedule-AccountSwitch($request) {
    if (Test-AccountFile $request.statusFile) {
        $status = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($request.statusFile))
        if ($status.state -eq 'starting' -and ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - $status.updatedAt) -lt 120000) {
            return @{ error = 'busy' }
        }
    }
    $request.action = 'switch'
    $request | Add-Member -NotePropertyName restartClients -NotePropertyValue $true -Force
    $job = Join-Path ([IO.Path]::GetDirectoryName($request.vault)) ('switch-' + [guid]::NewGuid().ToString() + '.dpapi')
    Save-Vault $job $request
    Write-SwitchState $request 'starting'
    $shell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $argLine = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $request.scriptPath + '" -JobPath "' + $job + '"'
    $command = '"' + $shell + '" ' + $argLine
    try {
        # Start the worker outside the client job without -EncodedCommand (avoids AV/AMSI false positives)
        # and strictly hidden (SW_HIDE) so no black console window flashes or inherits host logs.
        $dispatched = $false
        $curIdent = [Security.Principal.WindowsIdentity]::GetCurrent()
        $isElev = ([Security.Principal.WindowsPrincipal]$curIdent).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
        $sessionId = (Get-Process -Id $PID).SessionId
        $shellPreservesElev = -not $isElev
        if ($isElev) {
            try {
                $uacKey = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System' -ErrorAction SilentlyContinue
                $luaOff = ($null -ne $uacKey) -and ($uacKey.EnableLUA -eq 0)
                $isBuiltInAdmin = ($null -ne $curIdent.User) -and $curIdent.User.Value.EndsWith('-500')
                $filterAdmin = ($null -ne $uacKey) -and ($uacKey.FilterAdministratorToken -eq 1)
                if ($luaOff -or ($isBuiltInAdmin -and -not $filterAdmin)) {
                    $shellPreservesElev = $true
                }
            } catch {}
        }

        $triedWmi = $false
        if ($isElev -and -not $shellPreservesElev) {
            $triedWmi = $true
            try {
                $dispatched = Invoke-HiddenWmiProcess $command
            } catch {}
        }

        if (-not $dispatched -and (Test-Path -LiteralPath $shell) -and
            @(Get-Process -Name 'explorer' -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $sessionId }).Count -gt 0) {
            try {
                $shellApp = New-Object -ComObject Shell.Application
                $shellApp.ShellExecute($shell, $argLine, '', 'open', 0)
                $dispatched = $true
            } catch {}
        }

        if (-not $dispatched -and -not $triedWmi) {
            try {
                $dispatched = Invoke-HiddenWmiProcess $command
            } catch {}
        }

        if (-not $dispatched -and (Test-Path -LiteralPath $shell)) {
            try {
                $sp = Start-Process -FilePath $shell -ArgumentList $argLine -WindowStyle Hidden -PassThru -ErrorAction Stop
                if ($sp) { $dispatched = $true }
            } catch {}
        }

        if (-not $dispatched) { throw 'switchStartFailed' }
    } catch {
        [IO.File]::Delete($job)
        Write-SwitchState $request 'failed' 'switchStartFailed'
        return @{ error = 'switchStartFailed' }
    }
    return @{ scheduled = $true; accounts = @(); selectedEmail = $request.email }
}

function Add-NativeCredentialType {
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class NativeAccountCredential {
    private const uint Generic = 1;
    private const uint PersistLocalMachine = 2;
    private const int NotFound = 1168;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct Credential {
        public uint Flags, Type;
        public string TargetName, Comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public uint BlobSize;
        public IntPtr Blob;
        public uint Persist, AttributeCount;
        public IntPtr Attributes;
        public string TargetAlias, UserName;
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
    private static extern bool CredReadW(string target, uint type, uint flags, out IntPtr credential);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
    private static extern bool CredWriteW(ref Credential credential, uint flags);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
    private static extern bool CredDeleteW(string target, uint type, uint flags);

    [DllImport("advapi32.dll")]
    private static extern void CredFree(IntPtr buffer);

    public static byte[] Read(string target) {
        IntPtr pointer;
        if (!CredReadW(target, Generic, 0, out pointer)) {
            int error = Marshal.GetLastWin32Error();
            if (error == NotFound) return null;
            throw new Win32Exception(error);
        }
        try {
            var credential = (Credential)Marshal.PtrToStructure(pointer, typeof(Credential));
            var bytes = new byte[credential.BlobSize];
            if (bytes.Length > 0) Marshal.Copy(credential.Blob, bytes, 0, bytes.Length);
            return bytes;
        } finally {
            CredFree(pointer);
        }
    }

    public static void Write(string target, byte[] bytes, string userName) {
        var buffer = GCHandle.Alloc(bytes, GCHandleType.Pinned);
        try {
            var credential = new Credential {
                Type = Generic, Persist = PersistLocalMachine, TargetName = target,
                UserName = string.IsNullOrEmpty(userName) ? "antigravity" : userName,
                Blob = buffer.AddrOfPinnedObject(), BlobSize = (uint)bytes.Length
            };
            if (!CredWriteW(ref credential, 0)) throw new Win32Exception(Marshal.GetLastWin32Error());
        } finally {
            buffer.Free();
        }
    }

    public static void Write(string target, byte[] bytes) {
        Write(target, bytes, "antigravity");
    }

    public static void Restore(string target, byte[] bytes, string userName) {
        if (bytes != null) Write(target, bytes, userName);
        else if (!CredDeleteW(target, Generic, 0)) {
            int error = Marshal.GetLastWin32Error();
            if (error != NotFound) throw new Win32Exception(error);
        }
    }

    public static void Restore(string target, byte[] bytes) {
        Restore(target, bytes, "antigravity");
    }
}
'@
}

function Read-SlotCredentialBytes($target, $fallbacks) {
    $bytes = if ($target) { [NativeAccountCredential]::Read($target) } else { $null }
    if (-not $bytes -or $bytes.Length -eq 0) {
        foreach ($path in @($fallbacks)) {
            if ($path -and (Test-AccountFile $path)) {
                $bytes = [IO.File]::ReadAllBytes($path)
                if ($bytes -and $bytes.Length -gt 0) { break }
            }
        }
    }
    if (-not $bytes -or $bytes.Length -eq 0) { return $null }
    return ,$bytes
}

function Invoke-AccountAction($request) {
    Add-Type -AssemblyName System.Security
    $vault = @{ entries = @(); selectedEmail = '' }
    if (Test-AccountFile $request.vault) {
        $plain = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($request.vault), $null, 'CurrentUser')
        try {
            $vault = ConvertFrom-Json -InputObject ($utf8.GetString($plain))
        } finally {
            if ($plain) { [Array]::Clear($plain, 0, $plain.Length) }
        }
    }
    $vaultSecured = [bool]($vault.security -and $vault.security.enabled)
    $entry = $vault.entries | Where-Object { $_.email -eq $request.email } | Select-Object -First 1
    if ($null -ne $request.expectedCredential -and $entry.credential -cne $request.expectedCredential) {
        return @{ error = 'credentialChanged' }
    }

    switch ($request.action) {
        'inspectClients' {
            $clients = Get-AccountClients
            return @{ clients = @($clients.roots | ForEach-Object { @{ name = $_.Name; path = $_.ExecutablePath } }); hubs = $clients.hubs.Count }
        }
        'readVault' {
            $vaultOut = @{
                entries = @($vault.entries)
                selectedEmail = [string]$vault.selectedEmail
                security = $vault.security
            }
            if ($request.statusFile -and (Test-AccountFile $request.statusFile)) {
                try { $vaultOut.switchState = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($request.statusFile)) } catch {}
            }
            return $vaultOut
        }
        'writeVault' {
            $nextVault = @{
                entries = @($request.entries)
                selectedEmail = [string]$request.selectedEmail
            }
            if ($request.security) {
                $nextVault.security = $request.security
            }
            Save-Vault $request.vault $nextVault
            $vault = $nextVault
            $vaultSecured = [bool]($vault.security -and $vault.security.enabled)
            if ($request.clearStatus -and $request.statusFile -and (Test-AccountFile $request.statusFile)) {
                try { [IO.File]::Delete($request.statusFile) } catch {}
            }
        }
        'scheduleSwitch' {
            if ($vaultSecured -and (-not $request.vaultUnlocked -or $request.expectedSecuritySalt -cne [string]$vault.security.salt)) {
                return @{ error = 'vaultLocked' }
            }
            if (-not $entry) { return @{ error = 'notFound' } }
            $scheduled = Schedule-AccountSwitch $request
            $scheduled.accounts = @($vault.entries | ForEach-Object { $_.email })
            if ($vaultSecured) {
                $scheduled.security = @{ enabled = $true; salt = [string]$vault.security.salt }
            }
            return $scheduled
        }
        'readCurrent' {
            Add-NativeCredentialType
            $unifiedTarget = if ($request.unifiedTarget) { [string]$request.unifiedTarget } else { 'gemini:antigravity-unified' }
            $unifiedFlag = if ($request.unifiedFlagFile) { [string]$request.unifiedFlagFile } else { '' }
            $unifiedFallbacks = if ($request.unifiedFallbacks) { @($request.unifiedFallbacks) } else { @() }
            $unifiedActive = [bool]($unifiedFlag -and (Test-AccountFile $unifiedFlag))
            $slots = if ($unifiedActive) {
                @(
                    @{ target = $unifiedTarget; fallbacks = $unifiedFallbacks },
                    @{ target = $request.target; fallbacks = @($request.fallbacks) }
                )
            } else {
                @(
                    @{ target = $request.target; fallbacks = @($request.fallbacks) },
                    @{ target = $unifiedTarget; fallbacks = $unifiedFallbacks }
                )
            }
            $bytes = $null
            try {
                foreach ($slot in $slots) {
                    $bytes = Read-SlotCredentialBytes $slot.target $slot.fallbacks
                    if ($bytes -and $bytes.Length -gt 0) { break }
                }
                if (-not $bytes -or $bytes.Length -eq 0) { return @{ error = 'noCurrentCredential' } }
                return @{ credential = $utf8.GetString($bytes).TrimStart([char]0xfeff).Trim() }
            } finally {
                if ($bytes) { [Array]::Clear($bytes, 0, $bytes.Length) }
            }
        }
        'read' {
            if (-not $entry) { return @{ error = 'notFound' } }
            $readOut = @{ credential = $entry.credential }
            if ($vaultSecured) {
                $readOut.security = @{ enabled = $true; salt = [string]$vault.security.salt }
            }
            if ($request.statusFile -and (Test-AccountFile $request.statusFile)) {
                try { $readOut.switchState = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($request.statusFile)) } catch {}
            }
            return $readOut
        }
        'save' {
            if ($vaultSecured -and (-not $request.vaultUnlocked -or $request.expectedSecuritySalt -cne [string]$vault.security.salt)) {
                return @{ error = 'vaultLocked' }
            }
            if ($entry) { $entry.credential = $request.credential }
            else { $vault.entries = @($vault.entries) + @(@{ email = $request.email; credential = $request.credential }) }
            Save-Vault $request.vault $vault
        }
        'saveQuota' {
            if (-not $entry) { return @{ error = 'notFound' } }
            $entry | Add-Member -NotePropertyName quota -NotePropertyValue $request.quota -Force
            Save-Vault $request.vault $vault
        }
        'switch' {
            if (-not $entry) { return @{ error = 'notFound' } }
            $replacement = $utf8.GetBytes($request.credential)
            if ($replacement.Length -gt 2560) {
                [Array]::Clear($replacement, 0, $replacement.Length)
                return @{ error = 'credentialTooLarge' }
            }
            $isUnified = [bool]$request.unified
            if (-not $isUnified -and $request.credential) {
                try {
                    $parsedCred = ConvertFrom-Json -InputObject ([string]$request.credential)
                    if ($parsedCred -and $parsedCred.unified -eq $true) { $isUnified = $true }
                } catch {}
            }
            $unifiedTarget = if ($request.unifiedTarget) { [string]$request.unifiedTarget } else { 'gemini:antigravity-unified' }
            $unifiedFlag = if ($request.unifiedFlagFile) { [string]$request.unifiedFlagFile } else { '' }
            $unifiedFallbacks = if ($request.unifiedFallbacks) { @($request.unifiedFallbacks) } else { @() }
            Add-NativeCredentialType
            if ($request.restartClients) { Stop-AccountClients }
            $previousLegacy = [NativeAccountCredential]::Read($request.target)
            $previousUnified = [NativeAccountCredential]::Read($unifiedTarget)
            $prevFlagExists = [bool]($unifiedFlag -and (Test-AccountFile $unifiedFlag))
            $prevFlagBytes = if ($prevFlagExists) { [IO.File]::ReadAllBytes($unifiedFlag) } else { $null }
            $legacyFallbacks = @(foreach ($path in @($request.fallbacks)) {
                if (-not $path) { continue }
                if (Test-AccountFile $path) { @{ path = $path; original = [IO.File]::ReadAllBytes($path) } }
                elseif (-not $isUnified -and [IO.Directory]::Exists([IO.Path]::GetDirectoryName($path))) { @{ path = $path; original = $null } }
            })
            $unifiedFallbackSnaps = @(foreach ($path in $unifiedFallbacks) {
                if (-not $path) { continue }
                if (Test-AccountFile $path) { @{ path = $path; original = [IO.File]::ReadAllBytes($path) } }
                elseif ($isUnified -and [IO.Directory]::Exists([IO.Path]::GetDirectoryName($path))) { @{ path = $path; original = $null } }
            })
            $written = @()
            $legacyCredTouched = $false
            $unifiedCredTouched = $false
            $flagTouched = $false
            try {
                try {
                    if ($isUnified) {
                        [NativeAccountCredential]::Write($unifiedTarget, $replacement, 'antigravity-unified')
                        $unifiedCredTouched = $true
                        foreach ($fallback in $unifiedFallbackSnaps) {
                            Write-AccountFile $fallback.path $replacement
                            $written += $fallback
                        }
                        if ($unifiedFlag -and [IO.Directory]::Exists([IO.Path]::GetDirectoryName($unifiedFlag))) {
                            Write-AccountFile $unifiedFlag ([byte[]]@())
                            $flagTouched = $true
                        }
                    } else {
                        [NativeAccountCredential]::Write($request.target, $replacement, 'antigravity')
                        $legacyCredTouched = $true
                        foreach ($fallback in $legacyFallbacks) {
                            Write-AccountFile $fallback.path $replacement
                            $written += $fallback
                        }
                        if ($prevFlagExists) {
                            [IO.File]::Delete($unifiedFlag)
                            $flagTouched = $true
                        }
                        if ($null -ne $previousUnified) {
                            [NativeAccountCredential]::Restore($unifiedTarget, $null, 'antigravity-unified')
                            $unifiedCredTouched = $true
                        }
                        foreach ($fallback in $unifiedFallbackSnaps) {
                            if ($null -ne $fallback.original) {
                                [IO.File]::Delete($fallback.path)
                                $written += $fallback
                            }
                        }
                    }
                    $entry.credential = if ($request.vaultCredential) { $request.vaultCredential } else { $entry.credential }
                    $vault.selectedEmail = $request.email
                    Save-Vault $request.vault $vault
                    Sync-OnboardingAppStorage $request.email
                } catch {
                    $restored = $true
                    if ($legacyCredTouched) {
                        try { [NativeAccountCredential]::Restore($request.target, $previousLegacy, 'antigravity') } catch { $restored = $false }
                    }
                    if ($unifiedCredTouched) {
                        try { [NativeAccountCredential]::Restore($unifiedTarget, $previousUnified, 'antigravity-unified') } catch { $restored = $false }
                    }
                    if ($flagTouched -and $unifiedFlag) {
                        try {
                            if ($prevFlagExists) { Write-AccountFile $unifiedFlag $prevFlagBytes }
                            elseif (Test-AccountFile $unifiedFlag) { [IO.File]::Delete($unifiedFlag) }
                        } catch { $restored = $false }
                    }
                    foreach ($fallback in $written) {
                        try {
                            if ($null -eq $fallback.original) {
                                if (Test-AccountFile $fallback.path) { [IO.File]::Delete($fallback.path) }
                            } else { Write-AccountFile $fallback.path $fallback.original }
                        } catch { $restored = $false }
                    }
                    if (-not $restored) { return @{ error = 'rollbackFailed' } }
                    throw
                }
            } finally {
                if ($replacement) { [Array]::Clear($replacement, 0, $replacement.Length) }
                if ($previousLegacy) { [Array]::Clear($previousLegacy, 0, $previousLegacy.Length) }
                if ($previousUnified) { [Array]::Clear($previousUnified, 0, $previousUnified.Length) }
                foreach ($fb in @($legacyFallbacks + $unifiedFallbackSnaps)) {
                    if ($fb -and $fb.original) { [Array]::Clear($fb.original, 0, $fb.original.Length) }
                }
            }
        }
        'remove' {
            if ($vaultSecured -and (-not $request.vaultUnlocked -or $request.expectedSecuritySalt -cne [string]$vault.security.salt)) {
                return @{ error = 'vaultLocked' }
            }
            if (-not $entry) { return @{ error = 'notFound' } }
            $vault.entries = @($vault.entries | Where-Object { $_.email -ne $request.email })
            if ($vault.selectedEmail -eq $request.email) { $vault.selectedEmail = '' }
            Save-Vault $request.vault $vault
            if ($request.statusFile -and (Test-AccountFile $request.statusFile)) {
                try {
                    $st = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($request.statusFile))
                    if ($st.email -eq $request.email -and $st.state -ne 'starting') { [IO.File]::Delete($request.statusFile) }
                } catch {}
            }
        }
    }
    $quotas = @{}
    foreach ($account in $vault.entries) { if ($account.quota) { $quotas[$account.email] = $account.quota } }
    $result = @{ accounts = @($vault.entries | ForEach-Object { $_.email }); selectedEmail = $vault.selectedEmail; quotas = $quotas }
    if ($vaultSecured) {
        $result.security = @{ enabled = $true; salt = [string]$vault.security.salt }
    }
    if ($request.statusFile -and (Test-AccountFile $request.statusFile)) {
        try { $result.switchState = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($request.statusFile)) } catch {}
    }
    return $result
}

$mutex = $null
$locked = $false
try {
    if ($JobPath) {
        Add-Type -AssemblyName System.Security
        $jobPlain = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($JobPath), $null, 'CurrentUser')
        try {
            $request = ConvertFrom-Json -InputObject ($utf8.GetString($jobPlain))
        } finally {
            if ($jobPlain) { [Array]::Clear($jobPlain, 0, $jobPlain.Length) }
        }
    } else {
        $request = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
    }
    $mutex = [Threading.Mutex]::new($false, 'Local\AntigravityUsageMonitor.AccountCredentials')
    $waitTimeoutMs = if ($JobPath) { 15000 } else { 5000 }
    try { $locked = $mutex.WaitOne($waitTimeoutMs) } catch [Threading.AbandonedMutexException] { $locked = $true }
    $result = if ($locked) { Invoke-AccountAction $request } else { @{ error = 'busy' } }
    if ($JobPath) { Write-SwitchState $request $(if ($result.error) { 'failed' } else { 'written' }) $result.error }
} catch {
    $result = @{ error = 'storeFailed' }
    $nativeError = $_.Exception.InnerException
    if ($nativeError -is [ComponentModel.Win32Exception] -and $nativeError.NativeErrorCode -in 5, 1312) {
        $result.error = 'credentialAccessDenied'
    }
    if ($_.Exception.Message -match 'clientCloseFailed') { $result.error = 'clientCloseFailed' }
    if ($JobPath -and $request) { Write-SwitchState $request 'failed' $result.error }
} finally {
    if ($JobPath) {
        if ($script:clientsStopped) {
            try { Start-AccountClients } catch { Write-SwitchState $request 'failed' 'clientRestartFailed' }
        }
        [IO.File]::Delete($JobPath)
    }
    if ($locked) { $mutex.ReleaseMutex() }
    if ($mutex) { $mutex.Dispose() }
}
[Console]::Write((ConvertTo-Json -InputObject $result -Depth 10 -Compress))
