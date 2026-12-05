#!/usr/bin/env bash
# The watch app's APK (README.md): the core's engine and bytecode (scripts/native.sh, for ABIS: armeabi-v7a by default),
# then Gradle (the JNI over the engine, app/src/main/cpp, and the app).
# Needs what scripts/native.sh does, and JDK 17. Out: app/build/outputs/apk/release/app-release.apk
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
abis=${ABIS:-armeabi-v7a}
bash "$here/scripts/native.sh" ${abis//,/ }
cd "$here"
./gradlew --no-daemon -q assembleRelease -Pabis="$abis"
ls -l app/build/outputs/apk/release/app-release.apk
