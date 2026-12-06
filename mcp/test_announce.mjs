// Tests for the pre-notice rule (announce.mjs + core.guard). Run: node test_announce.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCore } from './core.mjs';
import { createNotifier } from './notify.mjs';
import { deviceName, subjectOf, classOf } from './announce.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ann-'));
const root = path.join(tmp, '허용 폴더'); fs.mkdirSync(root, { recursive: true });
const marker = path.join(root, 'marker.txt');
const w = (p, s) => { fs.writeFileSync(p, s); return p; };
const sh = { touch: w(path.join(root, 'touch.sh'), `echo x > "${marker}"\n`), sleep: w(path.join(root, 'sleep.sh'), 'sleep ${1:-30}\n') };
let pass = 0; let fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log('  ok  ' + n); } else { fail++; console.log('  FAIL ' + n + ' ' + x); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 8000, step = 50) { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await sleep(step); } return false; }

function mk(extra = {}, notifierOpt = {}) {
  const sent = []; let id = 100;
  const fake = {
    describe: () => ({ enabled: notifierOpt.enabled !== false, type: 'fake' }),
    send: async (t, o) => { sent.push({ t, title: o && o.title, replyTo: o && o.replyTo, markerExists: fs.existsSync(marker) }); if (notifierOpt.fail) return { ok: false, error: 'down' }; return { ok: true, message_id: ++id }; },
  };
  const edits = [];
  if (notifierOpt.edit) fake.edit = async (mid, t, o) => { edits.push({ mid, t, title: o && o.title }); return notifierOpt.editFail ? { ok: false, error: 'gone' } : { ok: true }; };
  const core = createCore({ allowRoots: [root], denyDefaults: false, dataDir: path.join(tmp, 'd' + Math.random().toString(36).slice(2)), allowedExt: ['.sh'], sampleMs: 100, minSpanSec: 1, blockedCheckMs: 300, notifier: fake, deviceName: 'vm009', ...extra });
  return { core, sent, edits };
}
const S = '자원관리';
const okFetchStub = async () => ({ ok: true, json: async () => ({}) });
const call = (core, tool, a) => core.guard(a.session, tool, a, () => (tool === 'commander_write' ? core.write(a.session, a) : tool === 'commander_run' ? Promise.resolve(core.run(a.session, a)) : tool === 'commander_mkdir' ? core.mkdir(a.session, a) : tool === 'commander_tail' ? core.tail(a) : tool === 'commander_trash' ? core.trash(a.session, a) : Promise.resolve({ ok: true })));

console.log('[분류와 문구]');
ok('읽기 도구는 조용함', ['commander_list', 'commander_read', 'commander_tail', 'commander_status', 'commander_jobs', 'commander_notify'].every((t) => classOf(t) === 'silent'));
ok('바꾸는 도구와 화면 캡처 분류', classOf('commander_run') === 'mutate' && classOf('commander_write') === 'mutate' && classOf('commander_screenshot') === 'observe');
ok('이름은 파일명만(폴더 경로 없음)', subjectOf('commander_write', { path: 'C:\\AI\\monitor\\monitor.ps1' }) === 'monitor.ps1' && subjectOf('commander_run', { script: '/a/b/c.sh' }) === 'c.sh');
ok('label이 우선', subjectOf('commander_write', { path: 'x/y.ps1', label: '감시 스크립트' }) === '감시 스크립트');
ok('label에 경로가 섞여도 알림에는 안 나감', !/C:|AI|monitor/.test(subjectOf('commander_write', { path: 'x', label: 'C:\\AI\\monitor 만들기' })) && !/home|secret/.test(subjectOf('commander_write', { path: 'x', label: '/home/claude/secret.txt 쓰기' })) && !/abcdefghij/.test(subjectOf('commander_write', { path: 'x', label: '키 abcdefghijabcdefghijabcdefghijabcdefghij' })), subjectOf('commander_write', { path: 'x', label: 'C:\\AI\\monitor 만들기' }));
{
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-')); fs.mkdirSync(path.join(d, 'hub'));
  fs.writeFileSync(path.join(d, 'hub', 'hub.device'), 'vm001\n');
  ok('기기 이름: 설정 우선', deviceName({ cfg: { deviceName: 'dt001' }, env: { COMMANDER_PROTECT_HOME: d } }) === 'dt001');
  ok('기기 이름: hub.device에서 읽음', deviceName({ env: { COMMANDER_PROTECT_HOME: d }, host: () => 'X' }) === 'vm001');
  ok('기기 이름: 없으면 호스트 이름', deviceName({ env: {}, host: () => 'MyPC' }) === 'mypc');
  fs.rmSync(d, { recursive: true, force: true });
}

