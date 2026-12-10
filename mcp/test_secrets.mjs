// Tests for commander_secret_put (secrets.mjs + core wiring). Fake wrangler (node script) and fake ssh (runs the remote
// command locally) record what reached them, so the test can check the value went only through stdin and never came back.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCore } from './core.mjs';
import { scrub, cleanEnv } from './secrets.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cmdr-secret-'));
const root = path.join(tmp, 'allowed');
const data = path.join(tmp, 'data');
const remote = path.join(tmp, 'remote');
const rec = path.join(tmp, 'rec');
for (const d of [root, data, remote, rec]) fs.mkdirSync(d, { recursive: true });

// fake wrangler: "secret list" prints names from rec/<worker>.json; "secret put" reads stdin, stores it, echoes it back
// on stderr (to prove the commander scrubs child output) and fails when FAKE_FAIL names the worker.
const wjs = path.join(tmp, 'wr', 'node_modules', 'wrangler', 'bin', 'wrangler.js');
fs.mkdirSync(path.dirname(wjs), { recursive: true });
fs.writeFileSync(wjs, `
const fs = require('fs'); const path = require('path');
const a = process.argv.slice(2); const rec = ${JSON.stringify(rec)};
const w = a[a.indexOf('--name') + 1]; const f = path.join(rec, w + '.json');
const db = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {};
fs.appendFileSync(path.join(rec, 'argv.log'), JSON.stringify(a) + '\\n');
fs.appendFileSync(path.join(rec, 'env.log'), Object.keys(process.env).filter((k) => /COMMANDER_|WMC_/.test(k)).join(',') + '\\n');
if (a[0] === 'secret' && a[1] === 'list') { if (w === 'nologin') { console.error('not authenticated'); process.exit(1); } console.log(JSON.stringify(Object.keys(db).map((name) => ({ name, type: 'secret_text' })))); process.exit(0); }
if (a[0] === 'secret' && a[1] === 'put') {
  let v = ''; process.stdin.on('data', (d) => v += d); process.stdin.on('end', () => {
    if (w === 'failme') { console.error('upload failed for value ' + v); process.exit(2); }
    db[a[2]] = v; fs.writeFileSync(f, JSON.stringify(db)); console.log('Success! Uploaded secret ' + a[2]); });
}
`);
fs.writeFileSync(path.join(path.dirname(path.dirname(wjs)), 'package.json'), '{"name":"wrangler"}');
// fake ssh: last argument is the remote command; run it with sh, paths mapped into the temp "remote" folder.
const fakeSsh = path.join(tmp, 'ssh');
fs.writeFileSync(fakeSsh, `#!/bin/sh\nfor a; do last="$a"; done\necho "$*" | sed 's/[^ ]*$//' >> ${JSON.stringify(path.join(rec, 'ssh.log'))}\nexec sh -c "$last"\n`, { mode: 0o755 });

let clip = ''; let cleared = 0;
const clipboard = { read: async () => clip, clear: async () => { clip = ''; cleared++; return true; } };
process.env.COMMANDER_HTTP_KEY = 'x'.repeat(30); process.env.WMC_TEST = '1';
const notices = [];
const core = createCore({
  allowRoots: [root], denyDefaults: false, dataDir: data, allowedExt: ['.sh'],
  secrets: { wranglerDir: path.join(tmp, 'wr'), ssh: fakeSsh, sshTargets: { sv001: { host: 'sv001.lan', user: 'commander', dir: remote + '/keys' } } },
  secretsImpl: { clipboard },
  notifier: { describe: () => ({ enabled: false }), send: async (t) => { notices.push(t); return { ok: true }; } },
});

let pass = 0; let fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log('  ok  ' + name); } else { fail++; console.log('  FAIL ' + name + ' ' + extra); } };
const S = 'secret test';
const db = (w) => { try { return JSON.parse(fs.readFileSync(path.join(rec, w + '.json'), 'utf8')); } catch { return {}; } };
const auditText = () => { try { return fs.readFileSync(path.join(data, 'approvals-log.jsonl'), 'utf8'); } catch { return ''; } };
const allValues = [];
const noLeak = (label, r) => { const t = JSON.stringify(r); ok(label + ': answer holds no value', allValues.every((v) => !t.includes(v)), t); };

