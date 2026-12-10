import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createCore } from './core.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cmdr-'));
const root = path.join(tmp, '허용 폴더');           // 공백+한글 경로도 견디는지
const outside = path.join(tmp, 'outside');
const data = path.join(tmp, 'data');
const trashDir = path.join(tmp, 'trash');
// fake Windows Recycle Bin for tests: moves the item into a folder and remembers it
const binOf = (dir) => { const got = []; const fn = async (paths) => paths.map((p) => { const d = path.join(dir, String(got.length) + '_' + path.basename(p)); fs.mkdirSync(dir, { recursive: true }); fs.renameSync(p, d); got.push({ p, d }); return { path: p, ok: true, via: 'recycle-bin' }; }); fn.got = got; return fn; };
const bin = binOf(trashDir);
for (const d of [root, outside]) fs.mkdirSync(d, { recursive: true });
const w = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); return p; };
const sh = {
  hello: w(path.join(root, 'hello.sh'), 'echo hello "$1"\n'),
  sleep: w(path.join(root, 'sleep.sh'), 'sleep ${1:-30}\n'),
  nap1: w(path.join(root, 'nap1.sh'), 'sleep 1\necho done\n'),
  busy: w(path.join(root, 'busy.sh'), 'i=0\nwhile :; do i=$((i+1)); done\n'),
  evil: w(path.join(outside, 'evil.sh'), 'echo bad\n'),
};
const core = createCore({ allowRoots: [root], denyDefaults: false, dataDir: data, allowedExt: ['.sh'], sampleMs: 200, minSpanSec: 1, recycle: bin });

let pass = 0; let fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log('  ok  ' + name); } else { fail++; console.log('  FAIL ' + name + ' ' + extra); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 8000, step = 100) { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await sleep(step); } return false; }
const S = 'AGV 도면 자동화'; const S2 = '다른 세션';

console.log('[1] 허용 폴더 검사');
ok('허용 폴더 밖 실행 거부', core.run(S, { script: sh.evil }).ok === false);
ok('.. 경로 거부', core.run(S, { script: root + '/../outside/evil.sh' }).ok === false);
ok('session 없으면 거부', core.run('', { script: sh.hello }).ok === false);
ok('허용 폴더 자체는 삭제 대상 아님', core._strictUnder(root) === false && core._underRoot(root) === true);

console.log('[2] 실행 + 결과 + 한글 인자');
let r = core.run(S, { script: sh.hello, args: '"세션 확인_ABC"' });
ok('run은 즉시 job_id 반환', r.ok && r.job_id && r.state === 'running');
await until(() => core.status(S, r.job_id).state === 'done');
let st = core.status(S, r.job_id);
ok('정상 종료 exit 0', st.state === 'done' && st.exit_code === 0, JSON.stringify(st));
ok('stdout에 인자(띄어쓰기/한글) 그대로', fs.readFileSync(st.stdout, 'utf8').includes('hello 세션 확인_ABC'));
const tj = core.tail({ session: S, job_id: r.job_id });
ok('tail by job_id reads protected stdout', tj.ok && tj.text.includes('hello 세션 확인_ABC'), JSON.stringify(tj));
ok('read by job_id works', core.read(S, { job_id: r.job_id }).text.includes('hello'));
ok('job_id of another session refused', core.tail({ session: 'other', job_id: r.job_id }).ok === false);
ok('direct protected path still refused', core.tail({ session: S, path: st.stdout }).ok === false);
const wr = await core.waitResult(S, r.job_id, 5, 5);
ok('waitResult returns finished compact result', wr.ok && wr.finished === true && wr.exit_code === 0 && wr.stdout_tail.includes('hello 세션 확인_ABC'), JSON.stringify(wr));
const r2 = core.run(S, { script: sh.hello, args: '"wait test"' });
const wr2 = await core.waitResult(S, r2.job_id, 10, 5);
ok('run+wait finishes within wait', wr2.finished === true && wr2.stdout_tail.includes('wait test'), JSON.stringify(wr2));
ok('result.json 기록', fs.existsSync(path.join(data, 'results', r.job_id, 'result.json')));

