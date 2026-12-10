// Win_MCP_Commander pre-notice: before work the owner cannot see (no window), send one Telegram/ntfy/... notice per action,
// and send the end (or blocked) notice as a reply to it so every start/end pair is easy to match.
// Messages: title "⏳ 진행 중 · [기기] 세션 #태그" (later rewritten to "✅ 완료 · …" / "⚠️ 확인 필요 · …"), body "작업종류: 설명 (창 없음)". No paths (file names only), no secrets, max 200 chars.
// Rules (owner decision 2026-12-06): reads are silent; if the start notice cannot be sent, changing tools stop and the
// screenshot tool goes on with a note in its answer.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';


export const durKo = (s) => { s = Math.max(0, Math.round(Number(s) || 0)); if (s < 60) return s + '초'; if (s < 3600) return Math.floor(s / 60) + '분 ' + (s % 60) + '초'; return Math.floor(s / 3600) + '시간 ' + Math.floor((s % 3600) / 60) + '분'; };

// mutate: stops if the notice fails. observe: goes on. Anything not listed here (list, read, tail, status, jobs, notify) is silent.
export const CLASS = {
  commander_run: 'mutate', commander_write: 'mutate', commander_copy: 'mutate', commander_mkdir: 'mutate',
  commander_move: 'mutate', commander_trash: 'mutate', commander_rename: 'mutate', commander_kill: 'mutate',
  commander_secret_put: 'mutate',
  commander_screenshot: 'observe',
};
export const classOf = (tool) => CLASS[tool] || 'silent';

const KIND = {
  commander_run: '스크립트 실행', commander_write: '파일 쓰기', commander_copy: '복사', commander_mkdir: '폴더 만들기',
  commander_move: '이동', commander_trash: '휴지통으로 삭제', commander_rename: '이름 바꾸기', commander_kill: '강제 종료',
  commander_secret_put: '비밀값 넣기',
  commander_screenshot: '화면 캡처',
};

const oneLine = (s, n) => String(s == null ? '' : s).replace(/[\r\n]+/g, ' ').trim().slice(0, n);
// A label is written by Claude: keep paths and token-like strings out of the notice even if one slips in.
const clean = (s) => s.replace(/[A-Za-z]:[\\/][^\s,;)]*/g, '…').replace(/(?:^|\s)\/(?:[\w.-]+\/)+[\w.-]*/g, ' …').replace(/\b[A-Za-z0-9_-]{32,}\b/g, '…');
// File name only: never a folder path.
const base = (p) => oneLine(String(p || '').split(/[\\/]/).filter(Boolean).pop() || '', 60);

// Short Korean subject of the action. The caller's label wins; otherwise the file name (no folders).
export function subjectOf(tool, a) {
  const label = clean(oneLine(a && a.label, 80)).slice(0, 40);
  if (label) return label;
  if (tool === 'commander_run') return base(a.script);
  if (tool === 'commander_write' || tool === 'commander_mkdir' || tool === 'commander_rename') return base(a.path);
  if (tool === 'commander_trash') return Array.isArray(a.paths) && a.paths.length > 1 ? a.paths.length + '개 항목' : base(a.path || (a.paths && a.paths[0]));
  if (tool === 'commander_copy' || tool === 'commander_move') return base(a.src);
  if (tool === 'commander_kill') return '작업 ' + oneLine(a.job_id, 20);
  if (tool === 'commander_secret_put') return oneLine(a.name, 40);
  return '';
}

