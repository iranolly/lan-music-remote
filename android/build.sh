#!/usr/bin/env bash
# 免 Gradle 构建：aapt2 + javac + d8 + zipalign + apksigner
# 需要 Android SDK（build-tools 34、platform 34）和 JDK 21。
# 用环境变量指定 SDK/ANDROID_HOME、JAVA_HOME；签名库路径 KEYSTORE（默认 keystore.jks），
# 签名库口令 STORE_PASS、KEY_PASS。必须使用已有签名库，不会自动生成新密钥。
# 构建产物（APK、keystore.jks）不提交到仓库。
set -e
SDK="${SDK:-${ANDROID_HOME:-}}"
if [ -z "$SDK" ]; then
  echo "请设置 ANDROID_HOME 或 SDK" >&2
  exit 1
fi
BT="$SDK/build-tools/34.0.0"
if [ -z "${JAVA_HOME:-}" ]; then
  echo "请设置 JAVA_HOME（JDK 21）" >&2
  exit 1
fi
ANDROID_JAR="$SDK/platforms/android-34/android.jar"
: "${STORE_PASS:?请设置 STORE_PASS（签名库口令）}"
KEY_PASS="${KEY_PASS:-$STORE_PASS}"
KEYSTORE="${KEYSTORE:-keystore.jks}"
if [ ! -f "$KEYSTORE" ]; then
  echo "找不到签名库：$KEYSTORE（请用 KEYSTORE 指定原签名密钥，不会自动生成）" >&2
  exit 1
fi
W() { cygpath -w "$1"; }
OUT="build"
rm -rf "$OUT"; mkdir -p "$OUT/res" "$OUT/classes" "$OUT/dex"
"$BT/aapt2.exe" compile --dir res -o "$(W "$OUT/res/compiled.zip")"
"$BT/aapt2.exe" link -o "$(W "$OUT/app-unsigned.apk")" -I "$(W "$ANDROID_JAR")" --manifest "$(W AndroidManifest.xml)" "$(W "$OUT/res/compiled.zip")"
"$JAVA_HOME/bin/javac.exe" -source 8 -target 8 -parameters -bootclasspath "$(W "$ANDROID_JAR")" -d "$(W "$OUT/classes")" $(find java -name '*.java' | while read f; do W "$f"; done)
CLASSES=$(find "$OUT/classes" -name '*.class' | while read f; do W "$f"; done)
"$BT/d8.bat" --min-api 24 --lib "$(W "$ANDROID_JAR")" --output "$(W "$OUT/dex")" $CLASSES
cp "$OUT/app-unsigned.apk" "$OUT/app-with-dex.apk"
python - <<PY
import zipfile
z = zipfile.ZipFile(r"$OUT/app-with-dex.apk", "a", zipfile.ZIP_DEFLATED)
z.write(r"$OUT/dex/classes.dex", "classes.dex")
z.close()
PY
"$BT/zipalign.exe" -f 4 "$(W "$OUT/app-with-dex.apk")" "$(W "$OUT/app-aligned.apk")"
"$BT/apksigner.bat" sign --ks "$(W "$KEYSTORE")" --ks-pass "pass:$STORE_PASS" --key-pass "pass:$KEY_PASS" --out "$(W LanMusicRemote.apk)" "$(W "$OUT/app-aligned.apk")"
"$BT/apksigner.bat" verify --print-certs "$(W LanMusicRemote.apk)" | head -4
ls -la LanMusicRemote.apk
