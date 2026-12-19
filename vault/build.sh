#!/bin/bash
# Builds mailvault. Every build has a new code hash, so macOS will ask the user (Keychain prompt) before the
# new build may read the stored passwords. That prompt is the lock: only approve it after a rebuild you made.
set -euo pipefail
cd "$(dirname "$0")"
# Extra mail providers (git-ignored): local/providers.json, compiled in. Format: see local.example/providers.json.
python3 - <<'PY'
import json, os
d = json.load(open('../local/providers.json')) if os.path.exists('../local/providers.json') else {}
# Optional personal settings (git-ignored): local/vault.json, e.g. {"mail_font": "Calibri, Arial, sans-serif"}
import re
l = json.load(open('../local/vault.json')) if os.path.exists('../local/vault.json') else {}
font = str(l.get('mail_font', 'Calibri, Arial, sans-serif'))
if not re.fullmatch(r"[A-Za-z0-9 ,'-]{1,100}", font): raise SystemExit('local/vault.json: mail_font has invalid characters')
names = {k: [str(x).lower() for x in l.get('folder_names', {}).get(k, [])] for k in ('drafts', 'sent')}
if not all(re.fullmatch(r"[^\x00-\x1f\\\"]{1,80}", x) for v in names.values() for x in v): raise SystemExit('local/vault.json: invalid folder_names')
open('providers_local.h', 'w').write('static NSString *const kLocalProvidersJSON = @%s;\nstatic NSString *const kLocalMailFont = @%s;\nstatic NSString *const kLocalFolderNamesJSON = @%s;\n' % (json.dumps(json.dumps(d)), json.dumps(font), json.dumps(json.dumps(names))))
PY
clang -fobjc-arc -O2 -Wall -Wno-deprecated-declarations -mmacosx-version-min=12.0 \
  -framework Foundation -framework AppKit -framework Security -framework LocalAuthentication \
  mailvault.m -o mailvault.new
codesign --force -s - -o runtime --identifier local.adminhelper.mailvault mailvault.new
mv mailvault.new mailvault
echo "built $(pwd)/mailvault"
