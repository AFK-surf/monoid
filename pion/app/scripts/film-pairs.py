#!/usr/bin/env python3
"""Draws each fixture with two builds of sffilm and compares decoded RGBA pixels exactly.

  python3 pion/app/scripts/film-pairs.py --before <sffilm> --after <sffilm> --out <dir> [--size phone=390x844 ...] FIXTURE...

A build is what `film.sh --build-only` makes; the pictures go to <dir>/{before,after}/<fixture>.<size>.png.
A size named `phone...` is drawn as a phone, any other as a desktop. sffilm refuses a picture of a page still on its way.

It passes only where every picture was drawn, each pair decodes to the exact same width, height, and RGBA bytes
(zero tolerance; PNG container/zlib/ancillary chunk differences are ignored), and no two fixtures drew the same
decoded image at one size: two that did say nothing of what tells them apart (the page did not open, or it differs
past the window's foot). Draw those in a taller window, or leave one out.
"""

import argparse
import concurrent.futures
import hashlib
import os
import pathlib
import struct
import subprocess
import sys
import zlib

SIZES = ["phone=390x844", "desk=1280x800"]
PNG_SIG = b"\x89PNG\r\n\x1a\n"


def _paeth(a: int, b: int, c: int) -> int:
    p = a + b - c
    pa = abs(p - a)
    pb = abs(p - b)
    pc = abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    if pb <= pc:
        return b
    return c


