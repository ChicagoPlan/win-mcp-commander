# Win_MCP_Commander one-line setup (check / install / uninstall / rollback). Design: 자원관리 003_결과물 설계_윈커맨드_한줄설치_코드수정 Rev005.
# Started by the bootstrap (irm https://<central>/install | iex) AFTER the bootstrap verified every file it passes in:
#   -Src        extracted, signature-verified local edition folder (Win_MCP_Commander)
#   -AgentFile  signature-verified kkobung agent script (install only)
#   -NodeExe    node.exe checked against the pinned sha256 and its OpenJS Foundation signature
#   -HubUrl     central hub address (never stored in this public file)
# How it runs (independent review 2026-12-05):
#   - The main part runs as the owner WITHOUT elevation, so the hub, tray and Google Drive G: stay in the owner's normal session.
#   - Only scheduled tasks, stopping processes and the old cloudflared service go through a small elevated helper (-Mode admin),
#     started with RunAs for the same user (UAC prompts are off on these PCs).
# Owner rules (2026-12-05):
#   - Key files are never read, printed or deleted. They are MOVED into C:\AI\__KEY__wmc_keep and copied from there; it stays forever.
#   - Everything removed is first renamed to C:\AI\__KEY__wmc_prev_<time>; only after a verified install does it go to the Windows
#     Recycle Bin, and not at all if anything secret-like is inside. Any failure before that puts the previous install back.
#   - Same files on every PC; no per-PC branches. The Claude app is not touched except our one entry in its settings file.
#   - Found something unexpected (a task or process of another program using our folders, an unknown setting)? Stop BEFORE changing anything.
#   - Never touches: C:\AI\autotrade, C:\AI\resource_agent, C:\AI\dl20, C:\AI\scratch, user folders. In C:\AI\work only its own files.
param(
  [ValidateSet('check', 'install', 'uninstall', 'rollback', 'admin')][string]$Mode = 'check',
  [string]$Src, [string]$AgentFile, [string]$NodeExe, [string]$HubUrl,
  [string]$ExpectUser, [string]$Journal, [string]$Request,
  [int]$HubWaitSec = 180
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$SetupVersion = '1.1.5'

# ---------------------------------------------------------------- fixed places and names
$AI = 'C:\AI'
$Local = Join-Path $AI 'Win_MCP_Commander_local'
$Remote = Join-Path $AI 'Win_MCP_Commander'
$AgentDir = Join-Path $AI 'kkobung_agent'
$GuardDir = Join-Path $AI 'chplan_remote_guard'
$Old2 = Join-Path $AI '꼬붕2'
$Targets = @($Local, $Remote, $AgentDir, $GuardDir, $Old2)
$Keep = Join-Path $AI '__KEY__wmc_keep'
$Work = Join-Path $AI 'work'
$Stamp = Get-Date -Format 'yyyyMMdd_HHmmss'
$LogFile = Join-Path $Work ('wmc_setup_' + $Mode + '_' + $Stamp + '.log')
$JournalPath = $(if ($Journal) { $Journal } else { Join-Path $Work 'wmc_install_journal.json' })
$AgentTask = 'Chplan_KkobungAgent'; $GuardTask = 'chplan_remote_guard'; $WatchTask = 'Chplan_WmcSetupGuard'
$OurTasks = @($AgentTask, $GuardTask, 'Chplan_ClaudeRestartOnce')
$TrayRun = 'Win_MCP_Commander_Tray'
$RunKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$StartupDir = [Environment]::GetFolderPath('Startup')
$HubVbsStartup = Join-Path $StartupDir 'Win_MCP_Hub.vbs'
# our own script files: a task/process/startup item pointing at anything else inside our folders is another program's -> stop
$OwnScripts = @('protect_folders.ps1', 'i18n.ps1', 'kkobung_agent.ps1', 'update_watchdog.ps1', 'claude_restart_worker.ps1', 'remote_guard.ps1', 'run_local.mjs', 'run.mjs', 'server.mjs', 'hubrun.mjs', 'relay.mjs', 'tray.ps1', 'tray_start.vbs', 'start_hub.vbs', 'start_hidden.vbs', 'cloudflared.exe', 'updater.mjs', 'start_relay.vbs')
$KeyNames = @('hub.key', 'hub.device', 'hub.url', 'commander.key', 'tunnel.token', 'agent_config.json')
$CarryLocal = @('denyRoots', 'updateQuietHours', 'updateDelayMin', 'notify', 'updateBase', 'autoUpdate', 'maxWriteBytes', 'allowedExt', 'sampleMs', 'minSpanSec', 'blockedCheckMs', 'remoteHostsDir', 'language')
# dropped: template values, keys of the old remote edition, and alsoUpdateHomes (it pointed at the old remote edition)
# remoteHostsDir (tray remote-desktop menu) and language (tray/window language) are the owner's choices: carried (fix 2026-12-05)
$DropLocal = @('allowRoots', 'denyDefaults', 'dataDir', 'httpPort', 'httpKey', 'alsoUpdateHomes')
$CarryHub = @('httpPort', 'notify')

New-Item -ItemType Directory -Path $Work -Force | Out-Null
$enc = New-Object Text.UTF8Encoding($false)
# Write-Host, not Write-Output: inside a function Write-Output would become part of the function's return value
function Log([string]$m) { $line = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' ' + $m; Write-Host $line; try { Add-Content -LiteralPath $LogFile -Value $line -Encoding UTF8 } catch { } }
function Fail([string]$m) { throw ('SETUP STOPPED: ' + $m) }
function WriteText($p, $t) { [IO.File]::WriteAllText($p, $t, $enc) }
function ReadJsonFile($p) { if (Test-Path -LiteralPath $p) { try { return (ConvertFrom-Json ([IO.File]::ReadAllText($p, [Text.Encoding]::UTF8))) } catch { return $null } } return $null }
function HasProp($o, $n) { return [bool]($o -and $o.PSObject.Properties[$n]) }
# native programs: Windows PowerShell 5.1 turns any stderr line into an exception under 'Stop'; decide by the exit code instead
function Native($exe, [string[]]$argv) { $ErrorActionPreference = 'Continue'; $o = (& $exe @argv 2>&1 | ForEach-Object { [string]$_ }) -join "`n"; return @{ code = $LASTEXITCODE; out = $o } }
function Lower($s) { return ([string]$s).ToLower() }
function PointsIntoTargets([string]$s) { foreach ($r in $Targets) { if ($s -match ('(?i)' + [regex]::Escape($r) + '(\\|"|''|\s|$)')) { return $true } }; return $false }
function OnlyOwnScripts([string]$s) {
  # true when every path inside our folders that the text mentions ends in one of our own script names (or our node.exe)
  # folders that are removed as a whole (old remote edition, old 꼬붕2, agent, guard): anything inside them is ours.
  # Only the local edition is checked by name, because other programs may borrow its node.exe.
  $l = Lower $s
  foreach ($r in @($Local)) {
    $needle = (Lower $r) + '\'
    $i = $l.IndexOf($needle)
    while ($i -ge 0) {
      $rest = $l.Substring($i); $end = $rest.IndexOfAny([char[]]@('"', "'", ' ', ',', ';'))
      $p = $(if ($end -gt 0) { $rest.Substring(0, $end) } else { $rest })
      $own = ($p -match '\\node\\node\.exe$' -or $p.EndsWith('\') -or $p -eq $needle)
      foreach ($n in $OwnScripts) { if ($p.EndsWith('\' + $n)) { $own = $true } }
      if (-not $own) { return $false }
      $i = $l.IndexOf($needle, $i + 1)
    }
  }
  return $true
}

# ================================================================ elevated helper (tasks, processes, service)
# The main part writes a request file and starts this script elevated with -Mode admin -Request <file>; the answer is written next to it.
function Admin-FindTasks {
  $mine = @(); $foreign = @()
  foreach ($t in @(Get-ScheduledTask -ErrorAction SilentlyContinue)) {
    if ($t.TaskPath -like '\Microsoft\*') { continue }
    $txt = (@($t.Actions) | ForEach-Object { [string]$_.Execute + ' ' + [string]$_.Arguments + ' ' + [string]$_.WorkingDirectory }) -join ' '
    if ($t.TaskName -in $OurTasks -and $t.TaskPath -eq '\') { $mine += @{ name = $t.TaskName; path = $t.TaskPath }; continue }
    if (PointsIntoTargets $txt) { if ((OnlyOwnScripts $txt) -and $t.TaskName -notlike 'Autotrade*') { $mine += @{ name = $t.TaskName; path = $t.TaskPath } } else { $foreign += ($t.TaskPath + $t.TaskName) } }
  }
  return @{ mine = $mine; foreign = $foreign }
}
function Admin-FindProcesses {
  $skip = @($PID); $pp = (Get-CimInstance Win32_Process -Filter ("ProcessId=" + $PID)).ParentProcessId; if ($pp) { $skip += $pp }
  $mine = @(); $foreign = @()
  foreach ($p in @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)) {
    if ($p.ProcessId -in $skip) { continue }
    $c = [string]$p.CommandLine
    if (-not $c -or -not (PointsIntoTargets $c)) { continue }
    if ($c -match 'wmc_setup(_[\d.]+)?\.ps1') { continue }
    if ($p.Name -in @('node.exe', 'powershell.exe', 'wscript.exe', 'cscript.exe', 'cloudflared.exe', 'cmd.exe', 'conhost.exe') -and (OnlyOwnScripts $c)) { $mine += @{ pid = [int]$p.ProcessId; name = [string]$p.Name } }
    else { $foreign += ([string]$p.Name + '#' + $p.ProcessId) }
  }
  return @{ mine = $mine; foreign = $foreign }
}
function Admin-CfService {
  $s = Get-CimInstance Win32_Service -Filter "Name='cloudflared'" -ErrorAction SilentlyContinue
  if ($s -and (PointsIntoTargets ([string]$s.PathName))) { return @{ name = 'cloudflared'; mode = [string]$s.StartMode; state = [string]$s.State } }
  return $null
}
function Invoke-AdminRequest($req) {
  $out = @{ ok = $true; results = @() }
  foreach ($op in @($req.ops)) {
    $r = @{ op = $op.op; ok = $true; detail = '' }
    try {
      switch ($op.op) {
        'scan' { $r.tasks = Admin-FindTasks; $r.procs = Admin-FindProcesses; $r.service = Admin-CfService }
        'export-unregister' {
          $x = (Export-ScheduledTask -TaskName $op.name -TaskPath $op.path) | Out-String
          [IO.File]::WriteAllText($op.xml, $x, [Text.Encoding]::Unicode)
          try { Stop-ScheduledTask -TaskName $op.name -TaskPath $op.path -ErrorAction SilentlyContinue } catch { }
          Unregister-ScheduledTask -TaskName $op.name -TaskPath $op.path -Confirm:$false
        }
        'register-xml' { Register-ScheduledTask -TaskName $op.name -TaskPath $op.path -Xml ([IO.File]::ReadAllText($op.xml)) -Force | Out-Null }
        'unregister' { $t = Get-ScheduledTask -TaskName $op.name -ErrorAction SilentlyContinue; if ($t) { try { Stop-ScheduledTask -TaskName $op.name -ErrorAction SilentlyContinue } catch { }; Unregister-ScheduledTask -TaskName $op.name -Confirm:$false } }
        'start-task' { $t = Get-ScheduledTask -TaskName $op.name -ErrorAction SilentlyContinue; if ($t) { Start-ScheduledTask -TaskName $op.name } }
        'stop-processes' {
          for ($round = 0; $round -lt 4; $round++) {
            $f = Admin-FindProcesses
            if (@($f.foreign).Count -gt 0) { throw ('processes of other programs use our folders: ' + ($f.foreign -join ', ')) }
            if (@($f.mine).Count -eq 0) { break }
            foreach ($p in $f.mine) { try { Stop-Process -Id $p.pid -Force -ErrorAction Stop } catch { } }
            Start-Sleep -Seconds 2
          }
          $left = @((Admin-FindProcesses).mine)
          if ($left.Count -gt 0) { throw ('still running: ' + (($left | ForEach-Object { $_.name + '#' + $_.pid }) -join ', ')) }
        }
        'cf-disable' { $s = Admin-CfService; if ($s) { $r.before = $s; Stop-Service cloudflared -Force -ErrorAction SilentlyContinue; [void](Native 'sc.exe' @('config', 'cloudflared', 'start=', 'disabled')) } }
        'cf-restore' { $m = $(if ($op.mode -eq 'Auto') { 'auto' } elseif ($op.mode -eq 'Manual') { 'demand' } else { 'disabled' }); [void](Native 'sc.exe' @('config', 'cloudflared', 'start=', $m)); if ($op.state -eq 'Running') { Start-Service cloudflared -ErrorAction SilentlyContinue } }
        'cf-delete' { if (Admin-CfService) { [void](Native 'sc.exe' @('delete', 'cloudflared')) } }
        'register-agent' {
          $arg = '--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File "' + (Join-Path $AgentDir 'kkobung_agent.ps1') + '"'
          $action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument $arg
          $trigger = New-ScheduledTaskTrigger -AtLogOn -User $op.user
          $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
          $principal = New-ScheduledTaskPrincipal -UserId $op.user -LogonType Interactive -RunLevel Limited
          Register-ScheduledTask -TaskName $AgentTask -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
        }
        'register-guard' {
          $u = [Security.SecurityElement]::Escape([string]$op.user)
          $xml = '<?xml version="1.0" encoding="UTF-16"?>' + "`r`n" +
            '<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">' +
            '<RegistrationInfo><Description>ChicagoPlan: on remote disconnect, return the session to the console, show the screensaver, lock on local input</Description></RegistrationInfo>' +
            '<Triggers><SessionStateChangeTrigger><Enabled>true</Enabled><StateChange>RemoteDisconnect</StateChange><UserId>' + $u + '</UserId></SessionStateChangeTrigger></Triggers>' +
            '<Principals><Principal id="Author"><UserId>' + $u + '</UserId><LogonType>InteractiveToken</LogonType><RunLevel>HighestAvailable</RunLevel></Principal></Principals>' +
            '<Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit><Enabled>true</Enabled></Settings>' +
            '<Actions Context="Author"><Exec><Command>powershell.exe</Command><Arguments>-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + (Join-Path $GuardDir 'remote_guard.ps1') + '"</Arguments></Exec></Actions></Task>'
          Register-ScheduledTask -TaskName $GuardTask -Xml $xml -Force | Out-Null
        }
        'register-watch' {
          $wa = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $op.script + '" -Mode rollback -Journal "' + $op.journal + '" -ExpectUser "' + $op.user + '"')
          $t1 = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(15)); $t2 = New-ScheduledTaskTrigger -AtLogOn -User $op.user
          $ws = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
          Register-ScheduledTask -TaskName $WatchTask -Action $wa -Trigger @($t1, $t2) -Settings $ws -Principal (New-ScheduledTaskPrincipal -UserId $op.user -LogonType Interactive -RunLevel Limited) -Force | Out-Null
        }
        default { throw ('unknown op ' + $op.op) }
      }
    } catch { $r.ok = $false; $r.detail = $_.Exception.Message; $out.ok = $false }
    $out.results += $r
    if (-not $r.ok -and -not $op.continueOnError) { break }
  }
  return $out
}
$script:AdminSeq = 0
function Admin($ops, [switch]$Soft) {
  # runs the ops elevated (same user) and returns the answer; throws on failure unless -Soft
  $script:AdminSeq++
  $rq = Join-Path $Work ('wmc_admin_' + $Stamp + '_' + $script:AdminSeq + '.json'); $rs = $rq -replace '\.json$', '.out.json'
  WriteText $rq (ConvertTo-Json -InputObject @{ ops = @($ops); answer = $rs } -Depth 8)
  $meName = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  $a = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $script:SelfPath + '" -Mode admin -Request "' + $rq + '" -ExpectUser "' + $meName + '"'
  # no -Wait (Windows PowerShell 5.1 would also wait for programs started later in the same job); 10 minutes at most
  $p = $null; try { $p = Start-Process -FilePath 'powershell.exe' -ArgumentList $a -Verb RunAs -WindowStyle Hidden -PassThru } catch { if ($Soft) { return $null }; Fail ('administrator step could not start: ' + $_.Exception.Message) }
  if ($p -and -not $p.WaitForExit(600000)) { if ($Soft) { return $null }; Fail 'administrator step did not finish in 10 minutes' }
  $ans = ReadJsonFile $rs
  Remove-Item -LiteralPath $rq, $rs -Force -ErrorAction SilentlyContinue
  if (-not $ans) { if ($Soft) { return $null }; Fail ('administrator step gave no answer (exit ' + $(if ($p) { $p.ExitCode } else { '?' }) + ')') }
  if (-not $ans.ok -and -not $Soft) { Fail ('administrator step failed: ' + ((@($ans.results) | Where-Object { -not $_.ok } | ForEach-Object { $_.op + ': ' + $_.detail }) -join '; ')) }
  return $ans
}

# ================================================================ discovery (main part)
function Find-OurStartup {
  $mine = @(); $foreign = @()
  foreach ($f in @(Get-ChildItem -LiteralPath $StartupDir -File -Force -ErrorAction SilentlyContinue)) {
    if ($f.Name -like 'Win_MCP_*' -or $f.Name -like '꼬붕2*') { $mine += $f; continue }
    if ($f.Extension -in '.vbs', '.bat', '.cmd') {
      $t = ''; try { $t = [IO.File]::ReadAllText($f.FullName, [Text.Encoding]::UTF8) + "`n" + [IO.File]::ReadAllText($f.FullName, [Text.Encoding]::Default) } catch { }
      if (PointsIntoTargets $t) { if (OnlyOwnScripts $t) { $mine += $f } else { $foreign += $f.Name } }
    }
  }
  return @{ mine = $mine; foreign = $foreign }
}
function Find-OurRun {
  $mine = @(); $foreign = @()
  $k = Get-ItemProperty $RunKey -ErrorAction SilentlyContinue
  if ($k) {
    foreach ($p in $k.PSObject.Properties) {
      if ($p.Name -like 'PS*') { continue }
      $v = [string]$p.Value
      if ($p.Name -eq $TrayRun) { $mine += @{ name = $p.Name; value = $v }; continue }
      if (PointsIntoTargets $v) { if (OnlyOwnScripts $v) { $mine += @{ name = $p.Name; value = $v } } else { $foreign += $p.Name } }
    }
  }
  return @{ mine = $mine; foreign = $foreign }
}
function Find-Remnants {
  $out = @()
  foreach ($n in @('_wmc_backup_*', '_wmc_publish', '_status_check')) { $out += @(Get-ChildItem -LiteralPath $AI -Directory -Filter $n -Force -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName }) }
  foreach ($d in @(Get-PSDrive -PSProvider FileSystem | Where-Object { $_.Root -match '^[A-Z]:\\$' })) { foreach ($n in @('_Win_MCP_Commander_trash', '_Win_MCP_Commander_휴지통')) { $t = Join-Path $d.Root $n; if (Test-Path -LiteralPath $t -ErrorAction SilentlyContinue) { $out += $t } } }
  return $out
}
function Find-Keys {
  $map = [ordered]@{}
  $cand = @(
    @('hub.key', (Join-Path $Local 'hub\hub.key')), @('hub.device', (Join-Path $Local 'hub\hub.device')), @('hub.url', (Join-Path $Local 'hub\hub.url')), @('commander.key', (Join-Path $Local 'hub\commander.key')),
    @('hub.key', (Join-Path $Remote 'hub.key')), @('hub.device', (Join-Path $Remote 'hub.device')), @('hub.url', (Join-Path $Remote 'hub.url')), @('commander.key', (Join-Path $Remote 'commander.key')),
    @('tunnel.token', (Join-Path $Remote 'tunnel.token')), @('agent_config.json', (Join-Path $AgentDir 'agent_config.json')))
  foreach ($c in $cand) { if (-not $map.Contains($c[0]) -and (Test-Path -LiteralPath $c[1])) { $map[$c[0]] = $c[1] } }
  # every other key-named file inside our folders is moved too (never left for the Recycle Bin)
  $vals = @($map.Values); $extra = @()
  foreach ($t in $Targets) { if (Test-Path -LiteralPath $t) { $extra += @(Get-ChildItem -LiteralPath $t -Recurse -File -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -in $KeyNames -and -not ($vals -contains $_.FullName) } | ForEach-Object { $_.FullName }) } }
  return @{ main = $map; extra = $extra }
}
function Detect-ClaudeConfig {
  $store = @(Get-AppxPackage -Name 'Claude' -ErrorAction SilentlyContinue)
  $squirrel = Test-Path -LiteralPath (Join-Path $env:LOCALAPPDATA 'AnthropicClaude\claude.exe')
  if ($store.Count -gt 0 -and $squirrel) { Fail 'both the Store and the installer Claude app are present; owner decision needed' }
  if ($store.Count -gt 0) {
    $d = Join-Path $env:LOCALAPPDATA ('Claude-Data\' + $store[0].PackageFamilyName.ToLower())
    if (-not (Test-Path -LiteralPath $d)) { Fail ('Store Claude app found but its data folder is missing: ' + $d) }
    return @{ kind = 'store'; path = (Join-Path $d 'claude_desktop_config.json') }
  }
  if ($squirrel) { return @{ kind = 'installer'; path = (Join-Path $env:APPDATA 'Claude\claude_desktop_config.json') } }
  return $null
}
function Test-GoogleDriveG {
  $g = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='G:'" -ErrorAction SilentlyContinue
  # G: must be the Google Drive volume that holds [CLAUDE]. Only the owner's Drive has that folder, so no account name is compared
  # (setup 1.1.5: the account address is no longer written in the package).
  $l = [string]$(if ($g) { $g.VolumeName } else { '' })
  return [bool]($g -and $l -match 'Googl' -and (Test-Path -LiteralPath 'G:\내 드라이브\[CLAUDE]'))
}
function Test-RebootPending {
  return ((Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending') -or (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired'))
}
function Merge-Config($tpl, $old, $carry, $drop) {
  $out = [ordered]@{}; foreach ($k in $tpl.Keys) { $out[$k] = $tpl[$k] }
  $unknown = @()
  if ($old) { foreach ($p in $old.PSObject.Properties) { if ($p.Name -in $carry) { $out[$p.Name] = $p.Value } elseif ($p.Name -notin $drop -and -not $out.Contains($p.Name)) { $unknown += $p.Name } } }
  return @{ cfg = $out; unknown = $unknown }
}

# ================================================================ pre-check: everything that can stop the setup is checked BEFORE any change
function Invoke-Precheck([string]$forMode) {
  $issues = @()
  if (-not [Environment]::Is64BitOperatingSystem) { $issues += '64-bit Windows required' }
  if (-not (Test-GoogleDriveG)) { $issues += 'Google Drive of the hello account must be G: with \내 드라이브\[CLAUDE] (owner policy 2026-12-05)' }
  if (Test-RebootPending) { $issues += 'Windows is waiting for a restart' }
  if (Test-Path -LiteralPath (Join-Path $AgentDir 'update_pending.json')) { $issues += 'a kkobung agent update is in progress' }
  $scan = (Admin @(@{ op = 'scan' })).results[0]
  $st = Find-OurStartup; $rn = Find-OurRun
  foreach ($x in @($scan.tasks.foreign)) { $issues += ('task of another program uses our folders: ' + $x) }
  foreach ($x in @($scan.procs.foreign)) { $issues += ('process of another program uses our folders: ' + $x) }
  foreach ($x in @($st.foreign)) { $issues += ('startup item of another program uses our folders: ' + $x) }
  foreach ($x in @($rn.foreign)) { $issues += ('Run entry of another program uses our folders: ' + $x) }
  $keys = Find-Keys
  $cc = $null; try { $cc = Detect-ClaudeConfig } catch { $issues += $_.Exception.Message }
  $lc = ReadJsonFile (Join-Path $Local 'commander.config.json'); if (-not $lc) { $lc = Read-LastSaved 'local.commander.config.json' }
  $hc = ReadJsonFile (Join-Path $Local 'hub\commander.config.json'); if (-not $hc) { $hc = Read-LastSaved 'hub.commander.config.json' }
  $mL = Merge-Config ([ordered]@{}) $lc $CarryLocal $DropLocal
  $mH = Merge-Config ([ordered]@{}) $hc $CarryHub @()
  foreach ($u in $mL.unknown) { $issues += ('unknown local setting "' + $u + '" (owner decision)') }
  foreach ($u in $mH.unknown) { $issues += ('unknown hub setting "' + $u + '" (owner decision)') }
  $rc = ReadJsonFile (Join-Path $Remote 'commander.config.json')
  if ((HasProp $rc 'denyRoots') -and @($rc.denyRoots).Count -gt 0) {
    $ld = @(); if (HasProp $lc 'denyRoots') { $ld = @($lc.denyRoots) }
    $miss = @(@($rc.denyRoots) | Where-Object { $_ -notin $ld })
    if ($miss.Count -gt 0) { $issues += ('the old remote edition blocks folders the local edition does not: ' + ($miss -join ', ') + ' (owner decision)') }
  }
  if ($forMode -eq 'install') {
    foreach ($n in @('hub.key', 'hub.device', 'commander.key', 'agent_config.json')) { if (-not $keys.main.Contains($n) -and -not (Test-Path -LiteralPath (Join-Path $Keep ('keys\current\' + $n)))) { $issues += ('key file "' + $n + '" not found (a new PC is not supported by this setup version)') } }
    foreach ($p in @($Src, $NodeExe, $AgentFile)) { if (-not $p -or -not (Test-Path -LiteralPath $p)) { $issues += ('missing input: ' + $p) } }
    if ($Src -and -not (Test-Path -LiteralPath (Join-Path $Src 'app\mcp\ui.json'))) { $issues += 'package has no app\mcp\ui.json' }
    if ($Src -and -not (Test-Path -LiteralPath (Join-Path $Src 'extras\remote_guard.ps1'))) { $issues += 'package has no extras\remote_guard.ps1' }
  }
  Log ('Claude app: ' + $(if ($cc) { $cc.kind + ' (' + $cc.path + ')' } else { 'none' }))
  Log ('our tasks: ' + ((@($scan.tasks.mine) | ForEach-Object { $_.name }) -join ', '))
  Log ('our processes: ' + ((@($scan.procs.mine) | ForEach-Object { $_.name + '#' + $_.pid }) -join ', '))
  Log ('our startup items: ' + ((@($st.mine) | ForEach-Object { $_.Name }) -join ', ') + '; Run: ' + ((@($rn.mine) | ForEach-Object { $_.name }) -join ', '))
  Log ('key files (not opened): ' + (@($keys.main.Keys) -join ', ') + $(if (@($keys.extra).Count) { ' + ' + @($keys.extra).Count + ' more' } else { '' }))
  Log ('folders: ' + (($Targets | Where-Object { Test-Path -LiteralPath $_ }) -join ', ') + '; remnants: ' + ((Find-Remnants) -join ', '))
  Log ('local settings carried: ' + ((@($CarryLocal) | Where-Object { HasProp $lc $_ }) -join ', '))
  Log ('cloudflared service: ' + $(if ($scan.service) { $scan.service.mode + '/' + $scan.service.state } else { 'none' }))
  foreach ($i in $issues) { Log ('PROBLEM: ' + $i) }
  return @{ issues = $issues; claude = $cc }
}

# ================================================================ journal
function New-Journal($mode) {
  return [ordered]@{ path = $JournalPath; setup = $SetupVersion; mode = $mode; stamp = $Stamp; phase = 'start'; prev = (Join-Path $AI ('__KEY__wmc_prev_' + $Stamp)); saved = $null
    stopped = $false; tasks = @(); startup = @(); run = @(); keys = @(); folders = @(); remnants = @(); remnantsOther = @(); service = $null; createdTasks = @(); createdStartup = @(); createdRun = @(); claude = $null; claudeRemoved = $false; core = $null; notes = @() }
}
function SaveJournal($j) { WriteText $j.path (ConvertTo-Json -InputObject $j -Depth 8) }
function SetPhase($j, $p) { $j.phase = $p; SaveJournal $j; Log ('phase: ' + $p) }

# ================================================================ steps
# settings saved by the last setup (used when nothing is installed, e.g. after an uninstall)
function Read-LastSaved([string]$n) {
  $prev = @(Get-ChildItem -LiteralPath (Join-Path $Keep 'settings') -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -ne $Stamp -and (Test-Path -LiteralPath (Join-Path $_.FullName $n)) } | Sort-Object Name -Descending)
  if ($prev.Count) { return (ReadJsonFile (Join-Path $prev[0].FullName $n)) }
  return $null
}
function Step-SaveSettings($j) {
  $d = Join-Path $Keep ('settings\' + $Stamp); New-Item -ItemType Directory -Path $d -Force | Out-Null
  foreach ($p in @(@((Join-Path $Local 'commander.config.json'), 'local.commander.config.json'), @((Join-Path $Local 'hub\commander.config.json'), 'hub.commander.config.json'), @((Join-Path $Local 'data\approvals-log.jsonl'), 'local.approvals-log.jsonl'), @((Join-Path $Remote 'commander.config.json'), 'remote.commander.config.json'), @((Join-Path $Remote 'data\approvals-log.jsonl'), 'remote.approvals-log.jsonl'))) {
    if (Test-Path -LiteralPath $p[0]) { Copy-Item -LiteralPath $p[0] -Destination (Join-Path $d $p[1]) }
  }
  # nothing installed (e.g. after an uninstall): carry the settings saved by the last setup, so a reinstall keeps them
  foreach ($n in @('local.commander.config.json', 'hub.commander.config.json', 'local.approvals-log.jsonl')) {
    if (Test-Path -LiteralPath (Join-Path $d $n)) { continue }
    $prev = @(Get-ChildItem -LiteralPath (Join-Path $Keep 'settings') -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -ne $Stamp -and (Test-Path -LiteralPath (Join-Path $_.FullName $n)) } | Sort-Object Name -Descending)
    if ($prev.Count) { Copy-Item -LiteralPath (Join-Path $prev[0].FullName $n) -Destination (Join-Path $d $n); Log ('setting carried from the last saved copy: ' + $n + ' (' + $prev[0].Name + ')') }
  }
  $j.saved = $d; SaveJournal $j
  New-Item -ItemType Directory -Path (Join-Path $j.prev '_saved') -Force | Out-Null
}
function Step-StopAll($j) {
  $sv = Join-Path $j.prev '_saved'
  # 1) start-up entries first, each one journaled right away (a rollback restores exactly what was removed)
  $scan = (Admin @(@{ op = 'scan' })).results[0]
  foreach ($t in @($scan.tasks.mine)) {
    $x = Join-Path $sv ('task_' + (($t.path + $t.name) -replace '[^A-Za-z0-9_.-]', '_') + '.xml')
    $j.tasks += @{ name = $t.name; path = $t.path; xml = $x; restored = $false }; SaveJournal $j
    [void](Admin @(@{ op = 'export-unregister'; name = $t.name; path = $t.path; xml = $x }))
    Log ('task removed (saved): ' + $t.path + $t.name)
  }
  foreach ($f in @((Find-OurStartup).mine)) { $to = Join-Path $sv ('startup_' + $f.Name); $j.startup += @{ name = $f.Name; saved = $to; restored = $false }; SaveJournal $j; Move-Item -LiteralPath $f.FullName -Destination $to; Log ('startup item removed (saved): ' + $f.Name) }
  foreach ($r in @((Find-OurRun).mine)) { $j.run += @{ name = $r.name; value = $r.value; restored = $false }; SaveJournal $j; Remove-ItemProperty -Path $RunKey -Name $r.name; Log ('Run entry removed (saved): ' + $r.name) }
  # 2) the old remote edition's service (dt001), before its processes, so it cannot come back
  if ($scan.service) { $j.service = @{ mode = $scan.service.mode; state = $scan.service.state; restored = $false }; SaveJournal $j; [void](Admin @(@{ op = 'cf-disable' })); Log 'cloudflared service stopped and disabled (restorable)' }
  # 3) processes (elevated: some run with the highest rights)
  SetPhase $j 'stopping'
  [void](Admin @(@{ op = 'stop-processes' }))
  $j.stopped = $true; SaveJournal $j
  Log 'all processes of the old install stopped'
}
function Step-RemoveClaudeEntry($j) {
  $node = Join-Path $Local 'node\node.exe'
  if (-not (Test-Path -LiteralPath $node) -or -not (Test-Path -LiteralPath (Join-Path $Local 'local_register.mjs'))) { return }
  $env:COMMANDER_NODE = $node; Remove-Item Env:CLAUDE_DESKTOP_CONFIG -ErrorAction SilentlyContinue
  $j.claudeRemoved = $true; SaveJournal $j
  $r = Native $node @((Join-Path $Local 'local_register.mjs'), 'uninstall')
  if ($r.code -ne 0) { Fail ('could not remove our entry from the Claude app settings: ' + $r.out) }
  Log 'our entry removed from the Claude app settings'
}
function Step-MoveKeys($j) {
  $k = Find-Keys
  if ($k.main.Count -eq 0 -and @($k.extra).Count -eq 0) { Log 'no key files in the current install'; return }
  $cur = Join-Path $Keep 'keys\current'; $arc = $null
  if (Test-Path -LiteralPath $cur) { $arc = Join-Path $Keep ('keys\archive_' + $Stamp); Move-Item -LiteralPath $cur -Destination $arc; $j.notes += ('older keys archived: ' + (Split-Path $arc -Leaf)); Log ('older keys archived (kept): ' + (Split-Path $arc -Leaf)) }
  New-Item -ItemType Directory -Path $cur -Force | Out-Null
  # names the current install does not have but the previous keep had: copied (not moved) into the new current
  if ($arc) { foreach ($f in @(Get-ChildItem -LiteralPath $arc -File -Force -ErrorAction SilentlyContinue)) { if (-not $k.main.Contains($f.Name)) { Copy-Item -LiteralPath $f.FullName -Destination (Join-Path $cur $f.Name); Log ('key kept from the previous keep: ' + $f.Name) } } }
  foreach ($n in @($k.main.Keys)) { $to = Join-Path $cur $n; $j.keys += @{ name = $n; from = $k.main[$n]; to = $to }; SaveJournal $j; Move-Item -LiteralPath $k.main[$n] -Destination $to; Log ('key moved to keep: ' + $n) }
  $i = 0
  foreach ($e in @($k.extra)) { $i++; $d = Join-Path $Keep ('keys\other_' + $Stamp + '\' + $i); New-Item -ItemType Directory -Path $d -Force | Out-Null; $to = Join-Path $d (Split-Path $e -Leaf); $j.keys += @{ name = (Split-Path $e -Leaf); from = $e; to = $to }; SaveJournal $j; Move-Item -LiteralPath $e -Destination $to; Log ('other key file moved to keep: ' + $e) }
}
function Step-MoveAside($j) {
  foreach ($t in $Targets) {
    if (-not (Test-Path -LiteralPath $t)) { continue }
    $to = Join-Path $j.prev (Split-Path $t -Leaf)
    $j.folders += @{ path = $t; prevTo = $to; restored = $false; created = $false; createdMoved = $false }; SaveJournal $j
    Move-Item -LiteralPath $t -Destination $to; Log ('moved aside: ' + $t)
  }
  foreach ($r in @(Find-Remnants)) {
    if ($r.Substring(0, 2) -ieq 'C:') { $to = Join-Path $j.prev ('remnant_' + ($r.Substring(3) -replace '[\\:]', '_')); $j.remnants += @{ path = $r; prevTo = $to; restored = $false }; SaveJournal $j; Move-Item -LiteralPath $r -Destination $to; Log ('remnant moved aside: ' + $r) }
    else { $j.remnantsOther += $r }
  }
  SaveJournal $j
}
function Mark-Created($j, $path) {
  $e = @($j.folders) | Where-Object { $_.path -eq $path } | Select-Object -First 1
  if ($e) { $e.created = $true } else { $j.folders += @{ path = $path; prevTo = $null; restored = $true; created = $true; createdMoved = $false } }
  SaveJournal $j
}
function Step-InstallFiles($j) {
  Mark-Created $j $Local   # recorded BEFORE copying: a half-copied folder is also moved aside by a rollback
  Copy-Item -LiteralPath $Src -Destination $Local -Recurse
  New-Item -ItemType Directory -Path (Join-Path $Local 'node') -Force | Out-Null
  Copy-Item -LiteralPath $NodeExe -Destination (Join-Path $Local 'node\node.exe')
  $v = ([IO.File]::ReadAllText((Join-Path $Local 'app\CORE_VERSION'))).Trim()
  if ($v -notmatch '^\d+\.\d+\.\d+$') { Fail 'package has no valid app\CORE_VERSION' }
  $j.core = $v; SaveJournal $j; Log ('Win_MCP_Commander files installed (core ' + $v + ', package core)')
}
function Step-Configs($j) {
  $oldL = ReadJsonFile (Join-Path $j.saved 'local.commander.config.json'); $oldH = ReadJsonFile (Join-Path $j.saved 'hub.commander.config.json')
  $mL = Merge-Config ([ordered]@{ allowRoots = @('*'); denyRoots = @(); denyDefaults = $true; dataDir = (Join-Path $Local 'data') }) $oldL $CarryLocal $DropLocal
  $mH = Merge-Config ([ordered]@{ httpPort = 18787 }) $oldH $CarryHub @()
  if (@($mL.unknown).Count -or @($mH.unknown).Count) { Fail ('unknown settings: ' + ((@($mL.unknown) + @($mH.unknown)) -join ', ')) }
  New-Item -ItemType Directory -Path (Join-Path $Local 'data') -Force | Out-Null
  New-Item -ItemType Directory -Path (Join-Path $Local 'hub\logs') -Force | Out-Null
  WriteText (Join-Path $Local 'commander.config.json') ((ConvertTo-Json -InputObject $mL.cfg -Depth 6) + "`n")
  WriteText (Join-Path $Local 'hub\commander.config.json') ((ConvertTo-Json -InputObject $mH.cfg -Depth 6) + "`n")
  $s = Join-Path $j.saved 'local.approvals-log.jsonl'; if (Test-Path -LiteralPath $s) { Copy-Item -LiteralPath $s -Destination (Join-Path $Local 'data\approvals-log.jsonl') }
  Log 'settings written (template + carried values)'
}
function Step-Hub($j) {
  $hd = Join-Path $Local 'hub'; $node = Join-Path $Local 'node\node.exe'
  $r = Native $node @('-e', "const f=require('fs'),p=require('path');const u=JSON.parse(f.readFileSync(process.argv[1],'utf8'));for(const n of ['hub/hubrun.mjs','hub/relay.mjs']){if(typeof u.files[n]!=='string')process.exit(4);f.writeFileSync(p.join(process.argv[2],p.basename(n)),Buffer.from(u.files[n],'base64'))}", (Join-Path $Local 'app\mcp\ui.json'), $hd)
  if ($r.code -ne 0) { Fail ('could not write the hub programs: ' + $r.out) }
  $cur = Join-Path $Keep 'keys\current'
  foreach ($n in @('hub.key', 'hub.device', 'commander.key', 'hub.url')) { $s = Join-Path $cur $n; if (Test-Path -LiteralPath $s) { Copy-Item -LiteralPath $s -Destination (Join-Path $hd $n) } }
  foreach ($n in @('hub.key', 'hub.device', 'commander.key')) { if (-not (Test-Path -LiteralPath (Join-Path $hd $n))) { Fail ('key file missing for the hub: ' + $n) } }
  if (-not (Test-Path -LiteralPath (Join-Path $hd 'hub.url'))) { if ($HubUrl -notmatch '^wss://') { Fail 'hub address missing' }; WriteText (Join-Path $hd 'hub.url') $HubUrl }
  $vbs = Join-Path $hd 'start_hub.vbs'
  $vtext = 'Set sh = CreateObject("WScript.Shell")' + "`r`n" + 'sh.Environment("Process")("COMMANDER_HOME") = "' + $hd + '"' + "`r`n" + 'sh.Environment("Process")("COMMANDER_LOCAL_HOME") = "' + $Local + '"' + "`r`n" + 'sh.CurrentDirectory = "' + $hd + '"' + "`r`n" + 'sh.Run """' + $node + '"" ""' + (Join-Path $hd 'hubrun.mjs') + '""", 0, False' + "`r`n"
  [IO.File]::WriteAllText($vbs, $vtext, [Text.Encoding]::Default)
  $j.createdStartup += $HubVbsStartup; SaveJournal $j
  [IO.File]::WriteAllText($HubVbsStartup, ('CreateObject("WScript.Shell").Run """wscript.exe"" ""' + $vbs + '""", 0, False' + "`r`n"), [Text.Encoding]::Default)
  Log 'hub installed'
}
function Step-Claude($j, $cc) {
  if (-not $cc) { $j.notes += 'no Claude app: registration skipped'; Log 'no Claude app found: registration skipped'; return }
  $node = Join-Path $Local 'node\node.exe'; $env:COMMANDER_NODE = $node
  Remove-Item Env:CLAUDE_DESKTOP_CONFIG -ErrorAction SilentlyContinue
  [void](Native $node @((Join-Path $Local 'local_register.mjs'), 'uninstall'))   # our entry out of every known settings file
  $env:CLAUDE_DESKTOP_CONFIG = $cc.path
  $r = Native $node @((Join-Path $Local 'local_register.mjs'), 'install')
  Remove-Item Env:CLAUDE_DESKTOP_CONFIG -ErrorAction SilentlyContinue
  if ($r.code -ne 0) { Fail ('Claude registration failed: ' + $r.out) }
  $j.claude = $cc; SaveJournal $j; Log ('registered in the Claude app (' + $cc.kind + '); it takes effect when the app restarts')
}
function Step-Tray($j) {
  $j.createdRun += $TrayRun; SaveJournal $j
  New-ItemProperty -Path $RunKey -Name $TrayRun -Value ('wscript.exe "' + (Join-Path $Local 'tray_start.vbs') + '"') -PropertyType String -Force | Out-Null
  Log 'tray autostart registered'
}
function Step-Agent($j) {
  Mark-Created $j $AgentDir
  New-Item -ItemType Directory -Path $AgentDir -Force | Out-Null
  [byte[]]$bom = 0xEF, 0xBB, 0xBF; [byte[]]$b = [IO.File]::ReadAllBytes($AgentFile)
  if (-not ($b.Length -ge 3 -and $b[0] -eq 0xEF -and $b[1] -eq 0xBB -and $b[2] -eq 0xBF)) { $b = $bom + $b }
  [IO.File]::WriteAllBytes((Join-Path $AgentDir 'kkobung_agent.ps1'), $b)
  Copy-Item -LiteralPath (Join-Path $Keep 'keys\current\agent_config.json') -Destination (Join-Path $AgentDir 'agent_config.json')
  $j.createdTasks += $AgentTask; SaveJournal $j
  [void](Admin @(@{ op = 'register-agent'; user = [Security.Principal.WindowsIdentity]::GetCurrent().Name }))
  Log 'kkobung agent installed (task registered)'
}
function Step-Guard($j) {
  Mark-Created $j $GuardDir
  New-Item -ItemType Directory -Path $GuardDir -Force | Out-Null
  Copy-Item -LiteralPath (Join-Path $Src 'extras\remote_guard.ps1') -Destination (Join-Path $GuardDir 'remote_guard.ps1')
  $j.createdTasks += $GuardTask; SaveJournal $j
  [void](Admin @(@{ op = 'register-guard'; user = [Security.Principal.WindowsIdentity]::GetCurrent().Name }))
  Log 'remote_guard installed (task registered)'
}
function Step-Start($j) {
  # not elevated: the hub, its core and the tray run in the owner's normal session (Google Drive G: visible)
  Start-Process -FilePath 'wscript.exe' -ArgumentList ('"' + (Join-Path $Local 'hub\start_hub.vbs') + '"')
  Start-Process -FilePath 'wscript.exe' -ArgumentList ('"' + (Join-Path $Local 'tray_start.vbs') + '"')
  [void](Admin @(@{ op = 'start-task'; name = $AgentTask }))
  Log 'hub, tray and agent started'
}
function Step-Verify($j) {
  $f = Join-Path $Local 'hub\logs\relay.state.json'; $ok = $false
  for ($i = 0; $i -lt $HubWaitSec -and -not $ok; $i += 5) { Start-Sleep -Seconds 5; $s = ReadJsonFile $f; if ($s -and $s.connected -eq $true -and ([long]$s.at) -gt ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - 60000)) { $ok = $true; Log ('hub connected (relay ' + $s.version + ')') } }
  if (-not $ok) { Fail ('hub did not connect within ' + $HubWaitSec + ' seconds') }
  $scan = (Admin @(@{ op = 'scan' })).results[0]
  $names = @(@($scan.tasks.mine) | ForEach-Object { $_.name })
  $miss = @()
  foreach ($n in @($AgentTask, $GuardTask)) { if ($n -notin $names) { $miss += ('task ' + $n) } }
  if (-not (Test-Path -LiteralPath $HubVbsStartup)) { $miss += 'hub startup item' }
  if (-not (Get-ItemProperty $RunKey -Name $TrayRun -ErrorAction SilentlyContinue)) { $miss += 'tray Run entry' }
  if (@(@($scan.procs.mine) | Where-Object { $_.name -eq 'node.exe' }).Count -lt 2) { $miss += 'hub runner + core (node) not both running' }
  if ($miss.Count) { Fail ('after install, missing: ' + ($miss -join ', ')) }
  Log 'install verified (hub connected, tasks, startup, Run, processes)'
}
function Step-State($j) {
  $files = [ordered]@{}
  foreach ($root in @($Local, $AgentDir, $GuardDir)) {
    foreach ($f in @(Get-ChildItem -LiteralPath $root -Recurse -File -Force -ErrorAction SilentlyContinue)) {
      $rel = $f.FullName.Substring($AI.Length + 1)
      if ($rel -match '\\(data|logs|update_tmp)\\' -or $f.Name -in $KeyNames -or $f.Name -in @('commander.config.json', 'agent.log', 'remote_guard.log') -or $f.Name -like '*.bak_ui' -or $f.Name -like '*.tmp') { continue }
      try { $files[$rel] = (Get-FileHash -Algorithm SHA256 -LiteralPath $f.FullName).Hash.ToLower() } catch { $files[$rel] = 'unreadable' }
    }
  }
  $st = [ordered]@{ setup = $SetupVersion; computer = $env:COMPUTERNAME; at = (Get-Date).ToString('o'); core = $j.core; files = $files
    startup = @(Get-ChildItem -LiteralPath $StartupDir -File | Where-Object { $_.Name -like 'Win_MCP_*' } | ForEach-Object { $_.Name }); run = @(@((Find-OurRun).mine) | ForEach-Object { $_.name }); claude = $(if ($j.claude) { $j.claude.kind } else { 'none' }) }
  WriteText (Join-Path $Work 'wmc_state.json') (ConvertTo-Json -InputObject $st -Depth 6)
  Log ('state written: ' + $files.Count + ' files')
}
function Step-RecyclePrev($j) {
  $node = Join-Path $Local 'node\node.exe'; if (-not (Test-Path -LiteralPath $node)) { $node = $NodeExe }
  $rec = Join-Path $Local 'app\mcp\recycle.mjs'; if (-not (Test-Path -LiteralPath $rec)) { $rec = Join-Path $Src 'app\mcp\recycle.mjs' }
  if (-not $node -or -not (Test-Path -LiteralPath $node) -or -not (Test-Path -LiteralPath $rec)) { Log ('old install kept in ' + $j.prev + ' (no node or recycle module to move it to the Recycle Bin)'); return }
  $list = @($j.prev) + @(@($j.remnantsOther) | Where-Object { $_ -and (Test-Path -LiteralPath $_) })
  # owner rule: keys are never deleted -> if anything secret-like is still inside, nothing is recycled and it is reported
  $secret = @()
  # the update PUBLIC keys shipped in this package are not secrets: a file is skipped only if it is byte-identical to one in the package
  $pub = @{}; foreach ($f in @(Get-ChildItem -LiteralPath (Join-Path $Src 'update_keys') -File -Filter '*.pem' -ErrorAction SilentlyContinue)) { $pub[(Get-FileHash -Algorithm SHA256 -LiteralPath $f.FullName).Hash] = $true }
  foreach ($root in $list) {
    $secret += @(Get-ChildItem -LiteralPath $root -Recurse -File -Force -ErrorAction SilentlyContinue | Where-Object {
      $_.FullName -notlike '*\_saved\task_*' -and ($_.Name -in $KeyNames -or $_.Name -like '__KEY__*' -or $_.Extension -in '.pem', '.key', '.pfx', '.p12', '.jks' -or $_.Name -match 'token|credential|secret|password' -or $_.Name -match '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$' -or $_.FullName -match '\\(gh_login[^\\]*|\.cloudflared)\\') } | Where-Object { -not ($_.Extension -eq '.pem' -and $_.Length -lt 1024 -and $_.DirectoryName -like '*\update_keys' -and $pub.ContainsKey((Get-FileHash -Algorithm SHA256 -LiteralPath $_.FullName).Hash)) } | ForEach-Object { $_.FullName })
  }
  if ($secret.Count) { $j.notes += 'old install KEPT: secret-like files inside'; SaveJournal $j; Log ('old install KEPT in ' + $j.prev + ' (secret-like files: ' + (($secret | Select-Object -First 8) -join ', ') + '). Owner decision.'); return }
  $lf = Join-Path $Work ('wmc_recycle_' + $Stamp + '.json'); WriteText $lf (ConvertTo-Json -InputObject @($list) -Compress)
  $u = ([Uri]$rec).AbsoluteUri
  $r = Native $node @('-e', "import('$u').then(async m=>{const l=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));const r=await m.winRecycle(l,process.argv[2]);console.log(JSON.stringify(r));process.exit(r.every(x=>x.ok)?0:3)})", $lf, $Work)
  Remove-Item -LiteralPath $lf -Force -ErrorAction SilentlyContinue
  Log ('old install to the Recycle Bin: ' + $(if ($r.code -eq 0) { 'done' } else { 'NOT all (' + $r.out + ')' }))
}

# ================================================================ rollback (safe to run again: every item is marked when done)
function Start-WhatExists($j) {
  # Only when this setup really stopped the old processes: start what the restored start-up entries would start at logon.
  # Each item is started only if its target is not already running (no second hub, no second 꼬붕2).
  if (-not $j.stopped) { Log 'nothing was stopped, nothing to start'; return }
  $cmds = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | ForEach-Object { Lower $_.CommandLine })
  $running = { param($needle) [bool]($needle -and ($cmds | Where-Object { $_ -and $_.Contains((Lower $needle)) })) }
  $names = @(@($j.startup) | ForEach-Object { $_.name }) + @(Get-ChildItem -LiteralPath $StartupDir -File -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'Win_MCP_*' } | ForEach-Object { $_.Name })
  foreach ($n in @($names | Select-Object -Unique)) {
    $f = Join-Path $StartupDir $n; if (-not (Test-Path -LiteralPath $f)) { continue }
    $t = ''; try { $t = [IO.File]::ReadAllText($f, [Text.Encoding]::Default) } catch { }
    # what does it finally run? follow a .vbs that starts another .vbs once (Startup item -> start_hub.vbs -> hubrun.mjs)
    $target = $null
    $m = [regex]::Match($t, '(?i)([A-Z]:\\[^"\r\n]+\.(vbs|mjs|ps1|bat|cmd|js))')
    if ($m.Success) { $target = $m.Groups[1].Value
      if ($target -like '*.vbs' -and (Test-Path -LiteralPath $target)) { $t2 = ''; try { $t2 = [IO.File]::ReadAllText($target, [Text.Encoding]::Default) } catch { }; $m2 = [regex]::Match($t2, '(?i)([A-Z]:\\[^"\r\n]+\.(mjs|ps1|bat|cmd|js))'); if ($m2.Success) { $target = $m2.Groups[1].Value } } }
    if ($target -and (& $running $target)) { Log ('already running, not started again: ' + $n); continue }
    if ($f -like '*.vbs') { Start-Process -FilePath 'wscript.exe' -ArgumentList ('"' + $f + '"') } else { Start-Process -FilePath 'cmd.exe' -ArgumentList ('/c "' + $f + '"') -WindowStyle Hidden }
    Log ('started: ' + $n)
  }
  $tr = Get-ItemProperty $RunKey -Name $TrayRun -ErrorAction SilentlyContinue
  if ($tr -and -not (& $running 'tray.ps1')) { Start-Process -FilePath 'cmd.exe' -ArgumentList ('/c ' + $tr.$TrayRun) -WindowStyle Hidden; Log 'tray started' }
  # restored tasks that normally start at logon (not the remote-disconnect guard, not one-time tasks)
  foreach ($t in @($j.tasks)) { if ($t.restored -and $t.name -notin @($GuardTask, 'Chplan_ClaudeRestartOnce', $WatchTask)) { [void](Admin @(@{ op = 'start-task'; name = $t.name; continueOnError = $true }) -Soft); Log ('task started: ' + $t.name) } }
}
function Invoke-Rollback($j) {
  if ($j.phase -in @('done', 'rolled back')) { Log ('nothing to roll back (phase ' + $j.phase + ')'); return }
  $was = $j.phase; SetPhase $j 'rolling back'
  Log ('ROLLBACK from phase ' + $was)
  foreach ($n in @($j.createdTasks)) { [void](Admin @(@{ op = 'unregister'; name = $n; continueOnError = $true }) -Soft) }
  $j.createdTasks = @(); SaveJournal $j
  foreach ($s in @($j.createdStartup)) { if ($s -and (Test-Path -LiteralPath $s)) { Remove-Item -LiteralPath $s -Force } }
  $j.createdStartup = @(); SaveJournal $j
  foreach ($r in @($j.createdRun)) { if ($r) { Remove-ItemProperty -Path $RunKey -Name $r -ErrorAction SilentlyContinue } }
  $j.createdRun = @(); SaveJournal $j
  # processes are stopped only if this setup removed or started something
  # processes are stopped only when this setup stopped the old ones or started new ones (never a running old install otherwise)
  $reachedStop = ($j.stopped -or $was -in @('stopping', 'installing', 'verifying') -or [bool](@($j.folders) | Where-Object { $_.created }))
  if ($reachedStop) { [void](Admin @(@{ op = 'stop-processes' }) -Soft) }
  $j.stopped = $reachedStop; SaveJournal $j
  $failed = Join-Path $AI ('__KEY__wmc_failed_' + $j.stamp)
  foreach ($e in @($j.folders)) {
    if ($e.created -and -not $e.createdMoved -and (Test-Path -LiteralPath $e.path) -and -not ($e.prevTo -and $e.restored)) {
      New-Item -ItemType Directory -Path $failed -Force | Out-Null; Move-Item -LiteralPath $e.path -Destination (Join-Path $failed (Split-Path $e.path -Leaf)); $e.createdMoved = $true; SaveJournal $j; Log ('new files moved aside: ' + $e.path)
    }
    if ($e.prevTo -and -not $e.restored -and (Test-Path -LiteralPath $e.prevTo) -and -not (Test-Path -LiteralPath $e.path)) { Move-Item -LiteralPath $e.prevTo -Destination $e.path; $e.restored = $true; SaveJournal $j; Log ('restored: ' + $e.path) }
  }
  foreach ($e in @($j.remnants)) { if (-not $e.restored -and (Test-Path -LiteralPath $e.prevTo) -and -not (Test-Path -LiteralPath $e.path)) { Move-Item -LiteralPath $e.prevTo -Destination $e.path; $e.restored = $true; SaveJournal $j } }
  foreach ($k in @($j.keys)) { if ((Test-Path -LiteralPath $k.to) -and -not (Test-Path -LiteralPath $k.from) -and (Test-Path -LiteralPath (Split-Path $k.from -Parent))) { Copy-Item -LiteralPath $k.to -Destination $k.from; Log ('key copied back: ' + $k.name) } }
  foreach ($r in @($j.run)) { if (-not $r.restored) { New-ItemProperty -Path $RunKey -Name $r.name -Value $r.value -PropertyType String -Force | Out-Null; $r.restored = $true; SaveJournal $j; Log ('Run entry restored: ' + $r.name) } }
  foreach ($s in @($j.startup)) { if (-not $s.restored -and (Test-Path -LiteralPath $s.saved)) { Copy-Item -LiteralPath $s.saved -Destination (Join-Path $StartupDir $s.name) -Force; $s.restored = $true; SaveJournal $j; Log ('startup item restored: ' + $s.name) } }
  foreach ($t in @($j.tasks)) { if (-not $t.restored -and (Test-Path -LiteralPath $t.xml)) { $a = Admin @(@{ op = 'register-xml'; name = $t.name; path = $t.path; xml = $t.xml }) -Soft; if ($a -and $a.ok) { $t.restored = $true; SaveJournal $j; Log ('task restored: ' + $t.name) } else { Log ('task NOT restored: ' + $t.name) } } }
  if ($j.service -and -not $j.service.restored) { [void](Admin @(@{ op = 'cf-restore'; mode = $j.service.mode; state = $j.service.state }) -Soft); $j.service.restored = $true; SaveJournal $j; Log 'cloudflared service restored' }
  if ($j.claudeRemoved -or $j.claude) {
    $node = Join-Path $Local 'node\node.exe'
    if ((Test-Path -LiteralPath $node) -and (Test-Path -LiteralPath (Join-Path $Local 'local_register.mjs'))) {
      $env:COMMANDER_NODE = $node; $cc = $null; try { $cc = Detect-ClaudeConfig } catch { }
      if ($cc) { $env:CLAUDE_DESKTOP_CONFIG = $cc.path; [void](Native $node @((Join-Path $Local 'local_register.mjs'), 'install')); Remove-Item Env:CLAUDE_DESKTOP_CONFIG -ErrorAction SilentlyContinue; Log 'Claude app entry put back' }
    }
  }
  Start-WhatExists $j
  SetPhase $j 'rolled back'
  [void](Admin @(@{ op = 'unregister'; name = $WatchTask }) -Soft)
  Log 'ROLLBACK finished'
}

# ================================================================ main
$me = [Security.Principal.WindowsIdentity]::GetCurrent()
$isAdmin = (New-Object Security.Principal.WindowsPrincipal($me)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if ($ExpectUser -and $ExpectUser -ne $me.Name) { Log ('wrong user ' + $me.Name + ' (expected ' + $ExpectUser + ')'); exit 9 }

if ($Mode -eq 'admin') {
  # elevated helper: answer one request file and leave
  $req = ReadJsonFile $Request
  if (-not $isAdmin) { $ans = @{ ok = $false; results = @(@{ op = 'elevation'; ok = $false; detail = 'not elevated' }) } }
  elseif (-not $req) { $ans = @{ ok = $false; results = @(@{ op = 'request'; ok = $false; detail = 'no request' }) } }
  else { $ans = Invoke-AdminRequest $req }
  if ($req -and $req.answer) { [IO.File]::WriteAllText([string]$req.answer, (ConvertTo-Json -InputObject $ans -Depth 8), $enc) }
  exit 0
}

# the main part must NOT be elevated where UAC is on (hub/tray in the owner's normal session, Google Drive G: visible)
$lua = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System' -ErrorAction SilentlyContinue).EnableLUA
if ($isAdmin -and $lua -ne 0) { Log 'started elevated; the setup must run as the normal user (the bootstrap does this)'; exit 8 }
$script:SelfPath = Join-Path $Work ('wmc_setup_' + $SetupVersion + '.ps1')
if ((Lower $PSCommandPath) -ne (Lower $script:SelfPath)) { Copy-Item -LiteralPath $PSCommandPath -Destination $script:SelfPath -Force }
Log ('setup ' + $SetupVersion + ' mode=' + $Mode + ' user=' + $me.Name + ' pc=' + $env:COMPUTERNAME)

$lock = Join-Path $Work 'wmc_setup.lock'; $lockFs = $null
try { $lockFs = [IO.File]::Open($lock, 'OpenOrCreate', 'ReadWrite', 'None') } catch { Log 'another setup is running'; exit 7 }
try {
  $old = ReadJsonFile $JournalPath
  if ($Mode -eq 'rollback') {
    if (-not $old) { Log 'no journal: nothing to roll back' }
    else { $old | Add-Member -NotePropertyName path -NotePropertyValue $JournalPath -Force; Invoke-Rollback $old }
    [void](Admin @(@{ op = 'unregister'; name = $WatchTask }) -Soft)
    exit 0
  }
  if ($old -and $old.phase -notin @('done', 'rolled back') -and $Mode -eq 'check') { Log ('PROBLEM: an unfinished setup was found (phase ' + $old.phase + '); the next install rolls it back first (check changes nothing)') }
  elseif ($old -and $old.phase -notin @('done', 'rolled back')) {
    Log ('an unfinished setup was found (phase ' + $old.phase + '): rolling it back first')
    $old | Add-Member -NotePropertyName path -NotePropertyValue $JournalPath -Force
    Invoke-Rollback $old
  }
  $pc = $null; try { $pc = Invoke-Precheck $Mode } catch { Log ('SETUP STOPPED before any change: the checks could not run: ' + $_.Exception.Message); exit 4 }
  if ($Mode -eq 'check') { Log $(if (@($pc.issues).Count) { 'CHECK: ' + @($pc.issues).Count + ' problem(s); a setup would stop before changing anything' } else { 'CHECK: no problems found; nothing was changed' }); exit $(if (@($pc.issues).Count) { 3 } else { 0 }) }
  if (@($pc.issues).Count) { Log ('SETUP STOPPED before any change: ' + @($pc.issues).Count + ' problem(s) above'); exit 3 }

  $j = New-Journal $Mode
  if (Test-Path -LiteralPath $JournalPath) { Move-Item -LiteralPath $JournalPath -Destination ($JournalPath -replace '\.json$', ('_' + $Stamp + '_old.json')) }
  New-Item -ItemType Directory -Path $j.prev -Force | Out-Null
  SaveJournal $j
  [void](Admin @(@{ op = 'register-watch'; script = $script:SelfPath; journal = $JournalPath; user = $me.Name }))
  try {
    Step-SaveSettings $j
    Step-StopAll $j
    Step-RemoveClaudeEntry $j
    Step-MoveKeys $j
    Step-MoveAside $j
    if ($Mode -eq 'uninstall') {
      SetPhase $j 'done'
    } else {
      SetPhase $j 'installing'
      Step-InstallFiles $j
      Step-Configs $j
      Step-Hub $j
      Step-Claude $j $pc.claude
      Step-Tray $j
      Step-Agent $j
      Step-Guard $j
      Step-Start $j
      SetPhase $j 'verifying'
      Step-Verify $j
      SetPhase $j 'done'
    }
  } catch {
    Log ('ERROR: ' + $_.Exception.Message)
    if ($j.phase -ne 'done') {
      try { Invoke-Rollback $j } catch { Log ('ROLLBACK ERROR: ' + $_.Exception.Message + ' - the safety task will try again; the previous install is in ' + $j.prev) }
      exit 1
    }
  }
  # after 'done' nothing may undo the result: the remaining steps only report
  [void](Admin @(@{ op = 'unregister'; name = $WatchTask }) -Soft)
  try { if ($Mode -eq 'install') { Step-State $j } } catch { Log ('state record skipped: ' + $_.Exception.Message) }
  try { Step-RecyclePrev $j } catch { Log ('old install not recycled (kept in ' + $j.prev + '): ' + $_.Exception.Message) }
  if ($j.service) { [void](Admin @(@{ op = 'cf-delete' }) -Soft); Log 'old cloudflared service deleted' }
  if ($Mode -eq 'install') { Log ('INSTALL DONE. core ' + $j.core + '. ' + $(if ($j.claude) { 'Restart the Claude app when it is not in use to load the new entry.' } else { '' })) }
  else { $left = @($Targets | Where-Object { Test-Path -LiteralPath $_ }); Log ('UNINSTALL DONE. left: ' + $(if ($left.Count) { $left -join ', ' } else { 'nothing' }) + '. Keys and settings are kept in ' + $Keep + '.') }
  exit 0
} finally {
  if ($lockFs) { $lockFs.Close(); Remove-Item -LiteralPath $lock -Force -ErrorAction SilentlyContinue }
}
