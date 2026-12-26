# Activate an installed TestHub role after verifying and unpacking its application archive.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Agent','Hub','Dashboard')][string]$Role,
    [string]$Url,
    [ValidateSet('Interactive','S4U')][string]$AgentLogonType
)
$ErrorActionPreference='Stop'
if($PSBoundParameters.ContainsKey('AgentLogonType') -and $Role -ne 'Agent'){throw '-AgentLogonType only applies to Agent'}
$taskName='XW-TestHub-'+$Role
$cfgName=switch($Role){'Hub'{'server'}'Agent'{'agent'}'Dashboard'{'cli'}}
$config=Join-Path $HOME ".testhub\$cfgName.json"
$settings=Get-Content -Encoding UTF8 -LiteralPath $config -Raw|ConvertFrom-Json
$roleFile=switch($Role){'Hub'{'server'}'Agent'{'agent'}'Dashboard'{'viewer'}}
$agentEntry=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot 'testagent\agent.mjs'))
$legacyWd=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\tools\testing\testhub'))
$knownEntries=@((Join-Path $PSScriptRoot "$roleFile.mjs"), (Join-Path $legacyWd "$roleFile.mjs"))
$matchPaths=@($agentEntry)+$knownEntries
$task=Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if($task){
    $curArgs=[string]$task.Actions[0].Arguments
    $curWd=[string]$task.Actions[0].WorkingDirectory
    $wdOk=($curWd -eq $PSScriptRoot -or $curWd -eq $legacyWd)
    $entryOk=$false
    foreach($e in $matchPaths){ if($curArgs.Contains([string]$e)){ $entryOk=$true } }
    if($Role -eq 'Hub'){
        $wdTrim=$curWd.TrimEnd('\')
        $selfFull=[IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\')
        $legacyFull=[IO.Path]::GetFullPath($legacyWd).TrimEnd('\')
        $hubWdOk=($wdTrim -eq $selfFull) -or ($wdTrim -eq $legacyFull) -or ($wdTrim -match '^D:\\\.runtime\\testhub\\(?:app|releases\\[^\\]+)\\(?:test-hub|testhub)$')
        $hubArgOk=$curArgs.Contains($config) -and ($curArgs -match 'server\.mjs')
        if($hubWdOk -and $hubArgOk){ $wdOk=$true; $entryOk=$true }
    }
    if($task.Actions.Count -ne 1 -or !$wdOk -or $task.Actions[0].Execute -notmatch '\\node\.exe$' -or !$curArgs.Contains($config) -or !$entryOk){
        throw 'A different installation owns the scheduled task'
    }
}
if($Role -eq 'Agent') {
    if(!([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)){
        throw 'Run this activation from an elevated session'
    }
    if($task -and $task.State -eq 'Running'){
        $children=Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
            $cmdLine=[string]$_.CommandLine
            if(-not $cmdLine){return $false}
            foreach($mp in $matchPaths){if($cmdLine.Contains([string]$mp)){return $true}}
            return $false
        }
        if(!$children){throw 'Unable to verify client is idle'}
        foreach($p in $children){
            if(Get-CimInstance Win32_Process -Filter "ParentProcessId=$($p.ProcessId)" |Where-Object Name -ne 'conhost.exe'){
                throw 'Drain the client before activation'
            }
        }
    }
}
if($Url){
    $target=[uri]$Url
    if($Role -eq 'Hub' -or $target.Scheme -ne 'https' -or $target.UserInfo -or $target.Query -or $target.Fragment){throw 'Specify a trusted HTTPS base URL for a client or dashboard'}
    $settings.url=$Url.TrimEnd('/')
}
Push-Location $PSScriptRoot
try{
 node.exe --input-type=module -e "await import('./server.mjs'); await import('./testagent/agent.mjs'); await import('./viewer.mjs')"
 if($LASTEXITCODE){throw 'Cannot load application'}
}finally{Pop-Location}
if($Url){
    $temp=$config+'.'+[guid]::NewGuid().ToString('N')
    [IO.File]::WriteAllText($temp,($settings|ConvertTo-Json -Depth 10),[Text.UTF8Encoding]::new($false))
    [IO.File]::Replace($temp,$config,$config+'.prev')
}
if($task -and $task.State -eq 'Running'){
    if($Role -eq 'Hub' -or $Role -eq 'Agent'){
        # 重启前记录本实例精确 PID（命令行同时匹配本角色配置文件路径与入口脚本名），停止后等退出再强杀残留，杜绝 IgnoreNew 或双实例互顶 session
        $entryMarker = if($Role -eq 'Hub'){ 'server.mjs' } else { 'agent.mjs' }
        $oldPids=@(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
            $cl=[string]$_.CommandLine
            $cl -and $cl.Contains($config) -and $cl.Contains($entryMarker)
        } | ForEach-Object { [int]$_.ProcessId })
        Stop-ScheduledTask -TaskName $taskName -ErrorAction Stop
        $deadline=(Get-Date).AddSeconds(20)
        do {
            $alive=@($oldPids | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
            if($alive.Count -eq 0){ break }
            Start-Sleep -Milliseconds 500
        } while((Get-Date) -lt $deadline)
        foreach($p in $alive){
            $proc=Get-CimInstance Win32_Process -Filter "ProcessId=$p" -ErrorAction SilentlyContinue
            if($proc -and ([string]$proc.CommandLine).Contains($config) -and ([string]$proc.CommandLine).Contains($entryMarker)){
                Stop-Process -Id $p -Force -ErrorAction SilentlyContinue
            }
        }
        Start-Sleep -Seconds 1
    } else {
        Stop-ScheduledTask -TaskName $taskName -ErrorAction Stop
        Start-Sleep -Seconds 1
    }
}
$registerArgs=@{Role=$Role}
if($PSBoundParameters.ContainsKey('AgentLogonType')){$registerArgs.AgentLogonType=$AgentLogonType}
& "$PSScriptRoot\register.ps1" @registerArgs
