// The UI/hub bundle (mcp/ui.json) shared by the signed core release and the local edition package.
// PowerShell files get a UTF-8 BOM and CRLF so Windows PowerShell 5.1 reads Korean text correctly.
//   node tools/make_ui_json.mjs [--ui-version vX.Y.Z]   -> prints ui.json
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export function uiBundle(uiVersionOverride) {
  const P = path.join(root, 'portable');
  const uiVersion = (uiVersionOverride || fs.readFileSync(path.join(P, 'UI_VERSION'), 'utf8')).trim();
  const ps = (n) => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(fs.readFileSync(path.join(P, n), 'utf8').replace(/^\uFEFF/, '').replace(/\r?\n/g, '\r\n'), 'utf8')]);
  const files = { 'tray.ps1': ps('tray.ps1'), 'i18n.ps1': ps('i18n.ps1'), 'protect_folders.ps1': ps('protect_folders.ps1'), 'UI_VERSION.txt': Buffer.from(uiVersion + '\r\n'), 'hub/hubrun.mjs': fs.readFileSync(path.join(P, 'hubrun.mjs')), 'hub/relay.mjs': fs.readFileSync(path.join(P, 'relay.mjs')) };
  return Buffer.from(JSON.stringify({ version: uiVersion, files: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, v.toString('base64')])) }) + '\n');
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf('--ui-version');
  process.stdout.write(uiBundle(i > 0 ? process.argv[i + 1] : undefined));
}
