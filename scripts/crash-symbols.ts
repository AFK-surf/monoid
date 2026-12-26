// Names the frames of the Android app's native crashes (a tombstone as text: logcat's DEBUG
// lines): each `#NN pc <hex> … libmbui.so` frame (libinvar_android.so's: the pure-Pion UI's APK, STILLFAIL_UI=pion)
// gets `<function>+0x<offset>` appended, from the release's symbols, what scripts/release.sh keeps for 30 days as
// symbols/android/<the APK's name without .apk>.syms.xz (`<address> <name>` a line, sorted by address: llvm-nm of the
// library as linked, the MoonBit app's scripts/android.sh or scripts/android-pion.sh STILLFAIL_SYMBOLS). A
// frame's pc is its address in the library's own address space, the space llvm-nm prints, so the release's symbols
// need no shift. Other lines as they are. A function's size is not kept: a pc past the last one's end is named by it.
//   node scripts/crash-symbols.ts <symbols (.syms.xz or plain)> [tombstone file]
//   node scripts/crash-symbols.ts --fetch <apk name, e.g. stillfail-beta-8300> [tombstone file]
// The tombstone from stdin when no file is named. --fetch gets the symbols from the releases bucket first, as
// scripts/release.sh's `r2 get` does (wrangler in cloud/: a machine signed in to Cloudflare, `pnpm exec wrangler login`).
import { execFileSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, readSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface Symbols { addresses: bigint[]; names: string[] }

export type ParsedArgs =
  | { mode: "fetch"; name: string; tombstoneFile: string | undefined }
  | { mode: "file"; symbolsFile: string; tombstoneFile: string | undefined };

const XZ_MAGIC = Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]);
const FRAME_RE = /#\d+\s+pc\s+(?:0[xX])?([0-9a-fA-F]+)\s.*(?:^|[\s/!\\])(?:libmbui|libinvar_android)\.so(?=$|[\s(])/;
const SYMBOL_LINE_RE = /^(?:0[xX])?([0-9a-fA-F]+)\s+(?:([a-zA-Z])\s+(\S+)|(\S+))$/;
const USAGE = "usage: node scripts/crash-symbols.ts <symbols file> | --fetch <apk name> [tombstone file]";

/** Normalizes and validates an APK or release name passed to `--fetch`. */
export function normalizeFetchName(raw: string): string {
  if (!raw || raw !== raw.trim() || raw.startsWith("-")) {
    throw new Error(`invalid --fetch apk name: ${raw || "(missing)"}`);
  }
  const base = raw.replace(/^.*[/\\]/, "").replace(/(?:\.syms\.xz|\.apk)$/, "");
  if (!base || base.includes("..") || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(base)) {
    throw new Error(`invalid --fetch apk name: ${raw}`);
  }
  return base;
}

/** Parses CLI arguments for `scripts/crash-symbols.ts`. */
export function parseArgs(argv: readonly string[]): ParsedArgs {
  if (argv.length === 0) throw new Error(USAGE);
  if (argv[0] === "--fetch") {
    if (argv.length < 2) throw new Error(`invalid arguments: missing apk name after --fetch`);
    const name = normalizeFetchName(argv[1]!);
    const rest = argv.slice(2);
    const pos: string[] = [];
    let endOfFlags = false;
    for (const arg of rest) {
      if (!endOfFlags && arg === "--") { endOfFlags = true; continue; }
      if (!endOfFlags && arg.startsWith("-")) throw new Error(`invalid option: ${arg}`);
      pos.push(arg);
    }
    if (pos.length > 1) throw new Error(`invalid arguments: unexpected extra argument ${pos[1]}`);
    return { mode: "fetch", name, tombstoneFile: pos[0] };
  }
  const pos: string[] = [];
  let endOfFlags = false;
  for (const arg of argv) {
    if (!endOfFlags && arg === "--") { endOfFlags = true; continue; }
    if (!endOfFlags && arg.startsWith("-")) throw new Error(`invalid option: ${arg}`);
    pos.push(arg);
  }
  if (pos.length === 0) throw new Error(USAGE);
  if (pos.length > 2) throw new Error(`invalid arguments: unexpected extra argument ${pos[2]}`);
  return { mode: "file", symbolsFile: pos[0]!, tombstoneFile: pos[1] };
}

