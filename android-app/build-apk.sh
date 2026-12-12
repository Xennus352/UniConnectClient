#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_DIR="$ROOT_DIR/android-app"
BUILD_DIR="$APP_DIR/build"
SDK_DIR="${ANDROID_HOME:-/home/kazue/Android/Sdk}"
BUILD_TOOLS="$SDK_DIR/build-tools/35.0.0"
PLATFORM_JAR="$SDK_DIR/platforms/android-35/android.jar"
KEYSTORE="$APP_DIR/uniconnect-release.jks"
OUT_APK="$APP_DIR/UniConnect-v2.0-signed.apk"
PUBLIC_APK="$ROOT_DIR/public/UniConnect-v2.0-signed.apk"

rm -rf "$BUILD_DIR"
mkdir -p "$BUILD_DIR/compiled" "$BUILD_DIR/gen" "$BUILD_DIR/classes" "$BUILD_DIR/dex" "$APP_DIR/res/mipmap-xxxhdpi"

cp "$ROOT_DIR/public/icon.png" "$APP_DIR/res/mipmap-xxxhdpi/ic_launcher.png"

echo "1/6 Compiling resources with aapt2..."
"$BUILD_TOOLS/aapt2" compile --dir "$APP_DIR/res" -o "$BUILD_DIR/compiled/res.zip"

echo "2/6 Linking APK resources & manifest..."
"$BUILD_TOOLS/aapt2" link \
  -o "$BUILD_DIR/unsigned.apk" \
  -I "$PLATFORM_JAR" \
  --manifest "$APP_DIR/AndroidManifest.xml" \
  --java "$BUILD_DIR/gen" \
  "$BUILD_DIR/compiled/res.zip"

echo "3/6 Compiling Java sources..."
javac --release 11 \
  -classpath "$PLATFORM_JAR" \
  -d "$BUILD_DIR/classes" \
  "$BUILD_DIR/gen/mm/edu/ucstaungoo/uniconnect/R.java" \
  "$APP_DIR/src/mm/edu/ucstaungoo/uniconnect/MainActivity.java"

echo "4/6 Converting bytecode to DEX with d8..."
"$BUILD_TOOLS/d8" \
  --min-api 24 \
  --lib "$PLATFORM_JAR" \
  --output "$BUILD_DIR/dex" \
  $(find "$BUILD_DIR/classes" -name "*.class")

echo "5/6 Packaging & zipaligning APK..."
(cd "$BUILD_DIR/dex" && zip -q "$BUILD_DIR/unsigned.apk" classes.dex)
"$BUILD_TOOLS/zipalign" -f -p 4 "$BUILD_DIR/unsigned.apk" "$BUILD_DIR/aligned.apk"

if [ ! -f "$KEYSTORE" ]; then
  echo "Generating release keystore..."
  keytool -genkeypair -v \
    -keystore "$KEYSTORE" \
    -alias uniconnect \
    -keyalg RSA \
    -keysize 2048 \
    -validity 10000 \
    -storepass uniconnect2026 \
    -keypass uniconnect2026 \
    -dname "CN=UniConnect UCST, OU=UCS Taungoo, O=UCST, L=Taungoo, ST=Bago, C=MM"
fi

echo "6/6 Signing APK (v1 + v2 + v3) & verifying..."
"$BUILD_TOOLS/apksigner" sign \
  --ks "$KEYSTORE" \
  --ks-key-alias uniconnect \
  --ks-pass pass:uniconnect2026 \
  --key-pass pass:uniconnect2026 \
  --v1-signing-enabled true \
  --v2-signing-enabled true \
  --v3-signing-enabled true \
  --out "$OUT_APK" \
  "$BUILD_DIR/aligned.apk"

"$BUILD_TOOLS/apksigner" verify --verbose "$OUT_APK"
cp "$OUT_APK" "$PUBLIC_APK"
ls -lh "$OUT_APK" "$PUBLIC_APK"
