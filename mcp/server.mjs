// Win_MCP_Commander local MCP server - stdio, no third-party packages.
// Claude Desktop runs it as `node server.mjs` (claude_desktop_config.json).
// Config: env COMMANDER_CONFIG, or commander.config.json next to server.mjs
//   { "allowRoots": ["D:\\Inventor\\AGV_20261031"], "dataDir": "C:\\AI\\Win_MCP_Commander\\data" }
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createCore } from './core.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
// Version shown to clients: the folder name of a released core (core/versions/<v>/mcp), else the CORE_VERSION file next to it.
const CORE_VERSION = (() => {
  const vdir = path.dirname(here);
  if (path.basename(path.dirname(vdir)) === 'versions' && /^\d+\.\d+\.\d+$/.test(path.basename(vdir))) return path.basename(vdir);
  for (const f of [path.join(vdir, 'CORE_VERSION'), path.join(here, 'CORE_VERSION')]) { try { const v = fs.readFileSync(f, 'utf8').trim(); if (/^\d+\.\d+\.\d+$/.test(v)) return v; } catch { /* next */ } }
  return '0.0.0';
})();
const cfgPath = process.env.COMMANDER_CONFIG || path.join(here, 'commander.config.json');
let cfg;
try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch (e) { process.stderr.write(`cannot read config file: ${cfgPath} (${e.message})\n`); process.exit(1); }
if (!cfg.dataDir) cfg.dataDir = path.join(here, 'data');
// The launcher passes its install folder (keys, config, core files) so it is always protected.
// The config file itself is always protected too (it holds the folder policy).
const finishCfg = (c) => { if (!c.dataDir) c.dataDir = cfg.dataDir; c.protectedPaths = [...(c.protectedPaths || []), cfgPath]; if (process.env.COMMANDER_PROTECT_HOME) c.protectedPaths.push(process.env.COMMANDER_PROTECT_HOME); return c; };
finishCfg(cfg);
const allowLabel = Array.isArray(cfg.allowRoots) && cfg.allowRoots.length && !cfg.allowRoots.includes('*') ? `${cfg.allowRoots.length} allowed folder(s)` : 'all drives (protected paths excluded)';
const core = createCore(cfg);
// Folder policy changes (commander.config.json: allowRoots, denyRoots, denyDefaults) apply without a restart.
let cfgMtime = 0; try { cfgMtime = fs.statSync(cfgPath).mtimeMs; } catch {}
function reloadPolicyIfChanged() {
  try {
    const m = fs.statSync(cfgPath).mtimeMs;
    if (m === cfgMtime) return;
    const next = finishCfg(JSON.parse(fs.readFileSync(cfgPath, 'utf8')));
    core.reloadPolicy(next); cfgMtime = m;
    process.stderr.write('Folder policy reloaded from commander.config.json\n');
  } catch (e) { process.stderr.write('Folder policy NOT reloaded (kept the previous one): ' + e.message + '\n'); }
}

const SESSION = { type: 'string', description: 'Name of the calling Claude session/project (e.g. "CAD automation"). Only sessions with the same name can see and act on each other\'s jobs.' };
const LABEL = { type: 'string', description: 'Short Korean description of this action for the owner notice sent before it runs (max 40 chars, no paths or secrets). Default: the file name' };
const CONFIRMED = { type: 'boolean', description: 'true only after the owner confirmed this action in chat. Never set true without that confirmation.' };
const obj = (properties, required) => ({ type: 'object', properties, required });