console.log('[3] 동시 실행 / 자원 잠금');
const a = core.run(S, { script: sh.nap1, lock: 'inventor' });
const b = core.run(S, { script: sh.nap1, lock: 'inventor' });
const c = core.run(S, { script: sh.nap1, lock: 'excel' });
const d = core.run(S, { script: sh.nap1 });
await sleep(300);
ok('같은 lock 두 번째는 대기', core.status(S, b.job_id).state === 'queued' && core.status(S, b.job_id).verdict.startsWith('waiting'));
ok('다른 lock / lock 없음은 동시에 실행', core.status(S, c.job_id).state === 'running' && core.status(S, d.job_id).state === 'running' && core.status(S, a.job_id).state === 'running');
await until(() => core.status(S, b.job_id).state === 'done', 6000);
const sa = core.status(S, a.job_id); const sb = core.status(S, b.job_id);
ok('대기하던 작업이 앞 작업 종료 후 자동 시작', sb.state === 'done' && sb.started >= sa.ended);
ok('같은 lock은 겹치지 않음', sb.started >= sa.ended, `${sa.ended} / ${sb.started}`);

console.log('[4] 세션 격리');
const e = core.run(S, { script: sh.sleep, args: '30' });
ok('다른 세션 조회 거부', core.status(S2, e.job_id).ok === false);
ok('다른 세션 종료 거부', core.kill(S2, e.job_id, true).ok === false);
ok('내 작업 목록에 포함', core.jobList(S).jobs.some((j) => j.job_id === e.job_id));
ok('다른 세션 목록에는 없음', !core.jobList(S2).jobs.some((j) => j.job_id === e.job_id));

console.log('[5] 판정(멈춤 의심 vs 정상 지연)');
const stall = core.run(S, { script: sh.sleep, args: '30', stall_sec: 1 });
const busy = core.run(S, { script: sh.busy, stall_sec: 1 });
await sleep(3200);
const vs = core.status(S, stall.job_id); const vb = core.status(S, busy.job_id);
ok('잠자는 작업 = 멈춤 의심', vs.verdict === 'suspected stall', JSON.stringify(vs.evidence));
ok('CPU 쓰는 작업 = 정상 지연', vb.verdict === 'normal delay (in progress)', JSON.stringify(vb.evidence) + ' cpu60=' + vb.cpu_delta_60s);
ok('근거(evidence)가 함께 나옴', Array.isArray(vs.evidence) && vs.evidence.length >= 2);

console.log('[6] 강제 종료');
const pidsBefore = [...core.status(S, e.job_id).processes.map((p) => p.pid)];
ok('종료 전: 자식 프로세스까지 추적(sh + sleep)', pidsBefore.length >= 2, JSON.stringify(pidsBefore));
ok('confirmed 없으면 거부', core.kill(S, e.job_id, undefined).ok === false);
const k = core.kill(S, e.job_id, true);
await until(() => core.status(S, e.job_id).state === 'killed');
ok('종료됨(killed)', core.status(S, e.job_id).state === 'killed' && k.killed.length >= 2, JSON.stringify(k));
await sleep(200);
const state = (p) => { try { const t = fs.readFileSync(`/proc/${p}/stat`, 'utf8'); return t.slice(t.lastIndexOf(')') + 2, t.lastIndexOf(')') + 3); } catch { return 'gone'; } };
const alive = pidsBefore.filter((p) => !['gone', 'Z'].includes(state(p)));
console.log('     (종료 후 상태: ' + pidsBefore.map((p) => p + '=' + state(p)).join(', ') + ')');
ok('자식 프로세스까지 실제로 사라짐', alive.length === 0, 'alive=' + alive);
core.kill(S, stall.job_id, true); core.kill(S, busy.job_id, true);
const q1 = core.run(S, { script: sh.sleep, args: '30', lock: 'x' });
const q2 = core.run(S, { script: sh.nap1, lock: 'x' });
ok('대기 작업 취소', core.kill(S, q2.job_id, true).cancelled_queued === true && core.status(S, q2.job_id).state === 'killed');
core.kill(S, q1.job_id, true);

