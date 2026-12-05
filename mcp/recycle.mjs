// Win_MCP_Commander: deleting to the Windows Recycle Bin (core 0.8.8). No third-party packages.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

// ------------------------------------------------------------ Windows Recycle Bin (core 0.8.8; replaces the commander's own trash)
// One PowerShell run per call. Per item, BEFORE: path shorter than 260, file not in use, and either
//  (a) a Google Drive volume (label contains "Google Drive"): plain delete -> Drive keeps it in its own trash (30 days), or
//  (b) a fixed disk whose Recycle Bin is on (registry limit present, NukeOnDelete off) with (bin usage + item) <= 90% of the limit,
//      so Windows never silently deletes the item for good or purges older bin items to make room.
// AFTER: the original is gone AND (b) the bin item count grew. Anything else is a failure and is reported, never retried.
// Items are handled one by one; one failure does not stop the others. Returns [{ path, ok, via, error }].
const RECYCLE_PS = String.raw`
param([string]$ListFile)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class WmcRecycle {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct OP { public IntPtr hwnd; public uint wFunc; public string pFrom; public string pTo; public ushort fFlags; public bool aborted; public IntPtr map; public string title; }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)] static extern int SHFileOperation(ref OP op);
  public static int Send(string p) { var o = new OP(); o.wFunc = 3; o.pFrom = p + "\0\0"; o.fFlags = 0x0040 | 0x0010 | 0x0004 | 0x0400; int r = SHFileOperation(ref o); return r != 0 ? r : (o.aborted ? -1 : 0); }
}
'@
# Windows PowerShell 5.1: ConvertFrom-Json on a pipeline returns the whole array as ONE object; @(...) would then hold one item
# (found 2026-12-05 on lt001). Convert the text directly and enumerate.
$items = @(ConvertFrom-Json (Get-Content -LiteralPath $ListFile -Raw -Encoding UTF8) | ForEach-Object { $_ })
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$shell = New-Object -ComObject Shell.Application
function BinCount { [int]$shell.NameSpace(10).Items().Count }
function SizeOf($p) { $i = Get-Item -LiteralPath $p -Force; if ($i.PSIsContainer) { [double](@(Get-ChildItem -LiteralPath $p -Recurse -Force -File -ErrorAction SilentlyContinue) | Measure-Object Length -Sum).Sum } else { [double]$i.Length } }
$out = @()
foreach ($p in $items) {
  $r = [ordered]@{ path = [string]$p; ok = $false; via = ''; error = '' }
  try {
    if (-not (Test-Path -LiteralPath $p)) { throw 'not found' }
    if ($p.Length -ge 260) { throw 'path is 260 characters or longer (the Recycle Bin cannot take it)' }
    $item = Get-Item -LiteralPath $p -Force
    if (-not $item.PSIsContainer) { try { $fs = [IO.File]::Open($p, 'Open', 'ReadWrite', 'None'); $fs.Close() } catch { throw 'file is in use' } }
    $drv = $p.Substring(0, 2).ToUpper()
    $ld = Get-CimInstance Win32_LogicalDisk -Filter ("DeviceID='" + $drv + "'")
    if ($ld -and ([string]$ld.VolumeName) -match 'Google Drive') {
      Remove-Item -LiteralPath $p -Recurse -Force
      if (Test-Path -LiteralPath $p) { throw 'still there after delete' }
      $r.ok = $true; $r.via = 'google-drive-trash'
    } else {
      if (-not $ld -or $ld.DriveType -ne 3) { throw 'no Recycle Bin on this drive (not a fixed disk)' }
      $vol = Get-CimInstance Win32_Volume | Where-Object { $_.DriveLetter -eq $drv } | Select-Object -First 1
      $guid = ([string]$vol.DeviceID) -replace '^.*Volume', '' -replace '\\$', ''
      $k = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\BitBucket\Volume\' + $guid
      if (-not (Test-Path $k)) { throw 'Recycle Bin limit unknown for this drive' }
      $kp = Get-ItemProperty $k
      if ($kp.NukeOnDelete -eq 1) { throw 'Recycle Bin is turned off for this drive' }
      $max = [double]$kp.MaxCapacity * 1MB
      $bin = Join-Path ($drv + '\') ('$Recycle.Bin\' + $sid)
      $used = 0; if (Test-Path -LiteralPath $bin) { $used = [double](@(Get-ChildItem -LiteralPath $bin -Recurse -Force -File -ErrorAction SilentlyContinue) | Measure-Object Length -Sum).Sum }
      $size = SizeOf $p
      if (($used + $size) -gt (0.9 * $max)) { throw ('Recycle Bin is nearly full (' + [math]::Round($used/1GB,2) + ' GB used of ' + [math]::Round($max/1GB,2) + ' GB). Ask the owner to empty it first.') }
      $before = BinCount
      $rc = [WmcRecycle]::Send($p)
      Start-Sleep -Milliseconds 300
      $after = BinCount
      if ($rc -ne 0) { throw ('recycle failed (code ' + $rc + ')') }
      if (Test-Path -LiteralPath $p) { throw 'still there after recycle' }
      if ($after -le $before) { throw 'gone but not found in the Recycle Bin: check the Recycle Bin and tell the owner' }
      $r.ok = $true; $r.via = 'recycle-bin'
    }
  } catch { $r.error = [string]$_.Exception.Message }
  $out += [pscustomobject]$r
}
ConvertTo-Json -InputObject @($out) -Compress -Depth 3
`;
function runPs(scriptText, args, timeoutMs) {
  return new Promise((resolve) => {
    const enc = Buffer.from(`& { ${scriptText} } ${args}`, 'utf16le').toString('base64');
    const c = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc], { windowsHide: true });
    let out = ''; let err = '';
    const t = setTimeout(() => { try { c.kill(); } catch { /* gone */ } }, timeoutMs);
    c.stdout.on('data', (b) => { out += b; }); c.stderr.on('data', (b) => { err += b; });
    c.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }); });
    c.on('error', (e) => { clearTimeout(t); resolve({ code: -1, out, err: e.message }); });
  });
}
export async function winRecycle(paths, workDir) {
  const list = path.join(workDir, `recycle_${process.pid}_${Date.now()}.json`);
  fs.writeFileSync(list, JSON.stringify(paths));
  try {
    const q = "'" + list.replace(/'/g, "''") + "'";
    const r = await runPs(RECYCLE_PS, `-ListFile ${q}`, 15 * 60 * 1000);
    let rows = []; try { const v = JSON.parse(r.out.trim()); rows = Array.isArray(v) ? v : [v]; } catch { /* below */ }
    // one row per item, in order (matched by position: Korean paths must not depend on console encoding)
    return paths.map((p, i) => (rows.length === paths.length && rows[i] ? { ...rows[i], path: p } : { path: p, ok: false, via: '', error: `no result from PowerShell (exit ${r.code}, ${rows.length} rows)` + (r.out ? ' out: ' + r.out.trim().slice(0, 300) : '') + (r.err ? ' err: ' + r.err.trim().slice(-300) : '') }));
  } finally { try { fs.rmSync(list, { force: true }); } catch { /* ignore */ } }
}
// Is the folder on a Google Drive volume? (overwrites there are kept by Drive's version history, so no recycling)
const cloudCache = new Map();
export async function winIsCloudDrive(full) {
  const drv = String(full).slice(0, 2).toUpperCase();
  if (!/^[A-Z]:$/.test(drv)) return false;
  const c = cloudCache.get(drv); if (c && Date.now() - c.at < 600000) return c.v;
  const r = await runPs(`(Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='${drv}'").VolumeName`, '', 20000);
  const v = /Google Drive/i.test(r.out);
  cloudCache.set(drv, { v, at: Date.now() }); return v;
}

