// Win_MCP_Commander path-policy test for Windows (also runs on Linux with POSIX equivalents).
//   node policytest.mjs <work dir> <path to mcp/core.mjs>
// Creates everything under <work dir>; touches nothing else. Prints PASS/FAIL lines and RESULT.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const work = path.resolve(process.argv[2]);
const coreUrl = pathToFileURL(path.resolve(process.argv[3])).href;
const { createCore } = await import(coreUrl);
const isWin = process.platform === 'win32';
const out = [];
let pass = true;
const log = (m) => { out.push(m); console.log(m); try { fs.writeFileSync(path.join(path.dirname(work), 'policytest_result.txt'), out.join('\n') + '\n'); } catch {} };
const check = (name, ok, extra = '') => { if (!ok) pass = false; log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' ' + extra : ''}`); };

fs.rmSync(work, { recursive: true, force: true });
const open = path.join(work, 'open'); const secret = path.join(work, 'secret'); const data = path.join(work, 'data'); const install = path.join(work, 'install');
for (const d of [open, secret, data, install]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(open, 'a.txt'), 'hello\n'); fs.writeFileSync(path.join(secret, 'k.txt'), 'secret\n');
fs.writeFileSync(path.join(install, 'commander.key'), 'x\n');
log(`node ${process.version} / ${process.platform}`);

const c = createCore({ allowRoots: ['*'], denyRoots: [secret], protectedPaths: [install], dataDir: data, allowedExt: ['.bat', '.sh'] });
const sysRoot = isWin ? (process.env.SystemRoot || 'C:\\Windows') : '/etc';
const drive = path.parse(work).root;
check('open folder listing allowed', c.list({ path: open }).ok === true);
check('work folder (not denied) allowed', c._underRoot(open) === true);
check('denied folder blocked', c._underRoot(secret) === false && c.list({ path: secret }).ok === false);
check('file in denied folder blocked', c.tail({ path: path.join(secret, 'k.txt') }).ok === false);
check('install folder blocked (keys)', c._underRoot(path.join(install, 'commander.key')) === false && c._underRoot(install) === false);
check('data folder blocked (trash/manifest)', c._underRoot(data) === false);
check('system folder blocked by default', c._isProtected(sysRoot) === true && c.list({ path: sysRoot }).ok === false, sysRoot);
check('relative path rejected', c.list({ path: 'open' }).ok === false);
check('.. bypass rejected', c.list({ path: path.join(open, '..', 'secret') }).ok === false);
check('drive root cannot be trashed/moved', c._strictUnder(drive) === false);
check('parent of a protected folder cannot be trashed/moved', c._strictUnder(work) === false);
check('plain folder trash needs confirmation', c.trash('t', { path: open, confirmed: false }).ok === false);
if (isWin) {
  const sys = process.env.SystemRoot || 'C:\\Windows';
  check('system folder blocked, different case', c._isProtected(sys.toUpperCase()) === true && c._isProtected(sys.toLowerCase()) === true);
  check('forward-slash spelling blocked', c._isProtected(sys.replace(/\\/g, '/')) === true);
  check('trailing dot/space spelling not a way around', c._isProtected(sys + '\\') === true && c._isProtected(sys + '\\System32\\.') === true);
  const pf = process.env.ProgramFiles; if (pf) check('Program Files blocked', c._isProtected(pf) === true && c._isProtected(path.join(pf, 'Common Files')) === true);
  const pd = process.env.ProgramData; if (pd) check('ProgramData blocked', c._isProtected(pd) === true);
  const home = process.env.USERPROFILE;
  if (home) {
    check('AppData blocked (browser profiles, logins)', c._isProtected(path.join(home, 'AppData', 'Local')) === true && c.list({ path: path.join(home, 'AppData') }).ok === false);
    check('.ssh blocked', c._isProtected(path.join(home, '.ssh', 'id_rsa')) === true);
    check('user profile folder itself cannot be trashed/moved (contains AppData)', c._strictUnder(home) === false);
    check('Downloads folder is allowed', c._underRoot(path.join(home, 'Downloads')) === true);
  }
  check('device path \\\\?\\ rejected', c._underRoot('\\\\?\\' + open) === false && c._underRoot('\\\\.\\' + open) === false);
  check('alternate data stream rejected', c._underRoot(path.join(open, 'a.txt') + ':hidden') === false && c._underRoot(path.join(open, 'a.txt') + '::$DATA') === false);
  check('registry hive, pagefile and boot folders blocked', c._isProtected(path.join(process.env.USERPROFILE || 'C:\\Users\\x', 'NTUSER.DAT')) === true && c._isProtected(drive + 'pagefile.sys') === true && c._isProtected((process.env.SystemDrive || 'C:') + '\\Boot') === true);
  check('$Recycle.Bin blocked on any drive', c._isProtected(drive + '$Recycle.Bin') === true && c._isProtected(drive + 'System Volume Information') === true);
  const short = path.join(process.env.SystemDrive ? process.env.SystemDrive + '\\' : 'C:\\', 'PROGRA~1');
  if (fs.existsSync(short)) check('8.3 short name of Program Files blocked', c._isProtected(short) === true, short);
  try {
    fs.symlinkSync(secret, path.join(open, 'jlink'), 'junction');
    check('junction into denied folder blocked', c.list({ path: path.join(open, 'jlink') }).ok === false && c.tail({ path: path.join(open, 'jlink', 'k.txt') }).ok === false);
    check('new file path through junction blocked', c._underRoot(path.join(open, 'jlink', 'new.txt')) === false);
  } catch (e) { log('SKIP junction test (' + e.message + ')'); }
  try {
    fs.symlinkSync(sys, path.join(open, 'jsys'), 'junction');
    check('junction into Windows folder blocked', c.list({ path: path.join(open, 'jsys') }).ok === false);
  } catch (e) { log('SKIP system junction test (' + e.message + ')'); }
}
const c2 = createCore({ allowRoots: ['*'], denyDefaults: false, dataDir: path.join(work, 'd2'), allowedExt: ['.bat'] });
check('denyDefaults:false removes the built-in list', c2._isProtected(sysRoot) === false);
const c3 = createCore({ allowRoots: [open], denyRoots: [path.join(open, 'sub')], denyDefaults: false, dataDir: path.join(work, 'd3'), allowedExt: ['.bat'] });
fs.mkdirSync(path.join(open, 'sub'), { recursive: true });
check('folder-list mode: deny still wins inside an allowed folder', c3._underRoot(path.join(open, 'a.txt')) === true && c3._underRoot(path.join(open, 'sub')) === false);
log(pass ? 'RESULT: ALL PASS' : 'RESULT: FAILED');
fs.rmSync(work, { recursive: true, force: true });
process.exit(pass ? 0 : 1);