console.log('[7] 삭제(윈도우 휴지통)/이동/이름 변경');
const f1 = w(path.join(root, '임시', 'a.txt'), 'A');
const f2 = w(path.join(root, '임시', 'b.txt'), 'B');
ok('trash: 확인 없으면 거부', (await core.trash(S, { path: f1 })).ok === false && fs.existsSync(f1));
ok('trash: 허용 폴더 밖 거부', (await core.trash(S, { path: path.join(outside, 'evil.sh'), confirmed: true })).ok === false);
ok('trash: 허용 폴더 자체 거부', (await core.trash(S, { path: root, confirmed: true })).ok === false);
const t = await core.trash(S, { paths: [f1, f2], confirmed: true, confirm_note: '보스 확인: 임시 정리' });
ok('trash 성공: 원본 사라지고 휴지통으로', t.ok && !fs.existsSync(f1) && !fs.existsSync(f2) && bin.got.length === 2 && t.items.every((i) => i.via === 'recycle-bin'), JSON.stringify(t));
ok('자체 휴지통 도구(복원·목록)는 없음', core.restore === undefined && core.trashList === undefined);
{ const failBin = async (paths) => paths.map((p, i) => (i === 0 ? { path: p, ok: false, error: 'Recycle Bin is nearly full' } : { path: p, ok: true, via: 'recycle-bin' }));
  const cf = createCore({ allowRoots: [root], denyDefaults: false, dataDir: path.join(tmp, 'fdata'), recycle: failBin });
  const a1 = w(path.join(root, '실패', 'x.txt'), 'x'); const a2 = w(path.join(root, '실패', 'y.txt'), 'y');
  const r = await cf.trash(S, { paths: [a1, a2], confirmed: true });
  ok('휴지통에 못 넣으면 실패로 보고(영구 삭제 없음)', r.ok === false && r.items[0].ok === false && /nearly full/.test(r.items[0].error) && r.items[1].ok === true);
  const cp = createCore({ allowRoots: [root], denyDefaults: false, dataDir: path.join(tmp, 'pdata') });
  ok('윈도우가 아니면 삭제 거부(파일 그대로)', (await cp.trash(S, { path: a1, confirmed: true })).ok === false && fs.existsSync(a1)); }
w(f1, 'A'); w(f2, 'B');
const mv = core.move(S, { src: f1, dst: path.join(root, '이동', 'a2.txt'), confirmed: true });
ok('move 성공(새 폴더 자동 생성)', mv.ok && fs.existsSync(path.join(root, '이동', 'a2.txt')) && !fs.existsSync(f1));
ok('move: 대상이 있으면 덮어쓰지 않음', core.move(S, { src: f2, dst: path.join(root, '이동', 'a2.txt'), confirmed: true }).ok === false);
ok('move: 폴더를 자기 안으로 거부', core.move(S, { src: path.join(root, '이동'), dst: path.join(root, '이동', '하위', 'x'), confirmed: true }).ok === false);
ok('move: 확인 없으면 거부', core.move(S, { src: f2, dst: path.join(root, 'z.txt') }).ok === false);
const rn = core.rename(S, { path: path.join(root, '이동', 'a2.txt'), new_name: 'a3.txt', confirmed: true });
ok('rename 성공', rn.ok && fs.existsSync(path.join(root, '이동', 'a3.txt')));
ok('rename: 경로 구분자 포함 이름 거부', core.rename(S, { path: path.join(root, '이동', 'a3.txt'), new_name: '../x.txt', confirmed: true }).ok === false);
ok('rename: 확인 없으면 거부', core.rename(S, { path: path.join(root, '이동', 'a3.txt'), new_name: 'q.txt' }).ok === false);

console.log('[8] list / tail');
const ls = core.list({ path: root, sort: 'time', recurse: true });
ok('list 재귀 + 최근순', ls.ok && ls.total >= 5);
ok('list 허용 폴더 밖 거부', core.list({ path: outside }).ok === false);
const big = w(path.join(root, 'log.txt'), Array.from({ length: 1000 }, (_, i) => '줄 ' + i).join('\n'));
const tl = core.tail({ path: big, lines: 3 });
ok('tail 끝 3줄(한글)', tl.ok && tl.text === '줄 997\n줄 998\n줄 999', tl.text);
ok('tail 허용 폴더 밖 거부', core.tail({ path: sh.evil }).ok === false);


