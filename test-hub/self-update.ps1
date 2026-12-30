# TestAgent self-update handover helper (runs unref'd with detached:false on Windows, survives old TestAgent exit).
# Waits for old TestAgent process exit, backs up code dirs, swaps verified package files, starts the EXISTING
# scheduled task (never re-registers it, so Principal/LogonType such as Interactive or S4U is preserved),
# verifies the new process is running on the expected version, and rolls back from backup on failure.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$ParamsFile
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$mutex = $null
$mutexHeld = $false
$script:LogFile = ''

function Write-Step([string]$Msg) {
    $line = '[' + (Get-Date -Format 'HH:mm:ss.fff') + '] ' + $Msg
    Write-Output $line
    if ($script:LogFile) {
        try { [IO.File]::AppendAllText($script:LogFile, $line + "`r`n", [Text.UTF8Encoding]::new($false)) } catch { }
    }
}

function Write-ResultFile([string]$Path, [hashtable]$Data) {
    $Data['at'] = (Get-Date).ToUniversalTime().ToString('o')
    $tmp = $Path + '.tmp'
    [IO.File]::WriteAllText($tmp, ($Data | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))
    if (Test-Path -LiteralPath $Path) { Remove-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue }
    Move-Item -LiteralPath $tmp -Destination $Path -Force
}

# Package dir name -> installed dir name (package uses test-hub, installation uses testhub)
$dirPairs = @(
    @('test-hub', 'testhub'),
    @('tools', 'tools'),
    @('shared', 'shared'),
    @('game-client', 'game-client')
)

function Copy-PackageDirs([string]$FromRoot, [string]$ToRoot) {
    foreach ($pair in $dirPairs) {
        $src = Join-Path $FromRoot $pair[0]
        if (-not (Test-Path -LiteralPath $src -PathType Container)) { continue }
        $dst = Join-Path $ToRoot $pair[1]
        if (-not (Test-Path -LiteralPath $dst -PathType Container)) {
            New-Item -ItemType Directory -Path $dst -Force | Out-Null
        }
        Copy-Item -Path (Join-Path $src '*') -Destination $dst -Recurse -Force -ErrorAction Stop
    }
}

$version = ''
$appRoot = ''
$backupDir = ''
$backupReady = $false
$resultPath = ''

