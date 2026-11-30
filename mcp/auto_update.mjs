// Automatic updates: the core checks for a newer signed release by itself (no "Check for updates" click, no per-PC work).
// It only decides WHEN; downloading, signature check and staging stay in the shell's updater.mjs, and the launcher
// switches cores with its probation check and automatic rollback.
// commander.config.json (all optional):
//   "autoUpdate": true|false              default true
//   "updateDelayMin": 0                   install a release only when it is at least this old (canary PC 0, others 60)
//   "updateQuietHours": ["09:00-15:30"]   local-time windows (Mon-Fri) in which nothing is installed (e.g. trading PC)
//   "updateCheckHours": 4                 how often to look
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const VER_RE = /^\d+\.\d+\.\d+$/;
export const cmpVer = (a, b) => { const x = String(a).split('.').map(Number); const y = String(b).split('.').map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1; return 0; };

export function currentCore(home) {
  try { const s = JSON.parse(fs.readFileSync(path.join(home, 'core', 'state.json'), 'utf8')); if (VER_RE.test(s.current || '')) return { ver: s.current, pending: s.pending || null }; } catch {}
  try { const v = fs.readFileSync(path.join(home, 'app', 'CORE_VERSION'), 'utf8').trim(); return { ver: VER_RE.test(v) ? v : '0.0.0', pending: null }; } catch { return { ver: '0.0.0', pending: null }; }
}

export function inQuiet(windows, d = new Date()) {
  if (!Array.isArray(windows) || !windows.length) return false;
  const day = d.getDay(); if (day === 0 || day === 6) return false;
  const m = d.getHours() * 60 + d.getMinutes();
  return windows.some((w) => { const r = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(String(w)); if (!r) return false; const a = +r[1] * 60 + +r[2]; const b = +r[3] * 60 + +r[4]; return m >= a && m < b; });
}

// decide(manifest, cfg, current, now) -> {install:boolean, reason}
export function decide(m, cfg, cur, now = Date.now()) {
  if (cfg.autoUpdate === false) return { install: false, reason: 'auto update off' };
  if (!m || !VER_RE.test(m.version || '')) return { install: false, reason: 'no release' };
  if (cur.pending) return { install: false, reason: `pending ${cur.pending}` };
  if (cmpVer(m.version, cur.ver) <= 0) return { install: false, reason: `up to date (${cur.ver})` };
  const delay = Number.isFinite(Number(cfg.updateDelayMin)) ? Number(cfg.updateDelayMin) : 60;
  const age = (now - Date.parse(m.created || 0)) / 60000;
  if (!(age >= delay)) return { install: false, reason: `release ${m.version} waits ${Math.ceil(delay - (age || 0))} min` };
  if (inQuiet(cfg.updateQuietHours, new Date(now))) return { install: false, reason: 'quiet hours' };
  return { install: true, reason: `install ${m.version}` };
}

const DEFAULT_BASE = 'https://github.com/ChicagoPlan/win-mcp-commander/releases/latest/download';

export function startAutoUpdate({ home, cfgPath, log = () => {} }) {
  if (!home || !fs.existsSync(path.join(home, 'updater.mjs'))) return null;
  const readCfg = () => { try { return JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch { return {}; } };
  const tick = async () => {
    const cfg = readCfg();
    if (cfg.autoUpdate === false) return;
    const lockDir = path.join(home, 'data'); const lock = path.join(lockDir, 'auto_update.lock');
    try { fs.mkdirSync(lockDir, { recursive: true }); const st = fs.statSync(lock); if (Date.now() - st.mtimeMs < 30 * 60000) return; fs.rmSync(lock, { force: true }); } catch { /* no lock */ }
    let fd; try { fd = fs.openSync(lock, 'wx'); } catch { return; }
    try {
      const base = String(cfg.updateBase || DEFAULT_BASE).replace(/\/+$/, '');
      if (!/^https:\/\//i.test(base)) return;
      let m; try { const r = await fetch(base + '/manifest.json', { signal: AbortSignal.timeout(30000), redirect: 'follow' }); if (!r.ok) return; m = await r.json(); } catch { return; }
      const d = decide(m, cfg, currentCore(home));
      if (!d.install) return;
      log(`auto update: ${d.reason}`);
      const node = process.execPath;
      await new Promise((resolve) => {
        const c = spawn(node, [path.join(home, 'updater.mjs')], { cwd: home, env: { ...process.env, COMMANDER_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        let out = ''; c.stdout.on('data', (b) => { out += b; }); c.stderr.on('data', (b) => { out += b; });
        const t = setTimeout(() => { try { c.kill(); } catch {} }, 5 * 60000);
        c.on('close', (code) => { clearTimeout(t); log(`auto update: updater exit ${code}: ${out.trim().split('\n').pop()}`); resolve(); });
        c.on('error', () => { clearTimeout(t); resolve(); });
      });
    } finally { try { fs.closeSync(fd); } catch {} fs.rmSync(lock, { force: true }); }
  };
  const hours = Math.min(Math.max(Number(readCfg().updateCheckHours) || 4, 1), 24);
  const first = setTimeout(() => { tick().catch(() => {}); }, (60 + Math.floor(Math.random() * 120)) * 1000); first.unref();
  const every = setInterval(() => { tick().catch(() => {}); }, hours * 3600000); every.unref();
  return { tick };
}