console.log('[10] 경로 정책: 모든 드라이브 허용 + 차단 목록 (차단이 우선)');
const secret = path.join(tmp, 'secret'); const secretFile = w(path.join(secret, 'keys.txt'), 'top secret\n');
const open2 = path.join(tmp, 'open'); const openFile = w(path.join(open2, 'a.txt'), 'hello\n');
const pol = createCore({ allowRoots: ['*'], denyRoots: [secret], denyDefaults: false, dataDir: path.join(tmp, 'poldata'), allowedExt: ['.sh'], sampleMs: 200, minSpanSec: 1, recycle: binOf(path.join(tmp, 'poltrash')) });
ok('allowRoots ["*"]: 어느 폴더든 목록 허용', pol.list({ path: open2 }).ok === true && pol.list({ path: root }).ok === true);
ok('차단 폴더: list 거부 + 이유 표시', (() => { const r = pol.list({ path: secret }); return r.ok === false && /Protected path/.test(r.error); })());
ok('차단 폴더 안 파일: tail 거부', pol.tail({ path: secretFile }).ok === false);
ok('차단 폴더 안 스크립트 실행 거부', pol.run(S, { script: w(path.join(secret, 'x.sh'), 'echo hi\n') }).ok === false);
ok('허용 폴더의 스크립트는 실행 허용', pol.run(S, { script: sh.hello, args: 'x' }).ok === true);
ok('상대 경로 거부', pol.list({ path: 'open' }).ok === false);
ok('.. 로 차단 폴더 우회 거부', pol.list({ path: path.join(open2, '..', 'secret') }).ok === false);
ok('차단 폴더는 이름 대소문자 달라도 거부', process.platform === 'win32' ? pol._isProtected(secret.toUpperCase()) : true);
ok('차단 폴더를 포함한 상위 폴더는 삭제/이동 대상 아님', pol._strictUnder(tmp) === false && pol._underRoot(tmp) === true);
ok('드라이브 루트는 삭제/이동 대상 아님', pol._strictUnder(path.parse(tmp).root) === false);
ok('차단 폴더를 포함하지 않는 폴더는 삭제 허용(확인 필요)', pol._strictUnder(open2) === true && (await pol.trash(S, { path: open2, confirmed: false })).ok === false);
let linked = false;
try { fs.symlinkSync(secret, path.join(open2, 'link_to_secret'), 'junction'); linked = true; } catch { /* no permission */ }
ok('링크로 차단 폴더 우회 거부', !linked || pol.list({ path: path.join(open2, 'link_to_secret') }).ok === false);
ok('commander.key 이름은 어디서든 차단', pol._isProtected(path.join(open2, 'commander.key')) === true && pol._isProtected(path.join(open2, 'x', 'tunnel.token')) === true);
const noDef = createCore({ allowRoots: ['*'], denyDefaults: false, dataDir: path.join(tmp, 'nd'), allowedExt: ['.sh'] });
const withDef = createCore({ allowRoots: ['*'], dataDir: path.join(tmp, 'wd'), allowedExt: ['.sh'] });
const sysDir = process.platform === 'win32' ? (process.env.SystemRoot || 'C:\\Windows') : '/etc';
ok('기본 차단 목록이 시스템 폴더를 막음', withDef._isProtected(sysDir) === true && noDef._isProtected(sysDir) === false, sysDir);
ok('allowRoots 없이도 기본은 모든 드라이브 허용', createCore({ dataDir: path.join(tmp, 'nr'), denyDefaults: false })._underRoot(open2) === true);
ok('목록 방식(allowRoots 지정)에서도 차단이 우선', (() => { const c = createCore({ allowRoots: [tmp], denyRoots: [secret], denyDefaults: false, dataDir: path.join(tmp, 'ld') }); return c._underRoot(openFile) === true && c._underRoot(secretFile) === false; })());
ok('프로그램 설치 폴더(protectedPaths)는 항상 차단', (() => { const c = createCore({ allowRoots: ['*'], protectedPaths: [open2], denyDefaults: false, dataDir: path.join(tmp, 'pp') }); return c._underRoot(openFile) === false; })());

