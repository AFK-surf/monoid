#!/usr/bin/env python3
"""Unit tests for `pion/app/scripts/check-android-java.py`."""
from __future__ import annotations

import functools
import hashlib
import http.server
import importlib.util
import io
import os
from pathlib import Path
import socketserver
import sys
import tempfile
import threading
import unittest
import zipfile

SCRIPT_PATH = Path(__file__).resolve().parent / "check-android-java.py"
SPEC = importlib.util.spec_from_file_location("check_android_java", SCRIPT_PATH)
assert SPEC and SPEC.loader
MOD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MOD)


def make_zip_bytes(entries: dict[str, bytes]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name, data in entries.items():
            zf.writestr(name, data)
    return buf.getvalue()


class CheckAndroidJavaTest(unittest.TestCase):
    def test_artifact_path_3_and_4_parts(self) -> None:
        self.assertEqual(
            MOD.artifact_path("androidx.webkit:webkit:1.12.1", "aar"),
            "androidx/webkit/webkit/1.12.1/webkit-1.12.1.aar",
        )
        self.assertEqual(
            MOD.artifact_path("com.facebook.react:hermes-android:0.81.4:release", "aar"),
            "com/facebook/react/hermes-android/0.81.4/hermes-android-0.81.4-release.aar",
        )
        with self.assertRaises(MOD.GateError):
            MOD.artifact_path("bad:coord", "jar")

    def test_read_lock_strips_comments_and_handles_none(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "apk.lock"
            p.write_text(
                "# header comment\n"
                "\n"
                "androidx.webkit:webkit:1.12.1 aar " + ("a" * 64) + " # inline\n"
                "org.jetbrains.kotlin:kotlin-bom:1.8.0 none\n",
                encoding="utf-8",
            )
            deps = MOD.read_lock(p)
            self.assertEqual(
                deps,
                [
                    ("androidx.webkit:webkit:1.12.1", "aar", "a" * 64),
                    ("org.jetbrains.kotlin:kotlin-bom:1.8.0", "none", ""),
                ],
            )

    def test_extract_pruned_aar_drops_jni_and_rejects_zip_slip(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            aar = make_zip_bytes(
                {
                    "classes.jar": b"JAR_DATA",
                    "libs/nested.jar": b"NESTED_JAR",
                    "AndroidManifest.xml": b"<manifest package=\"x.y\"/>",
                    "res/values/strings.xml": b"<resources/>",
                    "jni/arm64-v8a/libhuge.so": b"X" * 4096,
                    "proguard.txt": b"-keep class *",
                }
            )
            sha = hashlib.sha256(aar).hexdigest()
            dest = root / "aar" / sha[:24]
            MOD.extract_pruned_aar(aar, dest, sha)
            self.assertEqual((dest / "classes.jar").read_bytes(), b"JAR_DATA")
            self.assertEqual((dest / "libs/nested.jar").read_bytes(), b"NESTED_JAR")
            self.assertTrue((dest / "AndroidManifest.xml").is_file())
            self.assertTrue((dest / "res/values/strings.xml").is_file())
            self.assertFalse((dest / "jni").exists())
            self.assertFalse((dest / "proguard.txt").exists())
            self.assertEqual((dest / ".sha256").read_text(encoding="utf-8").strip(), sha)

            evil = make_zip_bytes({"res/../../escape.txt": b"boom"})
            with self.assertRaises(MOD.GateError):
                MOD.extract_pruned_aar(evil, root / "aar" / "evil", "b" * 64)

    def test_fetch_verify_sha_cache_and_prune(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            repo_dir = root / "repo"
            jar_bytes = b"PK\x03\x04fake-jar"
            jar_sha = hashlib.sha256(jar_bytes).hexdigest()
            aar_bytes = make_zip_bytes(
                {
                    "classes.jar": b"PK\x03\x04inner",
                    "AndroidManifest.xml": b"<manifest package=\"com.example.lib\"/>",
                    "jni/arm64-v8a/libbig.so": b"SO_DATA",
                }
            )
            aar_sha = hashlib.sha256(aar_bytes).hexdigest()

            jar_rel = MOD.artifact_path("com.example:foo:1.0.0", "jar")
            aar_rel = MOD.artifact_path("com.example:bar:2.0.0:release", "aar")
            (repo_dir / jar_rel).parent.mkdir(parents=True, exist_ok=True)
            (repo_dir / jar_rel).write_bytes(jar_bytes)
            (repo_dir / aar_rel).parent.mkdir(parents=True, exist_ok=True)
            (repo_dir / aar_rel).write_bytes(aar_bytes)

            class QuietHandler(http.server.SimpleHTTPRequestHandler):
                def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                    return

            handler = functools.partial(QuietHandler, directory=str(repo_dir))
            with socketserver.TCPServer(("127.0.0.1", 0), handler) as httpd:
                port = httpd.server_address[1]
                thread = threading.Thread(target=httpd.serve_forever, daemon=True)
                thread.start()
                try:
                    cache_dir = root / "cache"
                    # Seed a stale cache entry that --prune-cache must remove.
                    (cache_dir / "jar").mkdir(parents=True, exist_ok=True)
                    stale_jar = cache_dir / "jar" / ("f" * 24 + ".jar")
                    stale_jar.write_bytes(b"stale")
                    (cache_dir / "aar" / ("e" * 24)).mkdir(parents=True, exist_ok=True)

                    deps = [
                        ("com.example:foo:1.0.0", "jar", jar_sha),
                        ("com.example:bar:2.0.0:release", "aar", aar_sha),
                        ("org.jetbrains.kotlin:kotlin-bom:1.8.0", "none", ""),
                    ]
                    url = f"http://127.0.0.1:{port}"
                    resolved, dl = MOD.ensure_all_dependencies(
                        deps, cache_dir, (url,), offline=False, prune_cache=True
                    )
                    self.assertEqual(dl, 2)
                    self.assertEqual(len(resolved), 2)
                    self.assertFalse(stale_jar.exists())
                    self.assertFalse((cache_dir / "aar" / ("e" * 24)).exists())

                    # Warm offline hit downloads 0 files.
                    resolved2, dl2 = MOD.ensure_all_dependencies(
                        deps, cache_dir, (url,), offline=True, prune_cache=False
                    )
                    self.assertEqual(dl2, 0)
                    self.assertEqual(resolved2, resolved)

                    # Tampered SHA-256 must fail closed.
                    bad_deps = [("com.example:foo:1.0.0", "jar", "0" * 64)]
                    with self.assertRaises(MOD.GateError):
                        MOD.ensure_all_dependencies(
                            bad_deps, cache_dir, (url,), offline=False, prune_cache=False
                        )
                finally:
                    httpd.shutdown()

    def test_stage_app_java_ts_and_pion_modes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            invar_pkg = root / "invar"
            invar_pkg.mkdir()
            (invar_pkg / "MainActivity.java").write_text("package dev.invar;\n", encoding="utf-8")

            src = root / "CoreHost.java"
            src.write_text(
                "package dev.mbui;\n"
                "import com.facebook.soloader.nativeloader.NativeLoader;\n"
                "import com.facebook.soloader.nativeloader.SystemDelegate;\n"
                "class CoreHost {\n"
                "  static {\n"
                "    if (!NativeLoader.isInitialized()) NativeLoader.init(new SystemDelegate());\n"
                '    System.loadLibrary("fbjni");\n'
                '    System.loadLibrary("mbui");\n'
                "  }\n"
                "  static native boolean startAlone(String cloud, boolean beta);\n"
                "  static native void stopAlone();\n"
                "  static native boolean running();\n"
                "}\n",
                encoding="utf-8",
            )
            dest_ts = root / "out-ts/CoreHost.java"
            MOD.stage_app_java_file(src, dest_ts, invar_pkg, core_mode="ts")
            ts_text = dest_ts.read_text(encoding="utf-8")
            self.assertIn("import dev.invar.*;", ts_text)
            self.assertIn('System.loadLibrary("invar_android");', ts_text)
            self.assertIn("NativeLoader.init", ts_text)

            dest_pion = root / "out-pion/CoreHost.java"
            MOD.stage_app_java_file(src, dest_pion, invar_pkg, core_mode="pion")
            pion_text = dest_pion.read_text(encoding="utf-8")
            self.assertNotIn("NativeLoader", pion_text)
            self.assertNotIn('loadLibrary("fbjni")', pion_text)
            self.assertIn('System.loadLibrary("invar_android");', pion_text)
            self.assertIn("static native boolean startAlone(String cloud, boolean beta);", pion_text)

            # Name collision with dev.invar must fail closed.
            collide = root / "MainActivity.java"
            collide.write_text("package dev.mbui;\n", encoding="utf-8")
            with self.assertRaises(MOD.GateError):
                MOD.stage_app_java_file(collide, root / "out-col/MainActivity.java", invar_pkg, core_mode="ts")

    def test_delta_parity_and_manifest_rewrite(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            invar_delta = root / "invar_Delta.java"
            app_delta = root / "app_Delta.java"
            invar_delta.write_text("package dev.invar;\nclass Delta {}\n", encoding="utf-8")
            app_delta.write_text("package dev.mbui;\nclass Delta {}\n", encoding="utf-8")
            MOD.check_delta_parity(invar_delta, app_delta)

            app_delta.write_text("package dev.mbui;\nclass Delta { int x; }\n", encoding="utf-8")
            with self.assertRaises(MOD.GateError):
                MOD.check_delta_parity(invar_delta, app_delta)

            app_java = root / "app_java"
            invar_java = root / "invar_java"
            app_java.mkdir()
            invar_java.mkdir()
            (app_java / "StillfailApp.java").write_text("", encoding="utf-8")
            (invar_java / "MainActivity.java").write_text("", encoding="utf-8")

            raw_manifest = (
                '<?xml version="1.0" encoding="utf-8"?>\n'
                '<manifest xmlns:android="http://schemas.android.com/apk/res/android" xmlns:tools="http://schemas.android.com/tools">\n'
                '    <application android:name=".StillfailApp" android:label="${appLabel}">\n'
                '        <activity android:name=".MainActivity" android:exported="true">\n'
                '            <intent-filter>\n'
                '                <action android:name="android.intent.action.MAIN" />\n'
                '            </intent-filter>\n'
                '        </activity>\n'
                '        <meta-data android:name="dev.mbui.env" android:value="${mbuiEnv}" />\n'
                '    </application>\n'
                '</manifest>\n'
            )
            rewritten = MOD.rewrite_pion_manifest(raw_manifest, app_java, invar_java)
            self.assertIn('android:name="dev.mbui.StillfailApp"', rewritten)
            self.assertIn('android:name="dev.invar.MainActivity"', rewritten)
            self.assertIn('<activity-alias android:name="dev.mbui.MainActivity" android:targetActivity="dev.invar.MainActivity"', rewritten)
            self.assertIn('android:name="dev.invar.env"', rewritten)

            # Unmerged AAR component must fail closed.
            bad_aar = root / "bad_aar"
            bad_aar.mkdir()
            (bad_aar / "AndroidManifest.xml").write_text(
                '<manifest package="com.unmerged"><application><service android:name=".Sneaky"/></application></manifest>',
                encoding="utf-8",
            )
            cfg = {"merged": ["androidx.core:core:"]}
            variant = {"placeholders": {"appLabel": "Test", "mbuiEnv": ""}, "debuggable": True}
            with self.assertRaises(MOD.GateError):
                MOD.finalize_manifest(rewritten, cfg, variant, "fail.still.dev", [("com.unmerged:lib:1.0", bad_aar)])

            # Adding prefix to merged allows it and strips tools: / sets package.
            cfg_ok = {"merged": ["com.unmerged:"]}
            final = MOD.finalize_manifest(rewritten, cfg_ok, variant, "fail.still.dev", [("com.unmerged:lib:1.0", bad_aar)])
            self.assertIn('package="fail.still.dev"', final)
            self.assertIn('android:debuggable="true"', final)
            self.assertNotIn("xmlns:tools", final)

    def test_parse_host_from_real_pion_lock(self) -> None:
        lock = Path(__file__).resolve().parent.parent / "pion.lock"
        loc = MOD.parse_host_from_pion_lock(lock)
        self.assertIsNotNone(loc)
        rev, subdir = loc
        self.assertRegex(rev, r"^[0-9a-f]{40}$")
        self.assertIn("host", subdir)

    def test_end_to_end_aapt2_javac_positive_and_missing_dep_negative(self) -> None:
        """When Android SDK + javac are present (as on CI ubuntu-24.04), verify real aapt2+javac
        passes in both ts and pion modes and fails closed when a required AAR is dropped from apk.lock."""
        import json
        import subprocess

        try:
            android_jar, aapt2_bin, javac_bin = MOD.find_sdk_tools(None, "36")
        except MOD.GateError:
            if os.environ.get("CI") == "true" and sys.platform == "linux":
                raise
            self.skipTest("Android compileSdk 36 + aapt2 + javac not installed on this host")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # Build a tiny real classes.jar providing androidx.webkit.WebViewCompat and a com.facebook jar.
            dep_src = root / "dep-src"
            (dep_src / "androidx/webkit").mkdir(parents=True)
            (dep_src / "androidx/webkit/WebViewCompat.java").write_text(
                "package androidx.webkit;\npublic class WebViewCompat { public static void ping() {} }\n",
                encoding="utf-8",
            )
            (dep_src / "com/facebook/soloader/nativeloader").mkdir(parents=True)
            (dep_src / "com/facebook/soloader/nativeloader/NativeLoader.java").write_text(
                "package com.facebook.soloader.nativeloader;\n"
                "public class NativeLoader {\n"
                "  public static boolean isInitialized() { return true; }\n"
                "  public static void init(Object d) {}\n"
                "}\n",
                encoding="utf-8",
            )
            (dep_src / "com/facebook/soloader/nativeloader/SystemDelegate.java").write_text(
                "package com.facebook.soloader.nativeloader;\npublic class SystemDelegate {}\n",
                encoding="utf-8",
            )

            def compile_to_jar(srcs: list[Path], out_jar: Path) -> bytes:
                cls_dir = root / f"cls-{out_jar.stem}"
                cls_dir.mkdir(parents=True, exist_ok=True)
                subprocess.run(
                    [str(javac_bin), "-source", "17", "-target", "17", "-d", str(cls_dir), *(str(s) for s in srcs)],
                    check=True,
                    capture_output=True,
                )
                entries: dict[str, bytes] = {}
                for cf in sorted(cls_dir.rglob("*.class")):
                    entries[str(cf.relative_to(cls_dir))] = cf.read_bytes()
                data = make_zip_bytes(entries)
                out_jar.write_bytes(data)
                return data

            webkit_jar = compile_to_jar([dep_src / "androidx/webkit/WebViewCompat.java"], root / "webkit.jar")
            fb_jar = compile_to_jar(
                [
                    dep_src / "com/facebook/soloader/nativeloader/NativeLoader.java",
                    dep_src / "com/facebook/soloader/nativeloader/SystemDelegate.java",
                ],
                root / "fb.jar",
            )
            webkit_aar = make_zip_bytes(
                {
                    "classes.jar": webkit_jar,
                    "AndroidManifest.xml": b'<manifest package="androidx.webkit"/>',
                    "jni/arm64-v8a/libunused.so": b"UNUSED",
                }
            )
            webkit_sha = hashlib.sha256(webkit_aar).hexdigest()
            fb_sha = hashlib.sha256(fb_jar).hexdigest()

            repo_dir = root / "repo"
            for coord, ext, payload in (
                ("androidx.webkit:webkit:1.12.1", "aar", webkit_aar),
                ("com.facebook.soloader:nativeloader:0.10.5", "jar", fb_jar),
            ):
                p = repo_dir / MOD.artifact_path(coord, ext)
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_bytes(payload)

            # Minimal invar + app tree
            invar_dir = root / "invar"
            invar_java = invar_dir / "android/app/src/main/java/dev/invar"
            invar_java.mkdir(parents=True)
            (invar_java / "MainActivity.java").write_text(
                "package dev.invar;\n"
                "import androidx.webkit.WebViewCompat;\n"
                "public class MainActivity { public static void init() { WebViewCompat.ping(); int x = R.string.posthog_host; } }\n",
                encoding="utf-8",
            )
            (invar_java / "Delta.java").write_text("package dev.invar;\npublic class Delta {}\n", encoding="utf-8")
            (invar_dir / "android/app/src/main/res/values").mkdir(parents=True)
            (invar_dir / "android/app/src/main/res/values/invar.xml").write_text(
                '<?xml version="1.0" encoding="utf-8"?><resources><string name="invar_ok">ok</string></resources>\n',
                encoding="utf-8",
            )

            app_dir = root / "app"
            android_dir = app_dir / "android"
            app_java = android_dir / "app/src/main/java/dev/mbui"
            app_java.mkdir(parents=True)
            (app_java / "StillfailApp.java").write_text(
                "package dev.mbui;\npublic class StillfailApp extends android.app.Application { void go() { MainActivity.init(); } }\n",
                encoding="utf-8",
            )
            (app_java / "CoreHost.java").write_text(
                "package dev.mbui;\n"
                "import com.facebook.soloader.nativeloader.NativeLoader;\n"
                "import com.facebook.soloader.nativeloader.SystemDelegate;\n"
                "final class CoreHost {\n"
                "  static {\n"
                "    if (!NativeLoader.isInitialized()) NativeLoader.init(new SystemDelegate());\n"
                '    System.loadLibrary("fbjni");\n'
                '    System.loadLibrary("mbui");\n'
                "  }\n"
                "  static native boolean startAlone(String cloud, boolean beta);\n"
                "  static native void stopAlone();\n"
                "  static native boolean running();\n"
                "}\n",
                encoding="utf-8",
            )
            (android_dir / "delta/dev/mbui").mkdir(parents=True)
            (android_dir / "delta/dev/mbui/Delta.java").write_text(
                "package dev.mbui;\npublic class Delta {}\n", encoding="utf-8"
            )
            (android_dir / "app/proguard-rules.pro").write_text("-keep class dev.mbui.** { *; }\n", encoding="utf-8")
            (android_dir / "app/src/main/res/values").mkdir(parents=True)
            (android_dir / "app/src/main/res/values/app.xml").write_text(
                '<?xml version="1.0" encoding="utf-8"?><resources><string name="app_ok">ok</string></resources>\n',
                encoding="utf-8",
            )
            (android_dir / "app/src/main/AndroidManifest.xml").write_text(
                '<?xml version="1.0" encoding="utf-8"?>\n'
                '<manifest xmlns:android="http://schemas.android.com/apk/res/android">\n'
                '    <application android:name=".StillfailApp" android:label="${appLabel}">\n'
                '        <activity android:name=".MainActivity" android:exported="true">\n'
                '            <intent-filter>\n'
                '                <action android:name="android.intent.action.MAIN" />\n'
                '            </intent-filter>\n'
                '        </activity>\n'
                '        <meta-data android:name="dev.mbui.env" android:value="${mbuiEnv}" />\n'
                '    </application>\n'
                '</manifest>\n',
                encoding="utf-8",
            )
            (android_dir / "apk.json").write_text(
                json.dumps(
                    {
                        "namespace": "dev.mbui",
                        "applicationId": "fail.still.test",
                        "minSdk": 30,
                        "targetSdk": 36,
                        "compileSdk": 36,
                        "manifest": "app/src/main/AndroidManifest.xml",
                        "res": ["app/src/main/res"],
                        "lock": "apk.lock",
                        "merged": [],
                        "strings": {"posthog_host": ["STILLFAIL_POSTHOG", "host"]},
                        "variants": {
                            "debug": {
                                "applicationId": "fail.still.test.dev",
                                "debuggable": True,
                                "placeholders": {"appLabel": "Test", "mbuiEnv": ""},
                            }
                        },
                    }
                ),
                encoding="utf-8",
            )
            lock_file = android_dir / "apk.lock"
            lock_file.write_text(
                f"androidx.webkit:webkit:1.12.1 aar {webkit_sha}\n"
                f"com.facebook.soloader:nativeloader:0.10.5 jar {fb_sha}\n",
                encoding="utf-8",
            )

            class QuietHandler(http.server.SimpleHTTPRequestHandler):
                def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                    return

            handler = functools.partial(QuietHandler, directory=str(repo_dir))
            with socketserver.TCPServer(("127.0.0.1", 0), handler) as httpd:
                port = httpd.server_address[1]
                thread = threading.Thread(target=httpd.serve_forever, daemon=True)
                thread.start()
                try:
                    cache_dir = root / "cache"
                    repo_url = f"http://127.0.0.1:{port}"
                    rc = MOD.main(
                        [
                            "--app-dir", str(app_dir),
                            "--invar-dir", str(invar_dir),
                            "--cache-dir", str(cache_dir),
                            "--repo-url", repo_url,
                            "--core", "both",
                        ]
                    )
                    self.assertEqual(rc, 0)

                    # Negative proof: drop androidx.webkit from apk.lock -> javac must fail!
                    lock_file.write_text(
                        f"com.facebook.soloader:nativeloader:0.10.5 jar {fb_sha}\n",
                        encoding="utf-8",
                    )
                    with self.assertRaises(MOD.GateError) as ctx:
                        MOD.run_gate(
                            MOD.argparse.Namespace(
                                app_dir=str(app_dir),
                                invar_dir=str(invar_dir),
                                cache_dir=str(cache_dir),
                                work_dir=None,
                                sdk_dir=None,
                                core="ts",
                                variant="debug",
                                offline=True,
                                prune_cache=False,
                                repo_url=[repo_url],
                            )
                        )
                    self.assertIn("androidx.webkit", str(ctx.exception))
                finally:
                    httpd.shutdown()


if __name__ == "__main__":
    unittest.main()