console.log('[1] input checks');
let r = await core.secretPut(S, { name: 'HUB_KEY', source: 'random', targets: [{ type: 'cloudflare', worker: 'w1' }] });
ok('needs confirmed=true', r.status === 'needs_approval' && Object.keys(db('w1')).length === 0);
r = await core.secretPut(S, { name: 'HUB_KEY', source: 'random', value: 'abc', targets: [{ type: 'cloudflare', worker: 'w1' }], confirmed: true });
ok('a "value" argument is refused', r.ok === false && /never pass through Claude/.test(r.error));
r = await core.secretPut(S, { name: 'hub key', source: 'random', targets: [{ type: 'cloudflare', worker: 'w1' }], confirmed: true });
ok('bad name refused', r.ok === false);
r = await core.secretPut(S, { name: 'K', source: 'random', targets: [{ type: 'ssh', host: 'h', user: 'u', dir: "/tmp/x';rm -rf /" }], confirmed: true });
ok('shell characters in ssh dir refused', r.ok === false && /absolute dir/.test(r.error));
r = await core.secretPut(S, { name: 'K', source: 'random', targets: [{ type: 'ssh', host: 'h', user: 'u', dir: '/a/../b' }], confirmed: true });
ok('.. in ssh dir refused', r.ok === false);
r = await core.secretPut(S, { name: 'K', source: 'random', targets: [{ type: 'file', dir: tmp }], confirmed: true });
ok('file target outside allowed folders refused', r.ok === false && /not allowed/.test(r.error));
r = await core.secretPut(S, { name: 'K', source: 'random', targets: [{ type: 'ssh', target: 'nope' }], confirmed: true });
ok('unknown named ssh target refused', r.ok === false && /unknown ssh target/.test(r.error));
r = await core.secretPut(S, { name: 'K', source: 'random', targets: [{ type: 'cloudflare', worker: 'w1' }, { type: 'cloudflare', worker: 'w1' }], confirmed: true });
ok('same target twice refused', r.ok === false);

console.log('[2] random -> Worker + ssh server + local file, same value everywhere');
r = await core.secretPut(S, { name: 'HUB_KEY', source: 'random', targets: [{ type: 'cloudflare', worker: 'w1' }, { type: 'ssh', target: 'sv001' }, { type: 'file', dir: root, file: '__KEY__hub.txt' }], confirmed: true });
const v1 = db('w1').HUB_KEY; allValues.push(v1);
ok('done', r.ok === true && r.results.length === 3 && r.results.every((x) => x.ok && x.action === 'created'), JSON.stringify(r));
ok('32 random bytes as base64url (43 chars)', r.length === 43 && /^[A-Za-z0-9_-]{43}$/.test(v1 || ''));
ok('server file has the same value', fs.readFileSync(path.join(remote, 'keys', 'HUB_KEY'), 'utf8') === v1);
ok('server file is private (600)', (fs.statSync(path.join(remote, 'keys', 'HUB_KEY')).mode & 0o777) === 0o600);
ok('local file has the same value, mode 600', fs.readFileSync(path.join(root, '__KEY__hub.txt'), 'utf8') === v1 && (fs.statSync(path.join(root, '__KEY__hub.txt')).mode & 0o777) === 0o600);
noLeak('random', r);
ok('value never on a command line', !fs.readFileSync(path.join(rec, 'argv.log'), 'utf8').includes(v1) && !fs.readFileSync(path.join(rec, 'ssh.log'), 'utf8').includes(v1));
ok('wrangler gets no COMMANDER_/WMC_ env', fs.readFileSync(path.join(rec, 'env.log'), 'utf8').trim().split('\n').every((l) => l === ''));
ok('audit log has name/length, not the value', /"action":"secret_put"/.test(auditText()) && /"length":43/.test(auditText()) && !auditText().includes(v1));
ok('nothing written under the data/results folder', !fs.readdirSync(path.join(data, 'results')).length);