console.log('[9] 실제 MCP(stdio) 통신');
const cfgFile = path.join(tmp, 'cfg.json');
fs.writeFileSync(cfgFile, JSON.stringify({ allowRoots: [root], denyDefaults: false, dataDir: path.join(tmp, 'data2'), allowedExt: ['.sh'] }));
const srv = spawn('node', [path.join(path.dirname(new URL(import.meta.url).pathname), 'server.mjs')], { env: { ...process.env, COMMANDER_CONFIG: cfgFile }, stdio: ['pipe', 'pipe', 'pipe'] });
const replies = new Map(); let buf = '';
srv.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); try { const m = JSON.parse(line); replies.set(m.id, m); } catch { ok('stdout에는 JSON만 나옴', false, line); } } });
const rpc = (id, method, params) => srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
await until(() => replies.has(1));
ok('initialize 응답 + 요청한 protocolVersion 그대로', replies.get(1).result.protocolVersion === '2025-06-18' && replies.get(1).result.serverInfo.name === 'Win_MCP_Commander');
srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
rpc(2, 'tools/list', {});
await until(() => replies.has(2));
const names = replies.get(2).result.tools.map((x) => x.name);
ok('도구 16개 노출(복원·휴지통 목록 없음, 비밀값 넣기 포함)', names.length === 16 && names.includes('commander_secret_put') && !names.includes('commander_restore') && !names.includes('commander_trash_list') && names.includes('commander_notify') && names.includes('commander_run') && names.includes('commander_write') && !names.includes('commander_approvals'), names.join());
ok('모든 도구에 session 필수', replies.get(2).result.tools.filter((x) => x.name !== 'commander_screenshot' || true).every((x) => x.inputSchema.required.includes('session')));
rpc(3, 'tools/call', { name: 'commander_run', arguments: { session: S, script: sh.hello, args: 'mcp' } });
await until(() => replies.has(3));
const jid = JSON.parse(replies.get(3).result.content[0].text).job_id;
ok('tools/call run → job_id', !!jid && replies.get(3).result.isError === false);
await sleep(600);
rpc(4, 'tools/call', { name: 'commander_status', arguments: { session: S, job_id: jid } });
await until(() => replies.has(4));
ok('tools/call status → done', JSON.parse(replies.get(4).result.content[0].text).state === 'done');
rpc(5, 'tools/call', { name: 'commander_trash', arguments: { session: S, path: path.join(root, 'log.txt') } });
await until(() => replies.has(5));
ok('확인 없는 삭제는 isError로 거부', replies.get(5).result.isError === true && fs.existsSync(path.join(root, 'log.txt')));
rpc(6, 'bogus/method', {});
await until(() => replies.has(6));
ok('모르는 메서드는 -32601', replies.get(6).error.code === -32601);
srv.stdin.end();

