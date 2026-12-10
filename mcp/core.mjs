// Win_MCP_Commander core logic - no third-party packages (Node built-ins only).
// - Every request is an independent job. Jobs with the same lock name run in order; the rest run concurrently.
// - Every call carries a session name; a session can only see and kill its own jobs.
// - Delete goes to the Windows Recycle Bin (Google Drive volumes: Drive's own trash); high-risk actions need confirmed=true.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createNotifier } from './notify.mjs';
import { createProcHelper, treeFrom, procsFrom } from './prochelper.mjs';
import { createAnnouncer, deviceName, classOf } from './announce.mjs';
import { winRecycle, winIsCloudDrive } from './recycle.mjs';
import { createSecrets } from './secrets.mjs';

const isWin = process.platform === 'win32';
const norm = (p) => (isWin ? p.toLowerCase() : p);
const pad = (n) => String(n).padStart(2, '0');
export const fmt = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
const durKo = (s) => { s = Math.max(0, Math.round(Number(s) || 0)); if (s < 60) return s + '초'; if (s < 3600) return Math.floor(s / 60) + '분 ' + (s % 60) + '초'; return Math.floor(s / 3600) + '시간 ' + Math.floor((s % 3600) / 60) + '분'; };
const rej = (error) => ({ ok: false, status: 'rejected', error });
const NEED_CONFIRM = 'High-risk action: ask the owner in chat first, then call again with confirmed=true';

// ------------------------------------------------------------ platform adapter
function ps(script, timeout = 20000) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout, windowsHide: true });
  return r.stdout || '';
}
const parseJson = (s) => { try { const v = JSON.parse(s); return Array.isArray(v) ? v : [v]; } catch { return []; } };

export const winPlatform = {
  name: 'win32',
  // Process checks read a snapshot kept by ONE resident hidden PowerShell (prochelper.mjs). It runs only while a job runs.
  // No snapshot yet means nothing is returned: checking never starts a new PowerShell.
  sampler: createProcHelper(),
  tree(pid) { return treeFrom(this.sampler.latest(), pid); },
  procs(pids, names = []) { return procsFrom(this.sampler.latest(), pids, names); },
  killTree(pids) {
    const killed = [];
    for (const pid of [...pids].reverse()) {
      const r = spawnSync('taskkill', ['/PID', String(pid), '/F'], { windowsHide: true });
      if (r.status === 0) killed.push(pid);
    }
    return killed;
  },
  screenshot(outPath) {
    const p = outPath.replace(/'/g, "''");
    const out = ps(`Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; $b=[System.Windows.Forms.SystemInformation]::VirtualScreen; $bmp=New-Object System.Drawing.Bitmap $b.Width,$b.Height; $g=[System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.Left,$b.Top,0,0,$bmp.Size); $g.Dispose(); $bmp.Save('${p}',[System.Drawing.Imaging.ImageFormat]::Png); $bmp.Dispose(); 'ok'`, 30000);
    return out.includes('ok') && fs.existsSync(outPath);
  },
  recycle: (paths, workDir) => winRecycle(paths, workDir),
  isCloudDrive: (full) => winIsCloudDrive(full),
};


export const posixPlatform = {
  name: 'posix',
  tree(pid) {
    const out = [pid];
    for (let i = 0; i < out.length; i++) {
      const r = spawnSync('pgrep', ['-P', String(out[i])], { encoding: 'utf8' });
      for (const l of (r.stdout || '').split('\n')) { const n = parseInt(l, 10); if (n && !out.includes(n)) out.push(n); }
    }
    return out;
  },
  procs(pids) {
    const rows = [];
    for (const pid of pids) {
      try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        rows.push({ pid, name: stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')')), title: '', responding: true, cpu: (Number(rest[11]) + Number(rest[12])) / 100, start: '' });
      } catch { /* already exited */ }
    }
    return rows;
  },
  killTree(pids) {
    const killed = [];
    for (const pid of [...pids].reverse()) { try { process.kill(pid, 'SIGKILL'); killed.push(pid); } catch { /* already gone */ } }
    return killed;
  },
  screenshot() { return false; },
  recycle: async (paths) => paths.map((p) => ({ path: p, ok: false, via: '', error: 'Recycle Bin is only available on Windows' })),
  isCloudDrive: async () => false,
};

function splitArgs(s) {
  const out = []; const re = /"([^"]*)"|(\S+)/g; let m;
  while ((m = re.exec(s || ''))) out.push(m[1] !== undefined ? m[1] : m[2]);
  return out;
}

function newestMtime(dir, limit = 20000) {
  let newest = null; let seen = 0; const stack = [dir];
  while (stack.length && seen < limit) {
    const d = stack.pop();
    let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) { stack.push(full); continue; }
      seen++;
      try { const m = fs.statSync(full).mtimeMs; if (!newest || m > newest.t) newest = { t: m, file: full }; } catch { /* ignore */ }
    }
  }
  return newest;
}

function walk(dir, limit = 5000) {
  const out = []; const stack = [dir];
  while (stack.length && out.length < limit) {
    const d = stack.pop();
    let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) { const full = path.join(d, e.name); out.push({ full, dir: e.isDirectory() }); if (e.isDirectory()) stack.push(full); }
  }
  return out;
}

