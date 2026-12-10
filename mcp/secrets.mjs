// Win_MCP_Commander secret injector (commander_secret_put). Node built-ins only.
// Puts one secret value into one or more targets without anybody seeing it:
//   source  random    : made here with crypto.randomBytes (Claude never makes or sees it)
//           clipboard : the owner copied it on this PC; read in memory, then the clipboard is cleared
//           file      : a secret file on this PC whose name starts with __KEY__ (owner's naming rule), read in memory only
//                       (owner permission 2026-12-10 09:30 KST: e.g. ENROLL_CODE must equal the PCs' __KEY__ file value)
//   targets cloudflare: Worker secret via `wrangler secret put` (value on stdin)
//           ssh       : file on another machine (e.g. a Linux server) via ssh, value on stdin, mode 600
//           file      : file on this machine (mode 600 where the OS supports it)
// Rules (owner, 2026-12-10): the value is never returned, logged, written to the job results folder, passed on a command
// line or put in an environment variable. Answers and the audit log carry only the name, the length and success/failure.
// Existing secrets are never replaced unless overwrite=true. Every call needs the owner's chat confirmation (confirmed=true).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const isWin = process.platform === 'win32';
const NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const WORKER_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/;
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const RDIR_RE = /^\/[A-Za-z0-9._\/-]{0,250}$/;
const FILE_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const TARGET_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/;
export const EXPECT = {
  any: null,
  google_client_id: /^[0-9A-Za-z_-]+\.apps\.googleusercontent\.com$/,
  google_client_secret: /^GOCSPX-[0-9A-Za-z_-]+$/,
};
const rej = (error) => ({ ok: false, status: 'rejected', error });

// Child processes get no commander keys (COMMANDER_HTTP_KEY etc.).
export function cleanEnv(env = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (!/^(COMMANDER_|WMC_)/i.test(k)) out[k] = v;
  out.WRANGLER_SEND_METRICS = 'false';
  return out;
}

