// Win_MCP_Commander updater (part of the shell). No third-party packages.
//
// Downloads a signed "core" release, verifies it and stages it under core/versions/<version>/.
// It only marks the release as pending in core/state.json. The launcher (run.mjs) performs the
// actual switch, the probation check and the rollback.
//
// Usage (via update.bat):
//   node updater.mjs                  install the latest release from "updateBase" in commander.config.json
//   node updater.mjs --check          only report whether a newer release is available
//   node updater.mjs --from <folder>  offline update from a local folder (same files as a release)
//   node updater.mjs --base <url>     use this base address instead of the configured one
//   node updater.mjs --retry-bad      allow a version that was rolled back before
//   node updater.mjs --rollback       switch back to the previous core version
//   node updater.mjs --status         show current / previous / pending / bad versions
//
// Exit codes: 0 done, 2 nothing to do (already up to date / no pending), 1 refused or failed.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const SHELL_VERSION = '0.4.2';
export const SHELL_API = 1;
export const DEFAULT_UPDATE_BASE = 'https://github.com/ChicagoPlan/win-mcp-commander/releases/latest/download';
export const LIMITS = { file: 2 * 1024 * 1024, total: 10 * 1024 * 1024, count: 50 };
const PATH_RE = /^mcp\/[A-Za-z0-9_.-]+\.(mjs|json)$/;
const VER_RE = /^\d+\.\d+\.\d+$/;
const REQUIRED = ['mcp/server.mjs', 'mcp/core.mjs', 'mcp/http.mjs', 'mcp/package.json'];

export const cmpVer = (a, b) => {
  const x = String(a).split('.').map(Number); const y = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
};
export const assetName = (p) => p.replace(/\//g, '__');

// ---- state (core/state.json). The updater only writes "pending"; the launcher owns the rest. ----
const emptyState = () => ({ current: null, previous: null, pending: null, bad: [] });
export const statePath = (home) => path.join(home, 'core', 'state.json');
export function loadState(home) {
  try {
    const s = JSON.parse(fs.readFileSync(statePath(home), 'utf8'));
    return { ...emptyState(), ...s, bad: Array.isArray(s.bad) ? s.bad : [] };
  } catch { return emptyState(); }
}
export function saveState(home, st) {
  const f = statePath(home);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(st, null, 2) + '\n');
  fs.renameSync(tmp, f);
}
// ---- deciding a core on probation (shared by the Claude-app launcher run_local.mjs and the hub runner hubrun.mjs) ----
// Whoever decides first wins: commit and mark-bad act only while the version is still "pending", under a lock file,
// so the two never undo each other. A decision already made by the other side is left alone (returns false).
function lockState(home) {
  const f = path.join(home, 'core', 'state.lock');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  for (let i = 0; i < 100; i++) {
    try { const fd = fs.openSync(f, 'wx'); fs.writeSync(fd, String(process.pid)); fs.closeSync(fd); return () => { try { fs.rmSync(f, { force: true }); } catch {} }; }
    catch { try { if (Date.now() - fs.statSync(f).mtimeMs > 30000) { fs.rmSync(f, { force: true }); continue; } } catch {} Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); }
  }
  throw new Error('core/state.lock is busy');
}
export function commitCore(home, v) {
  const unlock = lockState(home);
  try {
    const st = loadState(home);
    if (st.current === v && st.pending !== v) return false; // already committed (by the other side)
    if (st.pending !== v) return false;                       // decided otherwise meanwhile
    st.pending = null; if (st.current !== v) { st.previous = st.current; st.current = v; }
    saveState(home, st); return true;
  } finally { unlock(); }
}
export function markBadCore(home, v) {
  const unlock = lockState(home);
  try {
    const st = loadState(home);
    if (st.pending !== v) return false; // already committed or rejected: leave it
    if (!st.bad.includes(v)) st.bad.push(v); st.pending = null;
    saveState(home, st); return true;
  } finally { unlock(); }
}
export function pruneCores(home) {
  const st = loadState(home);
  const keep = new Set([st.current, st.previous, st.pending].filter(Boolean));
  try { for (const n of fs.readdirSync(path.join(home, 'core', 'versions'))) if (!keep.has(n)) fs.rmSync(path.join(home, 'core', 'versions', n), { recursive: true, force: true }); } catch {}
}

export function builtinCoreVersion(home) {
  try { const v = fs.readFileSync(path.join(home, 'app', 'CORE_VERSION'), 'utf8').trim(); return VER_RE.test(v) ? v : '0.0.0'; } catch { return '0.0.0'; }
}

