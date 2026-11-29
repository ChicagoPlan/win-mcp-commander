// Checks a release folder (or https address) against the trusted public keys, without installing anything.
//   node tools/verify_release.mjs <release folder or url> <public key dir>
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installOrCheck } from '../portable/updater.mjs';

const [base, keyDir] = process.argv.slice(2);
if (!base || !keyDir) { console.error('usage: node tools/verify_release.mjs <release folder or url> <public key dir>'); process.exit(1); }
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wmc-verify-'));
fs.cpSync(keyDir, path.join(home, 'update_keys'), { recursive: true });
const r = await installOrCheck({ home, base, dryRun: true });
fs.rmSync(home, { recursive: true, force: true });
console.log(r.message);
process.exit(r.ok ? 0 : 1);
