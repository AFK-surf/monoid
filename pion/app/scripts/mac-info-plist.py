#!/usr/bin/env python3
"""The Mac app's Info.plist and each language's InfoPlist.strings, as mac-app.sh writes them into APPDIR.

  ID=… NAME=… VARIANT=… EXE=… N=… MINOS=… FEED=… ENV_KV=… python3 mac-info-plist.py APPDIR [URL_SCHEME …]

The preview's updater replaces an installed bundle in place, keeping its file name and its Dock links: one installed
before the preview took its name is still "still.fail mbui.app". Finder shows the localized display name only where the
unlocalized one matches the file name, so the preview's plist keeps that old name as its CFBundleDisplayName alone, and
every language's InfoPlist.strings names it as it is now: bundles updated in place and those downloaded since both
show the new name. (test/mac-info-plist.test.ts)
"""
import os, plistlib, sys

e = os.environ
appdir = sys.argv[1]
schemes = sys.argv[2:]
# the file name preview bundles installed before had, which the updater keeps
OLD_PREVIEW_FILE_NAME = "still.fail mbui"
LOCALES = ("en", "zh-Hans", "zh_CN", "zh-Hant", "zh_TW", "ja", "ko")
if e["VARIANT"] == "preview":
    display = OLD_PREVIEW_FILE_NAME
    for locale in LOCALES:
        os.makedirs(os.path.join(appdir, "Contents", "Resources", locale + ".lproj"), exist_ok=True)
        with open(os.path.join(appdir, "Contents", "Resources", locale + ".lproj", "InfoPlist.strings"), "w") as f:
            f.write('"CFBundleName" = "%s";\n"CFBundleDisplayName" = "%s";\n' % (e["NAME"], e["NAME"]))
else:
    display = e["NAME"]
p = {
    "CFBundleIdentifier": e["ID"],
    "CFBundleName": e["NAME"],
    "CFBundleDisplayName": display,
    "CFBundleExecutable": e["EXE"],
    "CFBundleIconFile": "AppIcon",
    "CFBundleIconName": "AppIcon",
    "CFBundlePackageType": "APPL",
    "CFBundleInfoDictionaryVersion": "6.0",
    "CFBundleShortVersionString": "0.1." + e["N"],
    "CFBundleVersion": e["N"],
    "CFBundleDevelopmentRegion": "zh_CN",
    "LSMinimumSystemVersion": e["MINOS"] or "13.0",
    "LSApplicationCategoryType": "public.app-category.developer-tools",
    "NSPrincipalClass": "NSApplication",
    "InvarUpdaterHelper": "Contents/Helpers/stillfail-updater",
    "NSHighResolutionCapable": True,
    "NSSupportsAutomaticGraphicsSwitching": True,
    # the core reaches stations on the local network directly when it can (as still.fail's desktop app says it)
    "NSLocalNetworkUsageDescription": e["NAME"] + " connects straight to your stations on the local network when it can, and receives AirDrop from devices nearby while you have it shown in AirDrop.",
    # AirDrop's service, which OpenDropKit (Resources/opendropkit) offers and looks for while it is turned on
    "NSBonjourServices": ["_airdrop._tcp"],
    # a remote screen's 麦克风: this Mac's microphone shared into the screen's virtual one while an app there records it
    # (without it the system ends an app that opens the microphone)
    # and what is said into the composer while its microphone is held (voice input: sfbase's speech_input.pion), turned
    # into words by the system's own dictation where that is the way chosen
    "NSMicrophoneUsageDescription": e["NAME"] + " hears what you say into the composer while you hold the microphone, and shares your microphone with a remote screen you control while you turn it on.",
    "NSSpeechRecognitionUsageDescription": e["NAME"] + " turns what you say into text in the composer, on your Mac, while you hold the microphone.",
}
# where its newer builds come from (STILLFAIL_UPDATE_FEED; the host installs them: invar host's mac_app.m Updates),
# the feed beta.sh mac publishes; built in still.fail's desktop app's place, still.fail's own (the device named as that
# app named it: INVAR_OWN), a core on the test channel a beta's (STILLFAIL_APP_BETA); monoid's cloud,
# product and station label from pion/app/variants.json (ENV_KV). The system gives these to the app opened from the
# Finder, the Dock or `open`.
env = p["LSEnvironment"] = {"STILLFAIL_UPDATE_FEED": e["FEED"]}
for item in e.get("ENV_KV", "").split(";"):
    if "=" in item:
        k, v = item.split("=", 1)
        if k != "STILLFAIL_STATION_NAME":
            env[k] = v
# the links that open it (stillfail://o/…, as still.fail's desktop app takes them: mac_app.m, then sfapp's links)
if schemes:
    p["CFBundleURLTypes"] = [{"CFBundleURLName": e["NAME"], "CFBundleURLSchemes": schemes}]
os.makedirs(os.path.join(appdir, "Contents"), exist_ok=True)
with open(os.path.join(appdir, "Contents", "Info.plist"), "wb") as f:
    plistlib.dump(p, f, fmt=plistlib.FMT_XML)
