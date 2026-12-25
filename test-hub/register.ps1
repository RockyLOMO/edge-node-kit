# Register isolated TestHub tasks for the current Windows user. Only the test client requires elevation.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Agent','Hub','Dashboard')][string]$Role,
    [ValidateSet('Interactive','S4U')][string]$AgentLogonType
)
$ErrorActionPreference = 'Stop'
if ($PSBoundParameters.ContainsKey('AgentLogonType') -and $Role -ne 'Agent') { throw '-AgentLogonType only applies to Agent' }
$prefix = 'XW-TestHub-'
$taskName = $prefix + $Role
$exe = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$file = switch ($Role) { 'Hub' {'server'} 'Dashboard' {'viewer'} default {'agent'} }
$cfgName = if ($Role -eq 'Dashboard') {'cli'} else {$file}
$config = Join-Path $HOME ".testhub\$cfgName.json"
if (!(Test-Path -LiteralPath $config -PathType Leaf)) { throw "Missing $file configuration" }
$entry = if ($file -eq 'agent') { [IO.Path]::GetFullPath((Join-Path $PSScriptRoot 'testagent\agent.mjs')) } else { Join-Path $PSScriptRoot "$file.mjs" }
$legacyWd = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\tools\testing\testhub'))
$legacyEntries = @((Join-Path $PSScriptRoot "$file.mjs"), (Join-Path $legacyWd "$file.mjs"))
$arguments = '"{0}" "{1}"' -f $entry,$config
$legacyArgumentsList = @($legacyEntries | ForEach-Object {
    $s = '"{0}" "{1}"' -f $_,$config
    if ($Role -eq 'Agent') { $s += ' --require-admin' }
    $s
})
if ($Role -eq 'Agent') { $arguments += ' --require-admin' }
if (!(Test-Path -LiteralPath $entry -PathType Leaf)) { throw 'Missing application entry' }
$identity = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$level = if ($Role -eq 'Agent') { 'Highest' } else { 'Limited' }
if ($Role -eq 'Agent' -and !([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Client registration requires an elevated administrator session'
}
$existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($existing) {
    $curArgs = [string]$existing.Actions[0].Arguments
    $curWd = [string]$existing.Actions[0].WorkingDirectory
    $selfFull = [IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\')
    $legacyFull = [IO.Path]::GetFullPath($legacyWd).TrimEnd('\')
    $argOk = ($curArgs -eq $arguments) -or ($legacyArgumentsList -contains $curArgs)
    $wdOk = ($curWd -eq $PSScriptRoot) -or ($curWd -eq $legacyWd)
    if ($Role -eq 'Hub') {
        # Hub 支持 GA 版本目录滚动切换：D:\.runtime\testhub\releases\<ver>\test-hub（及旧 app\testhub 路径）
        $wdTrim = $curWd.TrimEnd('\')
        $hubWdOk = ($wdTrim -eq $selfFull) -or ($wdTrim -eq $legacyFull) -or ($wdTrim -match '^D:\\\.runtime\\testhub\\(?:app|releases\\[^\\]+)\\(?:test-hub|testhub)$')
        $hubArgOk = $curArgs.Contains($config) -and ($curArgs -match 'server\.mjs')
        $argOk = $argOk -or ($hubWdOk -and $hubArgOk)
        $wdOk = $wdOk -or $hubWdOk
    }
    $ourClient = $Role -eq 'Agent' -and ((($curArgs + ' --require-admin') -eq $arguments) -or ($legacyArgumentsList -contains ($curArgs + ' --require-admin')))
    if ($existing.Actions.Count -ne 1 -or !$wdOk -or
        ([System.IO.Path]::GetFileName([string]$existing.Actions[0].Execute) -ne 'node.exe' -and $existing.Actions[0].Execute -ne $exe) -or (!$ourClient -and !$argOk)) {
        throw "Task name conflict: $taskName"
    }
    if ([System.IO.Path]::GetFileName([string]$existing.Actions[0].Execute) -eq 'node.exe' -and (Test-Path -LiteralPath $existing.Actions[0].Execute)) {
        $exe = $existing.Actions[0].Execute
    }
    if ($existing.Principal.UserId -notin @($identity, $env:USERNAME, [Security.Principal.WindowsIdentity]::GetCurrent().User.Value)) {
        throw "Different owner for $taskName"
    }
}
$action = New-ScheduledTaskAction -Execute $exe -Argument $arguments -WorkingDirectory $PSScriptRoot
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 20 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable
# Same scheduled action gets a periodic trigger: no polling process and no duplicate instances.
$retry = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1)
function Register-TestHubAction([string]$mode, $trigger) {
    $principal = New-ScheduledTaskPrincipal -UserId $identity -LogonType $mode -RunLevel $level
    $definition = New-ScheduledTask -Action $action -Principal $principal -Trigger @($trigger,$retry) -Settings $settings
    if ($existing) {
        Set-ScheduledTask -TaskName $taskName -Action $action -Principal $principal -Trigger @($trigger,$retry) -Settings $settings -ErrorAction Stop | Out-Null
    } else {
        Register-ScheduledTask -TaskName $taskName -InputObject $definition -ErrorAction Stop | Out-Null
    }
}
if ($Role -eq 'Agent') {
    # Explicit mode wins; otherwise keep an existing Interactive registration and default new installs to S4U.
    $mode = if ($PSBoundParameters.ContainsKey('AgentLogonType')) { $AgentLogonType } elseif ($existing -and $existing.Principal.LogonType -eq 'Interactive') { 'Interactive' } else { 'S4U' }
    $trigger = if ($mode -eq 'Interactive') { New-ScheduledTaskTrigger -AtLogOn -User $identity } else { New-ScheduledTaskTrigger -AtStartup }
    Register-TestHubAction $mode $trigger
} else {
    try {
        Register-TestHubAction S4U (New-ScheduledTaskTrigger -AtStartup)
    } catch {
        if ($existing -and $existing.Principal.LogonType -ne 'Interactive') { throw }
        Register-TestHubAction Interactive (New-ScheduledTaskTrigger -AtLogOn -User $identity)
    }
}
if (!(Get-ScheduledTask -TaskName $taskName).Settings.Enabled) { Enable-ScheduledTask -TaskName $taskName -ErrorAction Stop | Out-Null }
if ((Get-ScheduledTask -TaskName $taskName).State -ne 'Running') { Start-ScheduledTask -TaskName $taskName }
Get-ScheduledTask -TaskName $taskName | Select-Object TaskName,State,@{N='Mode';E={$_.Principal.LogonType}},@{N='Privilege';E={$_.Principal.RunLevel}},@{N='Retry';E={$_.Triggers.Repetition.Interval -join ''}}