const TOOLS = [
  { name: 'commander_run', description: 'Run a .bat/.ps1 (outside the blocked folders) in the background. Returns a job_id immediately, or, with wait_sec, waits up to that many seconds and returns the finished result (exit code, tail of stdout/stderr, verdict) in the same call. Jobs given the same lock name (e.g. "inventor") run one after another; different or no lock runs concurrently. Always set a lock for a resource that must run one at a time. Check progress/results with commander_status.',
    inputSchema: obj({ session: SESSION, script: { type: 'string', description: 'Full path of the .bat/.ps1 to run (outside blocked folders)' }, args: { type: 'string', description: 'Arguments (optional)' }, label: { type: 'string', description: 'Short Korean label shown in the owner notifications (max 40 chars, no paths or secrets). Default: the script file name' }, lock: { type: 'string', description: 'Resource lock name (optional)' }, timeout_sec: { type: 'number', description: 'Time limit in seconds. Passing it only marks the job; it is not killed. Default 1800' }, stall_sec: { type: 'number', description: 'Seconds without output change before the job is judged a suspected stall' }, logfile: { type: 'string', description: 'Progress log file (optional)' }, wait_sec: { type: 'number', description: 'Wait up to this many seconds (max 600) for the job to finish and return its result directly. Use for short jobs to avoid extra status/tail calls' }, tail_lines: { type: 'number', description: 'With wait_sec: lines of stdout/stderr to include (default 20)' }, notify: { type: 'string', enum: ['finish', 'blocked', 'both', 'none'], description: 'Send a short notification to the owner (needs a "notify" section in the config): when the job finishes, when it looks stuck (once), or both. Default none. Useful for long unattended jobs; not needed with wait_sec' }, watch_dir: { type: 'string', description: 'Folder whose changed files should be tracked (optional)' }, watch_procs: { type: 'array', items: { type: 'string' }, description: 'Process names to include in CPU/responsiveness checks (e.g. ["Inventor"]). Checked only; never killed' } }, ['session', 'script']) },
  { name: 'commander_status', description: 'Return a job\'s state and a verdict (CPU growth, unresponsive windows, window titles, output changes, plus verdict and evidence). When a job is slow or looks stuck, judge from verdict and evidence: if "normal delay", wait; if "suspected waiting on a dialog" / "suspected stall" / "not responding", check the screen with commander_screenshot, tell the owner, and get confirmation before acting (commander_kill). This tool changes nothing.',
    inputSchema: obj({ session: SESSION, job_id: { type: 'string' } }, ['session', 'job_id']) },
  { name: 'commander_jobs', description: 'List the jobs started by my session (state, start/end time, result file path).', inputSchema: obj({ session: SESSION }, ['session']) },
  { name: 'commander_kill', description: 'Force-kill only the processes of a job started by my session (only processes the commander started; watch_procs are not targets). Queued jobs are cancelled. High risk: get the owner\'s chat confirmation, then confirmed=true.',
    inputSchema: obj({ session: SESSION, job_id: { type: 'string' }, confirmed: CONFIRMED, label: LABEL }, ['session', 'job_id', 'confirmed']) },
  { name: 'commander_screenshot', description: 'Capture the whole screen and return it as an image. For checking dialogs or error windows. May fail if the screen is locked.', inputSchema: obj({ session: SESSION, label: LABEL }, ['session']) },
  { name: 'commander_trash', description: 'Delete files/folders by moving them to the Windows Recycle Bin (restorable from the Recycle Bin; on a Google Drive volume they go to Drive\'s own trash). Refused when the item cannot go to a Recycle Bin (drive without one, bin nearly full, path 260+ characters, file in use) - there is no permanent delete. The allowed root itself cannot be deleted. High risk: owner\'s chat confirmation, then confirmed=true.',
    inputSchema: obj({ session: SESSION, path: { type: 'string' }, paths: { type: 'array', items: { type: 'string' }, description: 'Several at once (instead of path)' }, confirmed: CONFIRMED, confirm_note: { type: 'string', description: 'One line describing what the owner confirmed (for the log)' }, label: LABEL }, ['session', 'confirmed']) },
  { name: 'commander_move', description: 'Move within allowed folders (refused if the destination exists; never overwrites). High risk: owner\'s confirmation, then confirmed=true.',
    inputSchema: obj({ session: SESSION, src: { type: 'string' }, dst: { type: 'string', description: 'New full path' }, confirmed: CONFIRMED, label: LABEL }, ['session', 'src', 'dst', 'confirmed']) },
  { name: 'commander_rename', description: 'Rename a file/folder (refused if the name exists). High risk: owner\'s confirmation, then confirmed=true.',
    inputSchema: obj({ session: SESSION, path: { type: 'string' }, new_name: { type: 'string' }, confirmed: CONFIRMED, label: LABEL }, ['session', 'path', 'new_name', 'confirmed']) },
  { name: 'commander_list', description: 'List a folder (read-only). sort="time" sorts by most recently modified.',
    inputSchema: obj({ session: SESSION, path: { type: 'string' }, recurse: { type: 'boolean' }, sort: { type: 'string', enum: ['name', 'time'] }, max: { type: 'number' } }, ['session', 'path']) },
  { name: 'commander_tail', description: 'Read the end of a file (read-only; works on logs still being written). Use encoding="cp949" for Korean-Windows batch output. To see a job\'s output give job_id (and stream "stdout"/"stderr") instead of path.',
    inputSchema: obj({ session: SESSION, path: { type: 'string' }, job_id: { type: 'string' }, stream: { type: 'string', enum: ['stdout', 'stderr'] }, lines: { type: 'number' }, encoding: { type: 'string', enum: ['utf8', 'cp949'] } }, ['session']) },
  { name: 'commander_write', description: 'Create or change a text/binary file. Default mode "create" refuses to touch an existing file. mode "overwrite" first moves the old file to the Windows Recycle Bin (on Google Drive, Drive keeps the old version) and is refused if that is not possible, "append" adds to the end. Files that can run code (.bat .ps1 .exe .js ...) need their own approval level (action write_exec). No confirmation is needed (everything outside the blocked folders is allowed; every write is logged). Use encoding "utf8bom" for .ps1/.bat files containing Korean text, eol "crlf" for .bat.',
    inputSchema: obj({ session: SESSION, path: { type: 'string' }, content: { type: 'string' }, mode: { type: 'string', enum: ['create', 'overwrite', 'append'] }, encoding: { type: 'string', enum: ['utf8', 'utf8bom', 'base64'] }, eol: { type: 'string', enum: ['lf', 'crlf'] }, make_parents: { type: 'boolean', description: 'create missing parent folders' }, label: LABEL }, ['session', 'path', 'content']) },
  { name: 'commander_read', description: 'Read a file (text or base64) in chunks of up to 1 MB: use offset and next_offset to continue. encoding "cp949" for Korean batch output. Read-only. To read a job\'s output give job_id (and stream) instead of path.',
    inputSchema: obj({ session: SESSION, path: { type: 'string' }, job_id: { type: 'string' }, stream: { type: 'string', enum: ['stdout', 'stderr'] }, offset: { type: 'number' }, length: { type: 'number' }, encoding: { type: 'string', enum: ['utf8', 'cp949', 'base64'] } }, ['session']) },
  { name: 'commander_copy', description: 'Copy a file or folder (never overwrites; the destination must not exist). Protected items inside a folder are skipped.',
    inputSchema: obj({ session: SESSION, src: { type: 'string' }, dst: { type: 'string', description: 'new full path' }, label: LABEL }, ['session', 'src', 'dst']) },
  { name: 'commander_notify', description: 'Send a short notification (max 200 characters) to the owner through the channel set in the config (Windows toast, ntfy, webhook or Telegram). Use it when work is finished or blocked and the owner is away. Never put paths, file contents or secrets in the text. test=true sends a test message; info=true shows which channel is configured without sending.',
    inputSchema: obj({ session: SESSION, text: { type: 'string', description: 'Short message (no paths or contents)' }, title: { type: 'string' }, test: { type: 'boolean' }, info: { type: 'boolean' } }, ['session']) },
  { name: 'commander_secret_put', description: 'Put a secret (API key, token, password) into a Cloudflare Worker secret and/or a file on a Linux server (ssh) or on this PC, WITHOUT the value passing through Claude. The value comes from source "random" (made on this PC), "clipboard" (the owner copied it on this PC; the clipboard is cleared afterwards) or "file" (a __KEY__ secret file on this PC, read in memory only, e.g. when a Worker secret must equal a key file the PCs already hold). One call can put the same value into up to 5 targets (e.g. a Worker secret and the matching key file on a server). The answer has only the name, the length and success per target, never the value. Existing secrets are not replaced unless overwrite=true. Needs wrangler logged in on this PC for cloudflare targets and ssh key login for ssh targets. Every call changes a live service: ask the owner in chat first, then confirmed=true. Never ask the owner to paste a secret into the chat.',
    inputSchema: obj({ session: SESSION, name: { type: 'string', description: 'Secret name in upper case, e.g. HUB_KEY. Also the default file name for ssh/file targets' }, source: { type: 'string', enum: ['random', 'clipboard', 'file'], description: 'random: new random key made on this PC. clipboard: what the owner copied on this PC (then cleared). file: a __KEY__ secret file on this PC (read in memory only; give source_file)' }, source_file: { type: 'string', description: 'source file: full path of the secret file (name starts with __KEY__). Its content is never shown' }, targets: { type: 'array', description: '1 to 5 targets that get the same value, in this order', items: { type: 'object', properties: { type: { type: 'string', enum: ['cloudflare', 'ssh', 'file'] }, worker: { type: 'string', description: 'cloudflare: Worker name' }, target: { type: 'string', description: 'ssh: a name from secrets.sshTargets in commander.config.json (instead of host/user/dir)' }, host: { type: 'string' }, user: { type: 'string' }, port: { type: 'number' }, identity_file: { type: 'string', description: 'ssh: private key file on this PC (full path)' }, dir: { type: 'string', description: 'ssh: absolute folder on the server; file: folder on this PC' }, file: { type: 'string', description: 'file name (default: name)' } }, required: ['type'] } }, random_bytes: { type: 'number', description: 'random: bytes of randomness, 16-64 (default 32)' }, random_format: { type: 'string', enum: ['base64url', 'hex'] }, expect: { type: 'string', enum: ['any', 'google_client_id', 'google_client_secret'], description: 'clipboard: shape check before anything is sent (default any)' }, min_length: { type: 'number', description: 'refuse shorter values (default 8)' }, overwrite: { type: 'boolean', description: 'replace an existing secret (only when the owner asked for a rotation)' }, dry_run: { type: 'boolean', description: 'check targets and the value shape, send nothing' }, confirmed: CONFIRMED, label: LABEL }, ['session', 'name', 'source', 'targets', 'confirmed']) },
  { name: 'commander_mkdir', description: 'Create a folder (parents included). Succeeds without change if it already exists.',
    inputSchema: obj({ session: SESSION, path: { type: 'string' }, label: LABEL }, ['session', 'path']) },
];