// Never hand back text that could contain the value: remove it, then keep a short tail.
export function scrub(text, value, max = 300) {
  let t = String(text || '');
  if (value) {
    for (const v of new Set([value, value.trim()])) if (v && v.length >= 4) t = t.split(v).join('[secret]');
  }
  t = t.replace(/\x1b\[[0-9;]*m/g, '').replace(/[\r\n]+/g, ' ').trim();
  return t.length > max ? '…' + t.slice(-max) : t;
}

export function makeRandom(bytes = 32, format = 'base64url') {
  const b = crypto.randomBytes(bytes);
  return format === 'hex' ? b.toString('hex') : b.toString('base64url');
}

// Runs a program with the value on stdin only. Output is kept in memory and returned to the caller (who scrubs it).
export function runStdin(cmd, args, input, { cwd, env, timeoutMs = 120000, spawnImpl = spawn } = {}) {
  return new Promise((resolve) => {
    let out = ''; let err = ''; let done = false;
    let child;
    const end = (r) => { if (!done) { done = true; clearTimeout(t); resolve(r); } };
    try { child = spawnImpl(cmd, args, { cwd, env: env || cleanEnv(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }); } catch (e) { resolve({ code: -1, out: '', err: 'spawn failed: ' + e.message }); return; }
    const t = setTimeout(() => { try { child.kill(); } catch { /* gone */ } end({ code: -1, out, err: err + ' (timed out)' }); }, timeoutMs);
    child.stdout.on('data', (d) => { if (out.length < 65536) out += d; });
    child.stderr.on('data', (d) => { if (err.length < 65536) err += d; });
    child.on('error', (e) => end({ code: -1, out, err: err + ' ' + e.message }));
    child.on('close', (code) => end({ code, out, err }));
    child.stdin.on('error', () => { /* child closed stdin early; the exit code tells */ });
    if (input != null) child.stdin.end(Buffer.from(input, 'utf8')); else child.stdin.end();
  });
}

// Windows clipboard through PowerShell (STA). Text stays in memory.
function winClipboard() {
  const psExe = 'powershell.exe';
  const base = ['-NoProfile', '-NonInteractive', '-STA', '-Command'];
  return {
    read: async () => {
      const r = await runStdin(psExe, [...base, '[Console]::OutputEncoding=[Text.Encoding]::UTF8; $v = Get-Clipboard -Raw; if ($null -ne $v) { [Console]::Out.Write([string]$v) }'], null, { timeoutMs: 20000 });
      if (r.code !== 0) throw new Error('could not read the clipboard (exit ' + r.code + ')');
      return r.out;
    },
    clear: async () => {
      const r = await runStdin(psExe, [...base, 'Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Clipboard]::Clear()'], null, { timeoutMs: 20000 });
      return r.code === 0;
    },
  };
}
const noClipboard = { read: async () => { throw new Error('clipboard source works only on Windows PCs'); }, clear: async () => false };

function defaultWrangler(env = process.env) {
  if (isWin && env.LOCALAPPDATA) return path.join(env.LOCALAPPDATA, 'chplan_wrangler_r2');
  return '';
}
function defaultSsh(env = process.env) {
  if (isWin) { const p = path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe'); if (fs.existsSync(p)) return p; }
  return 'ssh';
}

// opts: getCfg() -> the "secrets" section of commander.config.json, underRoot(p) for local folders,
// audit(o), clipboard {read, clear}, spawnImpl, env (tests).
export function createSecrets(opts = {}) {
  const getCfg = opts.getCfg || (() => ({}));
  const underRoot = opts.underRoot || (() => true);
  const audit = opts.audit || (() => {});
  const env = opts.env || process.env;
  const clipboard = opts.clipboard || (isWin ? winClipboard() : noClipboard);
  const spawnImpl = opts.spawnImpl || spawn;
  const childEnv = () => cleanEnv(env);

  function wranglerCmd() {
    const c = getCfg() || {};
    const js = c.wranglerJs || (() => { const d = c.wranglerDir || defaultWrangler(env); return d ? path.join(d, 'node_modules', 'wrangler', 'bin', 'wrangler.js') : ''; })();
    if (!js || !fs.existsSync(js)) return { err: 'wrangler not found' + (js ? ': ' + js : '') + '. Set secrets.wranglerDir (folder with node_modules\\wrangler) in commander.config.json.' };
    return { cmd: c.node || process.execPath, pre: [js], cwd: c.wranglerDir || path.dirname(path.dirname(path.dirname(path.dirname(js)))) };
  }

  // ---- target parsing (no value involved yet)
  function parseTarget(t) {
    if (!t || typeof t !== 'object') return { err: 'each target must be an object' };
    const c = getCfg() || {};
    if (t.type === 'cloudflare') {
      if (!WORKER_RE.test(String(t.worker || ''))) return { err: 'cloudflare target needs a valid worker name' };
      return { type: 'cloudflare', worker: t.worker, label: 'cloudflare:' + t.worker };
    }
    if (t.type === 'ssh') {
      let s = t;
      if (t.target) {
        if (!TARGET_NAME_RE.test(String(t.target))) return { err: 'invalid ssh target name' };
        const named = (c.sshTargets || {})[t.target];
        if (!named) return { err: 'unknown ssh target "' + t.target + '" (add it to secrets.sshTargets in commander.config.json)' };
        s = { ...named, ...(t.file ? { file: t.file } : {}) };
      }
      const port = s.port === undefined ? 22 : Number(s.port);
      if (!HOST_RE.test(String(s.host || ''))) return { err: 'ssh target needs a valid host' };
      if (!USER_RE.test(String(s.user || ''))) return { err: 'ssh target needs a valid user' };
      if (!Number.isInteger(port) || port < 1 || port > 65535) return { err: 'invalid ssh port' };
      if (!RDIR_RE.test(String(s.dir || '')) || String(s.dir).split('/').includes('..')) return { err: 'ssh target needs an absolute dir (letters, digits, . _ - / only)' };
      if (s.identity_file !== undefined && (typeof s.identity_file !== 'string' || !path.isAbsolute(s.identity_file))) return { err: 'identity_file must be an absolute path' };
      const dir = String(s.dir).replace(/\/+$/, '') || '/';
      return { type: 'ssh', host: s.host, user: s.user, port, dir, identity: s.identity_file || '', fileName: s.file, label: `ssh:${t.target || s.host}` };
    }
    if (t.type === 'file') {
      const dir = String(t.dir || '');
      if (!dir || !path.isAbsolute(dir) || dir.split(/[\\/]/).includes('..')) return { err: 'file target needs an absolute dir' };
      if (!underRoot(dir)) return { err: 'folder not allowed (blocked by policy): ' + dir };
      return { type: 'file', dir: path.resolve(dir), fileName: t.file, label: 'file:' + path.basename(path.resolve(dir)) };
    }
    return { err: 'target type must be cloudflare, ssh or file' };
  }

  const sshArgs = (t, remote) => {
    const a = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-p', String(t.port)];
    if (t.identity) a.push('-i', t.identity, '-o', 'IdentitiesOnly=yes');
    a.push('--', `${t.user}@${t.host}`, remote);
    return a;
  };
  const q = (s) => "'" + s + "'"; // dir and file are checked to hold no quote or shell characters

  // Does the secret already exist? { exists } or { err }
  async function exists(t, name) {
    if (t.type === 'cloudflare') {
      const w = wranglerCmd(); if (w.err) return { err: w.err };
      const r = await runStdin(w.cmd, [...w.pre, 'secret', 'list', '--name', t.worker, '--format', 'json'], null, { cwd: w.cwd, env: childEnv(), spawnImpl });
      if (r.code !== 0) return { err: 'could not list the Worker secrets (log in with wrangler on this PC?): ' + scrub(r.err || r.out, null, 200) };
      const names = [...String(r.out).matchAll(/"name"\s*:\s*"([^"]+)"/g)].map((m) => m[1]);
      return { exists: names.includes(name) };
    }
    if (t.type === 'ssh') {
      const f = t.dir + '/' + t.file;
      const r = await runStdin(sshCmd(), sshArgs(t, `if [ -e ${q(f)} ]; then echo EXISTS; else echo FREE; fi`), null, { env: childEnv(), spawnImpl, timeoutMs: 30000 });
      if (r.code !== 0 || !/EXISTS|FREE/.test(r.out)) return { err: 'ssh check failed (exit ' + r.code + '): ' + scrub(r.err, null, 200) };
      return { exists: /EXISTS/.test(r.out) };
    }
    return { exists: fs.existsSync(path.join(t.dir, t.file)) };
  }
  const sshCmd = () => (getCfg() || {}).ssh || defaultSsh(env);

  async function putOne(t, name, value, overwrite) {
    if (t.type === 'cloudflare') {
      const w = wranglerCmd(); if (w.err) return { ok: false, error: w.err };
      const r = await runStdin(w.cmd, [...w.pre, 'secret', 'put', name, '--name', t.worker], value, { cwd: w.cwd, env: childEnv(), spawnImpl });
      return r.code === 0 ? { ok: true } : { ok: false, error: 'wrangler exit ' + r.code + ': ' + scrub(r.err || r.out, value) };
    }
    if (t.type === 'ssh') {
      const f = t.dir + '/' + t.file;
      // no overwrite: noclobber (O_EXCL) so an existing file is never touched. overwrite: temp file then rename.
      const remote = overwrite
        ? `umask 077 && mkdir -p ${q(t.dir)} && tmp=${q(t.dir + '/.' + t.file)}.tmp.$$ && cat > "$tmp" && mv -f "$tmp" ${q(f)}`
        : `umask 077 && mkdir -p ${q(t.dir)} && set -C && cat > ${q(f)}`;
      const r = await runStdin(sshCmd(), sshArgs(t, remote), value, { env: childEnv(), spawnImpl, timeoutMs: 60000 });
      return r.code === 0 ? { ok: true } : { ok: false, error: 'ssh exit ' + r.code + ': ' + scrub(r.err || r.out, value) };
    }
    const full = path.join(t.dir, t.file);
    try {
      fs.mkdirSync(t.dir, { recursive: true });
      if (overwrite && fs.existsSync(full)) {
        const tmp = path.join(t.dir, '.' + t.file + '.tmp-' + crypto.randomBytes(3).toString('hex'));
        fs.writeFileSync(tmp, value, { flag: 'wx', mode: 0o600 });
        fs.renameSync(tmp, full);
      } else fs.writeFileSync(full, value, { flag: 'wx', mode: 0o600 });
      return { ok: true };
    } catch (e) { return { ok: false, error: scrub(e.message, value) }; }
  }

  // Main entry. Order: check everything -> check targets -> get the value -> put -> clear clipboard -> forget the value.
  async function put(session, a = {}) {
    if (!session) return rej('session is required');
    const name = String(a.name || '');
    if (!NAME_RE.test(name)) return rej('name must be upper-case letters, digits and _ (e.g. HUB_KEY)');
    for (const k of ['value', 'secret', 'content', 'text']) if (a[k] !== undefined) return rej(`"${k}" is not accepted: the value must never pass through Claude. Use source "random" or "clipboard".`);
    const source = a.source;
    if (!['random', 'clipboard', 'file'].includes(source)) return rej('source must be "random", "clipboard" or "file"');
    let srcFile = '';
    if (source === 'file') {
      srcFile = String(a.source_file || '');
      if (!srcFile || !path.isAbsolute(srcFile) || srcFile.split(/[\\/]/).includes('..')) return rej('source "file" needs source_file: the full path of the secret file');
      if (!/^__key__/i.test(path.basename(srcFile))) return rej('source_file must be a secret file whose name starts with __KEY__');
      if (!underRoot(path.dirname(srcFile))) return rej('source_file folder not allowed (blocked by policy)');
      srcFile = path.resolve(srcFile);
    } else if (a.source_file !== undefined) return rej('source_file is only for source "file"');
    const bytes = a.random_bytes === undefined ? 32 : Number(a.random_bytes);
    if (source === 'random' && (!Number.isInteger(bytes) || bytes < 16 || bytes > 64)) return rej('random_bytes must be 16 to 64');
    const format = a.random_format || 'base64url';
    if (!['base64url', 'hex'].includes(format)) return rej('random_format must be base64url or hex');
    const expect = a.expect || 'any';
    if (!(expect in EXPECT)) return rej('expect must be one of: ' + Object.keys(EXPECT).join(', '));
    const minLen = a.min_length === undefined ? 8 : Number(a.min_length);
    if (!Number.isInteger(minLen) || minLen < 1 || minLen > 4096) return rej('min_length must be 1 to 4096');
    const overwrite = a.overwrite === true;
    const dry = a.dry_run === true;
    const list = Array.isArray(a.targets) ? a.targets : [];
    if (!list.length || list.length > 5) return rej('targets must list 1 to 5 targets');
    const targets = [];
    for (const raw of list) {
      const t = parseTarget(raw);
      if (t.err) return rej(t.err);
      if (t.type !== 'cloudflare') {
        t.file = t.fileName || name;
        if (!FILE_RE.test(t.file) || t.file === '..') return rej('invalid file name: ' + t.file);
      }
      if (t.type === 'file' && srcFile && path.join(t.dir, t.file).toLowerCase() === srcFile.toLowerCase()) return rej('a file target cannot be the source file itself');
      targets.push(t);
    }
    const labels = targets.map((t) => t.label + '/' + (t.type === 'cloudflare' ? name : t.file));
    if (new Set(labels).size !== labels.length) return rej('the same target is listed twice');
    if (a.confirmed !== true) return { ok: false, status: 'needs_approval', error: 'Putting a secret changes a live service: ask the owner in chat first, then call again with confirmed=true', action: 'secret_put' };

    // 1) every target must be reachable, and must not hold the secret yet (unless overwrite)
    const pre = [];
    for (const t of targets) {
      const e = await exists(t, name);
      if (e.err) { audit({ session, action: 'secret_put', name, targets: labels, outcome: 'precheck_failed', error: e.err }); return { ok: false, status: 'error', error: e.err, target: t.label, changed: 'nothing' }; }
      if (e.exists && !overwrite) { audit({ session, action: 'secret_put', name, targets: labels, outcome: 'exists' }); return { ok: false, status: 'rejected', error: `${name} already exists at ${t.label}. Nothing was changed. To replace it, ask the owner and call again with overwrite=true.`, changed: 'nothing' }; }
      pre.push(e.exists ? 'replace' : 'create');
    }

    // 2) the value
    let value = null; let clipCleared = null;
    if (source === 'random') value = makeRandom(bytes, format);
    else if (source === 'file') {
      // read into memory only; the content never goes into an answer, a log or another file
      try {
        const st = fs.statSync(srcFile);
        if (!st.isFile()) return rej('source_file is not a file');
        if (st.size > 4096) return rej('source_file is too big for a secret (' + st.size + ' bytes, limit 4096)');
        value = fs.readFileSync(srcFile).toString('utf8').replace(/^\uFEFF/, '').trim();
      } catch (e) { return { ok: false, status: 'error', error: e.code === 'ENOENT' ? 'source_file not found' : 'could not read source_file (' + (e.code || 'error') + ')', changed: 'nothing' }; }
    } else {
      try { value = await clipboard.read(); } catch (e) { return { ok: false, status: 'error', error: e.message, changed: 'nothing' }; }
      value = String(value == null ? '' : value).trim();
    }
    const len = value.length;
    const bad = !value ? (source === 'file' ? 'the source file is empty' : 'the clipboard is empty')
      : len < minLen ? `the value is too short (${len} characters, minimum ${minLen})`
      : (EXPECT[expect] && !EXPECT[expect].test(value)) ? `the ${source === 'file' ? 'file' : 'clipboard'} value does not look like ${expect} (${len} characters). Ask the owner to copy it again.`
      : (/[\r\n]/.test(value) ? 'the value has line breaks (copied more than one line?)' : '');
    if (bad) {
      if (source === 'clipboard') clipCleared = await clipboard.clear().catch(() => false);
      value = null;
      audit({ session, action: 'secret_put', name, source, targets: labels, outcome: 'bad_value', length: len });
      return { ok: false, status: 'rejected', error: bad, length: len, changed: 'nothing', clipboard_cleared: clipCleared };
    }

    // 3) put, in order; stop at the first failure
    const results = [];
    let failed = false;
    for (let i = 0; i < targets.length; i++) {
      const t = targets[i]; const where = labels[i];
      if (failed) { results.push({ target: where, ok: false, skipped: true }); continue; }
      if (dry) { results.push({ target: where, ok: true, dry_run: true, would: pre[i] }); continue; }
      const r = await putOne(t, name, value, overwrite);
      results.push(r.ok ? { target: where, ok: true, action: pre[i] === 'replace' ? 'replaced' : 'created' } : { target: where, ok: false, error: r.error });
      if (!r.ok) failed = true;
    }
    if (source === 'clipboard') clipCleared = await clipboard.clear().catch(() => false);
    value = null;
    audit({ session, action: 'secret_put', name, source, ...(srcFile ? { source_file: path.basename(srcFile) } : {}), targets: labels, overwrite, dry_run: dry, length: len, outcome: failed ? 'partial_or_failed' : 'done', results: results.map((r) => ({ target: r.target, ok: r.ok, skipped: !!r.skipped })) });
    const rep = { ok: !failed, status: failed ? 'error' : 'done', name, source, length: len, results };
    if (dry) rep.note = 'dry run: nothing was sent';
    if (source === 'clipboard') { rep.clipboard_cleared = clipCleared; if (!clipCleared) rep.warning = 'The clipboard could not be cleared. Ask the owner to copy something else.'; }
    if (failed && results.some((r) => r.ok && !r.dry_run)) rep.warning = (rep.warning ? rep.warning + ' ' : '') + 'Some targets got the secret and some did not: tell the owner which ones before trying again.';
    return rep;
  }

  return { put, _parseTarget: parseTarget };
}
