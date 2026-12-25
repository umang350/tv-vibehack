#!/usr/bin/env bash
# Build Photo Globe and install it on the TV. Add --screensaver to also make it the screensaver.
# Already have an APK? APK=photo-globe.apk TV_HOST=... ./build-and-install.sh skips the build.
set -euo pipefail
APK="${APK:+$(cd "$(dirname "$APK")" && pwd)/$(basename "$APK")}"
cd "$(dirname "$0")"
: "${TV_HOST:?set TV_HOST to the TV IP address, e.g. TV_HOST=192.168.1.50 $0}"
PKG=com.gathin.photoglobe
PY="${PYTHON:-../tools/venv/bin/python}"
[ -x "$PY" ] || { echo "Set up tools/venv first, see photo-globe/README.md"; exit 1; }
if [ -z "$APK" ]; then
  if [ -z "${JAVA_HOME:-}" ] && [ -d /opt/homebrew/opt/openjdk@17 ]; then export JAVA_HOME=/opt/homebrew/opt/openjdk@17; fi
  export ANDROID_HOME="${ANDROID_HOME:-/opt/homebrew/share/android-commandlinetools}"
  [ -f local.properties ] || echo "sdk.dir=$ANDROID_HOME" > local.properties
  ./gradlew assembleDebug -q --console=plain
  APK=app/build/outputs/apk/debug/app-debug.apk
fi
"$PY" -I ../tools/b64push.py "$APK" /data/local/tmp/photoglobe.apk
OUT=$("$PY" -I ../tools/tv.py "pm install -r /data/local/tmp/photoglobe.apk; rm -f /data/local/tmp/photoglobe.apk")
echo "$OUT"
case "$OUT" in *Success*) ;; *) echo "The TV did not accept the app."; exit 1 ;; esac
if [ "${1:-}" = "--screensaver" ]; then
  "$PY" -I ../tools/tv.py "echo Previous screensaver: \$(settings get secure screensaver_components); settings put secure screensaver_components $PKG/.GlobeDream; settings put secure screensaver_enabled 1; settings put secure screensaver_activate_on_sleep 1"
  echo "Screensaver set to Photo Globe."
fi
"$PY" -I ../tools/tv.py "am start -n $PKG/.MainActivity"
echo "Installed. Now send your photos with importer/send_to_tv.py."
