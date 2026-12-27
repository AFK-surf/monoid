#!/usr/bin/env python3
"""Unit tests for film-pairs.py exact decoded RGBA pixel contract.

python3 pion/app/scripts/test_film_pairs.py
"""

import importlib.util
import pathlib
import struct
import tempfile
from typing import Optional
import unittest
import zlib

HERE = pathlib.Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("film_pairs", HERE / "film-pairs.py")
film_pairs = importlib.util.module_from_spec(spec)
spec.loader.exec_module(film_pairs)


def _chunk(ctype: bytes, payload: bytes) -> bytes:
    crc = zlib.crc32(ctype + payload) & 0xFFFFFFFF
    return struct.pack(">I", len(payload)) + ctype + payload + struct.pack(">I", crc)


def make_png(
    w: int,
    h: int,
    pixels: bytes,
    *,
    color_type: int = 6,
    zlib_level: int = 6,
    filter_type: int = 0,
    extra_text: Optional[bytes] = None,
    trns: Optional[bytes] = None,
    trns_after_idat: bool = False,
    extra_chunks: Optional[list[tuple[bytes, bytes]]] = None,
    idat_payload: Optional[bytes] = None,
) -> bytes:
    bpp = 3 if color_type == 2 else 4
    stride = w * bpp
    raw = bytearray()
    prev = bytes(stride)
    for y in range(h):
        row = pixels[y * stride : (y + 1) * stride]
        if filter_type == 0:
            enc = row
        elif filter_type == 1:
            enc = bytes((row[i] - (row[i - bpp] if i >= bpp else 0)) & 0xFF for i in range(stride))
        elif filter_type == 2:
            enc = bytes((row[i] - prev[i]) & 0xFF for i in range(stride))
        elif filter_type == 3:
            enc = bytes((row[i] - (((row[i - bpp] if i >= bpp else 0) + prev[i]) >> 1)) & 0xFF for i in range(stride))
        elif filter_type == 4:
            enc = bytes(
                (row[i] - film_pairs._paeth(row[i - bpp] if i >= bpp else 0, prev[i], prev[i - bpp] if i >= bpp else 0))
                & 0xFF
                for i in range(stride)
            )
        else:
            raise ValueError(filter_type)
        raw.append(filter_type)
        raw.extend(enc)
        prev = row
    ihdr = struct.pack(">IIBBBBB", w, h, 8, color_type, 0, 0, 0)
    parts = [film_pairs.PNG_SIG, _chunk(b"IHDR", ihdr)]
    if trns is not None and not trns_after_idat:
        parts.append(_chunk(b"tRNS", trns))
    if extra_text is not None:
        parts.append(_chunk(b"tEXt", extra_text))
    if extra_chunks is not None:
        for ctype, payload in extra_chunks:
            parts.append(_chunk(ctype, payload))
    parts.append(_chunk(b"IDAT", zlib.compress(bytes(raw), zlib_level) if idat_payload is None else idat_payload))
    if trns is not None and trns_after_idat:
        parts.append(_chunk(b"tRNS", trns))
    parts.append(_chunk(b"IEND", b""))
    return b"".join(parts)


