// One resident, hidden PowerShell that reports a process snapshot every few seconds, so checking a running job needs no new
// PowerShell start (and no window). It runs only while a job is running (+ a short grace time), never a fallback spawn:
// without a fresh snapshot the readers return nothing. It exits by itself when this process is gone.
import { spawn } from 'node:child_process';
import readline from 'node:readline';

export const buildScript = (parentPid, intervalSec) => `
$ErrorActionPreference='SilentlyContinue'
[Console]::OutputEncoding=[System.Text.Encoding]::UTF8
$parent=${Number(parentPid) | 0}
while($true){
  if(-not (Get-Process -Id $parent -ErrorAction SilentlyContinue)){ break }
  $pp=@{}
  foreach($c in (Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId)){ $pp[[int]$c.ProcessId]=[int]$c.ParentProcessId }
  $rows=@()
  foreach($p in [System.Diagnostics.Process]::GetProcesses()){
    $r=$true; try{ if($p.MainWindowHandle -ne 0){$r=[bool]$p.Responding} }catch{}
    $c=0; try{$c=$p.TotalProcessorTime.TotalSeconds}catch{}
    $s=''; try{$s=$p.StartTime.ToString('o')}catch{}
    $rows+=[pscustomobject]@{pid=[int]$p.Id;ppid=[int]$pp[[int]$p.Id];name=$p.ProcessName;title=[string]$p.MainWindowTitle;responding=$r;cpu=$c;start=$s}
    $p.Dispose()
  }
  [Console]::Out.WriteLine((ConvertTo-Json -Compress -InputObject @($rows)))
  Start-Sleep -Seconds ${Number(intervalSec) | 0}
}
`;

// spawnFn(cmd, args, opts) -> child with .stdout (readable), .kill(), 'exit' event. Replaced in tests.
export function createProcHelper({ spawnFn = spawn, intervalSec = 10, idleMs = 20000, staleMs = 35000, now = Date.now, parentPid = process.pid, maxRestartsPerMin = 3 } = {}) {
  let users = 0; let child = null; let snap = null; let idleTimer = null; let restarts = [];
  const stats = { spawns: 0 };

  function startChild() {
    const t = now();
    restarts = restarts.filter((x) => t - x < 60000);
    if (restarts.length >= maxRestartsPerMin) return;
    restarts.push(t);
    const b64 = Buffer.from(buildScript(parentPid, intervalSec), 'utf16le').toString('base64');
    let c;
    try { c = spawnFn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', b64], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return; }
    stats.spawns += 1; child = c;
    const rl = readline.createInterface({ input: c.stdout });
    rl.on('line', (line) => { try { const rows = JSON.parse(line); if (Array.isArray(rows)) snap = { t: now(), rows }; } catch { /* partial line */ } });
    c.on('error', () => {});
    c.on('exit', () => { if (child === c) { child = null; if (users > 0) startChild(); } });
  }
  function stop() { const c = child; child = null; snap = null; if (c) { try { c.kill(); } catch { /* gone */ } } }

  return {
    stats,
    acquire() { users += 1; if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; } if (!child) startChild(); },
    release() { users = Math.max(0, users - 1); if (users === 0 && !idleTimer) { idleTimer = setTimeout(() => { idleTimer = null; if (users === 0) stop(); }, idleMs); if (idleTimer.unref) idleTimer.unref(); } },
    // The latest snapshot if it is fresh, else null. Never starts anything.
    latest() { return snap && now() - snap.t <= staleMs ? snap.rows : null; },
    running: () => !!child,
    stop,
  };
}

// Same answers as the old one-shot calls, read from the snapshot.
export function treeFrom(rows, pid) {
  const out = [pid];
  if (!rows) return out;
  for (let i = 0; i < out.length; i++) for (const r of rows) if (r.ppid === out[i] && !out.includes(r.pid)) out.push(r.pid);
  return out;
}
export function procsFrom(rows, pids, names = []) {
  if (!rows) return [];
  const ids = new Set(pids); const nm = new Set(names.map((n) => String(n).toLowerCase()));
  return rows.filter((r) => ids.has(r.pid) || nm.has(String(r.name).toLowerCase())).map((r) => ({ pid: r.pid, name: r.name, title: r.title, responding: r.responding, cpu: r.cpu, start: r.start }));
}