/** A symbols file's text: `<hex address> <name>` or 3-column `llvm-nm` function lines, sorted by address. */
export function parseSymbols(text: string): Symbols {
  const rows: [bigint, string][] = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = SYMBOL_LINE_RE.exec(line);
    if (!m) continue;
    if (m[2] !== undefined) {
      if (!/^[tTwW]$/.test(m[2])) continue;
      rows.push([BigInt(`0x${m[1]}`), m[3]!]);
    } else {
      rows.push([BigInt(`0x${m[1]}`), m[4]!]);
    }
  }
  rows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return { addresses: rows.map((r) => r[0]), names: rows.map((r) => r[1]) };
}

/** The function `pc` is in (the last one starting at or before it) and how far into it; null before the first. */
export function lookup(symbols: Symbols, pc: bigint): { name: string; offset: bigint } | null {
  if (pc < 0n) return null;
  let lo = 0, hi = symbols.addresses.length - 1, at = -1;
  while (lo <= hi) {
    const mid = lo + ((hi - lo) >>> 1);
    if (symbols.addresses[mid]! <= pc) { at = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return at < 0 ? null : { name: symbols.names[at]!, offset: pc - symbols.addresses[at]! };
}

/** The tombstone's text with each libmbui.so (or libinvar_android.so) frame named. */
export function symbolize(tombstone: string, symbols: Symbols): string {
  return tombstone.split("\n").map((line) => {
    const hasCr = line.endsWith("\r");
    const body = hasCr ? line.slice(0, -1) : line;
    const m = FRAME_RE.exec(body);
    const found = m ? lookup(symbols, BigInt(`0x${m[1]}`)) : null;
    if (!found) return line;
    return `${body.replace(/[ \t]+$/, "")} ${found.name}+0x${found.offset.toString(16)}${hasCr ? "\r" : ""}`;
  }).join("\n");
}

function hasXzMagic(file: string): boolean {
  const header = Buffer.alloc(6);
  const fd = openSync(file, "r");
  try {
    const n = readSync(fd, header, 0, 6, 0);
    return n === 6 && header.equals(XZ_MAGIC);
  } finally {
    closeSync(fd);
  }
}

/** A symbols file's text: xz's (its magic bytes) through `xz -dc`, else as it is. */
export function readSymbols(file: string): string {
  return hasXzMagic(file)
    ? execFileSync("xz", ["-dc", "--", file], { encoding: "utf8", maxBuffer: 1 << 30 })
    : readFileSync(file, "utf8");
}

if (import.meta.main) {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(msg);
    if (msg !== USAGE) console.error(USAGE);
    process.exit(2);
  }
  let symbolsFile: string, tmp: string | null = null;
  if (parsed.mode === "fetch") {
    tmp = mkdtempSync(join(tmpdir(), "crash-symbols-"));
    symbolsFile = join(tmp, `${parsed.name}.syms.xz`);
    const cloud = join(import.meta.dirname, "..", "cloud");
    try {
      execFileSync("pnpm", ["exec", "wrangler", "r2", "object", "get", `stillfail-releases/symbols/android/${parsed.name}.syms.xz`, "--file", symbolsFile, "--remote"],
        { cwd: cloud, stdio: ["ignore", "ignore", "inherit"] });
    } catch {
      rmSync(tmp, { recursive: true, force: true });
      console.error(`crash-symbols: no symbols/android/${parsed.name}.syms.xz got from the bucket (kept 30 days; still.fail's own app's alone)`);
      process.exit(1);
    }
  } else {
    symbolsFile = parsed.symbolsFile;
  }
  try {
    const symbols = parseSymbols(readSymbols(symbolsFile));
    const tombstone = readFileSync(parsed.tombstoneFile ?? 0, "utf8");
    process.stdout.write(symbolize(tombstone, symbols));
  } finally {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  }
}