const HANDLERS = {
  commander_run: async (a) => {
    const r = core.run(a.session, a);
    const w = Math.min(Math.max(Number(a.wait_sec) || 0, 0), 600);
    if (!r.ok || !w) return r;
    return core.waitResult(a.session, r.job_id, w, Number(a.tail_lines) || 20);
  },
  commander_status: (a) => core.status(a.session, a.job_id),
  commander_jobs: (a) => core.jobList(a.session),
  commander_kill: (a) => core.kill(a.session, a.job_id, a.confirmed),
  commander_screenshot: () => core.screenshot(),
  commander_trash: (a) => core.trash(a.session, a),
  commander_move: (a) => core.move(a.session, a),
  commander_rename: (a) => core.rename(a.session, a),
  commander_list: (a) => core.list(a),
  commander_tail: (a) => core.tail(a),
  commander_write: async (a) => {
    const r = await core.write(a.session, a);
    if (r && r.ok && /\.(bat|cmd)$/i.test(String(a.path || '')) && /[^\x00-\x7F]/.test(String(a.content || '')) && (a.encoding || 'utf8') === 'utf8') {
      r.warning = 'This batch file contains non-ASCII text saved as UTF-8. cmd.exe may misread it (Korean paths/messages). Keep .bat files ASCII-only and pass Korean paths from a .mjs/.ps1 (utf8bom) wrapper.';
    }
    return r;
  },
  commander_read: (a) => core.read(a.session, a),
  commander_copy: (a) => core.copy(a.session, a),
  commander_mkdir: (a) => core.mkdir(a.session, a),
  commander_notify: (a) => core.notify(a.session, a),
  commander_secret_put: (a) => core.secretPut(a.session, a),
};

