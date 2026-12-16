#!/usr/bin/env python3
# monoid's app icons a person can pick (外观 › 应用图标; sfbase's app_icon_choice.pion), as assets/app-icons/icons.json
# lists them (their order, and how many: nothing else counts them): the masters, each icon's
# full-bleed square (assets/app-icons/NN.webp, 1024 px, WebP q92 with sharp YUV so its small dots keep their colour),
# and what each platform takes of them that its build cannot make where it is built, written here once on a Mac and
# kept as they are (made.json says of which masters; `--check` holds them to it with no image library):
#   - the picker's thumbnails (sfapp_assets_native's app_icon_thumbs.pion and web/public/app-icons/NN-thumb.jpg:
#     180 px JPEG, the app rounds them), and the two default faces' (00-stable, 00-beta: mac-icon.swift's);
#   - Android's launcher art (android/app/src/app-icons/res/drawable-xxxhdpi/app_icon_NN_art.webp: the 108 dp layer at
#     432 px, the square on its middle 72 dp, its edges' pixels carried out to the layer's, so a launcher's mask shows
#     it whole), each with its adaptive icon (mipmap-anydpi/app_icon_NN.xml, the launcher's @mipmap/app_icon_NN, a
#     name of its own so it never stands for itself);
#   - Windows' (windows/app-icons/NN.ico: the square on Windows' grid, mac-icon.swift's `--ico`);
#   - the web's tab icon (web/public/app-icons/NN.png: 64 px, rounded).
# The Mac's and the iPhone's are made of the masters as their apps are built (mac-app.sh, ios.sh: sips and actool).
#   python3 pion/app/scripts/app-icons.py SRC_DIR    the masters from SRC_DIR/NN.png (full-bleed squares), then all
#   python3 pion/app/scripts/app-icons.py            all again from the masters
#   python3 pion/app/scripts/app-icons.py --check    each made file as made.json says, made of the masters it names
# Making needs Pillow and cwebp (Homebrew's webp), and macOS for the default faces (swift).
import base64
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile

D = os.path.dirname(os.path.abspath(__file__))
A = os.path.dirname(D)
ROOT = os.path.dirname(os.path.dirname(A))
MASTERS = os.path.join(A, "assets", "app-icons")
# (the icons, in the picker's order: icons.json, the one list of them)
with open(os.path.join(MASTERS, "icons.json")) as _f:
    IDS = json.load(_f)["icons"]
WEB_IDS = os.path.join(ROOT, "web", "src", "app", "app-icon-ids.ts")
THUMBS_PION = os.path.join(A, "packages", "sfapp_assets_native", "src", "app_icon_thumbs.pion")
ANDROID_RES = os.path.join(A, "android", "app", "src", "app-icons", "res")
WIN = os.path.join(A, "windows", "app-icons")
WEB = os.path.join(ROOT, "web", "public", "app-icons")
MADE = os.path.join(MASTERS, "made.json")


def sha(path):
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


def made_files():
    out = [os.path.relpath(THUMBS_PION, ROOT), os.path.relpath(WEB_IDS, ROOT)]
    for i in IDS:
        out += [
            os.path.relpath(os.path.join(ANDROID_RES, "drawable-xxxhdpi", "app_icon_%s_art.webp" % i), ROOT),
            os.path.relpath(os.path.join(ANDROID_RES, "mipmap-anydpi", "app_icon_%s.xml" % i), ROOT),
            os.path.relpath(os.path.join(WIN, "%s.ico" % i), ROOT),
            os.path.relpath(os.path.join(WEB, "%s.png" % i), ROOT),
            os.path.relpath(os.path.join(WEB, "%s-thumb.jpg" % i), ROOT),
        ]
    for face in ("stable", "beta"):
        out.append(os.path.relpath(os.path.join(WEB, "00-%s-thumb.jpg" % face), ROOT))
    return out


