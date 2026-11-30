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

export const RELAY_VERSION = '1.0.0';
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

export function startRelay({ here, log = console.log, WebSocketImpl = globalThis.WebSocket }) {
  const read = (f) => { try { return fs.readFileSync(path.join(here, f), 'utf8').trim(); } catch { return ''; } };
  const id = read('hub.device'); const key = read('hub.key'); const commanderKey = read('commander.key');
  if (!id || !key) { log('relay: hub.device / hub.key not found, relay is off'); return null; }
  let port = 8787; try { port = Number(JSON.parse(fs.readFileSync(path.join(here, 'commander.config.json'), 'utf8')).httpPort) || 8787; } catch { /* default */ }
  // hub address: env COMMANDER_HUB_URL or the file hub.url next to hub.device (no address is built into the code)
  const base = process.env.COMMANDER_HUB_URL || read('hub.url');
  if (!/^wss:\/\//.test(base)) { log('relay: hub.url not found (wss://...), relay is off'); return null; }
  let stopped = false; let delay = 3000; let timer = null; let ws = null;
  const connect = () => {
    if (stopped) return;
    const started = Date.now();
    try { ws = new WebSocketImpl(connectUrl(base, id, key)); } catch (e) { log(`relay: connect error ${e.message}`); return later(started); }
    ws.onopen = () => {
      log(`relay: connected as ${id}`);
      ws.send(JSON.stringify({ t: 'hello', version: RELAY_VERSION, host: process.env.COMPUTERNAME || '' }));
      clearInterval(timer); timer = setInterval(() => { try { ws.send('{"t":"ping"}'); } catch { /* closed */ } }, 30000);
    };
    ws.onmessage = async (ev) => {
      let m; try { m = JSON.parse(String(ev.data)); } catch { return; }
      if (m.t === 'rpc' && m.id) { const res = await handleRpc(m, { port, commanderKey }); try { ws.send(JSON.stringify(res)); } catch { /* closed */ } }
    };
    ws.onclose = () => { clearInterval(timer); log('relay: disconnected'); later(started); };
    ws.onerror = () => { /* close follows */ };
  };
  const later = (started) => {
    if (stopped) return;
    delay = Date.now() - started > 60000 ? 3000 : Math.min(delay * 2, 60000);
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
