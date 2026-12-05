# still.fail Watch

Standalone Android watch app for Wear OS 3+ and ColorOS Watch (Android 11, 32-bit, no Google services).

The app runs `client/core-ts` in Hermes (`client/hermes-host/engine` and `client/shell`) under the `"watch"` profile (`client/hermes-host/core/watch-hermes.ts`). The watch profile syncs active chat lists and opens each chat transcript on demand without background station history sweeps.

## Features

- **Device QR sign-in**: starts `auth.device.begin` and shows a scannable QR code on the watch face so a signed-in phone approves the device.
- **Live chat list and reading**: switches workspaces, shows waiting and active chats with pagination, opens full message transcripts, and reads agent execution steps.
- **Fast replies and new chats**: answers options cards, sends quick replies, uses keyboard or speech input, and starts new chats with station and model selection.
- **Station and agent status**: shows online stations, CPU, memory, and active agent runtimes.
- **Language support**: supports English and Simplified Chinese, following the system locale or an in-app override synced to `client/core-ts`.
- **Background notifications**: uses WorkManager to wake the core periodically and post local notifications without Google Play services.
- **Optional self-update**: pass `-PwatchUpdateUrl=<url>` at Gradle build time to enable SHA-256 verified APK updates in Settings.

## Build

Requires `ANDROID_HOME` (NDK and CMake), `rustup` with the target Android ABI (`armv7-linux-androideabi`, `aarch64-linux-android`, or `x86_64-linux-android`), `cargo-ndk`, Node.js, pnpm, Python 3, and JDK 17.

```sh
apps/watch/build.sh                    # builds armeabi-v7a release APK
ABIS=x86_64 apps/watch/build.sh        # builds x86_64 APK for an emulator
```

The output APK writes to `apps/watch/app/build/outputs/apk/release/app-release.apk`.

To configure an optional update feed URL:

```sh
cd apps/watch && ./gradlew assembleRelease -Pabis=armeabi-v7a -PwatchUpdateUrl=https://example.com/latest.json
```

## Install on a watch

Enable Developer options and ADB debugging on the watch, connect over ADB, and install the APK:

```sh
adb connect <watch-ip>:<port>
adb install -r apps/watch/app/build/outputs/apk/release/app-release.apk
```

## Current limits

- Locked workspaces (`secure.*` calls) and vault approvals are not supported on the watch yet.