// ------------------------------------------------------------ path policy
// Default policy (v0.4.0): every drive is allowed ("allowRoots": ["*"] or no allowRoots), except a small
// built-in protected set. The owner can add more with "denyRoots" or set "denyDefaults": false.
// Deny always wins over allow. A script started with commander_run can still do whatever the Windows user
// can do; this policy limits the file tools and which scripts may be launched, it is not a sandbox.
export function defaultDenyRoots(env = process.env, platform = process.platform) {
  const out = [];
  const add = (p) => { if (p) out.push(path.resolve(p)); };
  const home = platform === 'win32' ? env.USERPROFILE : env.HOME;
  if (platform === 'win32') {
    const sysDrive = env.SystemDrive || 'C:';
    add(env.SystemRoot || env.windir || sysDrive + '\\Windows');
    add(env.ProgramFiles); add(env['ProgramFiles(x86)']); add(env.ProgramW6432); add(env.ProgramData);
    for (const n of ['Recovery', 'Boot', 'EFI', 'Config.Msi', 'Windows.old', '$WinREAgent', '$Windows.~BT', '$Windows.~WS']) add(sysDrive + '\\' + n);
    if (home) add(path.join(home, 'AppData')); // browser profiles, saved logins, app tokens
  } else {
    for (const d of ['/etc', '/proc', '/sys', '/dev', '/boot', '/usr', '/bin', '/sbin', '/lib', '/lib64']) add(d);
  }
  if (home) for (const n of ['.ssh', '.aws', '.azure', '.gnupg', '.kube', '.docker']) add(path.join(home, n));
  return out;
}
// Any path containing one of these segment names is protected (case-insensitive on every platform).
// (the Korean trash folder name is kept for installs that already have one)
const PROTECTED_NAMES = new Set(['$recycle.bin', 'system volume information', '_win_mcp_commander_trash', '_win_mcp_commander_휴지통', 'commander.key', 'hub.key', 'tunnel.token', 'hiberfil.sys', 'pagefile.sys', 'swapfile.sys', '.git-credentials', '.netrc']);
// Windows user registry hive and its logs; "__key__" is the owner's naming rule for secret files (keys, tokens, passwords)
const PROTECTED_PREFIXES = ['ntuser.dat', '__key__'];
// File types that can run code. Writing them is allowed (everything outside the blocked folders is), but it is always logged.
const EXEC_EXT = new Set(['.bat', '.cmd', '.ps1', '.psm1', '.psd1', '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.exe', '.dll', '.msi', '.msp', '.scr', '.com', '.lnk', '.reg', '.hta', '.jar', '.py', '.mjs', '.cjs', '.sh', '.url', '.cpl', '.sys', '.inf']);
// Names Windows cannot use safely (reserved device names, trailing dot/space) and the secret-file prefix: never create these.
const RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
export function badName(seg) {
  if (!seg || /[<>:"|?*\x00-\x1f]/.test(seg)) return 'Invalid name: ' + seg;
  if (RESERVED_RE.test(seg)) return 'Reserved Windows name: ' + seg;
  if (/[. ]$/.test(seg)) return 'Name must not end with a dot or space: ' + seg;
  if (seg.toLowerCase().startsWith('__key__')) return 'Names starting with __KEY__ are reserved for secret files: ' + seg;
  return null;
}
const withSep = (p) => (p.endsWith(path.sep) ? p : p + path.sep);
// Real path of the nearest existing ancestor + the not-yet-existing rest (resolves symlinks/junctions/8.3 names).
function canon(p) {
  const full = path.resolve(p);
  try { return fs.realpathSync.native(full); } catch { /* does not exist (yet) */ }
  let cur = full; const rest = [];
  for (;;) {
    const parent = path.dirname(cur);
    if (parent === cur) return full;
    rest.unshift(path.basename(cur)); cur = parent;
    try { return path.join(fs.realpathSync.native(cur), ...rest); } catch { /* keep walking up */ }
  }
}

// ------------------------------------------------------------ core
export function createCore(cfg) {
  const dataDir = path.resolve(cfg.dataDir);
  const platform = cfg.platform || (isWin ? winPlatform : posixPlatform);
  const exts = cfg.allowedExt || ['.bat', '.ps1'];
  const sampleMs = cfg.sampleMs || 15000;
  const minSpanSec = cfg.minSpanSec === undefined ? 20 : cfg.minSpanSec;
  const blockedCheckMs = cfg.blockedCheckMs || 60000;
  fs.mkdirSync(path.join(dataDir, 'results'), { recursive: true });
  const jobs = new Map();
  const locks = new Map();

  // Policy (allow/deny lists) can be reloaded while running: reloadPolicy(newCfg) keeps running jobs untouched.
  let allowAll = true; let allowRoots = []; let denyAll = [];
  let notifyCfg = cfg.notify;
  let secretsCfg = cfg.secrets || {};
  const notifier = cfg.notifier || createNotifier(() => notifyCfg);
  // Pre-notice for work the owner cannot see (see announce.mjs). Only used through guard(); direct calls behave as before.
  const device = deviceName({ cfg });
  const announcer = createAnnouncer({ notifier, device, enabled: () => cfg.announce !== false && !!(notifier.describe() || {}).enabled });
  function applyPolicy(c) {
    notifyCfg = c.notify;
    secretsCfg = c.secrets || {};
    const rawAllow = Array.isArray(c.allowRoots) && c.allowRoots.length ? c.allowRoots : ['*'];
    allowAll = rawAllow.includes('*');
    allowRoots = allowAll ? [] : rawAllow.map((r) => path.resolve(r));
    const denyList = [...(c.denyDefaults === false ? [] : defaultDenyRoots()), ...(c.denyRoots || []), ...(c.protectedPaths || []), dataDir]
      .filter(Boolean).map((r) => path.resolve(r));
    denyAll = [...new Set(denyList.flatMap((r) => { let x = r; try { x = fs.realpathSync.native(r); } catch { /* not there */ } return [r, x]; }))];
  }
  applyPolicy(cfg);
  const hitsDeny = (full) => denyAll.some((r) => norm(withSep(full)).startsWith(norm(withSep(r))));
  const hitsName = (full) => full.split(/[\\/]/).some((seg) => { const n = seg.toLowerCase(); return PROTECTED_NAMES.has(n) || PROTECTED_PREFIXES.some((x) => n.startsWith(x)); });
  // true when the path is blocked by the policy (also true for device paths, alternate data streams, ".." paths)
  const isProtected = (p) => {
    if (!p || typeof p !== 'string') return true;
    if (isWin && (/^\\\\[?.]\\/.test(p) || /:/.test(p.slice(2)))) return true;
    const full = path.resolve(p); const real = canon(p);
    return hitsDeny(full) || hitsDeny(real) || hitsName(full) || hitsName(real);
  };
  const why = (p) => (typeof p === 'string' && p && isProtected(p) ? 'Protected path (blocked by policy): ' + p : null);
  const containsDeny = (full) => denyAll.some((r) => norm(withSep(r)).startsWith(norm(withSep(full))));
  const underRoot = (p) => {
    if (!p || typeof p !== 'string' || p.split(/[\\/]/).includes('..')) return false;
    if (isProtected(p)) return false;
    const full = path.resolve(p);
    if (allowAll) return path.isAbsolute(p);
    return allowRoots.some((r) => norm(full + path.sep).startsWith(norm(r + path.sep)));
  };
  // for trash/move/rename/restore: not an allowed root itself, not a drive root, and must not contain a protected folder
  const strictUnder = (p) => {
    if (!underRoot(p)) return false;
    const full = path.resolve(p);
    if (path.parse(full).root === full || path.parse(full).root === withSep(full)) return false;
    if (allowRoots.some((r) => norm(full) === norm(r))) return false;
    return !containsDeny(full) && !containsDeny(canon(p));
  };
  // Delete target: the Windows Recycle Bin (tests inject cfg.recycle). Calls are serialized: the bin item-count check must not overlap.
  const recycleImpl = cfg.recycle || ((paths) => platform.recycle(paths, path.join(dataDir, 'results')));
  const isCloud = cfg.isCloudDrive || ((full) => platform.isCloudDrive(full));
  let recycleChain = Promise.resolve();
  const recycle = (paths) => { const run = recycleChain.then(() => recycleImpl(paths)); recycleChain = run.catch(() => {}); return run; };

  // ---------------- simple policy (v0.8.0)
  // Everything outside the blocked folders is allowed. Only these four actions need the owner's chat confirmation
  // (confirmed=true): trash, move, rename, kill. Every mutating action is written to approvals-log.jsonl.
  const NEEDS_CONFIRM = new Set(['trash', 'move', 'rename', 'kill', 'secret_put']);
  const auditPath = path.join(dataDir, 'approvals-log.jsonl');
  function audit(o) {
    try {
      try { if (fs.statSync(auditPath).size > 5 * 1024 * 1024) fs.renameSync(auditPath, auditPath + '.1'); } catch { /* none yet */ }
      fs.appendFileSync(auditPath, JSON.stringify({ time: fmt(new Date()), ...o }) + '\n');
    } catch { /* logging must never break the tool */ }
  }
  // Returns { err } when the action may not run now, otherwise { ok: true }.
  function authorize(session, action, targets, a) {
    const confirmed = !!a && a.confirmed === true;
    const needs = NEEDS_CONFIRM.has(action);
    const allowed = !needs || confirmed;
    if (action !== 'read') audit({ session, action, targets, confirmed, outcome: allowed ? (needs ? 'confirmed' : 'done') : 'needs_approval' });
    if (!allowed) return { err: { ok: false, status: 'needs_approval', error: NEED_CONFIRM, action } };
    return { ok: true };
  }

  // ---------------- job execution + resource lock
  function start(job) {
    const dir = path.join(dataDir, 'results', job.id);
    fs.mkdirSync(dir, { recursive: true });
    job.stdoutPath = path.join(dir, 'stdout.txt');
    job.stderrPath = path.join(dir, 'stderr.txt');
    const out = fs.openSync(job.stdoutPath, 'w');
    const err = fs.openSync(job.stderrPath, 'w');
    const ext = path.extname(job.script).toLowerCase();
    const wd = path.dirname(job.script);
    let cmd; let args; const opt = { cwd: wd, stdio: ['ignore', out, err], windowsHide: true };
    if (isWin && ext === '.bat') { cmd = 'cmd.exe'; args = ['/d', '/s', '/c', `""${job.script}" ${job.args}"`]; opt.windowsVerbatimArguments = true; }
    else if (isWin && ext === '.ps1') { cmd = 'powershell.exe'; args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', job.script, ...splitArgs(job.args)]; }
    else { cmd = 'sh'; args = [job.script, ...splitArgs(job.args)]; }
    job.state = 'running';
    job.startedAt = new Date();
    try {
      job.child = spawn(cmd, args, opt);
    } catch (e) {
      fs.closeSync(out); fs.closeSync(err);
      return finish(job, null, 'spawn-error: ' + e.message);
    }
    fs.closeSync(out); fs.closeSync(err);
    job.known.add(job.child.pid);
    job.child.on('error', (e) => finish(job, null, 'error: ' + e.message));
    job.child.on('exit', (code, signal) => finish(job, code, signal));
    if (platform.sampler) { platform.sampler.acquire(); job.sampling = true; }
    job.sampler = setInterval(() => { sample(job); checkBlocked(job); }, sampleMs);
    job.sampler.unref();
    job.timer = setTimeout(() => { job.timedOut = true; }, job.timeoutSec * 1000); // when the time limit passes, only mark it; do not kill
    job.timer.unref();
    sample(job);
  }

  function finish(job, code, signal) {
    if (job.endedAt) return;
    job.endedAt = new Date();
    job.exitCode = code;
    job.signal = signal || '';
    if (job.sampler) clearInterval(job.sampler);
    if (job.sampling) { job.sampling = false; try { platform.sampler.release(); } catch { /* ignore */ } }
    if (job.timer) clearTimeout(job.timer);
    job.state = job.killed ? 'killed' : (typeof signal === 'string' && signal.includes('error') ? 'error' : 'done');
    if (job.watchDir && underRoot(job.watchDir) && fs.existsSync(job.watchDir)) {
      job.changedFiles = walk(job.watchDir).filter((e) => !e.dir).filter((e) => { try { return fs.statSync(e.full).mtimeMs >= job.startedAt.getTime(); } catch { return false; } }).slice(0, 500).map((e) => e.full);
    }
    try { fs.writeFileSync(path.join(dataDir, 'results', job.id, 'result.json'), JSON.stringify(summary(job), null, 2)); } catch { /* ignore */ }
    release(job);
    if (job.pair) {
      const ok = job.state === 'done' && job.exitCode === 0;
      const what = job.killed ? '강제 종료됨' : (job.state === 'error' ? '실행 오류' : (ok ? '정상 종료' : '오류로 종료(종료 코드 ' + job.exitCode + ')'));
      announcer.end(job.pair, { ok, what }).catch(() => {});
    } else if (job.notifyMode === 'finish' || job.notifyMode === 'both') {
      const ok = job.state === 'done' && job.exitCode === 0;
      const what = job.killed ? '강제 종료됨' : (job.state === 'error' ? '실행 오류' : (ok ? '정상 종료' : '오류로 종료(종료 코드 ' + job.exitCode + ')'));
      const secs = Math.round((job.endedAt.getTime() - (job.startedAt || job.createdAt).getTime()) / 1000);
      notifier.send(`${job.label || job.session} · ${what} · 소요 ${durKo(secs)}`, { title: ok ? '작업 완료' : '작업 확인 필요' }).catch(() => {});
    }
  }

  // Blocked-job alert: about once a minute, judge the job; send one alert when it looks stuck (never repeated for the same job).
  function checkBlocked(job) {
    if (job.blockedSent || (!job.pair && job.notifyMode !== 'blocked' && job.notifyMode !== 'both')) return;
    job.ticks += 1;
    if (job.ticks % Math.max(1, Math.round(blockedCheckMs / sampleMs)) !== 0) return;
    let v = '';
    try { v = String(status(job.session, job.id).verdict || ''); } catch { return; }
    if (/stall|not responding|dialog/.test(v)) {
      job.blockedSent = true;
      const why = /not responding/.test(v) ? '프로그램이 응답하지 않음' : (/dialog/.test(v) ? '창이 확인을 기다리는 듯함' : '진행이 멈춘 듯함');
      const secs = Math.round((Date.now() - (job.startedAt || job.createdAt).getTime()) / 1000);
      if (job.pair) announcer.blocked(job.pair, why).catch(() => {});
      else notifier.send(`${job.label || job.session} · ${why} · ${durKo(secs)} 경과`, { title: '작업 확인 필요' }).catch(() => {});
    }
  }

  function acquire(job) {
    let L = locks.get(job.lock);
    if (!L) { L = { holder: null, queue: [] }; locks.set(job.lock, L); }
    if (!L.holder) { L.holder = job.id; start(job); } else { L.queue.push(job.id); job.state = 'queued'; }
  }
  function release(job) {
    if (!job.lock) return;
    const L = locks.get(job.lock);
    if (!L) return;
    if (L.holder !== job.id) { L.queue = L.queue.filter((x) => x !== job.id); return; }
    L.holder = null;
    while (L.queue.length) {
      const nj = jobs.get(L.queue.shift());
      if (nj && nj.state === 'queued') { L.holder = nj.id; start(nj); break; }
    }
  }

  function sample(job) {
    if (job.state !== 'running') return;
    try {
      for (const p of platform.tree(job.child.pid)) job.known.add(p);
      const rows = platform.procs([...job.known], job.watchProcs);
      if (platform.sampler && !rows.length) return; // no snapshot yet: do not record a false zero
      job.samples.push({ t: Date.now(), cpu: rows.reduce((a, r) => a + (Number(r.cpu) || 0), 0) });
      if (job.samples.length > 240) job.samples.shift();
    } catch { /* sampling failed: ignore */ }
  }
  function cpuDelta(job, sec) {
    if (job.samples.length < 2) return null;
    const latest = job.samples[job.samples.length - 1];
    const ref = job.samples.find((s) => s.t >= Date.now() - sec * 1000);
    if (!ref) return null;
    const span = (latest.t - ref.t) / 1000;
    if (span < minSpanSec) return null;
    return { delta: Math.round(Math.max(0, latest.cpu - ref.cpu) * 10) / 10, span: Math.round(span) };
  }

  const summary = (j) => ({
    job_id: j.id, session: j.session, state: j.state, script: j.script, lock: j.lock || '',
    created: fmt(j.createdAt), started: j.startedAt ? fmt(j.startedAt) : '', ended: j.endedAt ? fmt(j.endedAt) : '',
    exit_code: j.exitCode === undefined ? null : j.exitCode, timed_out: !!j.timedOut,
    stdout: j.stdoutPath || '', stderr: j.stderrPath || '', changed_files: j.changedFiles || [],
  });

  const own = (session, id) => {
    if (!session) return { err: rej('session (the calling session name) is required') };
    const j = jobs.get(id);
    if (!j) return { err: rej('unknown job id: ' + id) };
    if (j.session !== session) return { err: rej("cannot access another session's job") };
    return { job: j };
  };


  // decode job output: UTF-8 when valid, otherwise CP949 (Korean Windows batch output)
  const decodeAuto = (buf) => { try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { return new TextDecoder('euc-kr').decode(buf); } };
  const tailText = (file, lines, maxChars) => {
    try {
      const st = fs.statSync(file); const take = Math.min(st.size, 65536);
      const fd = fs.openSync(file, 'r'); const buf = Buffer.alloc(take);
      try { fs.readSync(fd, buf, 0, take, st.size - take); } finally { fs.closeSync(fd); }
      let t = decodeAuto(buf).split(/\r?\n/); while (t.length && t[t.length - 1] === '') t.pop();
      let out = t.slice(-lines).join('\n'); if (out.length > maxChars) out = out.slice(-maxChars);
      return out;
    } catch { return ''; }
  };
  // run + wait: one compact result instead of separate status / tail calls
  async function waitResult(session, id, waitSec, tailLines) {
    const deadline = Date.now() + waitSec * 1000;
    let st;
    for (;;) {
      st = status(session, id);
      if (!st.ok || (st.state !== 'running' && st.state !== 'queued')) break;
      if (Date.now() >= deadline) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    if (!st.ok) return st;
    const o = own(session, id); const j = o.job;
    const done = st.state !== 'running' && st.state !== 'queued';
    const rep = { ok: true, job_id: id, state: st.state, finished: done, exit_code: st.exit_code, timed_out: st.timed_out, verdict: st.verdict };
    if (!done) { rep.note = 'Still running after ' + waitSec + 's. Use commander_status for the verdict, commander_tail with job_id for output.'; if (st.elapsed_sec !== undefined) rep.elapsed_sec = st.elapsed_sec; }
    const n = Math.min(Math.max(tailLines || 20, 1), 200);
    if (j && j.stdoutPath) rep.stdout_tail = tailText(j.stdoutPath, n, 6000);
    if (j && j.stderrPath) { const e = tailText(j.stderrPath, n, 3000); if (e) rep.stderr_tail = e; }
    return rep;
  }

  // ---------------- public API: run / check / kill
  function run(session, a) {
    if (!session) return rej('session (the calling session name) is required');
    const script = path.resolve(String(a.script || ''));
    if (!underRoot(script) || !exts.includes(path.extname(script).toLowerCase())) return rej(why(a.script) || 'path or file type not allowed: ' + a.script);
    if (!fs.existsSync(script)) return rej('file not found: ' + script);
    const id = 'J' + Date.now().toString(36) + crypto.randomBytes(2).toString('hex');
    const job = {
      id, session, script, args: a.args || '', lock: a.lock || '', timeoutSec: a.timeout_sec || 1800, stallSec: a.stall_sec || 0,
      notifyMode: ['finish', 'blocked', 'both'].includes(a.notify) ? a.notify : 'none', blockedSent: false, ticks: 0,
      label: String(a.label || '').replace(/[\r\n]+/g, ' ').slice(0, 40), pair: a._pair || null,
      logfile: a.logfile || '', watchDir: a.watch_dir || '', watchProcs: Array.isArray(a.watch_procs) ? a.watch_procs : [],
      state: 'queued', createdAt: new Date(), samples: [], known: new Set(), killed: false, timedOut: false,
    };
    jobs.set(id, job);
    if (job.pair) job.pair.jobStarted = true;
    if (job.lock) acquire(job); else start(job);
    const L = job.lock ? locks.get(job.lock) : null;
    return { ok: true, job_id: id, state: job.state, waiting_for: job.state === 'queued' && L ? L.holder : '' };
  }

  function status(session, id) {
    const r = own(session, id);
    if (r.err) return r.err;
    const j = r.job;
    const rep = { ok: true, ...summary(j) };
    if (j.state === 'queued') {
      const L = locks.get(j.lock);
      rep.verdict = 'waiting (resource lock)';
      rep.evidence = [`lock '${j.lock}' is held by job ${L ? L.holder : '?'}. This job starts automatically when it finishes`];
      return rep;
    }
    if (j.state !== 'running') { rep.verdict = j.state === 'killed' ? 'finished (killed)' : 'finished'; return rep; }
    sample(j);
    rep.elapsed_sec = Math.round((Date.now() - j.startedAt.getTime()) / 1000);
    const c60 = cpuDelta(j, 60); const c300 = cpuDelta(j, 300);
    rep.cpu_delta_60s = c60 ? c60.delta : null;
    rep.cpu_delta_300s = c300 ? c300.delta : null;
    let rows = [];
    try { rows = platform.procs([...j.known], j.watchProcs); } catch { /* ignore */ }
    rep.processes = rows.slice(0, 30).map((r) => ({ pid: r.pid, name: r.name, responding: r.responding !== false, title: r.title || '', cpu_sec: Math.round((r.cpu || 0) * 10) / 10 }));
    const notResp = rows.some((r) => r.responding === false);
    rep.not_responding = notResp;
    const ages = [];
    const age = (p, key) => { try { const a = Math.round((Date.now() - fs.statSync(p).mtimeMs) / 1000); rep[key] = a; ages.push(a); } catch { /* missing */ } };
    age(j.stdoutPath, 'stdout_age_sec');
    if (j.logfile && underRoot(j.logfile)) age(j.logfile, 'logfile_age_sec');
    if (j.watchDir && underRoot(j.watchDir) && fs.existsSync(j.watchDir)) {
      const n = newestMtime(j.watchDir);
      if (n) { const a = Math.round((Date.now() - n.t) / 1000); rep.watch_dir_newest_age_sec = a; rep.watch_dir_newest_file = n.file; ages.push(a); }
    }
    const idle = ages.length ? Math.min(...ages) : null;
    const thr = j.stallSec > 0 ? j.stallSec : 600;
    const ev = [];
    ev.push(c60 ? `CPU +${c60.delta}s over the last ${c60.span}s` : `not enough CPU samples (${Math.round(sampleMs / 1000)}s apart, need at least ${minSpanSec}s)`);
    ev.push(idle !== null ? `output file last changed ${idle}s ago (threshold ${thr}s)` : 'no output file info');
    if (notResp) ev.push('a window is not responding');
    const dlg = rows.some((r) => /(오류|경고|확인|알림|메시지|Error|Warning|Alert|Confirm|Message)/i.test(r.title || ''));
    if (dlg) ev.push('a window title looks like an error/warning/confirmation dialog');
    if (j.timedOut) ev.push(`time limit ${j.timeoutSec}s exceeded (not killed automatically)`);
    const cpuActive = !!(c60 && c60.delta >= 1);
    const outActive = idle !== null && idle <= thr;
    let verdict;
    if (notResp) verdict = 'not responding (suspected hang)';
    else if (cpuActive || outActive) verdict = 'normal delay (in progress)';
    else if (!c60 && idle === null) verdict = 'cannot tell (not enough samples)';
    else if (dlg) verdict = 'suspected waiting on a dialog';
    else verdict = 'suspected stall';
    rep.verdict = verdict;
    rep.evidence = ev;
    return rep;
  }

  function jobList(session) {
    if (!session) return rej('session (the calling session name) is required');
    return { ok: true, jobs: [...jobs.values()].filter((j) => j.session === session).map(summary) };
  }

  function kill(session, id, confirmed) {
    const r = own(session, id);
    if (r.err) return r.err;
    const j = r.job;
    const az = authorize(session, 'kill', [j.script], { confirmed });
    if (az.err) return az.err;
    if (j.state === 'queued') { j.killed = true; j.state = 'killed'; j.endedAt = new Date(); release(j); return { ok: true, status: 'done', cancelled_queued: true }; }
    if (j.state !== 'running') return rej('job already finished: ' + j.state);
    sample(j);
    let rows = [];
    try { rows = platform.procs([...j.known], []); } catch { /* ignore */ }
    const byPid = new Map(rows.map((x) => [x.pid, x]));
    const target = []; const skipped = [];
    for (const pid of j.known) {
      const info = byPid.get(pid);
      if (!info) continue;
      if (info.start && new Date(info.start).getTime() < j.startedAt.getTime() - 5000) { skipped.push({ pid, name: info.name, reason: 'process that was already running before this job' }); continue; }
      target.push(pid);
    }
    j.killed = true;
    const killed = platform.killTree(target);
    return { ok: true, status: 'done', killed, skipped, note: j.watchProcs.length ? `watch_procs (${j.watchProcs.join(', ')}) were not started by the commander, so they are not killed` : '' };
  }

  function screenshot() {
    const out = path.join(dataDir, 'results', 'screen_' + Date.now() + '.png');
    if (!platform.screenshot(out)) return rej('screenshot failed (screen locked or unsupported environment)');
    return { ok: true, path: out };
  }

  // ---------------- delete (to the Windows Recycle Bin) / move / rename
  async function trash(session, a) {
    if (!session) return rej('session (the calling session name) is required');
    const paths = Array.isArray(a.paths) ? a.paths : (a.path ? [a.path] : []);
    if (!paths.length) return rej('path or paths is required');
    for (const p of paths) {
      if (!strictUnder(p)) return rej(why(p) || 'path not allowed (or it is the allowed folder itself): ' + p);
      if (!fs.existsSync(p)) return rej('path does not exist: ' + p);
    }
    const fulls = paths.map((p) => path.resolve(p));
    const az = authorize(session, 'trash', fulls, a);
    if (az.err) return az.err;
    let res;
    try { res = await recycle(fulls); } catch (e) { res = fulls.map((p) => ({ path: p, ok: false, error: e.message })); }
    const items = fulls.map((full, i) => { const r = res[i] || {}; return { original: full, ok: !!r.ok, via: r.via || '', ...(r.ok ? {} : { error: r.error || 'failed' }) }; });
    for (const it of items) audit({ session, action: 'recycle', path: it.original, ok: it.ok, via: it.via, error: it.error, note: a.confirm_note || '' });
    const failed = items.filter((x) => !x.ok).length;
    return { ok: failed === 0, status: failed ? 'error' : 'done', items, restore: 'Restore from the Windows Recycle Bin (Google Drive: Drive trash).' };
  }

  function move(session, a) {
    if (!session) return rej('session (the calling session name) is required');
    if (!strictUnder(a.src)) return rej(why(a.src) || 'source path not allowed: ' + a.src);
    if (!strictUnder(a.dst)) return rej(why(a.dst) || 'destination path not allowed: ' + a.dst);
    if (!fs.existsSync(a.src)) return rej('source does not exist: ' + a.src);
    const s = path.resolve(a.src); const d = path.resolve(a.dst);
    if (fs.existsSync(d)) return rej('destination already exists (not overwritten): ' + d);
    if (norm(d + path.sep).startsWith(norm(s + path.sep))) return rej('cannot move a folder into itself');
    const bn = badName(path.basename(d)); if (bn) return rej(bn);
    const az = authorize(session, 'move', [s, d], a);
    if (az.err) return az.err;
    try { fs.mkdirSync(path.dirname(d), { recursive: true }); fs.renameSync(s, d); } catch (e) { return { ok: false, status: 'error', error: e.message }; }
    return { ok: true, status: 'done', from_path: s, to_path: d };
  }

  function rename(session, a) {
    if (!session) return rej('session (the calling session name) is required');
    if (!strictUnder(a.path)) return rej(why(a.path) || 'path not allowed: ' + a.path);
    if (!fs.existsSync(a.path)) return rej('path does not exist: ' + a.path);
    const nn = String(a.new_name || '');
    if (!nn.trim() || /[\\/:*?"<>|]/.test(nn) || nn.includes('..')) return rej('invalid new name: ' + nn);
    const s = path.resolve(a.path); const d = path.join(path.dirname(s), nn);
    if (fs.existsSync(d)) return rej('an item with that name already exists (not overwritten): ' + d);
    const bn = badName(nn); if (bn) return rej(bn);
    const az = authorize(session, 'rename', [s, d], a);
    if (az.err) return az.err;
    try { fs.renameSync(s, d); } catch (e) { return { ok: false, status: 'error', error: e.message }; }
    return { ok: true, status: 'done', from_path: s, to_path: d };
  }

  // ---------------- file tools (v0.5.0): write / read / copy / mkdir. Messages are English (development rule 005).
  const MAX_WRITE = cfg.maxWriteBytes || 5 * 1024 * 1024;
  const WALK_LIMIT = 20000;
  const isExec = (p) => EXEC_EXT.has(path.extname(p).toLowerCase());
  const checkSegments = (full) => {
    const rest = full.slice(path.parse(full).root.length).split(/[\\/]/).filter(Boolean);
    for (const seg of rest) { const bn = badName(seg); if (bn) return bn; }
    return null;
  };

  async function write(session, a) {
    if (!session) return rej('session is required');
    const p = a.path;
    if (!underRoot(p) || !strictUnder(p)) return rej(why(p) || 'Path not allowed: ' + p);
    const full = path.resolve(p);
    const bn = checkSegments(full); if (bn) return rej(bn);
    const mode = a.mode || 'create';
    if (!['create', 'overwrite', 'append'].includes(mode)) return rej('mode must be create, overwrite or append');
    const enc = a.encoding || 'utf8';
    if (!['utf8', 'utf8bom', 'base64'].includes(enc)) return rej('encoding must be utf8, utf8bom or base64');
    if (typeof a.content !== 'string') return rej('content (string) is required');
    let buf;
    if (enc === 'base64') buf = Buffer.from(a.content, 'base64');
    else {
      let text = a.content;
      if (a.eol === 'crlf') text = text.replace(/\r?\n/g, '\r\n');
      buf = Buffer.from(text, 'utf8');
      if (enc === 'utf8bom' && mode !== 'append') buf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), buf]);
    }
    if (buf.length > MAX_WRITE) return rej(`Content too large (${buf.length} bytes, limit ${MAX_WRITE})`);
    let exists = false;
    try { const st = fs.lstatSync(full); exists = true; if (st.isDirectory()) return rej('Path is a directory: ' + full); } catch { /* new file */ }
    if (mode === 'create' && exists) return rej('File already exists (not overwritten). Use mode "overwrite" (old file goes to the Windows Recycle Bin; on Google Drive, Drive keeps the old version) or "append": ' + full);
    if (mode !== 'create' && !exists) { /* nothing to overwrite or append to: behaves like create */ }
    const parent = path.dirname(full);
    if (!fs.existsSync(parent)) { if (a.make_parents !== true) return rej('Parent folder does not exist (set make_parents=true): ' + parent); }
    const action = isExec(full) ? 'write_exec' : (exists ? 'overwrite' : 'write'); // all allowed; the old file of an overwrite goes to the trash
    const az = authorize(session, action, [full], a);
    if (az.err) return az.err;
    let trashed = null;
    if (exists && mode !== 'append') {
      // keep the old file: Google Drive keeps versions itself; everywhere else it goes to the Windows Recycle Bin first.
      // If that is not possible the overwrite is refused (the old content is never lost).
      let cloud = false; try { cloud = await isCloud(full); } catch { cloud = false; }
      if (cloud) trashed = { via: 'google-drive-version-history' };
      else {
        let r; try { [r] = await recycle([full]); } catch (e) { r = { ok: false, error: e.message }; }
        audit({ session, action: 'recycle', path: full, ok: !!(r && r.ok), via: r && r.via, error: r && r.error, note: 'replaced by commander_write' });
        if (!r || !r.ok) return rej('Overwrite refused: the old file could not be moved to the Recycle Bin (' + ((r && r.error) || 'unknown') + '). Nothing was changed.');
        trashed = { via: r.via };
      }
    }
    try {
      fs.mkdirSync(parent, { recursive: true });
      if (exists && mode === 'append') fs.appendFileSync(full, buf);
      else {
        const tmp = full + '.tmp-' + crypto.randomBytes(3).toString('hex');
        fs.writeFileSync(tmp, buf, { flag: 'wx' });
        try { fs.renameSync(tmp, full); } catch (e) { try { fs.unlinkSync(tmp); } catch { /* ignore */ } throw e; }
      }
    } catch (e) { return { ok: false, status: 'error', error: e.message, old_file: trashed }; }
    return { ok: true, status: 'done', path: full, bytes: buf.length, action, mode: exists && mode === 'append' ? 'append' : (exists ? 'overwrite' : 'create'), old_file: trashed };
  }

  function read(session, a) {
    if (!session) return rej('session is required');
    const jo = jobOutput({ ...a, session });
    if (jo && jo.err) return jo.err;
    if (jo) a = { ...a, path: jo.path };
    else if (!underRoot(a.path)) return rej(why(a.path) || 'Path not allowed: ' + a.path);
    let st; try { st = fs.statSync(a.path); } catch { return rej('Not found: ' + a.path); }
    if (!st.isFile()) return rej('Not a file: ' + a.path);
    const full = path.resolve(a.path);
    if (!jo) { const az = authorize(session, 'read', [full], a); if (az.err) return az.err; }
    const offset = Math.max(0, Number(a.offset) || 0);
    const length = Math.min(Math.max(1, Number(a.length) || 65536), 1048576);
    const take = Math.max(0, Math.min(length, st.size - offset));
    const buf = Buffer.alloc(take);
    const fd = fs.openSync(full, 'r');
    try { if (take) fs.readSync(fd, buf, 0, take, offset); } finally { fs.closeSync(fd); }
    const enc = a.encoding || 'utf8';
    const text = enc === 'base64' ? buf.toString('base64') : new TextDecoder(enc === 'cp949' ? 'euc-kr' : 'utf-8').decode(buf);
    return { ok: true, path: full, size: st.size, modified: fmt(st.mtime), offset, bytes_read: take, next_offset: offset + take, eof: offset + take >= st.size, encoding: enc, text };
  }

  function copy(session, a) {
    if (!session) return rej('session is required');
    if (!underRoot(a.src)) return rej(why(a.src) || 'Source not allowed: ' + a.src);
    if (!strictUnder(a.dst)) return rej(why(a.dst) || 'Destination not allowed: ' + a.dst);
    const s = path.resolve(a.src); const d = path.resolve(a.dst);
    let st; try { st = fs.statSync(s); } catch { return rej('Source not found: ' + s); }
    if (fs.existsSync(d)) return rej('Destination already exists (not overwritten): ' + d);
    if (norm(d + path.sep).startsWith(norm(s + path.sep))) return rej('Cannot copy a folder into itself');
    const bn = checkSegments(d); if (bn) return rej(bn);
    let files = 1; let bytes = st.size; let exec = isExec(s); let truncated = false;
    if (st.isDirectory()) {
      const all = walk(s, WALK_LIMIT); truncated = all.length >= WALK_LIMIT;
      const fl = all.filter((e) => !e.dir && !isProtected(e.full));
      files = fl.length; bytes = 0; exec = false;
      for (const e of fl) { try { bytes += fs.statSync(e.full).size; } catch { /* skip */ } if (isExec(e.full)) exec = true; }
      if (truncated) { files = WALK_LIMIT + 1; }
    }
    const az = authorize(session, exec ? 'write_exec' : 'copy', [d], a);
    if (az.err) return az.err;
    try {
      fs.mkdirSync(path.dirname(d), { recursive: true });
      fs.cpSync(s, d, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true, filter: (x) => !isProtected(x) });
    } catch (e) { return { ok: false, status: 'error', error: e.message }; }
    return { ok: true, status: 'done', from_path: s, to_path: d, files, bytes, protected_items_skipped: 'items matching the protected-path policy are never copied' };
  }

  function mkdir(session, a) {
    if (!session) return rej('session is required');
    if (!underRoot(a.path) || !strictUnder(a.path)) return rej(why(a.path) || 'Path not allowed: ' + a.path);
    const full = path.resolve(a.path);
    const bn = checkSegments(full); if (bn) return rej(bn);
    try { const st = fs.statSync(full); return st.isDirectory() ? { ok: true, status: 'done', path: full, created: false } : rej('A file with that name exists: ' + full); } catch { /* does not exist yet */ }
    const az = authorize(session, 'mkdir', [full], a);
    if (az.err) return az.err;
    try { fs.mkdirSync(full, { recursive: true }); } catch (e) { return { ok: false, status: 'error', error: e.message }; }
    return { ok: true, status: 'done', path: full, created: true };
  }

  // ---------------- read-only
  function list(a) {
    if (!underRoot(a.path)) return rej(why(a.path) || 'path not allowed: ' + a.path);
    if (!fs.existsSync(a.path) || !fs.statSync(a.path).isDirectory()) return rej('not a folder or does not exist: ' + a.path);
    const max = Math.min(Number(a.max) || 300, 1000);
    let items = a.recurse === true ? walk(a.path, 20000).map((e) => e.full) : fs.readdirSync(a.path).map((n) => path.join(a.path, n));
    let infos = items.map((p) => { try { const st = fs.statSync(p); return { path: p, dir: st.isDirectory(), bytes: st.isDirectory() ? null : st.size, time: fmt(st.mtime), t: st.mtimeMs }; } catch { return null; } }).filter(Boolean);
    if (a.sort === 'time') infos.sort((x, y) => y.t - x.t);
    return { ok: true, total: infos.length, entries: infos.slice(0, max).map(({ t, ...r }) => r) };
  }

  // job output files live in the protected data folder: allow reading them only through the owner's own job_id
  function jobOutput(a) {
    if (!a.job_id) return null;
    const o = own(a.session, a.job_id);
    if (o.err) return { err: o.err };
    const f = a.stream === 'stderr' ? o.job.stderrPath : o.job.stdoutPath;
    if (!f || !fs.existsSync(f)) return { err: rej('no ' + (a.stream === 'stderr' ? 'stderr' : 'stdout') + ' file for job ' + a.job_id) };
    return { path: f };
  }

  function tail(a) {
    const jo = jobOutput(a);
    if (jo && jo.err) return jo.err;
    if (jo) a = { ...a, path: jo.path };
    else if (!underRoot(a.path)) return rej(why(a.path) || 'path not allowed: ' + a.path);
    if (!fs.existsSync(a.path) || !fs.statSync(a.path).isFile()) return rej('not a file or does not exist: ' + a.path);
    const n = Math.min(Number(a.lines) || 50, 500);
    const st = fs.statSync(a.path);
    const take = Math.min(st.size, 262144);
    const fd = fs.openSync(a.path, 'r');
    const buf = Buffer.alloc(take);
    try { fs.readSync(fd, buf, 0, take, st.size - take); } finally { fs.closeSync(fd); }
    const text = new TextDecoder(a.encoding === 'cp949' ? 'euc-kr' : 'utf-8').decode(buf);
    let lines = text.split(/\r?\n/);
    if (lines.length > n) lines = lines.slice(lines.length - n);
    let joined = lines.join('\n');
    if (joined.length > 65536) joined = joined.slice(joined.length - 65536);
    return { ok: true, size: st.size, modified: fmt(st.mtime), text: joined };
  }

  async function notify(session, a) {
    if (!session) return rej('session (the calling session name) is required');
    if (a && a.info) return { ok: true, ...notifier.describe() };
    const text = a && a.text ? String(a.text) : (a && a.test ? '윈커맨더 알림 시험입니다. 이 메시지가 보이면 정상입니다.' : '');
    if (!text) return rej('text is required (or test=true, or info=true)');
    audit({ session, action: 'notify', targets: [], confirmed: false, outcome: 'done' });
    return notifier.send(text, { title: a.title });
  }

  // guard(): runs one tool call with the pre-notice rule. Reads are silent; changing tools stop when the start notice
  // cannot be sent; the screenshot tool goes on and says so in its answer.
  const CONFIRM_TOOLS = new Set(['commander_trash', 'commander_move', 'commander_rename', 'commander_kill', 'commander_secret_put']);
  async function guard(session, tool, a, fn) {
    a = a || {}; delete a._pair;
    const cls = classOf(tool);
    if (cls === 'silent' || !session || (CONFIRM_TOOLS.has(tool) && a.confirmed !== true)) return fn();
    const b = await announcer.begin(session, tool, a);
    if (!b.enforce) return fn();
    if (!b.ok) {
      if (cls === 'mutate') return rej('시작 전 알림을 보내지 못해 실행하지 않았습니다(' + b.error + '). 알림 설정을 확인하세요.');
      const r = await fn(); if (r && typeof r === 'object') r.notice = '시작 전 알림을 보내지 못했습니다(' + b.error + ')'; return r;
    }
    if (tool === 'commander_run') a._pair = b.pair;
    let r;
    try { r = await fn(); } catch (e) { await announcer.end(b.pair, { ok: false, what: '실패' }).catch(() => {}); throw e; }
    if (tool === 'commander_run') { if (!b.pair.jobStarted) await announcer.end(b.pair, { ok: false, what: '실행하지 못함' }).catch(() => {}); }
    else await announcer.end(b.pair, { ok: !(r && r.ok === false), what: r && r.ok === false ? '실패' : '정상 종료' }).catch(() => {});
    return r;
  }

  // ---------------- secret injector (commander_secret_put, see secrets.mjs). The value never leaves this process's memory
  // except on the stdin of wrangler / ssh, and is never returned or logged.
  const secrets = createSecrets({ getCfg: () => secretsCfg, underRoot, audit, ...(cfg.secretsImpl || {}) });
  async function secretPut(session, a) {
    if (!session) return rej('session is required');
    if (!a || a.confirmed !== true) return secrets.put(session, a);
    const az = authorize(session, 'secret_put', (Array.isArray(a.targets) ? a.targets : []).map((t) => (t && t.type) + ':' + ((t && (t.worker || t.target || t.host || t.dir)) || '')).slice(0, 5), a);
    if (az.err) return az.err;
    return secrets.put(session, a);
  }

  return { guard, deviceName: device, secretPut, run, notify, waitResult, status, jobList, kill, screenshot, trash, move, rename, list, tail, write, read, copy, mkdir, _underRoot: underRoot, _strictUnder: strictUnder, _isProtected: isProtected, reloadPolicy: applyPolicy };
}