console.log('[11] 파일 도구 (금지 폴더 밖은 전부 허용, 삭제·이동·이름변경·종료만 확인)');
{
  const wr = path.join(tmp, 'work'); const ar = path.join(tmp, 'adata'); fs.mkdirSync(wr, { recursive: true });
  const abin = binOf(path.join(tmp, 'atrash')); const c = createCore({ allowRoots: ['*'], denyDefaults: false, dataDir: ar, recycle: abin });
  const f1 = path.join(wr, 'a.txt');
  ok('새 파일 쓰기는 확인 없이', (await c.write(S, { path: f1, content: 'hello\n' })).ok === true && fs.readFileSync(f1, 'utf8') === 'hello\n');
  ok('create는 기존 파일을 덮어쓰지 않음', (await c.write(S, { path: f1, content: 'y' })).ok === false && fs.readFileSync(f1, 'utf8') === 'hello\n');
  const ow = await c.write(S, { path: f1, content: 'new', mode: 'overwrite' });
  ok('overwrite: 확인 없이, 옛 파일은 윈도우 휴지통으로', ow.ok === true && fs.readFileSync(f1, 'utf8') === 'new' && ow.old_file && ow.old_file.via === 'recycle-bin' && fs.readFileSync(abin.got[abin.got.length - 1].d, 'utf8') === 'hello\n');
  { const cr = createCore({ allowRoots: ['*'], denyDefaults: false, dataDir: path.join(tmp, 'rdata'), recycle: async (ps) => ps.map((p) => ({ path: p, ok: false, error: 'file is in use' })) });
    const r = await cr.write(S, { path: f1, content: 'LOST?', mode: 'overwrite' });
    ok('옛 파일을 휴지통에 못 넣으면 덮어쓰기 거부(내용 그대로)', r.ok === false && /Overwrite refused/.test(r.error) && fs.readFileSync(f1, 'utf8') === 'new');
    let called = 0; const cg = createCore({ allowRoots: ['*'], denyDefaults: false, dataDir: path.join(tmp, 'gdata'), isCloudDrive: async () => true, recycle: async (ps) => { called++; return ps.map((p) => ({ path: p, ok: false })); } });
    const g = await cg.write(S, { path: f1, content: 'drive', mode: 'overwrite' });
    ok('구글 드라이브에서는 버전 기록에 맡기고 바로 덮어씀', g.ok === true && called === 0 && g.old_file.via === 'google-drive-version-history' && fs.readFileSync(f1, 'utf8') === 'drive');
    w(f1, 'new'); }
  ok('append', (await c.write(S, { path: f1, content: '+', mode: 'append' })).ok === true && fs.readFileSync(f1, 'utf8') === 'new+');
  ok('read', c.read(S, { path: f1 }).text === 'new+' && c.read(S, { path: f1, offset: 1, length: 2 }).text === 'ew');
  ok('utf8bom + crlf', await (async () => { const p = path.join(wr, 'k.bat'); const r = await c.write(S, { path: p, content: '한글\nx', encoding: 'utf8bom', eol: 'crlf' }); const b = fs.readFileSync(p); return r.ok === true && r.action === 'write_exec' && b[0] === 0xef && b.toString('utf8').includes('\r\n'); })());
  ok('예약 이름(CON) 거부', (await c.write(S, { path: path.join(wr, 'con.txt'), content: 'x' })).ok === false);
  ok('__KEY__ 파일은 읽기/쓰기 모두 차단', (await c.write(S, { path: path.join(wr, '__KEY__a.txt'), content: 'x' })).ok === false && c.read(S, { path: w(path.join(wr, '__KEY__b.txt'), 's') }).ok === false);
  ok('mkdir 확인 없이 + 이미 있으면 그대로 성공', c.mkdir(S, { path: path.join(wr, 'sub', 'deep') }).created === true && c.mkdir(S, { path: path.join(wr, 'sub', 'deep') }).created === false);
  const cpSrc = w(path.join(wr, 'src', 'f.txt'), '0123456789ABCDEF');
  ok('copy 확인 없이', c.copy(S, { src: cpSrc, dst: path.join(wr, 'dst', 'f.txt') }).ok === true && fs.readFileSync(path.join(wr, 'dst', 'f.txt'), 'utf8') === '0123456789ABCDEF');
  ok('copy: 대상이 있으면 덮어쓰지 않음', c.copy(S, { src: cpSrc, dst: path.join(wr, 'dst', 'f.txt') }).ok === false);
  w(path.join(wr, 'dirsrc', 'sub', 'ok.txt'), 'ok'); w(path.join(wr, 'dirsrc', 'commander.key'), 'SECRET'); w(path.join(wr, 'dirsrc', '__KEY__x.txt'), 'SECRET');
  const cd = c.copy(S, { src: path.join(wr, 'dirsrc'), dst: path.join(wr, 'dircopy') });
  ok('폴더 복사: 보호 항목은 복사되지 않음', cd.ok === true && fs.existsSync(path.join(wr, 'dircopy', 'sub', 'ok.txt')) && !fs.existsSync(path.join(wr, 'dircopy', 'commander.key')) && !fs.existsSync(path.join(wr, 'dircopy', '__KEY__x.txt')));
  ok('폴더를 자기 안으로 복사 거부', c.copy(S, { src: path.join(wr, 'dirsrc'), dst: path.join(wr, 'dirsrc', 'in') }).ok === false);
  ok('삭제(휴지통)는 확인 필요', (await c.trash(S, { path: f1 })).status === 'needs_approval' && fs.existsSync(f1));
  ok('삭제는 confirmed=true면 윈도우 휴지통으로', (await c.trash(S, { path: f1, confirmed: true })).ok === true && !fs.existsSync(f1));
  ok('hub.key 이름은 보호', c.read(S, { path: w(path.join(wr, 'hub.key'), 'k') }).ok === false);
  const f2 = w(path.join(wr, 'm.txt'), 'm');
  ok('이동·이름변경은 확인 필요', c.rename(S, { path: f2, new_name: 'b.txt' }).status === 'needs_approval' && c.move(S, { src: f2, dst: path.join(wr, 'm2.txt') }).status === 'needs_approval');
  ok('rename: 예약 이름 거부', c.rename(S, { path: f2, new_name: 'NUL', confirmed: true }).ok === false);
  ok('데이터 폴더(금지 영역)에는 쓰기 불가', (await c.write(S, { path: path.join(ar, 'x.txt'), content: 'x' })).ok === false);
  const logTxt = fs.readFileSync(path.join(ar, 'approvals-log.jsonl'), 'utf8');
  ok('활동 기록에 done/needs_approval/confirmed 기록', /"outcome":"done"/.test(logTxt) && /"outcome":"needs_approval"/.test(logTxt) && /"outcome":"confirmed"/.test(logTxt));
  const cb = createCore({ allowRoots: ['*'], denyDefaults: false, denyRoots: [path.join(wr, 'blocked')], dataDir: path.join(tmp, 'adata2') });
  ok('금지 폴더는 쓰기·읽기·복사 모두 거부', (await cb.write(S, { path: path.join(wr, 'blocked', 'z.txt'), content: 'z' })).ok === false && cb.read(S, { path: w(path.join(wr, 'blocked', 's.txt'), 's') }).ok === false && cb.copy(S, { src: cpSrc, dst: path.join(wr, 'blocked', 'c.txt') }).ok === false);
}


