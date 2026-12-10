// Local launcher test: live swap, probation commit, rollback with handshake replay.
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os';
import { spawn } from 'node:child_process'; import readline from 'node:readline';
const root = path.resolve(new URL('../..', import.meta.url).pathname);
const H = fs.mkdtempSync(path.join(os.tmpdir(), 'wmcl-'));
fs.mkdirSync(path.join(H, 'app/mcp'), { recursive: true });
for (const f of ['server.mjs', 'core.mjs', 'http.mjs', 'notify.mjs', 'announce.mjs', 'prochelper.mjs', 'recycle.mjs', 'secrets.mjs']) fs.copyFileSync(path.join(root, 'mcp', f), path.join(H, 'app/mcp', f));
fs.writeFileSync(path.join(H, 'app/mcp/package.json'), '{"type":"module"}');
fs.copyFileSync(path.join(root, 'portable/run_local.mjs'), path.join(H, 'run_local.mjs'));
fs.copyFileSync(path.join(root, 'portable/updater.mjs'), path.join(H, 'updater.mjs'));
fs.writeFileSync(path.join(H, 'commander.config.json'), JSON.stringify({ allowRoots: ['*'], denyDefaults: false, dataDir: path.join(H, 'data') }));
const stage = (v, good) => { const d = path.join(H, 'core/versions', v, 'mcp'); fs.mkdirSync(d, { recursive: true });
  if (good) { for (const f of ['server.mjs', 'core.mjs', 'http.mjs', 'notify.mjs', 'announce.mjs', 'prochelper.mjs', 'recycle.mjs', 'secrets.mjs']) fs.copyFileSync(path.join(root, 'mcp', f), path.join(d, f)); fs.writeFileSync(path.join(d, 'package.json'), '{"type":"module"}'); }
  else fs.writeFileSync(path.join(d, 'server.mjs'), 'process.exit(3)\n'); };
const setState = (o) => fs.writeFileSync(path.join(H, 'core/state.json'), JSON.stringify({ current: null, previous: null, pending: null, bad: [], ...o }));
const st = () => JSON.parse(fs.readFileSync(path.join(H, 'core/state.json'), 'utf8'));
let fail = 0; const ok = (c, m) => { console.log((c ? '  ok  ' : ' FAIL ') + m); if (!c) fail++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const env = { ...process.env, COMMANDER_HOME: H, COMMANDER_HEALTH_MS: '3000', COMMANDER_COMMIT_MS: '4000', COMMANDER_POLL_MS: '300' };
function run() {
  const p = spawn(process.execPath, [path.join(H, 'run_local.mjs')], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  const q = new Map(); readline.createInterface({ input: p.stdout }).on('line', (l) => { const o = JSON.parse(l); q.get(o.id)?.(o); });
  let n = 0;
  const call = (method, params) => new Promise((res, rej) => { const id = ++n; q.set(id, res); p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); setTimeout(() => rej(new Error('timeout ' + method)), 8000); });
  return { p, call, note: (m) => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: m }) + '\n') };
}
const tool = (c) => c.call('tools/call', { name: 'commander_list', arguments: { session: 't', path: H } });
fs.mkdirSync(path.join(H, 'core'), { recursive: true });
// 1) bad pending core -> rollback, client keeps working without re-initialize
stage('9.9.9', false); setState({ pending: '9.9.9' });
let c = run();
await c.call('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } }); c.note('notifications/initialized');
await sleep(1500);
let r = await tool(c); ok(!r.error && r.result, 'after bad core: tools still answer (fallback to built-in)');
ok(st().bad.includes('9.9.9') && st().pending === null, 'bad core marked bad, pending cleared');
// 2) good core staged while running -> live swap + commit
stage('9.9.8', true); setState({ ...st(), pending: '9.9.8' });
await sleep(1200);
r = await tool(c); ok(!r.error && r.result, 'after live swap: tools answer without restarting the client');
await sleep(5500);
ok(st().current === '9.9.8' && st().pending === null, 'good core committed as current: ' + JSON.stringify(st()));
c.p.kill();
// 3) good core pending when the launcher itself starts (client restart) -> probation still runs and commits
stage('9.9.7', true); stage('9.9.9b', true); setState({ current: '9.9.8', previous: null, pending: '9.9.9b', bad: [] });
c = run();
await sleep(500);
await c.call('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } }); c.note('notifications/initialized');
r = await tool(c); ok(!r.error && r.result, 'pending core at launcher start: tools answer');
await sleep(5500);
ok(st().current === '9.9.9b' && st().pending === null, 'pending core at launcher start is committed: ' + JSON.stringify(st()));
c.p.kill();
console.log(fail ? `FAILED ${fail}` : 'ALL OK'); fs.rmSync(H, { recursive: true, force: true }); process.exit(fail ? 1 : 0);