// Name of this PC: config deviceName, else <protected home>\hub\hub.device (the id the hub knows), else the host name.
export function deviceName({ cfg = {}, env = process.env, readFile = (f) => fs.readFileSync(f, 'utf8'), host = () => os.hostname() } = {}) {
  const ok = (v) => (/^[A-Za-z0-9_-]{2,24}$/.test(String(v || '').trim()) ? String(v).trim() : '');
  if (ok(cfg.deviceName)) return ok(cfg.deviceName);
  for (const home of [env.COMMANDER_PROTECT_HOME, env.COMMANDER_HOME]) {
    if (!home) continue;
    for (const f of [path.join(home, 'hub', 'hub.device'), path.join(home, 'hub.device')]) { try { const v = ok(readFile(f).replace(/^﻿/, '')); if (v) return v; } catch { /* next */ } }
  }
  return oneLine(host(), 24).toLowerCase() || 'pc';
}

const newTag = () => crypto.randomBytes(3).toString('hex').slice(0, 4);

// notifier: from notify.mjs. enabled(): whether a channel is configured (no channel = nothing is enforced).
export function createAnnouncer({ notifier, device, enabled, now = () => Date.now(), tagFn = newTag }) {
  const on = () => { try { return typeof enabled === 'function' ? !!enabled() : !!(notifier.describe().enabled); } catch { return false; } };
  const bodyOf = (tool, a, tail) => oneLine(`${KIND[tool] || tool}: ${subjectOf(tool, a) || '-'} ${tail}`.replace(/ +/g, ' ').replace(/ ·\s*$/, ''), 190);

  // begin(): sends the start notice. Returns { enforce, ok, pair? , error? }.
  async function begin(session, tool, a) {
    const cls = classOf(tool);
    if (cls === 'silent' || !on()) return { enforce: false, ok: true };
    const tag = tagFn();
    const titleBase = `[${device}] ${oneLine(session, 30) || '세션'}`;
    const r = await notifier.send(bodyOf(tool, a, '(창 없음)'), { title: `⏳ 진행 중 · ${titleBase} #${tag}` });
    const pair = { tag, device, titleBase, startId: r.message_id || 0, t0: now(), kind: KIND[tool] || tool, subject: subjectOf(tool, a) };
    if (r.ok) return { enforce: true, ok: true, pair };
    return { enforce: true, ok: false, pair, error: r.error || 'notice failed', cls };
  }

  // Close the story of one action. With Telegram the start message itself is rewritten ("⏳ 진행 중" -> "✅ 완료" / "⚠️ 확인 필요"),
  // so the list shows at a glance which work is finished. A problem also sends one short reply (that one makes the phone ring).
  // Without edit support (or if the edit fails) a reply to the start notice carries the full text instead.
  async function close(pair, mark, word, text, alsoReply) {
    const title = `${mark} ${word} · ${pair.titleBase} #${pair.tag}`;
    let edited = false;
    if (pair.startId && typeof notifier.edit === 'function') { const e = await notifier.edit(pair.startId, text, { title }); edited = !!e.ok; }
    if (edited && !alsoReply) return { ok: true, edited: true };
    return notifier.send(edited ? `위 글을 확인해 주세요 (#${pair.tag})` : text, { title: `${mark} ${word} · ${pair.titleBase} #${pair.tag}`, replyTo: pair.startId });
  }

  // end(): outcome: { ok, what }
  async function end(pair, outcome) {
    if (!pair) return { ok: false };
    const secs = Math.round((now() - pair.t0) / 1000);
    const what = outcome.what || (outcome.ok ? '정상 종료' : '실패');
    const text = oneLine(`${pair.kind}: ${pair.subject || '-'} · ${what} · 소요 ${durKo(secs)}`, 190);
    return outcome.ok ? close(pair, '✅', '완료', text, false) : close(pair, '⚠️', '확인 필요', text, true);
  }

  // blocked(): a job looks stuck (called once per job)
  async function blocked(pair, why) {
    if (!pair) return { ok: false };
    const secs = Math.round((now() - pair.t0) / 1000);
    return close(pair, '⚠️', '확인 필요', oneLine(`${pair.kind}: ${pair.subject || '-'} · ${why} · ${durKo(secs)} 경과`, 190), true);
  }

  return { begin, end, blocked, enabled: on };
}
