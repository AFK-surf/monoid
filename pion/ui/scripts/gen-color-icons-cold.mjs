#!/usr/bin/env node
// Deterministically generates `pion/ui/packages/sf_assets_data/src/color_icons_cold.gz`
// from the pinned `invar_icons_color/src/data.pion` (the 79 picker-only colour icons).
// Usage:
//   node pion/ui/scripts/gen-color-icons-cold.mjs
//   node pion/ui/scripts/gen-color-icons-cold.mjs --check

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const lockPath = join(root, "pion/ui/pion.lock");
const outPath = join(root, "pion/ui/packages/sf_assets_data/src/color_icons_cold.gz");

// Keep in sync with `is_color_hot_icon` in `pion/ui/packages/sf/src/color_device_icon.pion`.
const HOT_ICONS = new Set([
  "server",
  "monitor",
  "mini_pc",
  "mini_pc_studio",
  "monitor_windows",
  "laptop_pro",
  "smartphone_island",
  "smartphone_android",
  "foldable_phone",
  "foldable_phone_open",
]);

function readPinnedRev() {
  const lock = readFileSync(lockPath, "utf8");
  const m = lock.match(/name = "invar_icons_color"[\s\S]*?rev = "([0-9a-f]{40})"/);
  if (!m) throw new Error("gen-color-icons-cold: could not find invar_icons_color rev in pion/ui/pion.lock");
  return m[1];
}

function findDataPion(rev) {
  const cacheHome = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
  const candidates = [
    join(cacheHome, "pion/git/sparse", rev, "packages/invar_icons_color/src/data.pion"),
    join(cacheHome, "pion/git/checkouts", rev, "packages/invar_icons_color/src/data.pion"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error(`gen-color-icons-cold: invar_icons_color/src/data.pion not found for rev ${rev}`);
}

function unescapePionString(s) {
  return s.replace(/\\(?:x([0-9a-fA-F]{2})|(.))/g, (_, hex, ch) => {
    if (hex) return String.fromCharCode(parseInt(hex, 16));
    if (ch === "\\") return "\\";
    if (ch === '"') return '"';
    if (ch === "n") return "\n";
    if (ch === "r") return "\r";
    if (ch === "t") return "\t";
    throw new Error(`gen-color-icons-cold: unknown escape \\${ch}`);
  });
}

function buildColdTable(src) {
  const paintsMatch = src.match(/let color_paints : ImmArray\[Int64\] = \[([\s\S]*?)\n\]/);
  if (!paintsMatch) throw new Error("gen-color-icons-cold: color_paints array not found");
  const paintNums = paintsMatch[1].replace(/\/\/.*$/gm, "").match(/-?(?:0x[0-9A-Fa-f]+|\d+)L/g);
  if (!paintNums || paintNums.length === 0 || paintNums.length % 5 !== 0) {
    throw new Error("gen-color-icons-cold: invalid color_paints length");
  }
  const paintCount = paintNums.length / 5;
  const header = Buffer.alloc(12 + paintNums.length * 4);
  header.write("CICO", 0, "ascii");
  header.writeUInt32LE(1, 4);
  header.writeUInt32LE(paintCount, 8);
  for (let i = 0; i < paintNums.length; i++) {
    const v = BigInt(paintNums[i].slice(0, -1));
    if (v < 0n || v > 0xffffffffn) {
      throw new Error(`gen-color-icons-cold: paint value out of u32 range: ${paintNums[i]}`);
    }
    header.writeUInt32LE(Number(v), 12 + i * 4);
  }

  const re = /pub fn ([a-z0-9_]+)\(\) -> ColorIcon \{([\s\S]*?)\n\}/g;
  const coldIcons = [];
  let hotCount = 0;
  let m;
  while ((m = re.exec(src)) !== null) {
    const fnName = m[1];
    const body = m[2];
    const nm = body.match(/name:\s*"([^"]+)"/);
    if (!nm) throw new Error(`gen-color-icons-cold: missing name for ${fnName}`);
    if (HOT_ICONS.has(fnName)) {
      hotCount++;
      continue;
    }
    const lits = [...body.matchAll(/"((?:\\.|[^"\\])*)"/g)];
    if (lits.length < 2) throw new Error(`gen-color-icons-cold: missing rail string for ${fnName}`);
    const rail = lits
      .slice(1)
      .map((x) => unescapePionString(x[1]))
      .join("");
    for (let i = 0; i < rail.length; i++) {
      const code = rail.charCodeAt(i);
      if (code < 35 || code > 123) {
        throw new Error(`gen-color-icons-cold: non-rail byte ${code} in ${fnName} at ${i}`);
      }
    }
    coldIcons.push({ key: `color:${nm[1]}`, rail });
  }
  if (hotCount !== HOT_ICONS.size) {
    throw new Error(`gen-color-icons-cold: expected ${HOT_ICONS.size} hot icons, found ${hotCount}`);
  }
  if (coldIcons.length === 0) {
    throw new Error("gen-color-icons-cold: no cold icons found");
  }
  coldIcons.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (let i = 1; i < coldIcons.length; i++) {
    if (coldIcons[i].key === coldIcons[i - 1].key) {
      throw new Error(`gen-color-icons-cold: duplicate key ${coldIcons[i].key}`);
    }
  }

  const countBuf = Buffer.alloc(4);
  countBuf.writeUInt32LE(coldIcons.length, 0);
  const chunks = [header, countBuf];
  for (const ic of coldIcons) {
    const kb = Buffer.from(ic.key, "utf8");
    const rb = Buffer.from(ic.rail, "utf8");
    if (kb.length === 0 || kb.length > 0xffff) {
      throw new Error(`gen-color-icons-cold: invalid key length for ${ic.key}`);
    }
    const recHdr = Buffer.alloc(6);
    recHdr.writeUInt16LE(kb.length, 0);
    recHdr.writeUInt32LE(rb.length, 2);
    chunks.push(recHdr, kb, rb);
  }
  const raw = Buffer.concat(chunks);
  const gz = gzipSync(raw, { level: 9 });
  // Deterministic header: mtime = 0, OS = 0.
  gz[4] = 0;
  gz[5] = 0;
  gz[6] = 0;
  gz[7] = 0;
  gz[9] = 0;
  return { raw, gz, paintCount, coldCount: coldIcons.length };
}

const check = process.argv.includes("--check");
const rev = readPinnedRev();
const srcPath = findDataPion(rev);
const src = readFileSync(srcPath, "utf8");
const { raw, gz, paintCount, coldCount } = buildColdTable(src);
const sha = createHash("sha256").update(gz).digest("hex");

if (check) {
  const existing = readFileSync(outPath);
  if (!existing.equals(gz)) {
    throw new Error(`gen-color-icons-cold: ${outPath} is out of date (expected ${gz.length} B sha256=${sha})`);
  }
  console.log(`color_icons_cold.gz OK (${coldCount} icons, ${paintCount} paints, raw=${raw.length} B, gz=${gz.length} B, sha256=${sha})`);
} else {
  writeFileSync(outPath, gz);
  console.log(`wrote color_icons_cold.gz (${coldCount} icons, ${paintCount} paints, raw=${raw.length} B, gz=${gz.length} B, sha256=${sha})`);
}