def decode_png_rgba(data: bytes) -> tuple[int, int, bytes]:
    """Decode an 8-bit non-interlaced PNG (color types 2 RGB or 6 RGBA) to (w, h, rgba)."""
    if len(data) < 8 or data[:8] != PNG_SIG:
        raise ValueError("not a PNG file")
    pos = 8
    width = height = bit_depth = color_type = 0
    saw_ihdr = False
    saw_iend = False
    saw_idat = False
    idat_ended = False
    has_plte = False
    trns: tuple[int, int, int] = (-1, -1, -1)
    has_trns = False
    idat_parts: list[bytes] = []
    try:
        while pos < len(data):
            if pos + 8 > len(data):
                raise ValueError("truncated PNG chunk header")
            length, ctype = struct.unpack(">I4s", data[pos : pos + 8])
            pos += 8
            if pos + length + 4 > len(data):
                raise ValueError(f"truncated PNG chunk {ctype!r}")
            payload = data[pos : pos + length]
            stored_crc = struct.unpack(">I", data[pos + length : pos + length + 4])[0]
            pos += length + 4
            calc_crc = zlib.crc32(ctype + payload) & 0xFFFFFFFF
            if calc_crc != stored_crc:
                raise ValueError(
                    f"bad CRC for PNG chunk {ctype!r}: got 0x{calc_crc:08x}, expected 0x{stored_crc:08x}"
                )
            if not saw_ihdr and ctype != b"IHDR":
                raise ValueError(f"IHDR must be the first PNG chunk, got {ctype!r}")
            if ctype == b"IHDR":
                if length != 13 or saw_ihdr:
                    raise ValueError("invalid IHDR chunk")
                width, height, bit_depth, color_type, comp, flt, interlace = struct.unpack(">IIBBBBB", payload)
                if width <= 0 or height <= 0:
                    raise ValueError(f"invalid PNG dimensions {width}x{height}")
                if bit_depth != 8:
                    raise ValueError(f"unsupported PNG bit depth {bit_depth}")
                if color_type not in (2, 6):
                    raise ValueError(f"unsupported PNG color type {color_type}")
                if comp != 0 or flt != 0 or interlace != 0:
                    raise ValueError("unsupported PNG compression/filter/interlace mode")
                saw_ihdr = True
            elif ctype == b"PLTE":
                if saw_idat:
                    raise ValueError("PLTE chunk after IDAT")
                if has_trns:
                    raise ValueError("PLTE chunk after tRNS")
                if has_plte:
                    raise ValueError("duplicate PLTE chunk")
                if length < 3 or length > 768 or (length % 3) != 0:
                    raise ValueError(f"invalid PLTE chunk length {length}")
                has_plte = True
            elif ctype == b"tRNS":
                if saw_idat:
                    raise ValueError("tRNS chunk after IDAT")
                if has_trns:
                    raise ValueError("duplicate tRNS chunk")
                if color_type != 2:
                    raise ValueError(f"tRNS chunk is invalid for PNG color type {color_type}")
                if length != 6:
                    raise ValueError(f"invalid tRNS chunk length {length} for RGB PNG")
                # W3C PNG 3rd ed. 11.3.1.1: mask 16-bit tRNS values to low 8 bits for 8-bit samples.
                raw_tr, raw_tg, raw_tb = struct.unpack(">HHH", payload)
                trns = (raw_tr & 0xFF, raw_tg & 0xFF, raw_tb & 0xFF)
                has_trns = True
            elif ctype == b"IDAT":
                if idat_ended:
                    raise ValueError("non-contiguous IDAT chunk")
                saw_idat = True
                idat_parts.append(payload)
            elif ctype == b"IEND":
                if length != 0:
                    raise ValueError("non-empty IEND chunk")
                saw_iend = True
                break
            else:
                if saw_idat:
                    idat_ended = True
                # Reject unknown critical chunks (bit 5 of first byte is 0).
                if (ctype[0] & 0x20) == 0:
                    raise ValueError(f"unsupported critical PNG chunk {ctype!r}")
        if not saw_ihdr or not saw_iend or not idat_parts:
            raise ValueError("incomplete PNG stream")

        bpp = 3 if color_type == 2 else 4
        stride = width * bpp
        expected = height * (1 + stride)
        decomp = zlib.decompressobj()
        raw = decomp.decompress(b"".join(idat_parts))
        raw += decomp.flush()
        if not decomp.eof:
            raise ValueError("truncated zlib stream in IDAT")
        if decomp.unused_data:
            raise ValueError("trailing data after zlib stream in IDAT")
        if len(raw) != expected:
            raise ValueError(f"unexpected decompressed PNG size: got {len(raw)}, expected {expected}")

        out_rows = bytearray(height * stride)
        prev = bytearray(stride)
        in_pos = 0
        for y in range(height):
            flt = raw[in_pos]
            in_pos += 1
            row = bytearray(raw[in_pos : in_pos + stride])
            in_pos += stride
            if flt == 0:
                pass
            elif flt == 1:
                for i in range(bpp, stride):
                    row[i] = (row[i] + row[i - bpp]) & 0xFF
            elif flt == 2:
                for i in range(stride):
                    row[i] = (row[i] + prev[i]) & 0xFF
            elif flt == 3:
                for i in range(stride):
                    left = row[i - bpp] if i >= bpp else 0
                    row[i] = (row[i] + ((left + prev[i]) >> 1)) & 0xFF
            elif flt == 4:
                for i in range(stride):
                    left = row[i - bpp] if i >= bpp else 0
                    up = prev[i]
                    up_left = prev[i - bpp] if i >= bpp else 0
                    row[i] = (row[i] + _paeth(left, up, up_left)) & 0xFF
            else:
                raise ValueError(f"unsupported PNG scanline filter {flt}")
            base = y * stride
            out_rows[base : base + stride] = row
            prev = row

        if color_type == 6:
            return width, height, bytes(out_rows)
        # Expand RGB (color_type=2) to RGBA, honoring W3C PNG 11.3.1.1 tRNS color key.
        rgba = bytearray(width * height * 4)
        rgba[0::4] = out_rows[0::3]
        rgba[1::4] = out_rows[1::3]
        rgba[2::4] = out_rows[2::3]
        if not has_trns:
            rgba[3::4] = b"\xff" * (width * height)
        else:
            tr, tg, tb = trns
            for p_idx in range(width * height):
                s = p_idx * 3
                rgba[p_idx * 4 + 3] = (
                    0 if (out_rows[s] == tr and out_rows[s + 1] == tg and out_rows[s + 2] == tb) else 255
                )
        return width, height, bytes(rgba)
    except (zlib.error, struct.error) as exc:
        raise ValueError(f"corrupt PNG data: {exc}") from exc