console.log('[알림] notify 모듈');
{
  const { createNotifier } = await import('./notify.mjs');
  const calls = [];
  const okFetch = async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200 }; };
  const badFetch = async () => { throw new Error('connect failed https://api.telegram.org/botSECRET-TOKEN-123/sendMessage'); };
  const tokFile = path.join(tmp, '__KEY__tg.txt'); fs.writeFileSync(tokFile, '﻿SECRET-TOKEN-123\n');
  const hookFile = path.join(tmp, '__KEY__hook.txt'); fs.writeFileSync(hookFile, 'https://hooks.example.com/SECRET-HOOK-999');

  ok('설정 없으면 안내 오류', (await createNotifier(undefined).send('x')).ok === false);
  ok('알 수 없는 종류 거부', (await createNotifier({ type: 'foo' }, { fetch: okFetch }).send('x')).ok === false);
  const nt = createNotifier({ type: 'ntfy', topic: 'my topic/1' }, { fetch: okFetch });
  const r1 = await nt.send('hello\nworld', { title: 'T' });
  ok('ntfy 전송: 주소·제목·본문(줄바꿈 제거)', r1.ok && calls.at(-1).url === 'https://ntfy.sh/my%20topic%2F1' && calls.at(-1).init.headers.Title === 'T' && calls.at(-1).init.body === 'hello world');
  const tg = createNotifier({ type: 'telegram', token_file: tokFile, chat_id: 42 }, { fetch: okFetch });
  const r2 = await tg.send('hi');
  ok('telegram 전송: 파일에서 토큰(BOM 제거), chat_id 문자열', r2.ok && calls.at(-1).url === 'https://api.telegram.org/botSECRET-TOKEN-123/sendMessage' && JSON.parse(calls.at(-1).init.body).chat_id === '42');
  ok('결과·설정 요약에 토큰이 없음', !JSON.stringify(r2).includes('SECRET') && !JSON.stringify(tg.describe()).includes('SECRET') && tg.describe().token_set === true);
  const tgBad = await createNotifier({ type: 'telegram', token_file: tokFile, chat_id: 1 }, { fetch: badFetch }).send('hi');
  ok('전송 실패 시 오류 문구에서 토큰 가림', tgBad.ok === false && !tgBad.error.includes('SECRET-TOKEN-123') && tgBad.error.includes('***'));
  ok('telegram 토큰/채팅 누락 거부', (await createNotifier({ type: 'telegram', chat_id: 1 }, { fetch: okFetch }).send('x')).ok === false && (await createNotifier({ type: 'telegram', token: 'abcd1234' }, { fetch: okFetch }).send('x')).ok === false);
  const wh = createNotifier({ type: 'webhook', url_file: hookFile }, { fetch: okFetch });
  const r3 = await wh.send('done', { title: 'Job' });
  const wb = JSON.parse(calls.at(-1).init.body);
  ok('webhook: Slack(text)·Discord(content) 둘 다 담음', r3.ok && calls.at(-1).url.endsWith('SECRET-HOOK-999') && wb.text === 'Job: done' && wb.content === 'Job: done' && !JSON.stringify(wh.describe()).includes('SECRET'));
  ok('HTTP 오류 응답은 실패로 처리', (await createNotifier({ type: 'ntfy', topic: 't' }, { fetch: async () => ({ ok: false, status: 403 }) }).send('x')).ok === false);
  ok('문구 200자 제한', (await (async () => { await nt.send('a'.repeat(500)); return calls.at(-1).init.body.length; })()) === 200);
  let ran = null;
  const ts = createNotifier({ type: 'toast' }, { platform: 'win32', run: (cmd, args, env) => { ran = { cmd, env }; return { status: 0 }; } });
  const r4 = await ts.send('hi "quote" $(x)', { title: 'Tt' });
  ok('toast: 문구는 환경변수로만 전달(스크립트에 삽입 안 함)', r4.ok && ran.cmd === 'powershell.exe' && ran.env.WMC_TEXT === 'hi "quote" $(x)' && ran.env.WMC_TITLE === 'Tt');
  ok('toast: Windows 아니면 거부', (await createNotifier({ type: 'toast' }, { platform: 'linux' }).send('x')).ok === false);
}

