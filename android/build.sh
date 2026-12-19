#!/bin/bash
# Builds and signs the Android app without Gradle: android/build/AdminHelper.apk
set -euo pipefail
cd "$(dirname "$0")"
SDK="${ANDROID_HOME:-$HOME/Library/Android/sdk}"; BT="$SDK/build-tools/35.0.0"; JAR="$SDK/platforms/android-35/android.jar"
export JAVA_HOME="${JAVA_HOME:-$(/usr/libexec/java_home -v 17)}"
export PATH="$JAVA_HOME/bin:$PATH"
KEYS="$HOME/Library/Application Support/AdminHelper/android"   # losing this key means uninstalling the app before an update
rm -rf build && mkdir -p build/gen build/classes build/dex build/assets
cp assets/* build/assets/ && cp ../static/md.js build/assets/md.js   # the same Markdown renderer as on the Mac
VERSION=$(date +%y%m%d%H)
"$BT/aapt2" compile --dir res -o build/res.zip
"$BT/aapt2" link -o build/raw.apk -I "$JAR" --manifest AndroidManifest.xml -A build/assets --java build/gen \
  --min-sdk-version 28 --target-sdk-version 35 --version-code "$VERSION" --version-name "$(date +%Y.%m.%d)" build/res.zip
javac -nowarn -Xlint:-options --release 11 -cp "$JAR:libs/zxing-core-3.5.3.jar" -d build/classes $(find src build/gen -name '*.java')
"$BT/d8" --release --lib "$JAR" --min-api 28 --output build/dex $(find build/classes -name '*.class') libs/zxing-core-3.5.3.jar
(cd build/dex && zip -q ../raw.apk classes*.dex)
"$BT/zipalign" -f 4 build/raw.apk build/aligned.apk
if [ ! -f "$KEYS/key.jks" ]; then
  mkdir -p "$KEYS" && chmod 700 "$KEYS"
  (umask 077; openssl rand -hex 24 > "$KEYS/pass")
  keytool -genkeypair -keystore "$KEYS/key.jks" -storepass:file "$KEYS/pass" -alias app -keyalg RSA -keysize 3072 -validity 10000 -dname "CN=Admin Helper" 2>/dev/null
  chmod 600 "$KEYS/key.jks"
fi
"$BT/apksigner" sign --ks "$KEYS/key.jks" --ks-pass "file:$KEYS/pass" --out build/AdminHelper.apk build/aligned.apk
"$BT/apksigner" verify --verbose build/AdminHelper.apk | head -4
rm -f build/raw.apk build/aligned.apk build/*.idsig build/AdminHelper.apk.idsig
ls -la build/AdminHelper.apk
