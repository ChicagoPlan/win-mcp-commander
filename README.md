# Win_MCP_Commander

A small Windows program that lets **Claude Desktop** do the PC work Claude cannot do by itself:
run `.bat`/`.ps1` files, read/write/copy files, make folders, delete to the Windows Recycle Bin,
take screenshots, and check whether a long job is still healthy.

- Runs only on your PC, talks only to Claude Desktop (stdio). **No server, no login, no key, no tunnel.**
- No third-party packages. The only download is `node.exe` from nodejs.org.
- Everything outside a short protected list and the folders you block is available to Claude, so you do not
  have to learn rules. Anything destructive (delete, move, rename, kill) needs your confirmation in the chat.

## Install

1. Download the latest `Win_MCP_Commander_local_vX.Y.Z.zip` from the **Releases** page and unzip it to a folder you keep
   (for example `C:\AI\Win_MCP_Commander`).
2. Double-click `local_install.bat`. It downloads `node.exe` and adds one entry to Claude Desktop's settings
   (your other settings are kept; a backup copy is made first).
3. Quit Claude Desktop completely (tray icon > Quit) and start it again.

Remove: `local_uninstall.bat`, restart Claude Desktop, delete the folder.

## What Claude can and cannot reach

- **Blocked by default:** Windows folders, Program Files, ProgramData, your AppData folder, `.ssh`/`.aws`/`.gnupg`,
  the recycle bin, this install folder, and any file or folder whose name starts with `__KEY__`.
- **Your own blocked folders:** tray icon > *Blocked folders...* (or `protect_folders.bat`). Tick a folder and everything
  below it is off limits. Saving applies immediately, no restart.
- **Needs your confirmation in chat:** delete (goes to the Windows Recycle Bin; on a Google Drive volume to Drive's trash; refused when that is not possible), move, rename,
  and force-stopping a job.
- **No confirmation:** reading, writing, copying, making folders. Overwriting moves the old file to the Windows Recycle Bin first (Google Drive keeps the old version itself).
  Every change is logged to `data\approvals-log.jsonl`.
- **Important limit:** a script Claude starts with `commander_run` can do whatever your Windows account can do.
  The folder rules are not a sandbox. Read what Claude plans to run.

## Tools

`commander_run`, `commander_status`, `commander_jobs`, `commander_kill`, `commander_screenshot`, `commander_trash`,
`commander_move`, `commander_rename`, `commander_list`, `commander_tail`,
`commander_write`, `commander_read`, `commander_copy`, `commander_mkdir`.

Claude shows its own permission prompt the first time it uses each tool; choose *Always allow* once per tool.

## Updates

The program is split into a small shell and a replaceable core. A core update is downloaded from the Releases page, its
Ed25519 signature is verified against the public key shipped in `update_keys\`, it is swapped in live, watched for 45 seconds
and rolled back automatically if it fails. Without a key in `update_keys\` updates stay off and the built-in core keeps running.
`update.bat --check` shows whether a newer release exists; `update.bat` installs it.

## Develop / test

```
node mcp/test.mjs                       # core + stdio tests
node portable/selftest/localtest.mjs    # shell: live swap, probation, rollback
node portable/selftest/policytest.mjs <work dir> mcp/core.mjs
sh portable/build_local.sh vX.Y.Z       # builds dist_local/Win_MCP_Commander_local_vX.Y.Z.zip
```

License: MIT (see `LICENSE`). Security reports: see `SECURITY.md`.
