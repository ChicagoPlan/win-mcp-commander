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

async function post(fetchFn, url, init, secrets, wantJson = false) {
  try {
    let r = await fetchFn(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (r.status === 429) { // too many messages: wait the time the service asks (at most 5 s), try once more
      let wait = 1; try { const j = await r.json(); wait = Number(j && j.parameters && j.parameters.retry_after) || 1; } catch { /* default */ }
      await new Promise((res) => setTimeout(res, Math.min(Math.max(wait, 1), 5) * (init.retryScale || 1000)));
      r = await fetchFn(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    }
    if (!r.ok) return { ok: false, error: 'service answered HTTP ' + r.status };
    if (wantJson) { let j = null; try { j = await r.json(); } catch { /* answer was not JSON */ } return { ok: true, json: j }; }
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

  // send(text, { title, replyTo }) -> { ok, type, message_id?, error? }. Never throws.
  // replyTo: a message_id returned by an earlier send (Telegram only): the new message is posted as a reply to it.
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
        const payload = { chat_id: String(c.chat_id), text: title + '\n' + body };
        if (opt.replyTo) payload.reply_parameters = { message_id: Number(opt.replyTo), allow_sending_without_reply: true };
        const r = await post(fetchFn, 'https://api.telegram.org/bot' + token + '/sendMessage', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }, [token], true);
        const mid = r.json && r.json.result && r.json.result.message_id;
        return { type: 'telegram', ok: r.ok, ...(r.ok ? {} : { error: r.error }), ...(mid ? { message_id: mid } : {}) };
      }
      return { ok: false, type: String(c.type), error: 'unknown notify type (use ' + TYPES.join(', ') + ')' };
    } catch (e) {
      return { ok: false, type: String(c.type), error: redact(e && e.message, []) };
    }
  }

  // edit(messageId, text, { title }) -> { ok, type, error? }. Telegram only: rewrites a message this bot already sent
  // (used to turn "시작 전" into "끝" in place, so unfinished work is visible at a glance). Never throws.
  async function edit(messageId, text, opt = {}) {
    const c = getCfg();
    if (!c || c.type !== 'telegram') return { ok: false, type: String((c && c.type) || 'none'), error: 'editing a sent message works with Telegram only' };
    const token = readSecret(c.token, c.token_file);
    if (!token || !c.chat_id || !messageId) return { ok: false, type: 'telegram', error: 'telegram needs a token, "chat_id" and the message id' };
    const title = clip(opt.title || '윈커맨더 알림');
    const r = await post(fetchFn, 'https://api.telegram.org/bot' + token + '/editMessageText', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: String(c.chat_id), message_id: Number(messageId), text: title + '\n' + clip(text) }) }, [token]);
    return { type: 'telegram', ...r };
  }

  return { send, edit, describe };
}
