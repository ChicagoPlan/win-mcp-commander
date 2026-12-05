// Win_MCP_Commander hub relay (runs next to the shell, supervised by run.mjs).
// The PC connects OUT to the gateway hub over a WebSocket and hands each JSON-RPC message to the local commander
// (127.0.0.1:<httpPort>/mcp). No inbound port, no tunnel. Secrets come from local files only (never from the zip or the command line):
//   hub.device  -> this PC's id, e.g. dt001
//   hub.key     -> this PC's device key (derived from the Worker secret HUB_KEY; written on the PC by the owner-approved setup action)
//   commander.key -> x-commander-key for the local server (same file the shell uses)
// Without hub.device and hub.key the relay does nothing.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const RELAY_VERSION = '1.2.0';
// Version written in the relay.mjs file on disk (may be newer than the running one until the hub runner restarts).
export function diskVersion(here) { try { const m = /RELAY_VERSION = '([^']+)'/.exec(fs.readFileSync(path.join(here, 'relay.mjs'), 'utf8')); return m ? m[1] : null; } catch { return null; } }
export const PING_MS = 30000;
export const DEAD_MS = 95000;    // no message from the hub for this long -> the connection is dead (e.g. after sleep), reconnect
export const CONNECT_MS = 20000; // a connection attempt that has not opened by then is abandoned and retried
const MAX_REPLY = 900 * 1024; // WebSocket messages are limited to 1 MiB

export const connectUrl = (base, id, key, ts = Math.floor(Date.now() / 1000)) => {
  const sig = crypto.createHmac('sha256', key).update(`connect.${id}.${ts}`).digest('base64url');
  return `${base}?device=${encodeURIComponent(id)}&ts=${ts}&sig=${sig}`;
};

// Handle one rpc message from the hub: forward to the local server, return the {t:'res'} message.
export async function handleRpc(m, { port, commanderKey, fetchImpl = fetch }) {
  try {
    const r = await fetchImpl(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-commander-key': commanderKey }, body: String(m.body || '') });
    const body = await r.text();
    if (Buffer.byteLength(body) > MAX_REPLY) {
      let id = null; try { id = JSON.parse(m.body).id ?? null; } catch { /* keep null */ }
      return { t: 'res', id: m.id, status: 200, body: JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: '응답이 너무 큽니다(900KB 초과). 결과를 파일로 저장해서 일부만 읽어 주세요.' } }) };
    }
    return { t: 'res', id: m.id, status: r.status, body };
  } catch {
    return { t: 'res', id: m.id, status: 502, body: JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'PC 안의 윈커맨드에 연결할 수 없습니다' } }) };
  }
}

