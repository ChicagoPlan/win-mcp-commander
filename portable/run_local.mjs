// Win_MCP_Commander local launcher (the "shell") for Claude Desktop (stdio).
// Claude Desktop starts THIS file. It starts the real server ("core") as a child and relays the
// JSON-RPC lines both ways. Because the shell owns the child, a verified core update (updater.mjs)
// is swapped in live: no Claude Desktop restart and no PC reboot. A new core runs on probation;
// if it does not answer or exits, it is marked bad and the previous core is restored automatically.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadState, saveState } from './updater.mjs';

const here = process.env.COMMANDER_HOME || path.dirname(fileURLToPath(import.meta.url));
const cfgPath = process.env.COMMANDER_CONFIG || path.join(here, 'commander.config.json');
const nodeBin = process.env.COMMANDER_NODE || process.execPath;
const HEALTH_MS = Number(process.env.COMMANDER_HEALTH_MS) || 20000;
const COMMIT_MS = Number(process.env.COMMANDER_COMMIT_MS) || 45000;
const POLL_MS = Number(process.env.COMMANDER_POLL_MS) || 3000;
const logDir = path.join(here, 'logs'); fs.mkdirSync(logDir, { recursive: true });
const logFile = path.join(logDir, 'run_local.log');
const log = (m) => { try { if (fs.existsSync(logFile) && fs.statSync(logFile).size > 1e6) fs.renameSync(logFile, logFile + '.old'); fs.appendFileSync(logFile, `[${new Date().toISOString().replace('T', ' ').slice(0, 19)}] ${m}\n`); } catch {} };

const builtin = path.join(here, 'app', 'mcp', 'server.mjs');
const coreFile = (v) => path.join(here, 'core', 'versions', v, 'mcp', 'server.mjs');
function pick() {
  const st = loadState(here);
  if (st.pending && !st.bad.includes(st.pending) && fs.existsSync(coreFile(st.pending))) return { ver: st.pending, probation: true, file: coreFile(st.pending) };
  if (st.current && fs.existsSync(coreFile(st.current))) return { ver: st.current, probation: false, file: coreFile(st.current) };
  return { ver: null, probation: false, file: builtin };
}
function prune(st) {
  const keep = new Set([st.current, st.previous, st.pending].filter(Boolean));
  try { for (const n of fs.readdirSync(path.join(here, 'core', 'versions'))) if (!keep.has(n)) fs.rmSync(path.join(here, 'core', 'versions', n), { recursive: true, force: true }); } catch {}
}
function commit(v) { const st = loadState(here); if (st.pending === v) st.pending = null; if (st.current !== v) { st.previous = st.current; st.current = v; } saveState(here, st); log(`core ${v}: confirmed, now current`); prune(st); }
function markBad(v, why) { const st = loadState(here); if (!st.bad.includes(v)) st.bad.push(v); if (st.pending === v) st.pending = null; saveState(here, st); log(`core ${v}: ROLLBACK (${why})`); prune(st); }

// ---- client side state (what a restarted child needs to be brought up to date) ----
const handshake = [];          // initialize + notifications/initialized lines, replayed to a new child
const inflight = new Map();    // id -> line, requests not yet answered
let child = null, cur = null, stopping = false, swapping = false;
const PROBE = '__wmc_probe';

function start() {
  cur = pick();
  const c = spawn(nodeBin, [cur.file], { env: { ...process.env, COMMANDER_CONFIG: cfgPath, COMMANDER_PROTECT_HOME: here }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const s = { c, ...cur, t0: Date.now(), healthy: false, done: false, replaying: new Set(), timer: null };
  child = s; log(`core ${cur.ver || 'built-in'} started (pid ${c.pid}${cur.probation ? ', probation' : ''})`);
  c.stdin.on('error', () => {}); c.stderr.on('data', (b) => log('core: ' + String(b).trim()));
  readline.createInterface({ input: c.stdout }).on('line', (line) => {
    if (s !== child) return;
    let id; try { id = JSON.parse(line).id; } catch {}
    if (id === PROBE) { s.healthy = true; return; }
    if (typeof id === 'string' && s.replaying.has(id)) { s.replaying.delete(id); return; } // answer to a replayed handshake
    if (id !== undefined) inflight.delete(id);
    process.stdout.write(line + '\n');
  });
  c.on('exit', (code) => {
    clearInterval(s.timer);
    if (s !== child || stopping) return;
    if (s.probation && !s.done) { s.done = true; markBad(s.ver, `exited (${code}) during probation`); }
    else log(`core exited (${code}), restarting`);
    restart();
  });
  // bring a fresh child to the same protocol state, then re-send unanswered requests
  let n = 0;
  for (const h of handshake) {
    let o; try { o = JSON.parse(h); } catch { continue; }
    if (o.id !== undefined && inflight.has(o.id)) continue; // not answered yet: re-sent below with its real id
    if (o.id !== undefined) { const id = `__wmc_hs${n++}`; s.replaying.add(id); o.id = id; c.stdin.write(JSON.stringify(o) + '\n'); } else c.stdin.write(h + '\n');
  }
  for (const l of inflight.values()) c.stdin.write(l + '\n');
  if (handshake.length) beginProbation(s);
}
// Starts the probation check of a new core. It needs the client handshake first, so a core that is picked
// when the launcher itself starts (Claude Desktop restart) begins probation when the handshake arrives.
// (Before 0.4.1 that case never started the check, so the core stayed "pending" forever.)
function beginProbation(s) {
  if (!s || !s.probation || s.done || s.timer) return;
  s.t0 = Date.now();
  try { s.c.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: PROBE, method: 'ping' }) + '\n'); } catch {}
  s.timer = setInterval(() => {
    if (s.done) return;
    const up = Date.now() - s.t0;
    if (!s.healthy && up >= HEALTH_MS) { s.done = true; markBad(s.ver, 'no answer in time'); try { s.c.kill(); } catch {} }
    else if (s.healthy && up >= COMMIT_MS) { s.done = true; commit(s.ver); }
  }, 1000);
}
function restart() { setTimeout(() => { if (!stopping) start(); }, 300); }

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  let o; try { o = JSON.parse(line); } catch { o = null; }
  if (o) {
    if (o.method === 'initialize' || o.method === 'notifications/initialized') handshake.push(line);
    if (o.id !== undefined && o.method) inflight.set(o.id, line);
  }
  try { child.c.stdin.write(line + '\n'); } catch {}
  if (o && o.method === 'notifications/initialized') beginProbation(child);
});
process.stdin.on('end', () => shutdown());

// Live swap when updater.mjs has staged a new core (only between requests).
setInterval(() => {
  if (stopping || !child || swapping || inflight.size) return;
  const st = loadState(here);
  if (st.pending && !st.bad.includes(st.pending) && st.pending !== child.ver) {
    log(`core ${st.pending}: pending update found, switching`);
    swapping = true; const old = child; child = null; clearInterval(old.timer);
    try { old.c.kill(); } catch {}
    start(); swapping = false;
  }
}, POLL_MS).unref();

function shutdown() { if (stopping) return; stopping = true; try { child && child.c.kill(); } catch {} setTimeout(() => process.exit(0), 200); }
process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
log(`local launcher start (home ${here})`);
start();