const INSTRUCTIONS = 'Win_MCP_Commander does Windows work Claude cannot do directly (run batch/script files, read/write/copy files, make folders, delete/move/rename, screenshots, putting secrets into Cloudflare Workers or server key files without seeing them). Put your session name in every call. Folders the owner blocked and the default protected paths are refused. Everywhere else, reading, writing, copying and making folders need no confirmation. Only delete (to the Windows Recycle Bin), move, rename, kill and secret_put need the owner\'s chat confirmation first, then call with confirmed=true.';

// Handle one request and return the response object (null for a notification). Shared by stdio and HTTP.
async function dispatch(msg) {
  const { id, method, params } = msg || {};
  const isReq = id !== undefined && id !== null;
  const reply = (r) => (isReq ? { jsonrpc: '2.0', id, ...r } : null);
  try {
    if (method === 'initialize') {
      return reply({ result: { protocolVersion: (params && params.protocolVersion) || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'Win_MCP_Commander', version: CORE_VERSION }, instructions: INSTRUCTIONS } });
    }
    if (method === 'ping') return reply({ result: {} });
    // The hub tells this PC that a new signed release is out: check now (delay, quiet hours and canary rules still apply).
    if (method === 'commander/update_available') {
      const a = await import('./auto_update.mjs').catch(() => null);
      return reply({ result: { ok: !!(a && a.kick()) } });
    }
    if (method === 'tools/list') return reply({ result: { tools: TOOLS } });
    if (method === 'tools/call') {
      reloadPolicyIfChanged();
      const h = HANDLERS[params && params.name];
      if (!h) return reply({ error: { code: -32602, message: 'unknown tool: ' + (params && params.name) } });
      const args = params.arguments || {};
      const out = await core.guard(args.session, params.name, args, () => h(args));
      const content = [{ type: 'text', text: JSON.stringify(out, null, 2) }];
      if (params.name === 'commander_screenshot' && out && out.ok && out.path) {
        content.push({ type: 'image', data: fs.readFileSync(out.path).toString('base64'), mimeType: 'image/png' });
      }
      return reply({ result: { content, isError: out && out.ok === false } });
    }
    if (isReq) return reply({ error: { code: -32601, message: 'unsupported method: ' + method } });
    return null;
  } catch (e) {
    return reply({ result: { content: [{ type: 'text', text: 'internal error: ' + e.message }], isError: true } });
  }
}

