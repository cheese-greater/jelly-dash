#!/usr/bin/env bash
# Build jellydash-tv.apk: a WebView wrapper that puts the dashboard on the Android TV home screen.
# Usage: ./tv/build.sh [url]
# The URL comes from the argument, an exported JELLYDASH_TV_URL, or deploy/site.env, in that order.
# Needs the Android SDK (build-tools and a platform; ANDROID_HOME, default ~/Android/Sdk) and a
# JDK with javac (JAVA_HOME, or the newest /usr/lib/jvm/* that has one). No Gradle.
# Signs with ~/.android/debug.keystore (created if missing) so `adb install -r` can update it.
set -euo pipefail
TV_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SITE_FILE="$TV_DIR/../deploy/site.env"
START_URL="${1:-${JELLYDASH_TV_URL:-}}"
if [[ -z "$START_URL" && -f "$SITE_FILE" ]]; then
	# shellcheck disable=SC1090
	source "$SITE_FILE"
	START_URL="${JELLYDASH_TV_URL:-}"
fi
if [[ -z "$START_URL" ]]; then
	echo "missing URL: set JELLYDASH_TV_URL in deploy/site.env or pass it as an argument" >&2
	exit 1
fi

VERSION_CODE="${JELLYDASH_TV_VERSION_CODE:-$(date +%s)}"
VERSION_NAME="${JELLYDASH_TV_VERSION_NAME:-1.0}"
MIN_SDK=21

ANDROID_HOME="${ANDROID_HOME:-$HOME/Android/Sdk}"
BUILD_TOOLS="$(find "$ANDROID_HOME/build-tools" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -n 1)"
PLATFORM="$(find "$ANDROID_HOME/platforms" -mindepth 1 -maxdepth 1 -type d -name 'android-*' | sort -V | tail -n 1)"
ANDROID_JAR="$PLATFORM/android.jar"
TARGET_SDK="$(sed -n 's/^AndroidVersion.ApiLevel=\([0-9]*\).*/\1/p' "$PLATFORM/source.properties")"
if [[ -z "${JAVA_HOME:-}" || ! -x "$JAVA_HOME/bin/javac" ]]; then
	JAVA_HOME="$(for jdk in $(find /usr/lib/jvm -mindepth 1 -maxdepth 1 -type d | sort -Vr); do
		[[ -x "$jdk/bin/javac" ]] && { echo "$jdk"; break; }; done)"
fi
if [[ -z "$JAVA_HOME" || ! -f "$ANDROID_JAR" || ! -x "$BUILD_TOOLS/aapt2" ]]; then
	echo "need a JDK with javac and an Android SDK with build-tools and a platform" >&2
	exit 1
fi
export JAVA_HOME PATH="$JAVA_HOME/bin:$PATH"

OUT="$TV_DIR/build"
rm -rf "$OUT"
mkdir -p "$OUT/generated/values" "$OUT/gen" "$OUT/classes" "$OUT/dex"

# The address is the only site-specific value, so it lives in a generated resource.
escaped_url="$(printf '%s' "$START_URL" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e "s/'/\\\\'/g")"
cat > "$OUT/generated/values/config.xml" <<EOF
<?xml version="1.0" encoding="utf-8"?>
<resources>
	<string name="start_url" translatable="false">$escaped_url</string>
</resources>
EOF

echo "==> resources (build-tools $(basename "$BUILD_TOOLS"), target SDK $TARGET_SDK)"
"$BUILD_TOOLS/aapt2" compile --dir "$TV_DIR/res" -o "$OUT/res.zip"
"$BUILD_TOOLS/aapt2" compile --dir "$OUT/generated" -o "$OUT/generated.zip"
"$BUILD_TOOLS/aapt2" link -I "$ANDROID_JAR" --manifest "$TV_DIR/AndroidManifest.xml" \
	--min-sdk-version "$MIN_SDK" --target-sdk-version "$TARGET_SDK" \
	--version-code "$VERSION_CODE" --version-name "$VERSION_NAME" \
	--java "$OUT/gen" -o "$OUT/unaligned.apk" "$OUT/res.zip" "$OUT/generated.zip"

# Eclipse project files so the editor's Java language server (VS Code, Eclipse) finds android.jar and
# the generated R class. They hold this machine's SDK path, so they are gitignored.
cat > "$TV_DIR/.project" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<projectDescription>
	<name>jellydash-tv</name>
	<buildSpec>
		<buildCommand>
			<name>org.eclipse.jdt.core.javabuilder</name>
		</buildCommand>
	</buildSpec>
	<natures>
		<nature>org.eclipse.jdt.core.javanature</nature>
	</natures>
</projectDescription>
EOF
cat > "$TV_DIR/.classpath" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<classpath>
	<classpathentry kind="src" path="src"/>
	<classpathentry kind="src" path="build/gen"/>
	<classpathentry kind="lib" path="$ANDROID_JAR"/>
	<classpathentry kind="con" path="org.eclipse.jdt.launching.JRE_CONTAINER"/>
	<classpathentry kind="output" path="build/ide-classes"/>
</classpath>
EOF

echo "==> java"
find "$TV_DIR/src" "$OUT/gen" -name '*.java' > "$OUT/sources.txt"
javac -source 8 -target 8 -Xlint:-options -bootclasspath "$ANDROID_JAR" -d "$OUT/classes" @"$OUT/sources.txt"
"$BUILD_TOOLS/d8" --release --lib "$ANDROID_JAR" --min-api "$MIN_SDK" --output "$OUT/dex" \
	$(find "$OUT/classes" -name '*.class')
python3 -I -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1], "a").write(sys.argv[2], "classes.dex")' \
	"$OUT/unaligned.apk" "$OUT/dex/classes.dex"

echo "==> align and sign"
KEYSTORE="$HOME/.android/debug.keystore"
if [[ ! -f "$KEYSTORE" ]]; then
	mkdir -p "$(dirname "$KEYSTORE")"
	keytool -genkeypair -keystore "$KEYSTORE" -storepass android -keypass android -alias androiddebugkey \
		-keyalg RSA -keysize 2048 -validity 10000 -dname 'CN=Android Debug,O=Android,C=US'
fi
"$BUILD_TOOLS/zipalign" -p -f 4 "$OUT/unaligned.apk" "$OUT/aligned.apk"
"$BUILD_TOOLS/apksigner" sign --ks "$KEYSTORE" --ks-pass pass:android --ks-key-alias androiddebugkey \
	--out "$OUT/jellydash-tv.apk" "$OUT/aligned.apk"
"$BUILD_TOOLS/apksigner" verify "$OUT/jellydash-tv.apk"

echo "==> $OUT/jellydash-tv.apk opens $START_URL"
