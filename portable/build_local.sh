#!/bin/sh
# Builds dist/Win_MCP_Commander_local_<version>.zip (Claude Desktop stdio edition; no keys, no tunnel).
set -e
cd "$(dirname "$0")/.."
VER=${1:-v0.9.17}
OUT=dist_local/Win_MCP_Commander
REV=$(git rev-parse --short HEAD 2>/dev/null || echo unknown)
# mark builds made from uncommitted changes, so the banner never points at the wrong commit
if [ -n "$(git status --porcelain -- mcp portable tools 2>/dev/null)" ]; then REV="$REV+uncommitted"; echo "WARNING: uncommitted changes in mcp/portable/tools; banner will say $REV (commit first, then build)" >&2; fi
BUILT=$(TZ=Asia/Seoul date '+%Y-%m-%d %H:%M KST')
CORE=$(tr -d '\r\n' < mcp/CORE_VERSION)
rm -rf dist_local && mkdir -p $OUT/app/mcp
cp portable/tray_start.vbs $OUT/
printf '\357\273\277' > $OUT/tray.ps1 && sed 's/\r$//; s/$/\r/' portable/tray.ps1 >> $OUT/tray.ps1
cp portable/local_register.mjs portable/run_local.mjs portable/updater.mjs $OUT/
mkdir -p $OUT/update_keys && cp portable/update_keys/* $OUT/update_keys/
for f in protect_folders.ps1 i18n.ps1; do printf '\357\273\277' > $OUT/$f && sed 's/\r$//; s/$/\r/' portable/$f >> $OUT/$f; done
cp portable/README_local.txt $OUT/README.txt
cp mcp/CORE_VERSION $OUT/app/CORE_VERSION
for f in local_install.bat local_uninstall.bat unblock.bat protect_folders.bat update.bat tray_autostart_on.bat tray_autostart_off.bat; do sed 's/\r$//; s/$/\r/' "portable/$f" > "$OUT/$f"; done
cp mcp/server.mjs mcp/core.mjs mcp/http.mjs mcp/notify.mjs mcp/announce.mjs mcp/prochelper.mjs mcp/recycle.mjs mcp/secrets.mjs mcp/ui_sync.mjs mcp/auto_update.mjs $OUT/app/mcp/
printf "%s\r\n" "$(tr -d "\r\n" < portable/UI_VERSION)" > $OUT/UI_VERSION.txt
echo '{"type":"module"}' > $OUT/app/mcp/package.json
# hub programs and UI files in the same form as the signed core release (one source: portable/)
node tools/make_ui_json.mjs > $OUT/app/mcp/ui.json
# one-line setup (install/uninstall/rollback) and the remote-disconnect guard, PowerShell with BOM + CRLF
mkdir -p $OUT/setup $OUT/extras
printf '\357\273\277' > $OUT/setup/wmc_setup.ps1 && sed 's/\r$//; s/$/\r/' portable/setup/wmc_setup.ps1 >> $OUT/setup/wmc_setup.ps1
printf '\357\273\277' > $OUT/extras/remote_guard.ps1 && sed 's/\r$//; s/$/\r/' portable/extras/remote_guard.ps1 >> $OUT/extras/remote_guard.ps1
printf "Win_MCP_Commander local edition (Claude Desktop) %s\r\n  core %s, source commit %s, built %s\r\n\r\n" "$VER" "$CORE" "$REV" "$BUILT" > $OUT/VERSION.txt
(cd dist_local && zip -qr "Win_MCP_Commander_local_${VER}.zip" Win_MCP_Commander)
ls -l dist_local/*.zip
