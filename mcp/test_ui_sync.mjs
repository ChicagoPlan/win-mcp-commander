// UI auto-update tests: copies changed UI files into the install folder, keeps backups, ignores unknown names, idempotent.
// Version guard (0.8.8): only a confirmed core writes, never an older core than the last writer (data/ui_applied.json).
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os';
import { syncUi, homeOf, UI_FILES, coreStatus, cmpVer } from './ui_sync.mjs';
let pass = 0; let fail = 0;
const ok = (n, c) => { if (c) { pass++; console.log('  ok  ' + n); } else { fail++; console.log('  FAIL ' + n); } };
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uisync-'));
const home = path.join(root, 'Win_MCP_Commander_local');
const coreDir = (v) => path.join(home, 'core', 'versions', v, 'mcp');
const core = coreDir('0.8.2');
const setState = (o) => { fs.mkdirSync(path.join(home, 'core'), { recursive: true }); fs.writeFileSync(path.join(home, 'core', 'state.json'), JSON.stringify(o)); };
const applied = () => { try { return JSON.parse(fs.readFileSync(path.join(home, 'data', 'ui_applied.json'), 'utf8')); } catch { return null; } };
const b = (s) => Buffer.from(s).toString('base64');
const writeUi = (dir, files, version = 'v0.9.7') => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'ui.json'), JSON.stringify({ version, files })); };
fs.mkdirSync(path.join(home, 'app', 'mcp'), { recursive: true });
fs.writeFileSync(path.join(home, 'commander.config.json'), '{}'); fs.writeFileSync(path.join(home, 'tray.ps1'), 'old tray');
writeUi(core, { 'tray.ps1': b('new tray'), 'i18n.ps1': b('lang'), 'evil.bat': b('x'), '..\\x.ps1': b('x'), 'hub/hubrun.mjs': b('hub code') });

console.log('[1] 기존 동작 (확정된 코어)');
setState({ current: '0.8.2', previous: null, pending: null, bad: [] });
ok('설치 폴더 찾기(core/versions)', homeOf(core, {}) === home);
ok('설치 폴더 찾기(app/mcp)', homeOf(path.join(home, 'app', 'mcp'), {}) === home);
let c = syncUi({ here: core, home, restart: false });
ok('허브 폴더가 없으면 허브 파일은 건너뜀', !fs.existsSync(path.join(home, 'hub')));
ok('바뀐 파일만 복사', c.join() === 'tray.ps1,i18n.ps1' && fs.readFileSync(path.join(home, 'tray.ps1'), 'utf8') === 'new tray');
ok('이전 파일은 .bak_ui로 보관', fs.readFileSync(path.join(home, 'tray.ps1.bak_ui'), 'utf8') === 'old tray');
ok('목록 밖 이름은 무시', !fs.existsSync(path.join(home, 'evil.bat')) && !fs.existsSync(path.join(root, 'x.ps1')) && !UI_FILES.includes('evil.bat'));
ok('쓴 코어 버전을 기록', applied() && applied().core === '0.8.2');
fs.mkdirSync(path.join(home, 'hub'));
c = syncUi({ here: core, home, restart: false });
ok('허브 폴더가 있으면 허브 파일 반영', c.join() === 'hub/hubrun.mjs' && fs.readFileSync(path.join(home, 'hub', 'hubrun.mjs'), 'utf8') === 'hub code');
c = syncUi({ here: core, home, restart: false });
ok('같으면 아무것도 안 함', c.length === 0);
ok('설치 폴더가 아니면 아무것도 안 함', syncUi({ here: core, home: path.join(root, 'nothing'), restart: false }).length === 0);

console.log('[2] 시험 중(pending) 코어는 쓰지 않음');
const c9 = coreDir('0.9.0');
writeUi(c9, { 'hub/relay.mjs': b('relay from 0.9.0'), 'tray.ps1': b('tray 0.9.0') }, 'v1.0.0');
setState({ current: '0.8.2', previous: null, pending: '0.9.0', bad: [] });
ok('상태 판별: 시험 중', coreStatus(c9, home).confirmed === false && coreStatus(c9, home).version === '0.9.0');
c = syncUi({ here: c9, home, restart: false });
ok('시험 중 코어는 아무 파일도 안 씀', c.length === 0 && !fs.existsSync(path.join(home, 'hub', 'relay.mjs')));
setState({ current: '0.8.2', previous: null, pending: null, bad: ['0.9.0'] });
c = syncUi({ here: c9, home, restart: false });
ok('되돌려진(bad) 코어도 안 씀', c.length === 0 && fs.readFileSync(path.join(home, 'tray.ps1'), 'utf8') === 'new tray');

console.log('[3] 확정되면 씀, 더 낮은 코어는 안 씀');
setState({ current: '0.9.0', previous: '0.8.2', pending: null, bad: [] });
c = syncUi({ here: c9, home, restart: false });
ok('확정 뒤에는 씀', c.includes('hub/relay.mjs') && c.includes('tray.ps1') && applied().core === '0.9.0');
setState({ current: '0.8.2', previous: '0.9.0', pending: null, bad: [] }); // rolled back by hand to an older core
c = syncUi({ here: core, home, restart: false });
ok('낮은 코어는 내리지 않음', c.length === 0 && fs.readFileSync(path.join(home, 'tray.ps1'), 'utf8') === 'tray 0.9.0' && applied().core === '0.9.0');
fs.writeFileSync(path.join(home, 'data', 'ui_applied.json'), '{broken');
c = syncUi({ here: core, home, restart: false });
ok('기록이 깨졌으면 확정 코어 기준으로 다시 씀', c.includes('tray.ps1') && applied().core === '0.8.2');
fs.writeFileSync(path.join(home, 'data', 'ui_applied.json'), JSON.stringify({ core: '0.8.2' }));
c = syncUi({ here: core, home, restart: false });
ok('같은 코어 버전이면 다른 파일만 씀', c.length === 0);

console.log('[4] 내장 코어(app/mcp)');
const app = path.join(home, 'app', 'mcp');
fs.writeFileSync(path.join(home, 'app', 'CORE_VERSION'), '0.8.1\n');
writeUi(app, { 'tray.ps1': b('builtin tray') }, 'v0.9.0');
ok('내장 코어: 확정 코어가 있으면 미확정', coreStatus(app, home).confirmed === false);
ok('내장 코어는 확정 코어가 있을 때 쓰지 않음', syncUi({ here: app, home, restart: false }).length === 0);
setState({ current: null, previous: null, pending: null, bad: [] });
fs.rmSync(path.join(home, 'data', 'ui_applied.json'), { force: true });
ok('내장 코어: 확정 코어가 없으면 확정', coreStatus(app, home).confirmed === true && coreStatus(app, home).version === '0.8.1');
ok('내장 코어도 그때는 씀', syncUi({ here: app, home, restart: false }).includes('tray.ps1'));
ok('ui.json 없으면 조용히 넘어감', syncUi({ here: path.join(root, 'none', 'app', 'mcp'), home, restart: false }).length === 0);
ok('버전 비교', cmpVer('0.10.0', '0.9.9') === 1 && cmpVer('0.8.8', '0.8.8') === 0 && cmpVer('0.8.7', '0.8.8') === -1);

fs.rmSync(root, { recursive: true, force: true });
console.log(`\n결과: 통과 ${pass} / 실패 ${fail}`); process.exit(fail ? 1 : 0);
