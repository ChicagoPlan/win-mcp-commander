// Win_MCP_Commander local edition: registers the server in Claude Desktop (stdio). No keys, no tunnel, no login.
// Usage: node local_register.mjs install | uninstall | status
// Existing Claude Desktop settings are never overwritten: the file is backed up first and only our own entry is added/removed.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = process.env.COMMANDER_HOME || path.dirname(fileURLToPath(import.meta.url));
const NAME = 'win-mcp-commander';
const appData = process.env.APPDATA || path.join(process.env.HOME || '.', '.config');
// Where Claude Desktop reads its settings depends on how it was installed. Known locations, most specific first.
// (The Microsoft Store build keeps files inside the package folder
// (%LOCALAPPDATA%\\Packages\\Claude_*\\LocalCache\\Roaming\\Claude); it does not read the classic %APPDATA%\\Claude file.
function findConfigs() {
  if (process.env.CLAUDE_DESKTOP_CONFIG) return [process.env.CLAUDE_DESKTOP_CONFIG];
  const list = [];
  const local = process.env.LOCALAPPDATA;
  if (local) {
    // Current Claude Desktop builds keep their settings in %LOCALAPPDATA%\Claude-Data\claude_<id> (passed as --user-data-dir).
    try {
      for (const n of fs.readdirSync(path.join(local, 'Claude-Data'))) {
        const dir = path.join(local, 'Claude-Data', n);
        if (/^claude/i.test(n) && fs.statSync(dir).isDirectory()) list.push(path.join(dir, 'claude_desktop_config.json'));
      }
    } catch {}
    try {
      for (const n of fs.readdirSync(path.join(local, 'Packages'))) {
        if (/^Claude_/i.test(n)) {
          const dir = path.join(local, 'Packages', n, 'LocalCache', 'Roaming', 'Claude');
          if (fs.existsSync(dir)) list.push(path.join(dir, 'claude_desktop_config.json'));
        }
      }
    } catch {}
  }
  list.push(path.join(appData, 'Claude', 'claude_desktop_config.json'));
  return list;
}
const allCfgs = findConfigs();
// install target: the Store package file if there is one, otherwise the classic file
let desktopCfg = allCfgs[0];
const nodeBin = process.env.COMMANDER_NODE || process.execPath;
const server = path.join(here, 'run_local.mjs'); // shell launcher; it starts app\mcp\server.mjs or a verified update
const cfgPath = path.join(here, 'commander.config.json');
const stamp = () => { const d = new Date(); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`; };
const mode = process.argv[2] || 'status';
try { console.log(fs.readFileSync(path.join(here, 'VERSION.txt'), 'utf8').trim()); } catch {}

function readDesktop(f) {
  if (!fs.existsSync(f)) return {};
  const t = fs.readFileSync(f, 'utf8').replace(/^﻿/, '').trim();
  if (!t) return {};
  try { const j = JSON.parse(t); if (j && typeof j === 'object' && !Array.isArray(j)) return j; } catch {}
  throw new Error(`Claude Desktop settings file is not valid JSON, left untouched: ${f}`);
}
function writeDesktop(f, j) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  if (fs.existsSync(f)) fs.copyFileSync(f, `${f}.bak_${stamp()}`);
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(j, null, 2) + '\n');
  fs.renameSync(tmp, f);
}
function removeOurs(f) {
  if (!fs.existsSync(f)) return false;
  const j = readDesktop(f);
  if (j.mcpServers && j.mcpServers[NAME]) { delete j.mcpServers[NAME]; writeDesktop(f, j); return true; }
  return false;
}

try {
  if (mode === 'install') {
    if (!fs.existsSync(server)) throw new Error('run_local.mjs not found next to this script');
    if (!fs.existsSync(cfgPath)) {
      fs.mkdirSync(path.join(here, 'data'), { recursive: true });
      fs.writeFileSync(cfgPath, JSON.stringify({ allowRoots: ['*'], denyRoots: [], denyDefaults: true, dataDir: path.join(here, 'data') }, null, 2) + '\n');
      console.log('Wrote commander.config.json (all drives allowed, default protected set).');
    } else console.log('commander.config.json already exists, kept as is.');
    const j = readDesktop(desktopCfg);
    j.mcpServers = j.mcpServers && typeof j.mcpServers === 'object' ? j.mcpServers : {};
    j.mcpServers[NAME] = { command: nodeBin, args: [server], env: { COMMANDER_CONFIG: cfgPath, COMMANDER_PROTECT_HOME: here } };
    writeDesktop(desktopCfg, j);
    console.log(`Registered "${NAME}" in ${desktopCfg}`);
    for (const other of allCfgs.slice(1)) if (removeOurs(other)) console.log(`Removed an old entry of ours from ${other} (that file is not used by this Claude Desktop).`);
    console.log('Fully quit Claude Desktop (tray icon > Quit) and start it again. The tools appear in the chat tools menu.');
  } else if (mode === 'uninstall') {
    let any = false;
    for (const f of allCfgs) if (removeOurs(f)) { any = true; console.log(`Removed "${NAME}" from ${f}`); }
    console.log(any ? 'Restart Claude Desktop.' : 'Nothing to remove.');
  } else {
    for (const f of allCfgs) { const j = readDesktop(f); console.log(`${f}: ${j.mcpServers && j.mcpServers[NAME] ? 'registered' : 'not registered'}`); }
  }
} catch (e) { console.error('ERROR: ' + e.message); process.exit(1); }