console.log('[알림] core 연동');
{
  const sent = [];
  const fake = { send: async (t, o) => { sent.push({ t, o }); return { ok: true }; }, describe: () => ({ enabled: true, type: 'fake' }) };
  const cn = createCore({ allowRoots: [root], denyDefaults: false, dataDir: path.join(tmp, 'ndata'), allowedExt: ['.sh'], sampleMs: 100, minSpanSec: 1, blockedCheckMs: 500, notifier: fake });
  ok('commander_notify: text 없으면 거부', (await cn.notify(S, {})).ok === false);
  ok('commander_notify: info는 보내지 않음', (await cn.notify(S, { info: true })).type === 'fake' && sent.length === 0);
  ok('commander_notify: test 전송', (await cn.notify(S, { test: true })).ok && sent.length === 1);
  ok('commander_notify: 세션 필수', (await cn.notify('', { text: 'x' })).ok === false);
  const j1 = cn.run(S, { script: sh.nap1, notify: 'finish' });
  ok('notify=finish: 종료 시 1회 알림(경로 없음)', await until(() => sent.length === 2, 6000) && /정상 종료 · 소요 \d+초$/.test(sent[1].t) && !sent[1].t.includes(root));
  const before = sent.length;
  const j2 = cn.run(S, { script: sh.nap1 });
  await sleep(2200);
  ok('notify 미지정이면 알림 없음', sent.length === before);
  const j3 = cn.run(S, { script: sh.sleep, args: '30', notify: 'blocked', stall_sec: 1 });
  ok('notify=blocked: 멈춘 작업은 1회만 알림', await until(() => sent.some((x) => /경과$/.test(x.t)), 9000, 200));
  await sleep(1500);
  ok('정체 알림은 같은 작업에 반복하지 않음', sent.filter((x) => /경과$/.test(x.t)).length === 1);
  cn.kill(S, j3.job_id, true);
  const nl = fs.readFileSync(path.join(tmp, 'ndata', 'approvals-log.jsonl'), 'utf8');
  ok('notify 호출은 활동 기록에 남음', /"action":"notify"/.test(nl));
}

for (const j of core.jobList(S).jobs) if (j.state === 'running') core.kill(S, j.job_id, true);
await sleep(300);
console.log(`\n결과: 통과 ${pass} / 실패 ${fail}`);
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
