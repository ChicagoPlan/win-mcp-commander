# Win_MCP_Commander - 금지 폴더 선택 (탐색기 모양 트리 + 체크박스)
# 체크한 폴더(와 그 하위 전부)는 Claude가 읽기/실행/삭제 모두 할 수 없습니다. 저장하면 재시작 없이 바로 적용됩니다.
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
. (Join-Path $here 'i18n.ps1')
$cfgPath = if ($env:COMMANDER_CONFIG) { $env:COMMANDER_CONFIG } else { Join-Path $here 'commander.config.json' }
if (-not (Test-Path -LiteralPath $cfgPath)) { [System.Windows.Forms.MessageBox]::Show(((T 'no_config') + "`n$cfgPath"), 'Win_MCP_Commander') | Out-Null; exit 1 }
$cfg = Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json

function Norm([string]$p) { try { return [System.IO.Path]::GetFullPath($p).TrimEnd('\').ToLowerInvariant() } catch { return $p.TrimEnd('\').ToLowerInvariant() } }

# 기본 보호 폴더 (코어의 defaultDenyRoots 와 같은 목록, 해제 불가)
$locked = @{}
$lockList = @($env:SystemRoot, $env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:ProgramData, (Join-Path $env:USERPROFILE 'AppData'), (Join-Path $env:USERPROFILE '.ssh'), (Join-Path $env:USERPROFILE '.aws'), (Join-Path $env:USERPROFILE '.gnupg'), $here)
foreach ($d in (Get-PSDrive -PSProvider FileSystem)) { $lockList += (Join-Path $d.Root '$Recycle.Bin'); $lockList += (Join-Path $d.Root 'System Volume Information') }
foreach ($p in $lockList) { if ($p) { $locked[(Norm $p)] = $true } }
$useDefaults = -not ($cfg.PSObject.Properties.Name -contains 'denyDefaults' -and $cfg.denyDefaults -eq $false)

$userDeny = @{}
if ($cfg.denyRoots) { foreach ($p in @($cfg.denyRoots)) { if ($p) { $userDeny[(Norm "$p")] = "$p" } } }

$form = New-Object System.Windows.Forms.Form
$form.Text = (T 'deny_title')
$form.Size = New-Object System.Drawing.Size(640, 700); $form.StartPosition = 'CenterScreen'
$form.Font = New-Object System.Drawing.Font('Malgun Gothic', 9)
$top = New-Object System.Windows.Forms.Label
$top.Text = (T 'deny_intro')
$top.Dock = 'Top'; $top.Height = 44; $top.Padding = New-Object System.Windows.Forms.Padding(8, 6, 8, 0)
$tree = New-Object System.Windows.Forms.TreeView
$tree.CheckBoxes = $true; $tree.Dock = 'Fill'; $tree.HideSelection = $false
$bot = New-Object System.Windows.Forms.Panel; $bot.Dock = 'Bottom'; $bot.Height = 48
$save = New-Object System.Windows.Forms.Button; $save.Text = (T 'btn_save'); $save.Width = 100; $save.Height = 30; $save.Left = 410; $save.Top = 8; $save.Anchor = 'Top,Right'
$cancel = New-Object System.Windows.Forms.Button; $cancel.Text = (T 'btn_close'); $cancel.Width = 100; $cancel.Height = 30; $cancel.Left = 516; $cancel.Top = 8; $cancel.Anchor = 'Top,Right'
$status = New-Object System.Windows.Forms.Label; $status.Left = 8; $status.Top = 14; $status.Width = 380; $status.Text = ''
$bot.Controls.AddRange(@($status, $save, $cancel))
$form.Controls.Add($tree); $form.Controls.Add($bot); $form.Controls.Add($top)

$script:busy = $false
$script:shown = @{}
function IsLocked($n) { return $useDefaults -and $locked.ContainsKey((Norm $n.Tag)) }
function AncestorChecked($n) { $p = $n.Parent; while ($p) { if ($p.Checked) { return $true }; $p = $p.Parent }; return $false }
function AddNode($parent, [string]$path, [string]$text) {
  $n = New-Object System.Windows.Forms.TreeNode($text); $n.Tag = $path
  $key = Norm $path
  $script:shown[$key] = $true
  if ((IsLocked $n)) { $n.ForeColor = [System.Drawing.Color]::Gray; $n.Text = "$text  $(T 'locked')" }
  $script:busy = $true
  if ((IsLocked $n) -or $userDeny.ContainsKey($key) -or ($parent -and $parent.Checked)) { $n.Checked = $true }
  $script:busy = $false
  [void]$n.Nodes.Add((New-Object System.Windows.Forms.TreeNode('...')))
  if ($parent) { [void]$parent.Nodes.Add($n) } else { [void]$tree.Nodes.Add($n) }
}
foreach ($d in (Get-PSDrive -PSProvider FileSystem | Sort-Object Name)) { AddNode $null $d.Root ("{0}:  ({1})" -f $d.Name, $d.Root) }

$tree.Add_BeforeExpand({
  param($s, $e)
  $n = $e.Node
  if ($n.Nodes.Count -eq 1 -and $n.Nodes[0].Text -eq '...') {
    $n.Nodes.Clear()
    try {
      Get-ChildItem -LiteralPath $n.Tag -Directory -Force -ErrorAction Stop | Where-Object { -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) } | Sort-Object Name | ForEach-Object { AddNode $n $_.FullName $_.Name }
    } catch { [void]$n.Nodes.Add((New-Object System.Windows.Forms.TreeNode((T 'unreadable')))) }
  }
})
$tree.Add_AfterCheck({
  param($s, $e)
  if ($script:busy) { return }
  $n = $e.Node
  if (-not $n.Checked -and (IsLocked $n)) { $script:busy = $true; $n.Checked = $true; $script:busy = $false; $status.Text = (T 'cant_locked'); return }
  if (-not $n.Checked -and (AncestorChecked $n)) { $script:busy = $true; $n.Checked = $true; $script:busy = $false; $status.Text = (T 'cant_parent'); return }
  $script:busy = $true
  $stack = New-Object System.Collections.Stack; foreach ($c in $n.Nodes) { $stack.Push($c) }
  while ($stack.Count) { $c = $stack.Pop(); if ($c.Tag) { if ($n.Checked) { $c.Checked = $true } elseif (-not (IsLocked $c) -and -not $userDeny.ContainsKey((Norm $c.Tag))) { $c.Checked = $false } ; foreach ($g in $c.Nodes) { $stack.Push($g) } } }
  $script:busy = $false
  $status.Text = ''
})

$cancel.Add_Click({ $form.Close() })
$save.Add_Click({
  $out = New-Object System.Collections.ArrayList
  $seen = @{}
  $stack = New-Object System.Collections.Stack; foreach ($r in $tree.Nodes) { $stack.Push($r) }
  while ($stack.Count) {
    $n = $stack.Pop()
    if (-not $n.Tag) { continue }
    if ($n.Checked -and -not (IsLocked $n) -and -not (AncestorChecked $n)) { $k = Norm $n.Tag; if (-not $seen[$k]) { $seen[$k] = $true; [void]$out.Add($n.Tag.TrimEnd('\') + $(if ($n.Parent) { '' } else { '\' })) } }
    elseif (-not $n.Checked) { foreach ($c in $n.Nodes) { $stack.Push($c) } }
  }
  # 화면에 아직 나타나지 않은 기존 항목(열어 보지 않은 폴더)은 그대로 유지, 화면에 나온 항목은 체크 상태가 기준
  foreach ($k in $userDeny.Keys) {
    if ($script:shown.ContainsKey($k)) { continue }
    $covered = $false
    foreach ($o in $out) { $ok = Norm $o; if ($k -eq $ok -or $k.StartsWith($ok + '\')) { $covered = $true } }
    if (-not $covered) { [void]$out.Add($userDeny[$k]) }
  }
  $final = New-Object System.Collections.ArrayList
  foreach ($o in $out) { if (-not $final.Contains($o)) { [void]$final.Add($o) } }
  try {
    $bak = "$cfgPath.bak_" + (Get-Date -Format 'yyyyMMdd_HHmmss'); Copy-Item -LiteralPath $cfgPath -Destination $bak
    $cfg | Add-Member -NotePropertyName denyRoots -NotePropertyValue @($final.ToArray()) -Force
    $json = $cfg | ConvertTo-Json -Depth 6
    $tmp = "$cfgPath.tmp"; [System.IO.File]::WriteAllText($tmp, $json, (New-Object System.Text.UTF8Encoding($false))); Move-Item -LiteralPath $tmp -Destination $cfgPath -Force
    [System.Windows.Forms.MessageBox]::Show(((T 'saved') -f $final.Count), 'Win_MCP_Commander') | Out-Null
    $form.Close()
  } catch { [System.Windows.Forms.MessageBox]::Show(((T 'save_failed') -f $_.Exception.Message), 'Win_MCP_Commander') | Out-Null }
})
[void]$form.ShowDialog()
