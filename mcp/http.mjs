// Win_MCP_Commander HTTP transport (only the JSON-response part of Streamable HTTP). No third-party packages.
// - Listens on 127.0.0.1 only.
// - Serves only requests whose x-commander-key header equals the shared key (constant-time compare).
// - POST /mcp : one JSON-RPC message or an array. 202 if only notifications.
// - GET /health : {ok:true} after the key check
import http from 'node:http';
import crypto from 'node:crypto';

const MAX_BODY = 1024 * 1024;

function sameKey(a, b) {
  const ha = crypto.createHash('sha256').update(String(a || '')).digest();
  const hb = crypto.createHash('sha256').update(String(b || '')).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function startHttp({ dispatch, key, port, host = '127.0.0.1' }) {
  const server = http.createServer((req, res) => {
    const out = (code, obj, extra = {}) => {
      const body = obj === undefined ? '' : JSON.stringify(obj);
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra });
      res.end(body);
    };
    if (!sameKey(req.headers['x-commander-key'], key)) return out(401, { error: 'unauthorized' });
    const url = (req.url || '').split('?')[0];
    if (req.method === 'GET' && url === '/health') return out(200, { ok: true, name: 'Win_MCP_Commander' });
    if (url !== '/mcp') return out(404, { error: 'not_found' });
    if (req.method === 'GET' || req.method === 'DELETE') return out(405, { error: 'method_not_allowed' }, { allow: 'POST' });
    if (req.method !== 'POST') return out(405, { error: 'method_not_allowed' });
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { req.destroy(); } else chunks.push(c); });
    req.on('error', () => {});
    req.on('end', async () => {
      let msg;
      try { msg = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return out(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
      if (Array.isArray(msg)) {
        const rs = (await Promise.all(msg.map(dispatch))).filter(Boolean);
        return rs.length ? out(200, rs) : out(202);
      }
      const r = await dispatch(msg);
      return r ? out(200, r) : out(202);
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}