try {
    $p = Get-Content -LiteralPath $ParamsFile -Raw -Encoding UTF8 | ConvertFrom-Json
    $version = [string]$p.version
    if ($version -notmatch '^[a-f0-9]{40}$') { throw 'Invalid target version' }
    $appRoot = [IO.Path]::GetFullPath([string]$p.appRoot).TrimEnd('\')
    $stageDir = [IO.Path]::GetFullPath([string]$p.stageDir).TrimEnd('\')
    $nodeExe = [string]$p.nodeExe
    $agentPid = [int]$p.agentPid
    $updatesRoot = [IO.Path]::GetFullPath([string]$p.updatesRoot)
    $resultPath = Join-Path $appRoot 'self-update-last.json'
    $script:LogFile = Join-Path ([IO.Path]::GetDirectoryName($ParamsFile)) 'self-update-steps.log'

    if ([string]::IsNullOrWhiteSpace($appRoot) -or $appRoot -eq ([IO.Path]::GetPathRoot($appRoot)).TrimEnd('\')) {
        throw 'Unsafe appRoot'
    }
    if (-not (Test-Path -LiteralPath $nodeExe -PathType Leaf)) {
        $nodeExe = (Get-Command node.exe -CommandType Application -ErrorAction Stop).Source
    }

    $task = Get-ScheduledTask -TaskName 'XW-TestHub-Agent' -ErrorAction Stop
    if ($task.Actions.Count -ne 1) { throw 'Expected single scheduled task action' }
    $entry = [IO.Path]::GetFullPath((Join-Path $appRoot 'testhub\testagent\agent.mjs'))
    if (-not ([string]$task.Actions[0].Arguments).Contains($entry)) {
        throw 'Scheduled task does not point to target appRoot agent entry'
    }
    if (-not (Test-Path -LiteralPath (Join-Path $stageDir 'test-hub\build-info.json') -PathType Leaf)) {
        throw 'Stage build-info.json missing'
    }
    $stageBi = Get-Content -LiteralPath (Join-Path $stageDir 'test-hub\build-info.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ([string]$stageBi.version -ne $version) { throw 'Stage build-info version mismatch' }

    $mutex = New-Object System.Threading.Mutex($false, 'Local\XW-TestHub-Agent-SelfUpdate')
    $mutexHeld = $mutex.WaitOne(0)
    if (-not $mutexHeld) {
        Write-Step 'Another self-update handover holds the mutex; nothing to do.'
        Write-ResultFile $resultPath @{ ok = $false; version = $version; stage = 'mutex'; error = 'another handover in progress'; rolledBack = $false }
        exit 0
    }
    Write-Step 'Mutex acquired; verifying old process state.'

    Write-Step ('Waiting up to 180s for old agent pid ' + $agentPid + ' to exit naturally')
    # 1) Wait for old TestAgent process to finish its graceful drain and exit (never force-kill).
    $deadline = (Get-Date).AddSeconds(180)
    while ((Get-Date) -lt $deadline) {
        $proc = Get-Process -Id $agentPid -ErrorAction SilentlyContinue
        if ($null -eq $proc) { break }
        Start-Sleep -Milliseconds 500
    }
    if ($null -ne (Get-Process -Id $agentPid -ErrorAction SilentlyContinue)) {
        Write-ResultFile $resultPath @{ ok = $false; version = $version; stage = 'wait-exit'; error = 'old agent did not exit within 180s'; rolledBack = $false }
        exit 1
    }

    Write-Step 'Old agent exited; backing up current code dirs'
    # 2) Backup current code dirs before touching anything.
    $stamp = Get-Date -Format 'yyyyMMddHHmmss'
    $backupDir = Join-Path $appRoot ("backups\pre-selfupdate-" + $stamp)
    New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
    foreach ($pair in $dirPairs) {
        $cur = Join-Path $appRoot $pair[1]
        if (Test-Path -LiteralPath $cur -PathType Container) {
            Copy-Item -LiteralPath $cur -Destination (Join-Path $backupDir $pair[1]) -Recurse -Force -ErrorAction Stop
        }
    }
    $backupReady = $true

    Write-Step 'Backup complete; copying verified files and running import smoke'
    # 3) Swap verified files and run module import smoke check in place.
    Copy-PackageDirs $stageDir $appRoot
    $hubDir = Join-Path $appRoot 'testhub'
    Push-Location $hubDir
    try {
        & $nodeExe --input-type=module -e "await import('./testagent/agent.mjs'); await import('./server.mjs');"
        $rc = $LASTEXITCODE
    } finally {
        Pop-Location
    }
    if ($rc -ne 0) { throw "Post-swap module import check failed (exit $rc)" }
    $newBi = Get-Content -LiteralPath (Join-Path $hubDir 'build-info.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ([string]$newBi.version -ne $version) { throw 'Post-swap build-info version mismatch' }

    Write-Step 'Import smoke passed; starting existing scheduled task'
    # 4) Start the existing scheduled task (Principal / LogonType untouched).
    $taskNow = Get-ScheduledTask -TaskName 'XW-TestHub-Agent' -ErrorAction Stop
    $logonType = [string]$taskNow.Principal.LogonType
    if (-not $taskNow.Settings.Enabled) { Enable-ScheduledTask -TaskName 'XW-TestHub-Agent' -ErrorAction Stop | Out-Null }
    Start-ScheduledTask -TaskName 'XW-TestHub-Agent' -ErrorAction Stop

    $startDeadline = (Get-Date).AddSeconds(45)
    $newPid = 0
    while ((Get-Date) -lt $startDeadline) {
        $cands = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
            $_.CommandLine -and ([string]$_.CommandLine).Contains($entry)
        })
        if ($cands.Count -gt 0 -and (Get-ScheduledTask -TaskName 'XW-TestHub-Agent').State -eq 'Running') {
            $newPid = [int]$cands[0].ProcessId
            break
        }
        Start-Sleep -Milliseconds 800
    }
    if ($newPid -le 0) { throw 'New TestAgent process did not start within 45s' }

    Write-ResultFile $resultPath @{ ok = $true; version = $version; logonType = $logonType; pid = $newPid; backupDir = $backupDir }
    Write-Step ('Self-update completed ok; new agent pid=' + $newPid)

    # Best-effort cleanup of other staged versions (only inside validated updatesRoot).
    try {
        $urFull = [IO.Path]::GetFullPath($updatesRoot).TrimEnd('\')
        if ($urFull -match '\\self-update$' -and (Test-Path -LiteralPath $urFull -PathType Container)) {
            Get-ChildItem -LiteralPath $urFull -Directory -Force | Where-Object {
                $_.Name -cmatch '^[a-f0-9]{40}$' -and $_.Name -ne $version -and $_.FullName.StartsWith($urFull + '\', [StringComparison]::OrdinalIgnoreCase)
            } | ForEach-Object {
                Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
    } catch { }
    exit 0
} catch {
    Write-Step ('FAILED: ' + $_.Exception.Message)
    $errText = ([string]$_.Exception.Message) -replace '[\x00-\x1f\x7f]', ' '
    if ($errText.Length -gt 300) { $errText = $errText.Substring(0, 300) }
    if ($backupReady -and $backupDir -and $appRoot) {
        try {
            Copy-PackageDirs $backupDir $appRoot
            Enable-ScheduledTask -TaskName 'XW-TestHub-Agent' -ErrorAction SilentlyContinue | Out-Null
            Start-ScheduledTask -TaskName 'XW-TestHub-Agent' -ErrorAction SilentlyContinue
        } catch { }
    }
    if ($resultPath) {
        try { Write-ResultFile $resultPath @{ ok = $false; version = $version; error = $errText; rolledBack = $backupReady } } catch { }
    }
    exit 1
} finally {
    if ($null -ne $mutex) {
        if ($mutexHeld) { try { $mutex.ReleaseMutex() } catch { } }
        $mutex.Dispose()
    }
}