// ---- keys and signatures (Ed25519) ----
export const keyIdOf = (pub) => crypto.createHash('sha256').update(pub.export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 16);
export function loadTrustedKeys(home) {
  const keys = new Map();
  let names = [];
  try { names = fs.readdirSync(path.join(home, 'update_keys')).filter((n) => n.endsWith('.pem')); } catch {}
  for (const n of names) {
    try {
      const k = crypto.createPublicKey(fs.readFileSync(path.join(home, 'update_keys', n), 'utf8'));
      if (k.asymmetricKeyType === 'ed25519') keys.set(keyIdOf(k), k);
    } catch {}
  }
  return keys;
}
export function verifySignature(manifestBytes, sigText, keys) {
  const m = /^([0-9a-f]{16}):([A-Za-z0-9+/=]+)\s*$/.exec(String(sigText));
  if (!m) return false;
  const key = keys.get(m[1]);
  if (!key) return false;
  try { return crypto.verify(null, manifestBytes, key, Buffer.from(m[2], 'base64')); } catch { return false; }
}

// ---- manifest validation ----
export function validateManifest(m) {
  if (!m || typeof m !== 'object') return 'manifest is not an object';
  if (m.format !== 1) return 'unsupported manifest format';
  if (!VER_RE.test(m.version || '')) return 'invalid version';
  if (m.shellApi !== SHELL_API) return `needs shell API ${m.shellApi}, this shell provides ${SHELL_API}`;
  if (!VER_RE.test(m.minShell || '')) return 'invalid minShell';
  if (cmpVer(SHELL_VERSION, m.minShell) < 0) return `needs shell ${m.minShell} or newer (this shell is ${SHELL_VERSION}); install a newer shell package first`;
  if (!Array.isArray(m.files) || m.files.length < 1 || m.files.length > LIMITS.count) return 'invalid file list';
  const seen = new Set(); let total = 0;
  for (const f of m.files) {
    if (!f || typeof f.path !== 'string' || !PATH_RE.test(f.path) || f.path.includes('..')) return `file path not allowed: ${f && f.path}`;
    if (seen.has(f.path)) return `duplicate file: ${f.path}`;
    seen.add(f.path);
    if (!/^[0-9a-f]{64}$/.test(f.sha256 || '')) return `invalid sha256 for ${f.path}`;
    if (!Number.isInteger(f.size) || f.size < 0 || f.size > LIMITS.file) return `invalid size for ${f.path}`;
    total += f.size;
  }
  if (total > LIMITS.total) return 'release is too large';
  for (const r of REQUIRED) if (!seen.has(r)) return `missing required file: ${r}`;
  return null;
}

// ---- download (https, localhost http for tests, or a local folder for offline updates) ----
async function fetchBytes(base, name, maxBytes) {
  if (/^https:\/\//i.test(base) || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(base)) {
    const url = base.replace(/\/+$/, '') + '/' + encodeURIComponent(name);
    const r = await fetch(url, { signal: AbortSignal.timeout(30000), redirect: 'follow' });
    if (!r.ok) throw new Error(`download failed: ${name} (HTTP ${r.status})`);
    if (Number(r.headers.get('content-length') || 0) > maxBytes) throw new Error(`file too large: ${name}`);
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > maxBytes) throw new Error(`file too large: ${name}`);
    return buf;
  }
  if (/^http:\/\//i.test(base)) throw new Error('plain http is not allowed (use https)');
  const dir = /^file:\/\//i.test(base) ? fileURLToPath(base) : base;
  const f = path.join(dir, name);
  let st; try { st = fs.statSync(f); } catch { throw new Error(`file not found: ${f}`); }
  if (st.size > maxBytes) throw new Error(`file too large: ${name}`);
  return fs.readFileSync(f);
}