console.log('[3] never replace unless overwrite');
r = await core.secretPut(S, { name: 'HUB_KEY', source: 'random', targets: [{ type: 'cloudflare', worker: 'w2' }, { type: 'cloudflare', worker: 'w1' }], confirmed: true });
ok('existing Worker secret: refused, nothing changed', r.ok === false && r.changed === 'nothing' && db('w1').HUB_KEY === v1 && !db('w2').HUB_KEY);
r = await core.secretPut(S, { name: 'HUB_KEY', source: 'random', targets: [{ type: 'ssh', target: 'sv001' }], confirmed: true });
ok('existing server file: refused', r.ok === false && fs.readFileSync(path.join(remote, 'keys', 'HUB_KEY'), 'utf8') === v1);
r = await core.secretPut(S, { name: 'HUB_KEY', source: 'random', overwrite: true, targets: [{ type: 'cloudflare', worker: 'w1' }, { type: 'ssh', target: 'sv001' }], confirmed: true });
const v2 = db('w1').HUB_KEY; allValues.push(v2);
ok('overwrite=true replaces both', r.ok && v2 !== v1 && fs.readFileSync(path.join(remote, 'keys', 'HUB_KEY'), 'utf8') === v2 && r.results.every((x) => x.action === 'replaced'));
ok('no temp files left on the server', fs.readdirSync(path.join(remote, 'keys')).join(',') === 'HUB_KEY');
noLeak('overwrite', r);

console.log('[4] clipboard');
clip = '  123-abc.apps.googleusercontent.com\r\n'; allValues.push('123-abc.apps.googleusercontent.com');
r = await core.secretPut(S, { name: 'GOOGLE_CLIENT_ID', source: 'clipboard', expect: 'google_client_id', targets: [{ type: 'cloudflare', worker: 'w1' }], confirmed: true });
ok('trimmed value put', r.ok && db('w1').GOOGLE_CLIENT_ID === '123-abc.apps.googleusercontent.com');
ok('clipboard cleared', r.clipboard_cleared === true && clip === '');
noLeak('clipboard', r);
clip = 'hello world this is not a secret'; allValues.push(clip);
r = await core.secretPut(S, { name: 'GOOGLE_CLIENT_SECRET', source: 'clipboard', expect: 'google_client_secret', targets: [{ type: 'cloudflare', worker: 'w1' }], confirmed: true });
ok('wrong shape: refused with length only, nothing sent', r.ok === false && r.length === 32 && !db('w1').GOOGLE_CLIENT_SECRET && r.changed === 'nothing');
noLeak('wrong shape', r);
clip = '';
r = await core.secretPut(S, { name: 'EMPTY_ONE', source: 'clipboard', targets: [{ type: 'cloudflare', worker: 'w1' }], confirmed: true });
ok('empty clipboard refused', r.ok === false && /empty/.test(r.error));
clip = 'line1-aaaaaa\nline2-bbbbbb';
r = await core.secretPut(S, { name: 'TWO_LINES', source: 'clipboard', targets: [{ type: 'cloudflare', worker: 'w1' }], confirmed: true });
ok('multi-line value refused', r.ok === false && /line breaks/.test(r.error));

console.log('[5] failures are reported without the value');
r = await core.secretPut(S, { name: 'API_TOKEN', source: 'random', targets: [{ type: 'cloudflare', worker: 'nologin' }], confirmed: true });
ok('not logged in: precheck fails, nothing made', r.ok === false && r.changed === 'nothing' && /log in/.test(r.error));
r = await core.secretPut(S, { name: 'API_TOKEN', source: 'random', targets: [{ type: 'file', dir: root }, { type: 'cloudflare', worker: 'failme' }, { type: 'cloudflare', worker: 'w3' }], confirmed: true });
const v3 = fs.readFileSync(path.join(root, 'API_TOKEN'), 'utf8'); allValues.push(v3);
ok('stops at the first failure, later targets skipped', r.ok === false && r.results[0].ok && !r.results[1].ok && r.results[2].skipped && !db('w3').API_TOKEN);
ok('child echoed the value; answer has [secret] instead', /\[secret\]/.test(r.results[1].error) && !r.results[1].error.includes(v3));
ok('partial warning shown', /Some targets got the secret/.test(r.warning || ''));
noLeak('failure', r);

