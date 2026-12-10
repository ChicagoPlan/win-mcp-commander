# Win_MCP_Commander - 트레이 아이콘 (작업표시줄 오른쪽 아래). 우클릭·좌클릭 메뉴: 원격접속 / 금지 폴더 설정 / 로그 / 언어 / 종료. 업데이트는 자동(auto_update.mjs)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$created = $false
. (Join-Path $here 'i18n.ps1')
$mutex = New-Object System.Threading.Mutex($true, 'Local\Win_MCP_Commander_Tray', [ref]$created)
if (-not $created) { exit 0 }   # 이미 실행 중
$ver = ''
try { $ver = (Get-Content -LiteralPath (Join-Path $here 'VERSION.txt') -TotalCount 1 -Encoding UTF8) } catch {}
$node = Join-Path $here 'node\node.exe'

$ni = New-Object System.Windows.Forms.NotifyIcon
$ni.Icon = [System.Drawing.SystemIcons]::Shield
$ni.Text = 'Win_MCP_Commander'
$ni.Visible = $true
$menu = New-Object System.Windows.Forms.ContextMenuStrip
$short = 'WinCommander'; $uiv = ''; try { $uiv = (Get-Content -LiteralPath (Join-Path $here 'UI_VERSION.txt') -TotalCount 1 -Encoding UTF8).Trim() } catch {}; if ($uiv -match '^v\d+(\.\d+)+$') { $short += ' ' + $uiv } elseif ($ver -match 'v\d+(\.\d+)+') { $short += ' ' + $Matches[0] }; $title = $menu.Items.Add($short); $title.Enabled = $false   # short title keeps the menu narrow
[void]$menu.Items.Add('-')
$mDeny = $menu.Items.Add('')
$mLog = $menu.Items.Add('')
$mLang = New-Object System.Windows.Forms.ToolStripMenuItem
$mEn = $mLang.DropDownItems.Add('English'); $mKo = $mLang.DropDownItems.Add('한국어')
[void]$menu.Items.Add($mLang)
[void]$menu.Items.Add('-')
$mExit = $menu.Items.Add('')
$applyLang = { $mDeny.Text = (T 'menu_deny'); $mLog.Text = (T 'menu_log'); $mLang.Text = (T 'menu_lang'); $mExit.Text = (T 'menu_exit'); $l = Get-Lang; $mEn.Checked = ($l -eq 'en'); $mKo.Checked = ($l -eq 'ko') }
& $applyLang
$mEn.Add_Click({ Set-Lang 'en'; & $applyLang })
$mKo.Add_Click({ Set-Lang 'ko'; & $applyLang })

# Remote desktop submenu (optional). Shown only when commander.config.json has "remoteHostsDir": a folder with
# remote_hosts_Rev*.json = {"host":"rdp.example.com","devices":[{"name":"pc1","computer":"WINDOWS-NAME","port":61940}]}.
# The highest Rev file wins, the list is re-read every time the menu opens, and this PC (computer == $env:COMPUTERNAME) is hidden.
# Choosing a device runs: mstsc /v:host:port
$mRemote = New-Object System.Windows.Forms.ToolStripMenuItem
$mRemote.Text = (T 'menu_remote')
$mRemote.Visible = $false
$menu.Items.Insert(2, $mRemote)
$buildRemote = {
  $mRemote.Text = (T 'menu_remote')
  $mRemote.DropDownItems.Clear()
  $dir = $null
  try { $dir = (Get-Content -LiteralPath $script:LangCfg -Raw -Encoding UTF8 | ConvertFrom-Json).remoteHostsDir } catch {}
  $mRemote.Visible = [bool]$dir
  if (-not $dir) { return }
  try {
    $f = Get-ChildItem -LiteralPath $dir -Filter 'remote_hosts_Rev*.json' -ErrorAction Stop | Sort-Object Name | Select-Object -Last 1
    $j = Get-Content -LiteralPath $f.FullName -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach ($d in $j.devices) {
      if ($d.computer -eq $env:COMPUTERNAME) { continue }
      $target = '{0}:{1}' -f $j.host, $d.port
      $it = New-Object System.Windows.Forms.ToolStripMenuItem
      $it.Text = [string]$d.name   # address is not shown
      $it.Tag = $target
      $it.Add_Click({ param($s, $e) Start-Process -FilePath 'mstsc.exe' -ArgumentList ('/v:' + $s.Tag) })
      [void]$mRemote.DropDownItems.Add($it)
    }
    if ($mRemote.DropDownItems.Count -eq 0) { $z = $mRemote.DropDownItems.Add((T 'remote_none')); $z.Enabled = $false }
  } catch {
    $z = $mRemote.DropDownItems.Add((T 'remote_err')); $z.Enabled = $false
  }
}
$menu.Add_Opening({ & $buildRemote })
$ni.ContextMenuStrip = $menu

$openDeny = { Start-Process powershell -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-WindowStyle', 'Hidden', '-File', (Join-Path $here 'protect_folders.ps1')) }
$mDeny.Add_Click($openDeny)
$ni.Add_DoubleClick($openDeny)
# Left click opens the same menu as right click (owner request 2026-12-10). NotifyIcon only does this for right click,
# so call its internal ShowContextMenu (it also places the menu correctly and closes it when focus moves away).
$showMenu = [System.Windows.Forms.NotifyIcon].GetMethod('ShowContextMenu', [System.Reflection.BindingFlags]'Instance,NonPublic')
$ni.Add_MouseUp({ param($s, $e) if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) { try { if ($showMenu) { [void]$showMenu.Invoke($ni, $null) } else { $menu.Show([System.Windows.Forms.Cursor]::Position) } } catch {} } })
$mLog.Add_Click({ $d = Join-Path $here 'logs'; if (-not (Test-Path $d)) { New-Item -ItemType Directory -Path $d | Out-Null }; Start-Process explorer.exe $d })
$mExit.Add_Click({ $ni.Visible = $false; $ni.Dispose(); [System.Windows.Forms.Application]::Exit() })
[System.Windows.Forms.Application]::Run()
$mutex.ReleaseMutex()
