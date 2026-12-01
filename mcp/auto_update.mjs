// Automatic updates: the core checks for a newer signed release by itself (no "Check for updates" click, no per-PC work).
// It only decides WHEN; downloading, signature check and staging stay in the shell's updater.mjs, and the launcher
// switches cores with its probation check and automatic rollback.
// commander.config.json (all optional):
//   "autoUpdate": true|false              default true
//   "updateDelayMin": 0                   install a release only when it is at least this old (canary PC 0, others 60)
//   "updateQuietHours": ["09:00-15:30"]   local-time windows (Mon-Fri) in which nothing is installed (e.g. trading PC)
//   "updateCheckHours": 12                backup check interval (normally the hub tells the PC when a release is out)
//   "alsoUpdateHomes": ["C:\\AI\\..."]   other install folders on this PC to update in the same pass (dt001: remote + local)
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

let current = null;
// Called when the hub says a release is out (JSON-RPC notification "commander/update_available"): check right away.
export function kick() { if (current) { current.tick().catch(() => {}); return true; } return false; }

export function startAutoUpdate({ home, cfgPath, log = () => {} }) {
  if (!home || !fs.existsSync(path.join(home, 'updater.mjs'))) return null;
  const readCfg = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return {}; } };
  let retry = null;
  const later = (min) => { if (retry) clearTimeout(retry); retry = setTimeout(() => { retry = null; tick().catch(() => {}); }, Math.min(Math.max(min, 1), 24 * 60) * 60000); retry.unref(); };
  const one = async (h, cfg) => {
    if (cfg.autoUpdate === false || !fs.existsSync(path.join(h, 'updater.mjs'))) return null;
    const lockDir = path.join(h, 'data'); const lock = path.join(lockDir, 'auto_update.lock');
    try { fs.mkdirSync(lockDir, { recursive: true }); const st = fs.statSync(lock); if (Date.now() - st.mtimeMs < 30 * 60000) return null; fs.rmSync(lock, { force: true }); } catch { /* no lock */ }
    let fd; try { fd = fs.openSync(lock, 'wx'); } catch { return null; }
    try {
      const base = String(cfg.updateBase || DEFAULT_BASE).replace(/\/+$/, '');
      if (!/^https:\/\//i.test(base)) return null;
      let m; try { const r = await fetch(base + '/manifest.json', { signal: AbortSignal.timeout(30000), redirect: 'follow' }); if (!r.ok) return null; m = await r.json(); } catch { return null; }
      const d = decide(m, cfg, currentCore(h));
      const wait = /waits (\d+) min/.exec(d.reason);
      if (wait) return Number(wait[1]);
      if (d.reason === 'quiet hours') return 30;
      if (!d.install) return null;
      log(`auto update (${h}): ${d.reason}`);
      await new Promise((resolve) => {
        const c = spawn(process.execPath, [path.join(h, 'updater.mjs')], { cwd: h, env: { ...process.env, COMMANDER_HOME: h }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        let out = ''; c.stdout.on('data', (b) => { out += b; }); c.stderr.on('data', (b) => { out += b; });
        const t = setTimeout(() => { try { c.kill(); } catch {} }, 5 * 60000);
        c.on('close', (code) => { clearTimeout(t); log(`auto update (${h}): updater exit ${code}: ${out.trim().split('\n').pop()}`); resolve(); });
        c.on('error', () => { clearTimeout(t); resolve(); });
      });
      return null;
    } finally { try { fs.closeSync(fd); } catch {} fs.rmSync(lock, { force: true }); }
  };
  const tick = async () => {
    const cfg = readCfg(cfgPath);
    const homes = [home, ...(Array.isArray(cfg.alsoUpdateHomes) ? cfg.alsoUpdateHomes.map(String) : [])];
    let soonest = null;
    for (const h of [...new Set(homes)]) {
      const hc = h === home ? cfg : readCfg(path.join(h, 'commander.config.json'));
      const w = await one(h, hc).catch(() => null);
      if (w !== null && (soonest === null || w < soonest)) soonest = w;
    }
    if (soonest !== null) later(soonest + 1); // a release that must wait (delay / quiet hours): come back when it may install
  };
  const hours = Math.min(Math.max(Number(readCfg(cfgPath).updateCheckHours) || 12, 1), 48);
  const first = setTimeout(() => { tick().catch(() => {}); }, (60 + Math.floor(Math.random() * 120)) * 1000); first.unref();
  const every = setInterval(() => { tick().catch(() => {}); }, hours * 3600000); every.unref();
  current = { tick };
  return current;
}
