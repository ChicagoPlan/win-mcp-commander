// UI auto-update: a core release may carry the shell's UI files (tray icon, language strings, blocked-folders window)
// inside mcp/ui.json. They travel in the signed core release (manifest hash), so they get the same signature check,
// dt001-first rollout and automatic delivery as the core. On start the core copies any changed UI file into the install
// folder (old copy kept as <name>.bak_ui) and restarts the tray icon if it was running. Never throws.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const UI_FILES = ['tray.ps1', 'i18n.ps1', 'protect_folders.ps1', 'UI_VERSION.txt', 'hub/hubrun.mjs', 'hub/relay.mjs'];
// hub/* files are written only where a hub folder already exists (hub-connected PCs); they take effect when the hub runner restarts.

// install folder: from the launcher (COMMANDER_PROTECT_HOME) or from where the core lives (app/mcp or core/versions/<v>/mcp)
export function homeOf(here, env = process.env) {
  if (env.COMMANDER_PROTECT_HOME) return env.COMMANDER_PROTECT_HOME;
  const p = path.resolve(here);
  const up = (n) => path.resolve(p, ...Array(n).fill('..'));
  if (path.basename(path.dirname(p)) === 'app') return up(2);
  if (path.basename(path.dirname(path.dirname(p))) === 'versions') return up(4);
  return null;
}

export function syncUi({ here, home, restart = true, log = () => {} }) {
  const changed = [];
  try {
    if (!home) return changed;
    let ui; try { ui = JSON.parse(fs.readFileSync(path.join(here, 'ui.json'), 'utf8')); } catch { return changed; }
    if (!ui || typeof ui.files !== 'object') return changed;
    if (!fs.existsSync(path.join(home, 'tray.ps1')) && !fs.existsSync(path.join(home, 'commander.config.json'))) return changed; // not an install folder
    const lockDir = path.join(home, 'data'); fs.mkdirSync(lockDir, { recursive: true });
    const lock = path.join(lockDir, 'ui_sync.lock');
    try { const st = fs.statSync(lock); if (Date.now() - st.mtimeMs < 60000) return changed; fs.rmSync(lock, { force: true }); } catch { /* no lock */ }
    let fd; try { fd = fs.openSync(lock, 'wx'); } catch { return changed; }
    try {
      for (const name of UI_FILES) {
        if (typeof ui.files[name] !== 'string') continue;
        const want = Buffer.from(ui.files[name], 'base64');
        const target = path.join(home, ...name.split('/'));
        if (name.includes('/') && !fs.existsSync(path.dirname(target))) continue;
        let cur = null; try { cur = fs.readFileSync(target); } catch { /* new file */ }
        if (cur && cur.equals(want)) continue;
        if (cur) fs.writeFileSync(target + '.bak_ui', cur);
        const tmp = `${target}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, want); fs.renameSync(tmp, target);
        changed.push(name);
      }
    } finally { try { fs.closeSync(fd); } catch {} fs.rmSync(lock, { force: true }); }
    if (changed.length) log(`UI files updated to ${ui.version || '?'}: ${changed.join(', ')}`);
    if (restart && process.platform === 'win32' && fs.existsSync(path.join(home, 'tray.ps1'))) restartTray(home); // restarts only a tray older than its files
  } catch (e) { log('UI update skipped: ' + e.message); }
  return changed;
}

// Restart the tray icon of this install folder when the running one is older than its files (tray.ps1 / i18n.ps1).
// Also catches a tray left stale by an earlier update. Leaves it alone when the tray is not running (autostart off).
// The script goes in as -EncodedCommand so no quoting can break it.
export function trayRestartScript(home) {
  const q = (v) => "'" + String(v).replace(/'/g, "''") + "'";
  const tray = path.join(home, 'tray.ps1'); const i18n = path.join(home, 'i18n.ps1'); const vbs = path.join(home, 'tray_start.vbs');
  return [
    `$tray = ${q(tray)}; $i18n = ${q(i18n)}; $vbs = ${q(vbs)}`,
    "$t = @((Get-Item -LiteralPath $tray).LastWriteTime) + @(if (Test-Path -LiteralPath $i18n) { (Get-Item -LiteralPath $i18n).LastWriteTime }) | Sort-Object | Select-Object -Last 1",
    "$p = @(Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine.ToLower().Contains($tray.ToLower()) })",
    "if ($p.Count -gt 0 -and @($p | Where-Object { $_.CreationDate -lt $t }).Count -gt 0) { $p | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Seconds 2; if (Test-Path -LiteralPath $vbs) { Start-Process wscript.exe -ArgumentList ('\"' + $vbs + '\"') } }",
  ].join('\n');
}
export function restartTray(home) {
  try {
    const enc = Buffer.from(trayRestartScript(home), 'utf16le').toString('base64');
    const c = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-EncodedCommand', enc], { detached: true, stdio: 'ignore', windowsHide: true });
    c.unref();
  } catch { /* ignore */ }
}