class FilmPairs(unittest.TestCase):
    def compare_files(self, before_map: dict[str, bytes], after_map: dict[str, bytes], fixtures: list[str]) -> list[str]:
        with tempfile.TemporaryDirectory() as tmp:
            d = pathlib.Path(tmp)
            b_dir = d / "b_data"
            a_dir = d / "a_data"
            b_dir.mkdir()
            a_dir.mkdir()
            for k, v in before_map.items():
                (b_dir / k).write_bytes(v)
            for k, v in after_map.items():
                (a_dir / k).write_bytes(v)
            scripts = []
            for name, src_dir in (("before", b_dir), ("after", a_dir)):
                s = d / name
                s.write_text(
                    "#!/bin/sh\n"
                    f'src="{src_dir}/$STILLFAIL_FIXTURE.png"\n'
                    'if [ ! -f "$src" ]; then echo "still on its way" >&2; exit 1; fi\n'
                    'cp "$src" "$STILLFAIL_PICTURE"\n'
                )
                s.chmod(0o755)
                scripts.append(str(s))
            return film_pairs.compare(scripts[0], scripts[1], d / "out", [("phone", "390x844")], fixtures, 2)

    def _img(self, base: int) -> bytes:
        return bytes([(base + i * 7) & 0xFF for i in range(4 * 3 * 4)])

    def test_same_pixels_different_zlib_and_metadata_pass(self):
        pa = self._img(10)
        pb = self._img(90)
        rgb_a = bytes(pa[i] for i in range(len(pa)) if i % 4 != 3)
        opaque_a = bytearray(pa)
        for i in range(3, len(opaque_a), 4):
            opaque_a[i] = 255
        before = {
            "a.png": make_png(4, 3, bytes(opaque_a), color_type=6, zlib_level=1, filter_type=0, extra_text=b"k\x00old"),
            "b.png": make_png(4, 3, pb, color_type=6, zlib_level=1, filter_type=4),
        }
        after = {
            "a.png": make_png(4, 3, rgb_a, color_type=2, zlib_level=9, filter_type=3),
            "b.png": make_png(4, 3, pb, color_type=6, zlib_level=9, filter_type=2, extra_text=b"k\x00new"),
        }
        self.assertEqual(self.compare_files(before, after, ["a", "b"]), [])

    def test_one_pixel_rgb_diff_fails(self):
        pa = bytearray(self._img(10))
        pb = self._img(90)
        pa_diff = bytearray(pa)
        pa_diff[4] ^= 1
        before = {"a.png": make_png(4, 3, bytes(pa)), "b.png": make_png(4, 3, pb)}
        after = {"a.png": make_png(4, 3, bytes(pa_diff)), "b.png": make_png(4, 3, pb)}
        self.assertEqual(self.compare_files(before, after, ["a", "b"]), ["differs: a.phone"])

    def test_one_pixel_alpha_diff_fails(self):
        pa = bytearray(self._img(10))
        pb = self._img(90)
        pa_diff = bytearray(pa)
        pa_diff[7] ^= 1
        before = {"a.png": make_png(4, 3, bytes(pa)), "b.png": make_png(4, 3, pb)}
        after = {"a.png": make_png(4, 3, bytes(pa_diff)), "b.png": make_png(4, 3, pb)}
        self.assertEqual(self.compare_files(before, after, ["a", "b"]), ["differs: a.phone"])

    def test_size_diff_fails(self):
        p1 = bytes(4 * 3 * 4)
        p2 = bytes(3 * 4 * 4)
        self.assertEqual(
            self.compare_files({"a.png": make_png(4, 3, p1)}, {"a.png": make_png(3, 4, p2)}, ["a"]),
            ["differs: a.phone"],
        )

    def test_duplicate_decoded_image_fails_across_encodings(self):
        pa = self._img(42)
        p_one = make_png(4, 3, pa, zlib_level=1, filter_type=0, extra_text=b"n\x00one")
        p_two = make_png(4, 3, pa, zlib_level=9, filter_type=4, extra_text=b"n\x00two")
        self.assertEqual(
            self.compare_files({"a.png": p_one, "b.png": p_two}, {"a.png": p_one, "b.png": p_two}, ["a", "b"]),
            ["one picture for 2 fixtures at phone: a b"],
        )

    def test_missing_picture_fails(self):
        pa = self._img(10)
        self.assertEqual(
            self.compare_files({"a.png": make_png(4, 3, pa)}, {}, ["a"]),
            ["not drawn: a.phone after: still on its way"],
        )

    def test_invalid_png_fails(self):
        self.assertEqual(
            self.compare_files({"a.png": b"not-a-png"}, {"a.png": b"not-a-png"}, ["a"]),
            ["invalid png: a.phone after: not a PNG file"],
        )

    def test_rgb_trns_vs_opaque_rgb_fails(self):
        rgb = bytes([17, 34, 51])
        p_trns = make_png(1, 1, rgb, color_type=2, trns=struct.pack(">HHH", 17, 34, 51))
        p_rgb = make_png(1, 1, rgb, color_type=2)
        self.assertEqual(self.compare_files({"a.png": p_trns}, {"a.png": p_rgb}, ["a"]), ["differs: a.phone"])

    def test_rgb_trns_vs_rgba_transparent_passes(self):
        rgb = bytes([17, 34, 51])
        p_trns = make_png(1, 1, rgb, color_type=2, trns=struct.pack(">HHH", 17, 34, 51))
        p_rgba0 = make_png(1, 1, bytes([17, 34, 51, 0]), color_type=6)
        self.assertEqual(self.compare_files({"a.png": p_trns}, {"a.png": p_rgba0}, ["a"]), [])

    def test_invalid_trns_variants_fail(self):
        rgb = bytes([17, 34, 51])
        rgba = bytes([17, 34, 51, 255])
        key = struct.pack(">HHH", 17, 34, 51)
        ok = make_png(1, 1, rgb, color_type=2)
        for bad in (
            make_png(1, 1, rgba, color_type=6, trns=key),
            make_png(1, 1, rgb, color_type=2, trns=key, extra_chunks=[(b"tRNS", key)]),
            make_png(1, 1, rgb, color_type=2, trns=key, trns_after_idat=True),
            make_png(1, 1, rgb, color_type=2, trns=b"\x00\x01"),
        ):
            faults = self.compare_files({"a.png": ok}, {"a.png": bad}, ["a"])
            self.assertEqual(len(faults), 1)
            self.assertTrue(faults[0].startswith("invalid png: a.phone after:"), faults)

    def test_rgb_trns_high_bits_masked_to_low_8_bits(self):
        rgb = bytes([17, 34, 51])
        p_high = make_png(1, 1, rgb, color_type=2, trns=struct.pack(">HHH", 0x0111, 34, 51))
        p_low = make_png(1, 1, rgb, color_type=2, trns=struct.pack(">HHH", 17, 34, 51))
        p_rgba0 = make_png(1, 1, bytes([17, 34, 51, 0]), color_type=6)
        p_rgb = make_png(1, 1, rgb, color_type=2)
        p_other = make_png(1, 1, rgb, color_type=2, trns=struct.pack(">HHH", 0x0112, 34, 51))
        self.assertEqual(self.compare_files({"a.png": p_high}, {"a.png": p_low}, ["a"]), [])
        self.assertEqual(self.compare_files({"a.png": p_high}, {"a.png": p_rgba0}, ["a"]), [])
        self.assertEqual(self.compare_files({"a.png": p_high}, {"a.png": p_rgb}, ["a"]), ["differs: a.phone"])
        self.assertEqual(self.compare_files({"a.png": p_high}, {"a.png": p_other}, ["a"]), ["differs: a.phone"])

    def test_optional_plte_on_truecolor_png(self):
        rgb = bytes([17, 34, 51])
        rgba0 = bytes([17, 34, 51, 0])
        pal = bytes([17, 34, 51, 68, 85, 102])
        key = struct.pack(">HHH", 17, 34, 51)
        p_rgb = make_png(1, 1, rgb, color_type=2)
        p_rgb_plte = make_png(1, 1, rgb, color_type=2, extra_chunks=[(b"PLTE", pal)])
        p_rgba = make_png(1, 1, rgba0, color_type=6)
        p_rgba_plte = make_png(1, 1, rgba0, color_type=6, extra_chunks=[(b"PLTE", pal)])
        p_trns_plte = make_png(1, 1, rgb, color_type=2, trns=key, extra_chunks=[(b"PLTE", pal)], trns_after_idat=False)
        # Ensure PLTE precedes tRNS in the chunk stream.
        p_plte_then_trns = (
            film_pairs.PNG_SIG
            + _chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0))
            + _chunk(b"PLTE", pal)
            + _chunk(b"tRNS", key)
            + _chunk(b"IDAT", zlib.compress(b"\x00" + rgb))
            + _chunk(b"IEND", b"")
        )
        self.assertEqual(self.compare_files({"a.png": p_rgb}, {"a.png": p_rgb_plte}, ["a"]), [])
        self.assertEqual(self.compare_files({"a.png": p_rgba}, {"a.png": p_rgba_plte}, ["a"]), [])
        self.assertEqual(self.compare_files({"a.png": p_rgba}, {"a.png": p_plte_then_trns}, ["a"]), [])
        # PLTE after tRNS must be rejected.
        faults = self.compare_files({"a.png": p_rgba}, {"a.png": p_trns_plte}, ["a"])
        self.assertEqual(len(faults), 1)
        self.assertIn("PLTE chunk after tRNS", faults[0])
        # Duplicate, post-IDAT, and invalid-length PLTE chunks must be rejected.
        bad_after_idat = (
            film_pairs.PNG_SIG
            + _chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0))
            + _chunk(b"IDAT", zlib.compress(b"\x00" + rgb))
            + _chunk(b"PLTE", pal)
            + _chunk(b"IEND", b"")
        )
        for bad in (
            make_png(1, 1, rgb, color_type=2, extra_chunks=[(b"PLTE", pal), (b"PLTE", pal)]),
            bad_after_idat,
            make_png(1, 1, rgb, color_type=2, extra_chunks=[(b"PLTE", b"")]),
            make_png(1, 1, rgb, color_type=2, extra_chunks=[(b"PLTE", b"\x00\x01")]),
            make_png(1, 1, rgb, color_type=2, extra_chunks=[(b"PLTE", b"\x00\x01\x02\x03")]),
            make_png(1, 1, rgb, color_type=2, extra_chunks=[(b"PLTE", b"\x00" * 771)]),
        ):
            faults = self.compare_files({"a.png": p_rgb}, {"a.png": bad}, ["a"])
            self.assertEqual(len(faults), 1)
            self.assertTrue(faults[0].startswith("invalid png: a.phone after:"), faults)

    def test_bad_crc_fails(self):
        ok = make_png(1, 1, bytes([17, 34, 51]), color_type=2)
        bad_ihdr = bytearray(ok)
        bad_ihdr[32] ^= 1
        bad_idat = bytearray(ok)
        bad_idat[-13] ^= 1
        for bad in (bytes(bad_ihdr), bytes(bad_idat)):
            faults = self.compare_files({"a.png": ok}, {"a.png": bad}, ["a"])
            self.assertEqual(len(faults), 1)
            self.assertIn("bad CRC", faults[0])

    def test_truncated_and_corrupt_zlib_fail_cleanly(self):
        rgb = bytes([17, 34, 51])
        ok = make_png(1, 1, rgb, color_type=2)
        zz = zlib.compress(b"\x00" + rgb)
        for bad in (
            make_png(1, 1, rgb, color_type=2, idat_payload=zz[:-1]),
            make_png(1, 1, rgb, color_type=2, idat_payload=b"x"),
            make_png(1, 1, rgb, color_type=2, idat_payload=zz + zz),
        ):
            faults = self.compare_files({"a.png": ok}, {"a.png": bad}, ["a"])
            self.assertEqual(len(faults), 1)
            self.assertTrue(faults[0].startswith("invalid png: a.phone after:"), faults)


if __name__ == "__main__":
    unittest.main()
