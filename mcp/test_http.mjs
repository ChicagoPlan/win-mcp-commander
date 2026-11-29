// HTTP 전송 시험: 키 검사, JSON-RPC 처리, 알림 202, 잘못된 요청.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cmdr-http-'));
const root = path.join(tmp, 'root'); fs.mkdirSync(root);
const cfg = path.join(tmp, 'c.json');
fs.writeFileSync(cfg, JSON.stringify({ allowRoots: [root], dataDir: path.join(tmp, 'data') }));
const KEY = 'k'.repeat(32); const PORT = 18787;
let pass = 0; let fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log('  ok  ' + n); } else { fail++; console.log('  FAIL ' + n + ' ' + x); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 키가 없으면 시작을 거부해야 한다
const noKey = spawn('node', [path.join(here, 'server.mjs'), '--http'], { env: { ...process.env, COMMANDER_CONFIG: cfg } });
const code = await new Promise((r) => noKey.on('exit', r));
ok('키 없으면 HTTP 모드 시작 거부', code === 1);

const srv = spawn('node', [path.join(here, 'server.mjs'), '--http'], { env: { ...process.env, COMMANDER_CONFIG: cfg, COMMANDER_HTTP_KEY: KEY, COMMANDER_HTTP_PORT: String(PORT) } });
let err = ''; srv.stderr.on('data', (d) => { err += d; });
for (let i = 0; i < 50 && !err.includes('HTTP 127.0.0.1'); i++) await sleep(100);
const call = (body, key = KEY, p = '/mcp', method = 'POST') => fetch(`http://127.0.0.1:${PORT}${p}`, { method, headers: { 'content-type': 'application/json', ...(key ? { 'x-commander-key': key } : {}) }, body: method === 'POST' ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined });

let r = await call({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, null);
ok('키 없으면 401', r.status === 401);
r = await call({ jsonrpc: '2.0', id: 1, method: 'initialize' }, 'wrong');
ok('틀린 키면 401', r.status === 401);
r = await call({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
let j = await r.json();
ok('initialize 응답', r.status === 200 && j.result.serverInfo.name === 'Win_MCP_Commander');
r = await call({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
j = await r.json();
ok('도구 17개', j.result.tools.length === 17);
r = await call({ jsonrpc: '2.0', method: 'notifications/initialized' });
ok('알림은 202', r.status === 202);
r = await call([{ jsonrpc: '2.0', id: 3, method: 'ping' }, { jsonrpc: '2.0', id: 4, method: 'tools/list' }]);
j = await r.json();
ok('배열 요청 처리', Array.isArray(j) && j.length === 2);
r = await call('{깨진 json');
ok('깨진 JSON은 400', r.status === 400);
r = await call(null, KEY, '/mcp', 'GET');
ok('GET /mcp는 405', r.status === 405);
r = await call(null, KEY, '/nope', 'POST');
ok('다른 경로는 404', r.status === 404);
r = await call({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'commander_list', arguments: { session: 's', path: path.join(tmp, 'outside') } } });
j = await r.json();
ok('허용 폴더 밖 목록은 거부', j.result.isError === true);
r = await fetch(`http://127.0.0.1:${PORT}/health`, { headers: { 'x-commander-key': KEY } });
ok('/health', (await r.json()).ok === true);

srv.kill();
console.log(`\n결과: 통과 ${pass} / 실패 ${fail}`);
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
