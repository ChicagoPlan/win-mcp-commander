// hubrun tests: picks the committed core, starts the real core in HTTP mode with the per-PC key, relay is started next to it.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { pickCore, pickTarget, startHub, takeLock, releaseLock, ownFiles, LOCK_FRESH_MS } from '../hubrun.mjs';
let pass = 0; let fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log('  ok  ' + n); } else { fail++; console.log('  FAIL ' + n + ' ' + (x ? JSON.stringify(x) : '')); } };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-'));
const local = path.join(tmp, 'local'); const hub = path.join(local, 'hub');
fs.mkdirSync(path.join(local, 'app', 'mcp'), { recursive: true }); fs.mkdirSync(hub, { recursive: true });
for (const f of ['server.mjs', 'core.mjs', 'http.mjs', 'notify.mjs', 'announce.mjs', 'prochelper.mjs', 'recycle.mjs', 'secrets.mjs']) fs.copyFileSync(path.join('mcp', f), path.join(local, 'app', 'mcp', f));
fs.writeFileSync(path.join(local, 'app', 'mcp', 'package.json'), '{"type":"module"}');
fs.writeFileSync(path.join(local, 'commander.config.json'), JSON.stringify({ allowRoots: [tmp], denyRoots: [], dataDir: path.join(local, 'data') }));

console.log('[1] 코어 선택');
ok('상태 파일 없으면 내장 코어', pickCore(local) === path.join(local, 'app', 'mcp', 'server.mjs'));
fs.mkdirSync(path.join(local, 'core', 'versions', '0.9.0', 'mcp'), { recursive: true });
fs.writeFileSync(path.join(local, 'core', 'versions', '0.9.0', 'mcp', 'server.mjs'), '//x');
fs.writeFileSync(path.join(local, 'core', 'state.json'), JSON.stringify({ current: '0.9.0' }));
ok('확정된 코어가 있으면 그것', pickCore(local).includes(path.join('versions', '0.9.0')));
fs.writeFileSync(path.join(local, 'core', 'state.json'), JSON.stringify({ current: '../../evil' }));
ok('이상한 버전 이름은 무시', pickCore(local) === path.join(local, 'app', 'mcp', 'server.mjs'));
fs.rmSync(path.join(local, 'core'), { recursive: true });

console.log('[1-2] 허브 프로그램은 PC 에 하나만(잠금), 자기 파일이 바뀌면 알아챔');
{ const t0 = 1000000;
  ok('처음 켜면 잠금을 잡음', takeLock(hub, { pid: 111, now: t0, alive: () => true }) === true);
  ok('살아 있는 다른 허브가 있으면 물러남', takeLock(hub, { pid: 222, now: t0 + 5000, alive: () => true }) === false);
  ok('자기 자신은 다시 잡음(30초마다 갱신)', takeLock(hub, { pid: 111, now: t0 + 30000, alive: () => true }) === true);
  ok('먼저 켜진 허브가 죽었으면 새 허브가 잡음', takeLock(hub, { pid: 222, now: t0 + 40000, alive: () => false }) === true);
  ok('잠금이 오래됐으면(갱신 멈춤) 새 허브가 잡음', takeLock(hub, { pid: 333, now: t0 + 40000 + LOCK_FRESH_MS + 1, alive: () => true }) === true);
  releaseLock(hub); ok('놓은 뒤에는 누구나 잡음', takeLock(hub, { pid: 444, now: t0, alive: () => true }) === true); releaseLock(hub);
  fs.writeFileSync(path.join(hub, 'relay.mjs'), 'a'); const f1 = ownFiles(hub);
  ok('파일이 없으면 표시', f1.includes('hubrun.mjs:-'));
  fs.writeFileSync(path.join(hub, 'relay.mjs'), 'abc'); ok('파일이 바뀌면 지문이 달라짐', ownFiles(hub) !== f1); fs.rmSync(path.join(hub, 'relay.mjs')); }

console.log('[2] 키 없으면 아무것도 시작하지 않음');
{ const logs = []; const r = startHub({ here: hub, localHome: local, log: (m) => logs.push(m), relay: () => { throw new Error('no'); } }); ok('시작 안 함', r === null && logs.join().includes('commander.key')); }

console.log('[3] 실제 코어를 HTTP로 시작, 릴레이도 함께');
const key = 'k'.repeat(40); const port = 18000 + Math.floor(Math.random() * 1000);
fs.writeFileSync(path.join(hub, 'commander.key'), key + '\n'); fs.writeFileSync(path.join(hub, 'commander.config.json'), JSON.stringify({ httpPort: port }));
let relayCalled = false; const logs = [];
const h = startHub({ here: hub, localHome: local, log: (m) => logs.push(m), relay: () => { relayCalled = true; return { stop() {} }; } });
ok('릴레이 시작 호출', relayCalled);
await new Promise((r) => setTimeout(r, 1500));
const call = (k) => fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-commander-key': k }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' });
const good = await call(key); const bad = await call('x'.repeat(40));
ok('맞는 키는 200과 도구 목록', good.status === 200 && (await good.text()).includes('commander_run'));
ok('틀린 키는 401', bad.status === 401);
h.stop(); await new Promise((r) => setTimeout(r, 300));

