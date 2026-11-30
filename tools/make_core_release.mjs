// Builds a core release folder: manifest.json, manifest.sig and flat asset files (mcp__core.mjs, ...).
//   node tools/make_core_release.mjs --out <dir> [--version X.Y.Z] [--src <mcp dir>] [--min-shell X.Y.Z]
//                                    [--notes "text"] [--key <private.pem>]
// Signing key: --key <file> or the CORE_SIGNING_KEY environment variable (PEM text, e.g. a CI secret).
// Without a key the manifest is written unsigned (the shell will refuse it).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SHELL_API, assetName, keyIdOf } from '../portable/updater.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const out = opt('--out');
if (!out) { console.error('usage: node tools/make_core_release.mjs --out <dir> [--version X.Y.Z] [--key <private.pem>]'); process.exit(1); }
const src = opt('--src') || path.join(root, 'mcp');
const version = opt('--version') || fs.readFileSync(path.join(root, 'mcp', 'CORE_VERSION'), 'utf8').trim();
if (!/^\d+\.\d+\.\d+$/.test(version)) { console.error(`invalid version: ${version}`); process.exit(1); }
if (fs.existsSync(out) && fs.readdirSync(out).length) { console.error(`REFUSED: ${out} is not empty.`); process.exit(1); }

// UI files (tray, language strings, blocked-folders window) travel inside the signed core release; see mcp/ui_sync.mjs.
// PowerShell files get a UTF-8 BOM and CRLF like build_local.sh, so Windows PowerShell 5.1 reads Korean text correctly.
function uiBundle() {
  const P = path.join(root, 'portable');
  const uiVersion = (opt('--ui-version') || fs.readFileSync(path.join(P, 'UI_VERSION'), 'utf8')).trim();
  const ps = (n) => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(fs.readFileSync(path.join(P, n), 'utf8').replace(/^\uFEFF/, '').replace(/\r?\n/g, '\r\n'), 'utf8')]);
  const files = { 'tray.ps1': ps('tray.ps1'), 'i18n.ps1': ps('i18n.ps1'), 'protect_folders.ps1': ps('protect_folders.ps1'), 'UI_VERSION.txt': Buffer.from(uiVersion + '\r\n'), 'hub/hubrun.mjs': fs.readFileSync(path.join(P, 'hubrun.mjs')), 'hub/relay.mjs': fs.readFileSync(path.join(P, 'relay.mjs')) };
  return Buffer.from(JSON.stringify({ version: uiVersion, files: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, v.toString('base64')])) }) + '\n');
}
const files = {
  'mcp/core.mjs': fs.readFileSync(path.join(src, 'core.mjs')),
  'mcp/notify.mjs': fs.readFileSync(path.join(src, 'notify.mjs')),
  'mcp/http.mjs': fs.readFileSync(path.join(src, 'http.mjs')),
  'mcp/server.mjs': fs.readFileSync(path.join(src, 'server.mjs')),
  'mcp/package.json': Buffer.from('{"type":"module"}\n'),
  'mcp/ui_sync.mjs': fs.readFileSync(path.join(src, 'ui_sync.mjs')),
  'mcp/auto_update.mjs': fs.readFileSync(path.join(src, 'auto_update.mjs')),
  'mcp/ui.json': uiBundle(),
};
fs.mkdirSync(out, { recursive: true });
const entries = [];
for (const [p, bytes] of Object.entries(files)) {
  fs.writeFileSync(path.join(out, assetName(p)), bytes);
  entries.push({ path: p, size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') });
}
const manifest = { format: 1, name: 'Win_MCP_Commander-core', version, shellApi: SHELL_API, minShell: opt('--min-shell') || '0.4.0', created: new Date().toISOString(), notes: opt('--notes') || '', files: entries };
const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
fs.writeFileSync(path.join(out, 'manifest.json'), manifestBytes);

const pem = opt('--key') ? fs.readFileSync(opt('--key'), 'utf8') : (process.env.CORE_SIGNING_KEY || '');
if (!pem) { console.log(`Core ${version}: manifest written UNSIGNED (no key). The shell will refuse it.`); process.exit(0); }
const priv = crypto.createPrivateKey(pem);
const id = keyIdOf(crypto.createPublicKey(priv));
fs.writeFileSync(path.join(out, 'manifest.sig'), `${id}:${crypto.sign(null, manifestBytes, priv).toString('base64')}\n`);
console.log(`Core ${version}: ${entries.length} files, signed with key ${id} -> ${out}`);
