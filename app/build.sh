#!/bin/bash
# Builds "Admin Helper.app" (native window around the local server) and installs it in /Applications
# (so Spotlight / ⌘-Space and Finder's Applications folder find it), with a link to it on the Desktop.
set -euo pipefail
cd "$(dirname "$0")"
DEST="${1:-/Applications/Admin Helper.app}"
TMP="$(mktemp -d)"
clang -fobjc-arc -O2 -mmacosx-version-min=12.0 -framework Cocoa -framework WebKit -framework UserNotifications \
  main.m -o "$TMP/AdminHelper"
APP="$TMP/Admin Helper.app"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$TMP/AdminHelper" "$APP/Contents/MacOS/AdminHelper"
cp Info.plist "$APP/Contents/Info.plist"
cp AppIcon.icns "$APP/Contents/Resources/AppIcon.icns"
codesign --force --deep -s - "$APP"
rm -rf "$DEST"
mv "$APP" "$DEST"
touch "$DEST"
rm -rf "$TMP"

# Desktop icon: a symlink to the installed app.
LINK="$HOME/Desktop/Admin Helper.app"
if [ "$DEST" != "$LINK" ]; then
  if [ -d "$LINK" ] && [ ! -L "$LINK" ]; then rm -rf "$LINK"; fi
  [ -e "$LINK" ] || [ -L "$LINK" ] || ln -s "$DEST" "$LINK"
fi

# Register with LaunchServices and Spotlight right away instead of waiting for the next scan.
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$DEST" || true
mdimport "$DEST" 2>/dev/null || true
echo "Installed $DEST"
