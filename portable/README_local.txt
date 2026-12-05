Win_MCP_Commander - local edition (Claude Desktop only)

What it does
  Lets Claude Desktop run .bat/.ps1 files, list and read files, delete files to the Windows Recycle Bin, and take screenshots on this PC.
  Nothing is sent to any server. There is no login, no key and no tunnel. It works with the Claude Desktop app only
  (not with Claude on the web or phone).

Install (once)
  1. Unzip this folder to a place you keep (example: C:\AI\Win_MCP_Commander). Do not unzip into a temporary folder.
  2. Double-click local_install.bat. It downloads node.exe from nodejs.org and adds one entry to Claude Desktop's settings
     (your other settings are kept, a backup copy is made first).
  3. Quit Claude Desktop completely (tray icon > Quit) and start it again.

Remove
  Double-click local_uninstall.bat, restart Claude Desktop, delete the folder.

Which folders can Claude reach?
  Every drive, except a small protected set: Windows folders, Program Files, ProgramData, your AppData folder, .ssh and similar
  credential folders, the recycle bin, and this install folder. You are responsible for protecting your own private folders:
  open commander.config.json and add them to "denyRoots", for example:
    "denyRoots": ["D:\\Private", "C:\\Users\\you\\Documents\\Taxes"]
  Deny always wins over allow. Restart Claude Desktop after editing.

Important limits
  - A script that Claude runs with commander_run can do whatever your Windows account can do. The folder rules limit the file tools
    and where scripts may start from; they are not a sandbox. Read what Claude plans to run.
  - Deleting, moving, renaming and killing programs need your explicit confirmation in the chat.
  - Deleted files go to the Windows Recycle Bin (Google Drive volume: Drive's trash) and are restored from there.


v0.6.0 additions
- protect_folders.bat : Explorer-style folder tree with a checkbox per folder. Checked folders (and everything
  below them) are blocked for Claude. Gray folders are default-protected and cannot be unchecked.
  Saving applies immediately: NO restart of Claude Desktop and NO PC reboot.
- Shell/core: Claude Desktop starts run_local.mjs (shell), which starts the core (app\mcp). update.bat installs a
  signed core update; the shell swaps it in live between requests, watches it for 45 s and rolls back
  automatically if it fails. Updates stay disabled until a public key is placed in update_keys\.
- Reinstall (local_install.bat) is only needed when the shell itself changes.

v0.6.1: tray icon (bottom right of the taskbar). tray_start.vbs starts it; right-click menu: folder settings,
update check, logs, quit. tray_autostart_on.bat / tray_autostart_off.bat control start at logon (off by default).

v0.6.2: UI language. Default English; Korean supported. Tray icon > Language (English / 한국어), or set
"language": "en" | "ko" in commander.config.json. Applies to the tray menu and the blocked-folders window.

Simple policy (v0.8.0)
Everything outside the blocked folders (tray icon -> "Blocked folders...") can be read, written, copied and created without asking.
Only deleting (to the Windows Recycle Bin), moving, renaming and force-stopping jobs need the owner's confirmation in chat.
Files named __KEY__* are never readable or writable by Claude. Every change is logged to data\approvals-log.jsonl.
Tools: commander_write, commander_read, commander_copy, commander_mkdir (plus the earlier ones).

v0.9.0: all program messages, tool descriptions and job verdicts are now in English (core 0.7.0). New trash folders are
named "trash" (existing Korean-named trash folders keep working). Build banner shows "+uncommitted" if built from uncommitted files.

v0.9.6: tray icon > "Remote desktop" (optional). Set "remoteHostsDir" in commander.config.json to a folder that holds
remote_hosts_Rev001.json (highest Rev wins), for example:
  {"host":"rdp.example.com","devices":[{"name":"pc1","computer":"WINDOWS-COMPUTER-NAME","port":61940}]}
The menu lists every device name except this PC (matched by computer name); the address is not shown. Choosing one runs: mstsc /v:host:port.
The list is re-read each time the menu opens. Without "remoteHostsDir" the menu stays hidden. Menu text follows the Language setting.

v0.9.7: UI auto-update. The tray icon, language strings and blocked-folders window now travel inside the signed core
release (mcp/ui.json, applied by mcp/ui_sync.mjs on core start, old copies kept as *.bak_ui). The tray restarts by itself
if it was running. Installer, launcher and node still need a new package. The tray title shows "WinCommander vX.Y.Z".

v0.9.8: automatic updates (core 0.8.3). The core looks for a newer signed release by itself every few hours and installs it;
the launcher switches with its probation check and automatic rollback. The tray no longer has "Check for updates".
Optional settings in commander.config.json: "autoUpdate": false (turn off), "updateDelayMin": 60 (install a release only
after it is this many minutes old; set 0 on one canary PC), "updateQuietHours": ["09:00-15:30"] (weekday local-time windows
with no installs), "updateCheckHours": 4.

v0.9.9 (core 0.8.4): hub-connected PCs. hub\hubrun.mjs now follows core updates: when the local edition commits a new core,
the hub's HTTP core restarts on it, so phone/hub requests use the same core as the Claude app. hub\hubrun.mjs and
hub\relay.mjs travel in the signed core release too (applied where a hub folder exists, active after the next hub restart).
The relay reads its hub address from hub\hub.url (no address is built into the code).

v0.9.10 (core 0.8.5): tray restart fixed. After an update the core restarts the tray icon whenever the running icon is
older than tray.ps1 / i18n.ps1 (the earlier restart command could be broken by quoting; now sent as -EncodedCommand).

v0.9.11 (core 0.8.6): release notice. When a new release is published, the gateway hub tells every connected PC within
about 5 minutes (JSON-RPC notification "commander/update_available"), and the core checks at once. A release that must
wait (updateDelayMin, updateQuietHours) is retried exactly when it may install. The periodic check is now only a backup
(every 12 hours). "alsoUpdateHomes" lets one core update other install folders on the same PC.

v0.9.12 (core 0.8.7): hub connection repair. The relay (1.1.0) keeps retrying after a failed or stalled connection attempt
(before, one failed attempt stopped all retries and the PC stayed offline at the hub until the hub runner was restarted).
Only one hub runner per PC; the hub runner restarts itself when its program files are updated.
