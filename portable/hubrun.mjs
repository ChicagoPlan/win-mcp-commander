// Win_MCP_Commander hub runner: the hub-only way to make a PC reachable from the gateway hub.
// Lives in <local edition folder>\hub\ (so the local edition's own protection covers it). It starts the local edition's
// core in HTTP mode on 127.0.0.1 (random per-PC key kept in commander.key, port in commander.config.json) and runs the
// relay next to it. No tunnel, no inbound port reachable from outside, no change to the local edition itself.
//   COMMANDER_HOME        -> this hub folder (hub.device, hub.key, commander.key, commander.config.json, logs\)
//   COMMANDER_LOCAL_HOME  -> the local edition folder (node, app\mcp, core\state.json, commander.config.json = folder rules)
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startRelay } from './relay.mjs';

export const HUB_PORT = 18787;

// Core file to run: the committed core of the local edition if there is one, else its built-in core.
export function pickCore(localHome) {
  const builtin = path.join(localHome, 'app', 'mcp', 'server.mjs');
  try {
    const st = JSON.parse(fs.readFileSync(path.join(localHome, 'core', 'state.json'), 'utf8'));
    if (st && st.current) {
      const f = path.join(localHome, 'core', 'versions', String(st.current), 'mcp', 'server.mjs');
      if (!/^[0-9A-Za-z._-]+$/.test(String(st.current))) return builtin;
      if (fs.existsSync(f)) return f;
    }
  } catch { /* no state: built-in */ }
  return builtin;
}

export function startHub({ here, localHome, nodeBin = process.execPath, log = console.log, relay = startRelay, coreFile = null, watchMs = 30000 }) {
  const read = (f) => { try { return fs.readFileSync(path.join(here, f), 'utf8').trim(); } catch { return ''; } };
  const key = read('commander.key');
  if (key.length < 24) { log('hub: commander.key missing or too short, nothing started'); return null; }
  let port = HUB_PORT; try { port = Number(JSON.parse(fs.readFileSync(path.join(here, 'commander.config.json'), 'utf8')).httpPort) || HUB_PORT; } catch { /* default */ }
  const cfgPath = path.join(localHome, 'commander.config.json');
  let stopping = false; let child = null; let delay = 3000; let running = null;
  const launch = () => {
    if (stopping) return;
    const file = coreFile || pickCore(localHome);
    running = file;
    const started = Date.now();
    const c = spawn(nodeBin, [file, '--http'], {
      env: { ...process.env, COMMANDER_CONFIG: cfgPath, COMMANDER_HTTP_KEY: key, COMMANDER_HTTP_PORT: String(port), COMMANDER_PROTECT_HOME: localHome },
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    child = c; log(`hub: core started (pid ${c.pid}, ${path.basename(path.dirname(path.dirname(file)))})`);
    const tee = (b) => { for (const l of String(b).split(/\r?\n/)) if (l.trim()) log('core: ' + l.trim()); };
    c.stdout.on('data', tee); c.stderr.on('data', tee);
    c.on('error', (e) => log('hub: core error ' + e.message));
    c.on('exit', (code) => {
      if (stopping) return;
      const planned = delay === 1000;
      delay = delay === 1000 ? 1000 : (Date.now() - started > 60000 ? 3000 : Math.min(delay * 2, 60000));
      log(`hub: core exited (${code}), restart in ${Math.round(delay / 1000)}s`);
      setTimeout(launch, delay);
      if (planned) delay = 3000;
    });
  };
  launch();
  // Follow core updates: when the local edition commits a new core (core/state.json "current"), restart the HTTP core on it.
  // The exit handler above relaunches with pickCore(), so phone/hub requests use the same core as the Claude app.
  const watch = coreFile ? null : setInterval(() => {
    if (stopping || !child || !running) return;
    const want = pickCore(localHome);
    if (want !== running) { log(`hub: core update ${path.basename(path.dirname(path.dirname(running)))} -> ${path.basename(path.dirname(path.dirname(want)))}, restarting`); running = want; delay = 1000; try { child.kill(); } catch { /* gone */ } }
  }, watchMs);
  const r = relay({ here, log });
  return { stop: () => { stopping = true; if (watch) clearInterval(watch); try { r && r.stop(); } catch { /* closed */ } try { child && child.kill(); } catch { /* gone */ } } };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const here = process.env.COMMANDER_HOME || path.dirname(fileURLToPath(import.meta.url));
  const localHome = process.env.COMMANDER_LOCAL_HOME || path.dirname(here);
  fs.mkdirSync(path.join(here, 'logs'), { recursive: true });
  const logFile = path.join(here, 'logs', 'relay.log');
  const log = (m) => { try { if (fs.existsSync(logFile) && fs.statSync(logFile).size > 500_000) fs.renameSync(logFile, logFile + '.old'); fs.appendFileSync(logFile, `[${new Date().toISOString().replace('T', ' ').slice(0, 19)}] ${m}\n`); } catch { /* ignore */ } };
  const h = startHub({ here, localHome, log });
  if (!h) setInterval(() => {}, 1 << 30); // stay quiet instead of being restarted in a loop
  process.on('exit', () => { try { h && h.stop(); } catch { /* ignore */ } });
}