// UI auto-update (tray/language/blocked-folders window) shipped inside the core release. Runs once, a few seconds after start.
// Automatic updates (no "check for updates" step): see auto_update.mjs. Settings in commander.config.json.
import('./auto_update.mjs').then((a) => import('./ui_sync.mjs').then((u) => a.startAutoUpdate({ home: u.homeOf(here), cfgPath, log: (t) => process.stderr.write(t + '\n') }))).catch(() => {});
// UI files are written only by a confirmed core, so check again whenever core/state.json changes (e.g. this core was just confirmed).
{
  let lastState = null;
  const tick = () => import('./ui_sync.mjs').then((m) => {
    const home = m.homeOf(here); if (!home) return;
    let st = ''; try { st = fs.readFileSync(path.join(home, 'core', 'state.json'), 'utf8'); } catch { /* none */ }
    if (st === lastState) return; lastState = st;
    m.syncUi({ here, home, log: (t) => process.stderr.write(t + '\n') });
  }).catch(() => {});
  setTimeout(tick, 5000).unref();
  setInterval(tick, 30000).unref();
}

const useHttp = process.argv.includes('--http') || process.env.COMMANDER_HTTP === '1';

if (!useHttp) {
  // stdio mode: for local clients such as Claude Desktop
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let msg; try { msg = JSON.parse(line); } catch { return; }
    const r = await dispatch(msg);
    if (r) process.stdout.write(JSON.stringify(r) + '\n');
  });
  rl.on('close', () => process.exit(0));
  process.stderr.write(`Win_MCP_Commander MCP server started (stdio, ${allowLabel}, data ${cfg.dataDir})\n`);
} else {
  // HTTP mode (remote connector): listens on 127.0.0.1 only and serves only requests with the right shared-key header.
  // Outside requests arrive only via Cloudflare Worker (OAuth check) -> tunnel -> this server.
  const { startHttp } = await import('./http.mjs');
  const key = process.env.COMMANDER_HTTP_KEY || cfg.httpKey;
  const port = Number(process.env.COMMANDER_HTTP_PORT || cfg.httpPort || 8787);
  if (!key || String(key).length < 24) { process.stderr.write('HTTP mode needs a shared key of at least 24 characters (COMMANDER_HTTP_KEY or httpKey in the config).\n'); process.exit(1); }
  startHttp({ dispatch, key, port }).then((srv) => {
    process.stderr.write(`Win_MCP_Commander MCP server started (HTTP 127.0.0.1:${srv.address().port}, ${allowLabel})\n`);
  });
}
