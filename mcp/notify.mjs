// Win_MCP_Commander notifier - no third-party packages (Node built-ins + global fetch).
// One adapter, four types chosen in commander.config.json:
//   "notify": { "type": "toast" }                                              (Windows only, no setup)
//   "notify": { "type": "ntfy", "topic": "hard-to-guess-name", "server": "https://ntfy.sh" }
//   "notify": { "type": "webhook", "url_file": "C:\\...\\__KEY__webhook.txt" }  (Slack: {"text"}, Discord: {"content"})
//   "notify": { "type": "telegram", "token_file": "C:\\...\\__KEY__telegram.txt", "chat_id": "123456" }
// Secrets: put them in a file (token_file / url_file) or inline (token / url) in the config. Both live in protected
// locations the commander never exposes. Messages are short and never contain paths or file contents.
// Secrets never appear in return values or errors.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

export const TYPES = ['toast', 'ntfy', 'webhook', 'telegram'];
const MAX_TEXT = 200;
const TIMEOUT_MS = 10000;

const clip = (s) => String(s == null ? '' : s).replace(/[\r\n]+/g, ' ').slice(0, MAX_TEXT);

function readSecret(inline, file) {
  if (inline) return String(inline).trim();
  if (file) { try { return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim(); } catch { return ''; } }
  return '';
}

function redact(msg, secrets) {
  let s = String(msg || '');
  for (const x of secrets) if (x && x.length >= 4) s = s.split(x).join('***');
  return s.slice(0, 300);
}

async function post(fetchFn, url, init, secrets) {
  try {
    const r = await fetchFn(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!r.ok) return { ok: false, error: 'service answered HTTP ' + r.status };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: redact(e && e.message, secrets) };
  }
}

function toastWindows(title, text, run) {
  const script = "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime] > $null;"
    + "$t=[Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent('ToastText02');"
    + "$n=$t.GetElementsByTagName('text');$n.Item(0).AppendChild($t.CreateTextNode($env:WMC_TITLE)) > $null;$n.Item(1).AppendChild($t.CreateTextNode($env:WMC_TEXT)) > $null;"
    + "$app='{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe';"
    + "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($t))";
  const r = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { WMC_TITLE: title, WMC_TEXT: text });
  return r.status === 0 ? { ok: true } : { ok: false, error: 'toast failed' };
}

const defaultRun = (cmd, args, env) => spawnSync(cmd, args, { env: { ...process.env, ...env }, windowsHide: true, timeout: 15000, encoding: 'utf8' });

// cfgNotify: the "notify" object from the config (may be undefined). deps: { fetch, run, platform } for tests.
export function createNotifier(cfgNotify, deps = {}) {
  const fetchFn = deps.fetch || globalThis.fetch;
  const run = deps.run || defaultRun;
  const platform = deps.platform || process.platform;
  const getCfg = typeof cfgNotify === 'function' ? cfgNotify : () => cfgNotify;

  function describe() {
    const c = getCfg();
    if (!c || !c.type) return { enabled: false, type: 'none' };
    const out = { enabled: TYPES.includes(c.type), type: c.type };
    if (c.type === 'ntfy') out.topic_set = !!c.topic;
    if (c.type === 'webhook') out.url_set = !!readSecret(c.url, c.url_file);
    if (c.type === 'telegram') { out.token_set = !!readSecret(c.token, c.token_file); out.chat_id_set = !!c.chat_id; }
    return out;
  }

  // send(text, { title }) -> { ok, type, error? }. Never throws.
  async function send(text, opt = {}) {
    const c = getCfg();
    if (!c || !c.type) return { ok: false, type: 'none', error: 'notifications are not configured (add a "notify" section to the config)' };
    const body = clip(text);
    const title = clip(opt.title || '윈커맨더 알림');
    try {
      if (c.type === 'toast') {
        if (platform !== 'win32') return { ok: false, type: 'toast', error: 'toast notifications work on Windows only' };
        return { type: 'toast', ...toastWindows(title, body, run) };
      }
      if (c.type === 'ntfy') {
        if (!c.topic) return { ok: false, type: 'ntfy', error: 'ntfy needs "topic"' };
        const base = String(c.server || 'https://ntfy.sh').replace(/\/+$/, '');
        const r = await post(fetchFn, base + '/' + encodeURIComponent(c.topic), { method: 'POST', headers: { Title: title }, body }, [c.topic]);
        return { type: 'ntfy', ...r };
      }
      if (c.type === 'webhook') {
        const url = readSecret(c.url, c.url_file);
        if (!url) return { ok: false, type: 'webhook', error: 'webhook needs "url" or "url_file"' };
        const r = await post(fetchFn, url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: title + ': ' + body, content: title + ': ' + body }) }, [url]);
        return { type: 'webhook', ...r };
      }
      if (c.type === 'telegram') {
        const token = readSecret(c.token, c.token_file);
        if (!token || !c.chat_id) return { ok: false, type: 'telegram', error: 'telegram needs a token (token or token_file) and "chat_id"' };
        const r = await post(fetchFn, 'https://api.telegram.org/bot' + token + '/sendMessage', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: String(c.chat_id), text: title + '\n' + body }) }, [token]);
        return { type: 'telegram', ...r };
      }
      return { ok: false, type: String(c.type), error: 'unknown notify type (use ' + TYPES.join(', ') + ')' };
    } catch (e) {
      return { ok: false, type: String(c.type), error: redact(e && e.message, []) };
    }
  }

  return { send, describe };
}