export function startRelay({ here, log = console.log, info = () => ({}), WebSocketImpl = globalThis.WebSocket, pingMs = PING_MS, deadMs = DEAD_MS, connectMs = CONNECT_MS, firstDelayMs = 3000, maxDelayMs = 60000 }) {
  const read = (f) => { try { return fs.readFileSync(path.join(here, f), 'utf8').trim(); } catch { return ''; } };
  const id = read('hub.device'); const key = read('hub.key'); const commanderKey = read('commander.key');
  if (!id || !key) { log('relay: hub.device / hub.key not found, relay is off'); return null; }
  let port = 8787; try { port = Number(JSON.parse(fs.readFileSync(path.join(here, 'commander.config.json'), 'utf8')).httpPort) || 8787; } catch { /* default */ }
  // hub address: env COMMANDER_HUB_URL or the file hub.url next to hub.device (no address is built into the code)
  const base = process.env.COMMANDER_HUB_URL || read('hub.url');
  if (!/^wss:\/\//.test(base)) { log('relay: hub.url not found (wss://...), relay is off'); return null; }
  // Reconnect rules (1.1.0). Found 2026-12-04 on lt001: the relay stayed disconnected for 2.5 days while its process was alive.
  // With Node's built-in WebSocket a FAILED connection attempt fires only "error" (no "close"), and an attempt that stalls fires
  // nothing at all. So every attempt has exactly one end, whichever comes first: close, error, the connect time limit, or the
  // dead-connection check. Each end schedules exactly one retry.
  let stopped = false; let delay = firstDelayMs; let timer = null; let ws = null; let fails = 0;
  const stateFile = path.join(here, 'logs', 'relay.state.json');
  let lastWrite = 0;
  const writeState = (connected, lastSeen, force) => { // for the outside watchdog (kkobung agent). No keys, no addresses.
    if (!force && Date.now() - lastWrite < 30000) return; lastWrite = Date.now();
    try { fs.mkdirSync(path.dirname(stateFile), { recursive: true }); const tmp = stateFile + '.tmp'; fs.writeFileSync(tmp, JSON.stringify({ version: RELAY_VERSION, diskVersion: diskVersion(here), ...info(), pid: process.pid, connected, lastSeen, at: Date.now() })); fs.renameSync(tmp, stateFile); } catch { /* best effort */ }
  };
  const connect = () => {
    if (stopped) return;
    const started = Date.now();
    let done = false; let opened = false; let lastSeen = 0; let mine = null; let openTimer = null;
    const drop = (why, replaced = false) => {
      if (done) return; done = true; clearInterval(timer); clearTimeout(openTimer);
      if (mine) { mine.onopen = mine.onmessage = mine.onclose = mine.onerror = null; try { mine.close(); } catch { /* already closed */ } }
      if (opened) { fails = 0; log(`relay: disconnected${why ? ` (${why})` : ''}`); }
      else { fails++; if (fails === 1 || fails % 10 === 0) log(`relay: connect failed (${why || 'closed'}), attempt ${fails}`); }
      writeState(false, lastSeen, true);
      // "replaced": another relay of this device connected (two hub runners on one PC). Do not fight it: wait the longest delay.
      later(started, replaced);
    };
    try { mine = ws = new WebSocketImpl(connectUrl(base, id, key)); } catch (e) { fails++; if (fails === 1 || fails % 10 === 0) log(`relay: connect error ${e.message}`); return later(started, false); }
    openTimer = setTimeout(() => drop('no answer in time'), connectMs);
    mine.onopen = () => {
      opened = true; lastSeen = Date.now(); clearTimeout(openTimer);
      log(`relay: connected as ${id}`);
      try { mine.send(JSON.stringify({ t: 'hello', version: RELAY_VERSION, diskVersion: diskVersion(here), ...info(), host: process.env.COMPUTERNAME || '' })); } catch { return drop('send failed'); }
      writeState(true, lastSeen, true);
      clearInterval(timer); timer = setInterval(() => {
        if (Date.now() - lastSeen > deadMs) return drop('no reply from hub');
        try { mine.send('{"t":"ping"}'); } catch { drop('send failed'); }
      }, pingMs);
    };
    mine.onmessage = async (ev) => {
      lastSeen = Date.now(); writeState(true, lastSeen, false);
      let m; try { m = JSON.parse(String(ev.data)); } catch { return; }
      if (m.t === 'rpc' && m.id) { const res = await handleRpc(m, { port, commanderKey }); try { mine.send(JSON.stringify(res)); } catch { /* closed */ } }
    };
    mine.onclose = (ev) => drop('', !!(ev && ev.code === 1000 && ev.reason === 'replaced'));
    mine.onerror = () => drop('error'); // a failed attempt fires only "error"; do not wait for a "close" that never comes
  };
  const later = (started, replaced) => {
    if (stopped) return;
    delay = replaced ? maxDelayMs : (Date.now() - started > 60000 ? firstDelayMs : Math.min(delay * 2, maxDelayMs));
    setTimeout(connect, delay);
  };
  connect();
  return { stop: () => { stopped = true; clearInterval(timer); try { ws && ws.close(); } catch { /* closed */ } } };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const here = process.env.COMMANDER_HOME || path.dirname(fileURLToPath(import.meta.url));
  fs.mkdirSync(path.join(here, 'logs'), { recursive: true });
  const logFile = path.join(here, 'logs', 'relay.log');
  const log = (m) => { try { if (fs.existsSync(logFile) && fs.statSync(logFile).size > 500_000) fs.renameSync(logFile, logFile + '.old'); fs.appendFileSync(logFile, `[${new Date().toISOString().replace('T', ' ').slice(0, 19)}] ${m}\n`); } catch { /* ignore */ } };
  if (!startRelay({ here, log })) setInterval(() => {}, 1 << 30); // stay quiet instead of being restarted in a loop
}