// ---- main operation ----
export async function installOrCheck({ home, base, dryRun = false, retryBad = false, log = console.log }) {
  const fail = (code, message) => ({ ok: false, code, message });
  const keys = loadTrustedKeys(home);
  if (!keys.size) return fail('disabled', 'Updates are disabled: no trusted public key in update_keys/. (This is normal until a signing key has been set up.)');
  if (!base) return fail('no_source', 'No update source. Set "updateBase" in commander.config.json, or use --base <url> / --from <folder>.');

  let manifestBytes, sigText;
  try {
    manifestBytes = await fetchBytes(base, 'manifest.json', 256 * 1024);
    sigText = (await fetchBytes(base, 'manifest.sig', 4096)).toString('utf8');
  } catch (e) { return fail('download_failed', e.message); }
  if (!verifySignature(manifestBytes, sigText, keys)) return fail('bad_signature', 'REFUSED: the manifest signature is not valid for any trusted key.');
  let m;
  try { m = JSON.parse(manifestBytes.toString('utf8')); } catch { return fail('invalid_manifest', 'manifest.json is not valid JSON'); }
  const bad = validateManifest(m);
  if (bad) return fail('invalid_manifest', `REFUSED: ${bad}`);

  const st = loadState(home);
  const current = st.current || builtinCoreVersion(home);
  if (st.bad.includes(m.version) && !retryBad) return fail('bad_version', `Version ${m.version} was rolled back earlier. Use --retry-bad to try it again.`);
  if (cmpVer(m.version, current) <= 0) return { ok: true, code: 'up_to_date', message: `Already up to date (current core ${current}, release ${m.version}).`, version: m.version };
  if (st.pending) return fail('pending_exists', `An update (${st.pending}) is already pending. Wait for the launcher to finish it.`);
  if (dryRun) return { ok: true, code: 'available', message: `Update available: ${current} -> ${m.version} (signature OK).`, version: m.version };

  const tmp = path.join(home, 'core', `tmp-${process.pid}-${Date.now()}`);
  const target = path.join(home, 'core', 'versions', m.version);
  try {
    for (const f of m.files) {
      const bytes = await fetchBytes(base, assetName(f.path), f.size);
      if (bytes.length !== f.size) throw Object.assign(new Error(`size mismatch: ${f.path}`), { code: 'hash_mismatch' });
      if (crypto.createHash('sha256').update(bytes).digest('hex') !== f.sha256) throw Object.assign(new Error(`sha256 mismatch: ${f.path}`), { code: 'hash_mismatch' });
      const out = path.join(tmp, ...f.path.split('/'));
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, bytes);
      log(`  ok ${f.path} (${f.size} bytes)`);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.rmSync(target, { recursive: true, force: true });
    fs.renameSync(tmp, target);
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    return fail(e.code || 'download_failed', `REFUSED: ${e.message}`);
  }
  const st2 = loadState(home);
  st2.pending = m.version;
  st2.bad = st2.bad.filter((v) => v !== m.version);
  saveState(home, st2);
  return { ok: true, code: 'staged', message: `Core ${m.version} verified and staged. The launcher will switch to it within a few seconds and roll back automatically if it does not start cleanly.`, version: m.version };
}

export function requestRollback(home) {
  const st = loadState(home);
  if (!st.previous) return { ok: false, code: 'no_previous', message: 'There is no previous core version to go back to.' };
  if (!fs.existsSync(path.join(home, 'core', 'versions', st.previous, 'mcp', 'server.mjs'))) return { ok: false, code: 'no_previous', message: `Files for ${st.previous} are missing.` };
  if (st.pending) return { ok: false, code: 'pending_exists', message: `An update (${st.pending}) is already pending.` };
  st.pending = st.previous;
  saveState(home, st);
  return { ok: true, code: 'staged', message: `Going back to core ${st.previous}.`, version: st.previous };
}

// ---- command line ----
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const here = process.env.COMMANDER_HOME || path.dirname(fileURLToPath(import.meta.url));
  const args = process.argv.slice(2);
  const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
  const done = (r) => { console.log(r.message); process.exit(r.ok ? (r.code === 'up_to_date' ? 2 : 0) : 1); };
  if (args.includes('--status')) {
    const st = loadState(here);
    console.log(`shell ${SHELL_VERSION} (api ${SHELL_API}); built-in core ${builtinCoreVersion(here)}`);
    console.log(`current ${st.current || '(built-in)'}  previous ${st.previous || '-'}  pending ${st.pending || '-'}  rolled back ${st.bad.join(', ') || '-'}`);
    console.log(`trusted keys: ${loadTrustedKeys(here).size}`);
    process.exit(0);
  }
  if (args.includes('--rollback')) done(requestRollback(here));
  let base = opt('--from') || opt('--base');
  if (!base) { try { base = JSON.parse(fs.readFileSync(path.join(here, 'commander.config.json'), 'utf8')).updateBase; } catch {} }
  if (!base) base = DEFAULT_UPDATE_BASE;
  done(await installOrCheck({ home: here, base, dryRun: args.includes('--check'), retryBad: args.includes('--retry-bad') }));
}