console.log('[시작 전 알림]');
{
  const { core, sent } = mk();
  const p = path.join(root, 'new_file.txt');
  const r = await call(core, 'commander_write', { session: S, path: p, content: 'hi', label: '시험 파일 쓰기' });
  ok('쓰기: 시작 전·끝 2건', r.ok && sent.length === 2);
  ok('시작 글: 제목 ⏳ 진행 중 · [기기] 세션 #태그', /^⏳ 진행 중 · \[vm009\] 자원관리 #[0-9a-f]{4}$/.test(sent[0].title), sent[0].title);
  ok('시작 글 본문: 작업종류: 설명 (창 없음)', sent[0].t === '파일 쓰기: 시험 파일 쓰기 (창 없음)', sent[0].t);
  ok('끝 글은 시작 글에 대한 답글', sent[1].replyTo === 101, String(sent[1].replyTo));
  const tag = sent[0].title.match(/#([0-9a-f]{4})/)[1];
  ok('끝 글 제목에 같은 짝 번호', sent[1].title === `✅ 완료 · [vm009] 자원관리 #${tag}`, sent[1].title);
  ok('끝 글 본문: 정상 종료 · 소요', /^파일 쓰기: 시험 파일 쓰기 · 정상 종료 · 소요 \d+초$/.test(sent[1].t), sent[1].t);
  ok('경로·폴더명이 알림에 없음', !sent.some((x) => x.t.includes(root) || x.t.includes('허용')));
  const n = sent.length;
  await call(core, 'commander_tail', { session: S, path: p });
  ok('읽기(tail)는 알림 없음', sent.length === n);
  const r2 = await call(core, 'commander_write', { session: S, path: p, content: 'again' });
  ok('실패한 쓰기는 끝 글에 "확인 필요"', r2.ok === false && sent.length === n + 2 && /확인 필요 · .*#/.test(sent[n + 1].title) && /실패/.test(sent[n + 1].t));
  ok('파일명만 쓰는 기본 설명', sent[n].t === '파일 쓰기: new_file.txt (창 없음)', sent[n].t);
  const n2 = sent.length;
  await call(core, 'commander_trash', { session: S, path: p, confirmed: false });
  ok('확인 안 받은 삭제는 알리지 않음', sent.length === n2);
}

console.log('[스크립트 실행: 알림 뒤에 시작, 끝은 답글]');
{
  const { core, sent } = mk();
  if (fs.existsSync(marker)) fs.rmSync(marker);
  const r = await call(core, 'commander_run', { session: S, script: sh.touch, label: '표식 만들기' });
  ok('실행 접수', r.ok && !!r.job_id);
  ok('끝 알림 도착', await until(() => sent.length === 2));
  ok('시작 알림을 보낼 때 스크립트는 아직 실행 전', sent[0].markerExists === false);
  ok('끝 알림은 답글+같은 짝 번호', sent[1].replyTo === 101 && sent[1].title.endsWith(sent[0].title.slice(-5)) && /정상 종료 · 소요/.test(sent[1].t), JSON.stringify(sent[1]));
  ok('스크립트는 실제로 실행됨', await until(() => fs.existsSync(marker)));
  const r2 = await call(core, 'commander_run', { session: S, script: path.join(tmp, 'none.sh') });
  ok('접수 거부된 실행은 "실행하지 못함" 끝 글(답글)', r2.ok === false && await until(() => sent.length === 4) && /실행하지 못함/.test(sent[3].t) && sent[3].replyTo === 103 && /확인 필요 · .*#/.test(sent[3].title), JSON.stringify(sent.slice(2)));
  const inj = await call(core, 'commander_run', { session: S, script: sh.touch, _pair: { tag: 'zzzz', startId: 5 } });
  ok('호출자가 보낸 _pair는 무시', inj.ok && await until(() => sent.length >= 6) && !sent.some((x) => /zzzz/.test(x.title)));
}

console.log('[멈춘 작업은 시작 글에 답글로 1회]');
{
  const { core, sent } = mk();
  const r = await call(core, 'commander_run', { session: S, script: sh.sleep, args: '30', stall_sec: 1, label: '긴 작업' });
  ok('멈춤 알림 1회, 답글', await until(() => sent.some((x) => /경과$/.test(x.t)), 9000, 100) && sent.find((x) => /경과$/.test(x.t)).replyTo === 101);
  await sleep(800);
  ok('같은 작업에 반복하지 않음', sent.filter((x) => /경과$/.test(x.t)).length === 1);
  core.kill(S, r.job_id, true);
  await sleep(300);
}

console.log('[시작 글을 고쳐 쓰기: 한눈에 보이는 진행 상태]');
{
  const { core, sent, edits } = mk({}, { edit: true });
  const p = path.join(root, 'edit_mode.txt');
  const r = await call(core, 'commander_write', { session: S, path: p, content: 'x', label: '상태 시험' });
  ok('성공: 새 알림은 시작 1건뿐(끝은 시작 글을 고침)', r.ok && sent.length === 1 && edits.length === 1, JSON.stringify({ sent: sent.length, edits: edits.length }));
  const tag = sent[0].title.match(/#([0-9a-f]{4})/)[1];
  ok('고친 글: 제목이 ✅ 완료 · … #같은 번호', edits[0].mid === 101 && edits[0].title === `✅ 완료 · [vm009] 자원관리 #${tag}`, edits[0].title);
  ok('고친 글: 본문에 정상 종료·소요', /^파일 쓰기: 상태 시험 · 정상 종료 · 소요 \d+초$/.test(edits[0].t), edits[0].t);
  const r2 = await call(core, 'commander_write', { session: S, path: p, content: 'again' });
  ok('실패: 시작 글을 ⚠️로 고치고 새 알림(답글)도 보냄', r2.ok === false && edits.length === 2 && /^⚠️ 확인 필요 · .*#/.test(edits[1].title) && sent.length === 3 && sent[2].replyTo === 102 && /^⚠️ /.test(sent[2].title) && /^위 글을 확인/.test(sent[2].t), JSON.stringify({ e: edits[1], s: sent[2] }));
  const j = await call(core, 'commander_run', { session: S, script: sh.touch, label: '실행 상태' });
  ok('실행 끝: 시작 글이 ✅로 바뀜(새 알림 없음)', j.ok && await until(() => edits.length === 3) && edits[2].mid === 104 && /^✅ /.test(edits[2].title) && sent.length === 4, JSON.stringify({ e: edits.length, s: sent.length }));
}
{
  const { core, sent, edits } = mk({}, { edit: true, editFail: true });
  const r = await call(core, 'commander_write', { session: S, path: path.join(root, 'edit_fail.txt'), content: 'x' });
  ok('고치기가 실패하면 답글로 대신 알림', r.ok && sent.length === 2 && sent[1].replyTo === 101 && /^✅ /.test(sent[1].title));
}

console.log('[실패 정책]');
{
  const { core, sent } = mk({}, { fail: true });
  const p = path.join(root, 'blocked.txt');
  const r = await call(core, 'commander_write', { session: S, path: p, content: 'x' });
  ok('시작 알림 실패하면 바꾸는 도구는 실행하지 않음', r.ok === false && /시작 전 알림/.test(r.error) && !fs.existsSync(p));
  const r2 = await call(core, 'commander_run', { session: S, script: sh.touch });
  ok('실행 도구도 멈춤', r2.ok === false);
  const r3 = await core.guard(S, 'commander_screenshot', { session: S }, async () => ({ ok: true, path: 'x.png' }));
  ok('화면 캡처는 계속하고 기록을 남김', r3.ok === true && /알림을 보내지 못했습니다/.test(r3.notice));
}
{
  const { core, sent } = mk({}, { enabled: false });
  const p = path.join(root, 'no_notify.txt');
  const r = await call(core, 'commander_write', { session: S, path: p, content: 'x' });
  ok('알림 설정이 없으면 강제하지 않음', r.ok === true && sent.length === 0);
}
{
  const { core, sent } = mk({ announce: false });
  const r = await call(core, 'commander_write', { session: S, path: path.join(root, 'off.txt'), content: 'x' });
  ok('announce:false면 끔', r.ok === true && sent.length === 0);
}

console.log('[텔레그램: 번호 받기와 답글]');
{
  const calls = [];
  const fetchFn = async (u, init) => { calls.push({ u, body: JSON.parse(init.body) }); return { ok: true, json: async () => ({ ok: true, result: { message_id: 777 } }) }; };
  const n = createNotifier({ type: 'telegram', token: 'abcd1234', chat_id: 9 }, { fetch: fetchFn });
  const a = await n.send('첫 글', { title: 't' });
  ok('telegram: message_id를 돌려줌', a.ok && a.message_id === 777);
  await n.send('답글', { title: 't', replyTo: 777 });
  ok('telegram: replyTo가 reply_parameters로 감', calls[1].body.reply_parameters && calls[1].body.reply_parameters.message_id === 777 && calls[1].body.reply_parameters.allow_sending_without_reply === true);
  ok('telegram: 처음 글에는 reply 없음', !calls[0].body.reply_parameters);
  const bad = await createNotifier({ type: 'telegram', token: 'abcd1234', chat_id: 9 }, { fetch: async () => ({ ok: true, json: async () => { throw new Error('x'); } }) }).send('x');
  ok('telegram: 응답이 JSON이 아니어도 성공(번호 없음)', bad.ok === true && !bad.message_id);
  ok('토큰은 결과에 없음', !JSON.stringify(a).includes('abcd1234'));
  const eds = [];
  const nt = createNotifier({ type: 'telegram', token: 'abcd1234', chat_id: 9 }, { fetch: async (u, init) => { eds.push({ u, body: JSON.parse(init.body) }); return { ok: true, json: async () => ({ ok: true }) }; } });
  const e1 = await nt.edit(777, '새 내용', { title: '새 제목' });
  ok('telegram edit: editMessageText로 글 번호와 내용을 고침', e1.ok && /editMessageText$/.test(eds[0].u) && eds[0].body.message_id === 777 && eds[0].body.text === '새 제목\n새 내용');
  ok('telegram edit: 글 번호가 없으면 거부', (await nt.edit(0, 'x')).ok === false);
  ok('다른 채널은 edit 안 됨', (await createNotifier({ type: 'ntfy', topic: 't' }, { fetch: okFetchStub }).edit(1, 'x')).ok === false);
  let n429 = 0;
  const f429 = async () => (++n429 === 1 ? { ok: false, status: 429, json: async () => ({ parameters: { retry_after: 1 } }) } : { ok: true, status: 200, json: async () => ({ result: { message_id: 5 } }) });
  const t0 = Date.now();
  const r429 = await createNotifier({ type: 'telegram', token: 'abcd1234', chat_id: 9 }, { fetch: f429 }).send('x');
  ok('429(너무 빠름)면 잠시 기다렸다 한 번 다시 보냄', r429.ok && r429.message_id === 5 && n429 === 2 && Date.now() - t0 >= 900 && Date.now() - t0 < 3000);
}

console.log(`\n결과: 통과 ${pass} / 실패 ${fail}`);
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