console.log('[4] 코어 업데이트를 따라가기');
{
  const v = path.join(local, 'core', 'versions', '0.9.1', 'mcp'); fs.mkdirSync(v, { recursive: true });
  for (const f of ['server.mjs', 'core.mjs', 'http.mjs', 'notify.mjs', 'announce.mjs', 'prochelper.mjs', 'recycle.mjs', 'secrets.mjs']) fs.copyFileSync(path.join('mcp', f), path.join(v, f));
  fs.writeFileSync(path.join(v, 'package.json'), '{"type":"module"}');
  const lg = []; const h2 = startHub({ here: hub, localHome: local, log: (m) => lg.push(m), relay: () => ({ stop() {} }), watchMs: 300 });
  await new Promise((r) => setTimeout(r, 1200));
  ok('처음엔 내장 코어', lg.some((m) => m.includes('core started') && m.includes('app')));
  fs.writeFileSync(path.join(local, 'core', 'state.json'), JSON.stringify({ current: '0.9.1' }));
  await new Promise((r) => setTimeout(r, 3500));
  ok('새 코어가 확정되면 다시 시작', lg.some((m) => m.includes('core update')) && lg.some((m) => m.includes('core started') && m.includes('0.9.1')), lg);
  const g2 = await call(key);
  ok('다시 시작한 코어도 응답', g2.status === 200);
  h2.stop(); await new Promise((r) => setTimeout(r, 300));
}

console.log('[5] Claude 앱이 꺼져 있어도 허브가 시험 중 코어를 확정 / 되돌림 (0.8.8)');
{
  fs.copyFileSync(path.join('portable', 'updater.mjs'), path.join(local, 'updater.mjs'));
  const mk = (ver, broken) => {
    const v = path.join(local, 'core', 'versions', ver, 'mcp'); fs.mkdirSync(v, { recursive: true });
    for (const f of ['server.mjs', 'core.mjs', 'http.mjs', 'notify.mjs', 'announce.mjs', 'prochelper.mjs', 'recycle.mjs', 'secrets.mjs']) fs.copyFileSync(path.join('mcp', f), path.join(v, f));
    fs.writeFileSync(path.join(v, 'package.json'), '{"type":"module"}');
    if (broken) fs.writeFileSync(path.join(v, 'server.mjs'), 'process.exit(3)\n');
  };
  const st = () => JSON.parse(fs.readFileSync(path.join(local, 'core', 'state.json'), 'utf8'));
  // good pending core
  mk('0.9.2', false);
  fs.writeFileSync(path.join(local, 'core', 'state.json'), JSON.stringify({ current: '0.9.1', previous: null, pending: '0.9.2', bad: [] }));
  ok('대상 선택: 시험 중 코어', pickTarget(local).probation === true && pickTarget(local).ver === '0.9.2');
  let lg = []; let h3 = startHub({ here: hub, localHome: local, log: (m) => lg.push(m), relay: () => ({ stop() {} }), watchMs: 300, healthMs: 4000, commitMs: 2500 });
  await new Promise((r) => setTimeout(r, 6000));
  ok('정상 코어는 확정', st().current === '0.9.2' && st().pending === null && st().previous === '0.9.1', st());
  ok('확정 기록', lg.some((m) => m.includes('0.9.2 confirmed')), lg);
  ok('확정 뒤에도 응답', (await call(key).catch(() => ({ status: 0 }))).status === 200, lg);
  h3.stop(); await new Promise((r) => setTimeout(r, 300));
  // broken pending core
  mk('0.9.3', true);
  fs.writeFileSync(path.join(local, 'core', 'state.json'), JSON.stringify({ current: '0.9.2', previous: '0.9.1', pending: '0.9.3', bad: [] }));
  lg = []; h3 = startHub({ here: hub, localHome: local, log: (m) => lg.push(m), relay: () => ({ stop() {} }), watchMs: 300, healthMs: 4000, commitMs: 2500 });
  await new Promise((r) => setTimeout(r, 6000));
  ok('고장 난 코어는 bad로, 확정 코어 유지', st().current === '0.9.2' && st().pending === null && st().bad.includes('0.9.3'), st());
  ok('확정 코어로 다시 시작해 응답', (await call(key).catch(() => ({ status: 0 }))).status === 200 && lg.some((m) => m.includes('ROLLBACK')), lg);
  h3.stop(); await new Promise((r) => setTimeout(r, 300));
  // the other side (Claude app launcher) already decided: the hub leaves it alone
  const u = await import('../updater.mjs');
  fs.writeFileSync(path.join(local, 'core', 'state.json'), JSON.stringify({ current: '0.9.2', previous: '0.9.1', pending: null, bad: [] }));
  ok('이미 확정된 것은 다시 확정 안 함', u.commitCore(local, '0.9.2') === false && st().previous === '0.9.1');
  ok('이미 확정된 것을 bad로 못 바꿈', u.markBadCore(local, '0.9.2') === false && !st().bad.includes('0.9.2'));
  fs.writeFileSync(path.join(local, 'core', 'state.json'), JSON.stringify({ current: '0.9.2', pending: null, bad: ['0.9.3'] }));
  ok('bad 코어는 시험 대상 아님', pickTarget(local).probation === false);
  mk('0.9.4', false);
  fs.writeFileSync(path.join(local, 'core', 'state.json'), JSON.stringify({ current: '0.9.2', pending: '0.9.4', bad: [] }));
  fs.writeFileSync(path.join(local, 'updater.mjs'), 'export const SHELL_VERSION = "0.4.1";\n'); // old shell: cannot decide
  ok('옛 셸(결정 기능 없음)에서는 허브가 시험하지 않음(무한 재시작 방지)', pickTarget(local).probation === false);
  fs.copyFileSync(path.join('portable', 'updater.mjs'), path.join(local, 'updater.mjs'));
  ok('새 셸이면 시험', pickTarget(local).probation === true);
}
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n결과: 통과 ${pass} / 실패 ${fail}`);
process.exit(fail ? 1 : 0);
