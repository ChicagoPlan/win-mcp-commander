// Creates an Ed25519 signing key pair for core releases.
//   node tools/keygen.mjs --private <file> --public-dir <dir>
// The private key is written to <file> (mode 0600, never overwritten, never printed).
// The public key is written to <dir>/<keyId>.pem. Only paths and the key id are printed.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { keyIdOf } from '../portable/updater.mjs';

const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const privFile = opt('--private'); const pubDir = opt('--public-dir');
if (!privFile || !pubDir) { console.error('usage: node tools/keygen.mjs --private <file> --public-dir <dir>'); process.exit(1); }
if (fs.existsSync(privFile)) { console.error(`REFUSED: ${privFile} already exists (never overwritten).`); process.exit(1); }
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const id = keyIdOf(publicKey);
fs.mkdirSync(path.dirname(path.resolve(privFile)), { recursive: true });
fs.writeFileSync(privFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
fs.mkdirSync(pubDir, { recursive: true });
const pubFile = path.join(pubDir, `${id}.pem`);
fs.writeFileSync(pubFile, publicKey.export({ type: 'spki', format: 'pem' }));
console.log(`key id:      ${id}`);
console.log(`private key: ${privFile}  (keep secret; do not commit or share)`);
console.log(`public key:  ${pubFile}`);