def canonical_image_key(w: int, h: int, rgba: bytes) -> str:
    hsh = hashlib.sha256()
    hsh.update(struct.pack(">II", w, h))
    hsh.update(rgba)
    return hsh.hexdigest()


def draw(film: str, fixture: str, name: str, size: str, out: pathlib.Path) -> str:
    out.parent.mkdir(parents=True, exist_ok=True)
    out.unlink(missing_ok=True)
    env = {k: v for k, v in os.environ.items() if k not in ("STILLFAIL_FILM", "STILLFAIL_FILM_DRIVE")}
    env.update(
        STILLFAIL_PICTURE=str(out),
        STILLFAIL_FIXTURE=fixture,
        INVAR_WIN=size,
        STILLFAIL_FILM_PLATFORM="2" if name.startswith("phone") else "0",
    )
    try:
        ran = subprocess.run([film], env=env, capture_output=True, text=True, errors="replace", timeout=120)
    except subprocess.TimeoutExpired:
        return "took over 120 s"
    if ran.returncode == 0 and out.exists():
        return ""
    said = (ran.stderr + ran.stdout).strip().splitlines()
    return said[-1] if said else f"exit {ran.returncode}"


def compare(before: str, after: str, out: pathlib.Path, sizes: list[tuple[str, str]], fixtures: list[str], jobs: int) -> list[str]:
    """What keeps the comparison from passing, a line each."""
    sides = {"before": before, "after": after}
    asks = [(side, f, name, size) for f in fixtures for name, size in sizes for side in sides]
    path = lambda side, f, name: out / side / f"{f}.{name}.png"
    with concurrent.futures.ThreadPoolExecutor(jobs) as pool:
        said = list(pool.map(lambda a: draw(sides[a[0]], a[1], a[2], a[3], path(a[0], a[1], a[2])), asks))
    faults = [f"not drawn: {f}.{name} {side}: {why}" for (side, f, name, _), why in zip(asks, said) if why]
    for name, _ in sizes:
        same: dict[str, list[str]] = {}
        pairs = 0
        for f in fixtures:
            both = [path(side, f, name) for side in sides]
            if not all(p.exists() for p in both):
                continue
            was_bytes = both[0].read_bytes()
            now_bytes = both[1].read_bytes()
            try:
                now_dec = decode_png_rgba(now_bytes)
            except ValueError as exc:
                faults.append(f"invalid png: {f}.{name} after: {exc}")
                continue
            same_pair = was_bytes == now_bytes
            if not same_pair:
                try:
                    was_dec = decode_png_rgba(was_bytes)
                except ValueError as exc:
                    faults.append(f"invalid png: {f}.{name} before: {exc}")
                    continue
                same_pair = was_dec == now_dec
            pairs += 1
            key = canonical_image_key(*now_dec)
            same.setdefault(key, []).append(f)
            if not same_pair:
                faults.append(f"differs: {f}.{name}")
        print(f"{name}: {pairs} pairs, {len(same)} pictures unlike each other")
        faults += [f"one picture for {len(fs)} fixtures at {name}: {' '.join(fs)}" for fs in same.values() if len(fs) > 1]
    return faults


def main(argv: list[str]) -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--before", required=True)
    p.add_argument("--after", required=True)
    p.add_argument("--out", required=True, type=pathlib.Path)
    p.add_argument("--size", action="append", help=f"name=WxH, again for each (default {' '.join(SIZES)})")
    p.add_argument("--jobs", type=int, default=4)
    p.add_argument("fixtures", nargs="+")
    a = p.parse_args(argv)
    sizes = [(s.split("=", 1)[0], s.split("=", 1)[1]) for s in a.size or SIZES]
    faults = compare(a.before, a.after, a.out, sizes, list(dict.fromkeys(a.fixtures)), a.jobs)
    print("\n".join(faults) if faults else "passed")
    return 1 if faults else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
