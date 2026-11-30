#!/bin/sh
# Android's HTTP(S) external link routing planner (android/app/.../UrlOpener.java):
# android/url/UrlOpenerTest.java, plain Java, no Android. Needs a JDK (javac, java).
set -eu
cd "$(dirname "$0")/.."
OUT=${TMPDIR:-/tmp}/urlopener.$$
mkdir -p "$OUT"
trap 'rm -rf "$OUT"' EXIT
javac -Xlint:all -Werror -d "$OUT" \
  android/app/src/main/java/dev/mbui/UrlOpener.java \
  android/app/src/main/java/dev/mbui/UrlLaunchQueue.java \
  android/url/UrlOpenerTest.java \
  android/url/UrlLaunchQueueTest.java
java -cp "$OUT" dev.mbui.UrlOpenerTest
java -cp "$OUT" dev.mbui.UrlLaunchQueueTest