def check():
    with open(MADE) as f:
        made = json.load(f)
    bad = []
    for i in IDS:
        p = os.path.join(MASTERS, "%s.webp" % i)
        if not os.path.exists(p) or sha(p) != made["masters"].get(i):
            bad.append("%s: not the master made.json names" % os.path.relpath(p, ROOT))
    want = sorted(made_files())
    if sorted(made["made"]) != want:
        bad.append("made.json names other files than the script makes")
    for rel in want:
        p = os.path.join(ROOT, rel)
        if not os.path.exists(p) or sha(p) != made["made"].get(rel):
            bad.append("%s: not as made of the masters (python3 pion/app/scripts/app-icons.py)" % rel)
    for b in bad:
        print("app-icons.py: " + b, file=sys.stderr)
    return 1 if bad else 0


def main():
    if sys.argv[1:] == ["--check"]:
        return check()
    from PIL import Image, ImageDraw

    os.makedirs(MASTERS, exist_ok=True)
    if len(sys.argv) > 1:
        src = sys.argv[1]
        for i in IDS:
            im = Image.open(os.path.join(src, "%s.png" % i)).convert("RGB")
            if im.size != (1024, 1024):
                im = im.resize((1024, 1024), Image.LANCZOS)
            with tempfile.TemporaryDirectory() as t:
                png = os.path.join(t, "m.png")
                im.save(png)
                subprocess.run(["cwebp", "-quiet", "-q", "92", "-sharp_yuv", "-m", "6", "-metadata", "none", png,
                                "-o", os.path.join(MASTERS, "%s.webp" % i)], check=True)
    masters = {i: Image.open(os.path.join(MASTERS, "%s.webp" % i)).convert("RGB") for i in IDS}

    def rounded(im, size, edge, side, radius):
        # the square on a `size` grid of 1024, its corners `radius` of 1024, at 4x then down for smooth edges
        big = size * 4
        k = big / 1024
        canvas = Image.new("RGBA", (big, big), (0, 0, 0, 0))
        art = im.resize((round(side * k), round(side * k)), Image.LANCZOS).convert("RGBA")
        mask = Image.new("L", art.size, 0)
        ImageDraw.Draw(mask).rounded_rectangle([0, 0, art.size[0] - 1, art.size[1] - 1], radius=round(radius * k), fill=255)
        canvas.paste(art, (round(edge * k), round(edge * k)), mask)
        return canvas.resize((size, size), Image.LANCZOS)

    def jpeg(im, path, px):
        im.resize((px, px), Image.LANCZOS).save(path, quality=88, subsampling=0, optimize=True)

    # thumbnails: the picker's (Pion, base64) and the web's
    os.makedirs(WEB, exist_ok=True)
    thumbs = {}
    for i in IDS:
        p = os.path.join(WEB, "%s-thumb.jpg" % i)
        jpeg(masters[i], p, 180)
        with open(p, "rb") as f:
            thumbs[i] = f.read()
    with tempfile.TemporaryDirectory() as t:
        for face in ("stable", "beta"):
            png = os.path.join(t, face + ".png")
            subprocess.run(["swift", os.path.join(D, "mac-icon.swift"), "--ios", face, png], check=True,
                           stdout=subprocess.DEVNULL)
            p = os.path.join(WEB, "00-%s-thumb.jpg" % face)
            jpeg(Image.open(png).convert("RGB"), p, 180)
            with open(p, "rb") as f:
                thumbs["00-" + face] = f.read()
    lines = [
        "// monoid's app icons as the picker shows them (外观 › 应用图标; sfbase's app_icon_choice.pion): each a 180 px",
        "// JPEG of its master (pion/app/assets/app-icons), the two default faces' too, written by",
        "// pion/app/scripts/app-icons.py of those and kept as they are (its --check holds them to made.json).",
        "",
        "import \"base64\"",
        "",
        "///|",
        "/// Each thumbnail's id and its JPEG's bytes (base64), in the picker's order, the default faces' first.",
        "pub fn app_icon_thumbs() -> Array[(String, String)] {",
        "  [",
    ]
    for k in ["00-stable", "00-beta"] + IDS:
        # (the retired app's four letters, which base64 may happen to spell, split across two literals: the repository's
        # check of that name, scripts/legacy-names.ts, reads every file's text)
        b64 = re.sub(r"(?i)(mb)(ui)", r'\1" + "\2', base64.b64encode(thumbs[k]).decode())
        lines.append('    ("%s", "%s"),' % (k, b64))
    lines += [
        "  ]",
        "}",
        "",
        "///|",
        "/// One thumbnail's JPEG, decoded; empty where it is not one of them.",
        "pub fn app_icon_thumb(id : String) -> Bytes {",
        "  for t in app_icon_thumbs() {",
        "    if t.0 == id {",
        "      return match base64::decode(t.1) {",
        "        Ok(b) => b",
        "        Err(_) => \"\".to_bytes()",
        "      }",
        "    }",
        "  }",
        "  \"\".to_bytes()",
        "}",
        "",
    ]
    with open(THUMBS_PION, "w") as f:
        f.write("\n".join(lines))

    # the web's list of them (its host offers these: app-icon.ts)
    with open(WEB_IDS, "w") as f:
        f.write("// monoid's app icons, in the picker's order: written by pion/app/scripts/app-icons.py of\n"
                "// pion/app/assets/app-icons/icons.json (do not edit).\n"
                "export const APP_ICON_IDS: readonly string[] = [\n" + "".join('  "%s",\n' % i for i in IDS) + "];\n")

    # Android: the 108 dp layer, the square on its middle 72 dp, its edges carried out
    os.makedirs(os.path.join(ANDROID_RES, "drawable-xxxhdpi"), exist_ok=True)
    os.makedirs(os.path.join(ANDROID_RES, "mipmap-anydpi"), exist_ok=True)
    for i in IDS:
        art = masters[i].resize((288, 288), Image.LANCZOS)
        layer = Image.new("RGB", (432, 432))
        layer.paste(art, (72, 72))
        px = layer.load()
        for y in range(432):
            for x in range(432):
                if 72 <= x < 360 and 72 <= y < 360:
                    continue
                px[x, y] = px[min(max(x, 72), 359), min(max(y, 72), 359)]
        with tempfile.TemporaryDirectory() as t:
            png = os.path.join(t, "a.png")
            layer.save(png)
            subprocess.run(["cwebp", "-quiet", "-q", "85", "-sharp_yuv", "-m", "6", "-metadata", "none", png, "-o",
                            os.path.join(ANDROID_RES, "drawable-xxxhdpi", "app_icon_%s_art.webp" % i)], check=True)
        with open(os.path.join(ANDROID_RES, "mipmap-anydpi", "app_icon_%s.xml" % i), "w") as f:
            f.write('<?xml version="1.0" encoding="utf-8"?>\n'
                    '<!-- monoid\'s app icon %s (外观 › 应用图标), its art made by scripts/app-icons.py: the whole of it on the\n'
                    '     layer\'s middle 72 dp, so the launcher\'s mask rounds it as the system rounds an icon. -->\n'
                    '<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">\n'
                    '    <background android:drawable="@drawable/app_icon_%s_art" />\n'
                    '    <foreground android:drawable="@android:color/transparent" />\n'
                    '</adaptive-icon>\n' % (i, i))

    # Windows: the square on its grid (mac-icon.swift's --ico: 32 to 992, corners 192)
    os.makedirs(WIN, exist_ok=True)
    for i in IDS:
        rounded(masters[i], 96, 32, 960, 192).save(os.path.join(WIN, "%s.ico" % i),
                                                     sizes=[(16, 16), (20, 20), (24, 24), (32, 32), (40, 40), (48, 48), (64, 64), (96, 96)])
    # the web's tab icon
    for i in IDS:
        rounded(masters[i], 64, 0, 1024, 230).save(os.path.join(WEB, "%s.png" % i), optimize=True)

    made = {
        "//": "written by pion/app/scripts/app-icons.py: do not edit",
        "masters": {i: sha(os.path.join(MASTERS, "%s.webp" % i)) for i in IDS},
        "made": {rel: sha(os.path.join(ROOT, rel)) for rel in made_files()},
    }
    with open(MADE, "w") as f:
        json.dump(made, f, indent=2, sort_keys=True)
        f.write("\n")
    return check()


if __name__ == "__main__":
    sys.exit(main())
