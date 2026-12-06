// Tests for the resident process helper (no PowerShell needed: spawn is replaced). Run: node test_prochelper.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createProcHelper, buildScript, treeFrom, procsFrom } from './prochelper.mjs';
import { createCore, posixPlatform } from './core.mjs';

let pass = 0; let fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log('  ok  ' + n); } else { fail++; console.log('  FAIL ' + n + ' ' + x); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 5000, step = 20) { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await sleep(step); } return false; }

function fakeSpawn() {
  const made = [];
  const fn = (cmd, args, opts) => { const c = new EventEmitter(); c.stdout = new PassThrough(); c.killed = false; c.kill = () => { c.killed = true; c.emit('exit', 0); }; c.cmd = cmd; c.args = args; c.opts = opts; made.push(c); return c; };
  fn.made = made; return fn;
}
const rows = [
  { pid: 10, ppid: 1, name: 'cmd', title: '', responding: true, cpu: 1.5, start: '' },
  { pid: 11, ppid: 10, name: 'node', title: '', responding: true, cpu: 2.5, start: '' },
  { pid: 12, ppid: 11, name: 'Inventor', title: '창 제목', responding: false, cpu: 9, start: '' },
  { pid: 99, ppid: 1, name: 'chrome', title: 'x', responding: true, cpu: 3, start: '' },
];

console.log('[읽기 변환]');
ok('treeFrom: 자식 프로세스를 모두 따라감', treeFrom(rows, 10).join() === '10,11,12');
ok('treeFrom: 스냅샷이 없으면 자기 자신만', treeFrom(null, 10).join() === '10');
ok('procsFrom: pid와 이름(대소문자 무시)으로 고름', procsFrom(rows, [11], ['inventor']).map((r) => r.pid).sort().join() === '11,12');
ok('procsFrom: 스냅샷 없으면 빈 목록', procsFrom(null, [1]).length === 0);

console.log('[상주 도우미]');
{
  const sp = fakeSpawn(); let t = 1000;
  const h = createProcHelper({ spawnFn: sp, idleMs: 60, staleMs: 500, now: () => t, parentPid: 4242 });
  ok('쓰는 곳이 없으면 아무것도 띄우지 않음', sp.made.length === 0 && h.latest() === null && !h.running());
  h.acquire(); h.acquire();
  ok('작업이 여럿이어도 PowerShell은 1개', sp.made.length === 1 && h.running());
  const c = sp.made[0];
  ok('창 없이(windowsHide) 띄움', c.opts.windowsHide === true && c.cmd === 'powershell.exe' && c.args.includes('-EncodedCommand') && c.args.includes('-NonInteractive'));
  const script = Buffer.from(c.args[c.args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le');
  ok('스크립트: 부모 프로세스 번호를 확인하고 없으면 스스로 끝냄', script.includes('$parent=4242') && script.includes('break'));
  ok('스크립트: 읽기 전용(네트워크·종료·삭제 명령 없음)', !/Invoke-WebRequest|Stop-Process|Remove-Item|taskkill|Invoke-Expression|DownloadString/i.test(script));
  ok('첫 스냅샷 전에는 null(새로 띄우지 않음)', h.latest() === null && sp.made.length === 1);
  c.stdout.write(JSON.stringify(rows) + '\n');
  ok('스냅샷을 받으면 읽을 수 있음', await until(() => h.latest() !== null) && h.latest().length === 4);
  t += 400; ok('신선한 동안은 반환', h.latest() !== null);
  t += 400; ok('오래되면 null(낡은 값으로 판단하지 않음)', h.latest() === null);
  c.stdout.write('{broken\n'); await sleep(30);
  ok('깨진 줄은 무시', sp.made.length === 1);
  h.release(); ok('하나 놓았을 때는 유지', h.running());
  h.release(); await sleep(150);
  ok('모두 놓고 잠시 뒤 도우미 종료', c.killed === true && !h.running());
  ok('종료 뒤 스냅샷 비움', h.latest() === null);
}
{
  const sp = fakeSpawn(); let t = 0;
  const h = createProcHelper({ spawnFn: sp, idleMs: 1000, now: () => t, maxRestartsPerMin: 3 });
  h.acquire();
  for (let i = 0; i < 5; i++) { const c = sp.made[sp.made.length - 1]; c.emit('exit', 1); await sleep(5); t += 1000; }
  ok('죽으면 다시 띄우되 1분에 3번까지', sp.made.length === 3, String(sp.made.length));
  h.stop();
}

console.log('[core 연동: 점검에 새 PowerShell 없음]');
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-'));
  const root = path.join(tmp, 'r'); fs.mkdirSync(root);
  const sh = path.join(root, 'sleep.sh'); fs.writeFileSync(sh, 'sleep 3\n');
  const sp = fakeSpawn();
  const helper = createProcHelper({ spawnFn: sp, idleMs: 50 });
  const platform = { ...posixPlatform, sampler: helper, tree: (pid) => treeFrom(helper.latest(), pid), procs: (p, n) => procsFrom(helper.latest(), p, n) };
  const core = createCore({ allowRoots: [root], denyDefaults: false, dataDir: path.join(tmp, 'd'), allowedExt: ['.sh'], sampleMs: 50, minSpanSec: 0, platform });
  const S = '자원관리';
  const before = sp.made.length;
  const r = core.run(S, { script: sh });
  await sleep(100);
  ok('작업 시작 때 도우미 1개만', r.ok && sp.made.length === before + 1);
  for (let i = 0; i < 5; i++) core.status(S, r.job_id);
  await sleep(300);
  ok('상태 확인·주기 점검을 여러 번 해도 새 PowerShell 없음', sp.made.length === before + 1);
  core.kill(S, r.job_id, true);
  ok('작업이 끝나고 잠시 뒤 도우미 종료', await until(() => !helper.running(), 3000));
  const idle = sp.made.length;
  core.status(S, r.job_id); core.jobList(S);
  ok('작업이 없을 때 상태 확인은 아무것도 띄우지 않음', sp.made.length === idle && !helper.running());
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n결과: 통과 ${pass} / 실패 ${fail}`);
process.exit(fail ? 1 : 0);