console.log('[6] dry run');
r = await core.secretPut(S, { name: 'DRY_KEY', source: 'random', dry_run: true, targets: [{ type: 'cloudflare', worker: 'w1' }, { type: 'ssh', target: 'sv001' }], confirmed: true });
ok('dry run sends nothing', r.ok && r.results.every((x) => x.dry_run) && !db('w1').DRY_KEY && !fs.existsSync(path.join(remote, 'keys', 'DRY_KEY')));

console.log('[6b] source "file" (__KEY__ file read in memory only)');
const keyFile = path.join(root, '__KEY__enroll.txt'); const kv = 'enroll-code-' + 'z'.repeat(30); allValues.push(kv);
fs.writeFileSync(keyFile, '\uFEFF' + kv + '\r\n');
r = await core.secretPut(S, { name: 'ENROLL_CODE', source: 'file', source_file: keyFile, targets: [{ type: 'cloudflare', worker: 'w1' }, { type: 'ssh', target: 'sv001' }], confirmed: true });
ok('file value put to Worker and server (BOM/newline removed)', r.ok && db('w1').ENROLL_CODE === kv && fs.readFileSync(path.join(remote, 'keys', 'ENROLL_CODE'), 'utf8') === kv, JSON.stringify(r));
ok('length only', r.length === kv.length);
noLeak('file source', r);
ok('source file left unchanged', fs.readFileSync(keyFile, 'utf8') === '\uFEFF' + kv + '\r\n');
ok('audit names only the file name', /"source_file":"__KEY__enroll.txt"/.test(auditText()) && !auditText().includes(kv));
const plain = path.join(root, 'notes.txt'); fs.writeFileSync(plain, 'some ordinary text here');
r = await core.secretPut(S, { name: 'OTHER_ONE', source: 'file', source_file: plain, targets: [{ type: 'cloudflare', worker: 'w1' }], confirmed: true });
ok('only __KEY__ files may be a source', r.ok === false && /__KEY__/.test(r.error) && !db('w1').OTHER_ONE);
const outsideKey = path.join(tmp, '__KEY__outside.txt'); fs.writeFileSync(outsideKey, 'x'.repeat(40));
r = await core.secretPut(S, { name: 'OTHER_ONE', source: 'file', source_file: outsideKey, targets: [{ type: 'cloudflare', worker: 'w1' }], confirmed: true });
ok('source file outside allowed folders refused', r.ok === false && /not allowed/.test(r.error));
r = await core.secretPut(S, { name: 'OTHER_ONE', source: 'file', source_file: path.join(root, '__KEY__none.txt'), targets: [{ type: 'cloudflare', worker: 'w1' }], confirmed: true });
ok('missing source file: nothing changed', r.ok === false && r.changed === 'nothing');
r = await core.secretPut(S, { name: 'BIG_ONE', source: 'file', source_file: (fs.writeFileSync(path.join(root, '__KEY__big'), 'a'.repeat(5000)), path.join(root, '__KEY__big')), targets: [{ type: 'cloudflare', worker: 'w1' }], confirmed: true });
ok('too big source file refused', r.ok === false && /too big/.test(r.error));
r = await core.secretPut(S, { name: 'SAME', source: 'file', source_file: keyFile, targets: [{ type: 'file', dir: root, file: '__KEY__enroll.txt' }], confirmed: true });
ok('cannot write back onto the source file', r.ok === false);
r = await core.secretPut(S, { name: 'X_Y', source: 'random', source_file: keyFile, targets: [{ type: 'cloudflare', worker: 'w1' }], confirmed: true });
ok('source_file without source file refused', r.ok === false);

console.log('[7] helpers');
ok('scrub removes value', scrub('x SECRETVALUE y', 'SECRETVALUE') === 'x [secret] y');
ok('cleanEnv drops commander keys', !('COMMANDER_HTTP_KEY' in cleanEnv({ COMMANDER_HTTP_KEY: 'a', WMC_X: 'b', PATH: 'p' })) && cleanEnv({ PATH: 'p' }).PATH === 'p');
ok('audit log never has any value', allValues.every((v) => !auditText().includes(v)));

console.log(`\n${pass} passed, ${fail} failed`);
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
