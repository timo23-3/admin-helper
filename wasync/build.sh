#!/bin/bash
# Builds "WhatsApp Sync.app" and installs it ROOT-OWNED in /Library/Application Support/AdminHelper/ (macOS asks
# for your password). Root-owned on purpose: it is the only program allowed to read WhatsApp's data, so nothing
# running as you (Claude included) may be able to replace or edit it. Re-run this after changing wasync.m.
#   build.sh --no-install   only compile into ./build (for checking)
set -euo pipefail
cd "$(dirname "$0")"
DEST="/Library/Application Support/AdminHelper/WhatsApp Sync.app"
TMP="$(mktemp -d)"
APP="$TMP/WhatsApp Sync.app"
mkdir -p "$APP/Contents/MacOS"
clang -fobjc-arc -O2 -Wall -mmacosx-version-min=12.0 -framework Cocoa -lsqlite3 wasync.m -o "$APP/Contents/MacOS/wasync"
cp Info.plist "$APP/Contents/Info.plist"
codesign --force --deep -s "AdminHelper Local Signing" --identifier local.adminhelper.wasync "$APP"
if [ "${1:-}" = "--no-install" ]; then rm -rf build && mkdir build && mv "$APP" build/ && rm -rf "$TMP" && echo "compiled to $PWD/build"; exit 0; fi
D="/Library/Application Support/AdminHelper"
SH="/bin/mkdir -p '$D' && /usr/sbin/chown root:wheel '$D' && /bin/chmod 755 '$D' && /bin/rm -rf '$DEST' && /bin/cp -R '$APP' '$DEST' && /usr/sbin/chown -R root:wheel '$DEST' && /bin/chmod -R go-w '$DEST'"
osascript -e "do shell script \"${SH//\"/\\\"}\" with prompt \"Admin Helper: install the WhatsApp Sync app (the only program that may read WhatsApp's data). Enter your Mac password.\" with administrator privileges"
rm -rf "$TMP"
codesign --verify --deep "$DEST" && echo "installed $DEST"
