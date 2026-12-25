#!/bin/sh
# The AFK-surf/invar pins across pion/ (pion-ui.yml's pion-ui-check): every UI workspace (pion/app, pion/ui,
# pion/tui, pion/fullstack, and any non-updater pion/**/pion.{toml,lock}) shares one 40-char commit SHA, while the
# standalone CLI pion/updater pins its own single 40-char AFK-surf/invar SHA checked independently across
# pion/updater/pion.toml and pion/updater/pion.lock (key-order-independent full TOML parsing, checking both `rev`
# and `ref = "rev:<sha>"`).
set -eu

REPO_ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"

python3 - "$REPO_ROOT" << 'PY'
import os, re, sys

try:
    import tomllib
except ImportError:
    tomllib = None

repo_root = sys.argv[1]
pion_dir = os.path.join(repo_root, "pion")
HEX40 = re.compile(r"^[0-9a-f]{40}$")

ui_toml_entries = []       # (rev, rel)
ui_lock_entries = []       # (rev, rel)
updater_toml_entries = []  # (rev, rel)
updater_lock_entries = []  # (rev, rel)
errors = []

def strip_toml_comment(raw):
    """Strip unquoted `# ...` TOML comments while preserving '...' and \"...\" strings."""
    out = []
    in_double = False
    in_single = False
    escaped = False
    for ch in raw:
        if in_double:
            out.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_double = False
        elif in_single:
            out.append(ch)
            if ch == "'":
                in_single = False
        else:
            if ch == "#":
                break
            if ch == '"':
                in_double = True
            elif ch == "'":
                in_single = True
            out.append(ch)
    return "".join(out)

def unquote_toml_str(val):
    val = val.strip()
    if len(val) >= 2 and val[0] == '"' and val[-1] == '"':
        return val[1:-1]
    if len(val) >= 2 and val[0] == "'" and val[-1] == "'":
        return val[1:-1]
    return val

def parse_lock_blocks_fallback(text):
    """Key-order-independent TOML [[...]] array-of-tables fallback parser (comment-aware)."""
    blocks = []
    cur = None
    for raw in text.splitlines():
        line = strip_toml_comment(raw).strip()
        if not line:
            continue
        if line.startswith("[[") and line.endswith("]]"):
            if cur is not None:
                blocks.append(cur)
            cur = {}
            continue
        if line.startswith("["):
            if cur is not None:
                blocks.append(cur)
            cur = None
            continue
        if cur is not None and "=" in line:
            k, v = line.split("=", 1)
            cur[k.strip()] = unquote_toml_str(v)
    if cur is not None:
        blocks.append(cur)
    return blocks

def normalize_git_repo(url):
    """Canonicalize Git remote URLs (https/http/ssh/git/SCP, case, trailing slash, .git)."""
    s = str(url or "").strip().lower()
    for prefix in ("https://", "http://", "ssh://", "git://"):
        if s.startswith(prefix):
            s = s[len(prefix):]
            break
    if "@" in s:
        user_part, rest = s.split("@", 1)
        if "/" not in user_part:
            s = rest
    m_scp = re.match(r"^([^/:]+):([^0-9/].*)$", s)
    if m_scp:
        s = f"{m_scp.group(1)}/{m_scp.group(2)}"
    s = re.sub(r"^([^/:]+):\d+/", r"\1/", s)
    while s.endswith("/"):
        s = s[:-1]
    if s.endswith(".git"):
        s = s[:-4]
    return s

def is_invar_repo(url):
    return normalize_git_repo(url) == "github.com/afk-surf/invar"

GIT_URL_RE = re.compile(r'git\s*=\s*(?:"([^"]+)"|\'([^\']+)\')')

for root, _dirs, files in os.walk(pion_dir):
    for fn in sorted(files):
        full = os.path.join(root, fn)
        rel = os.path.relpath(full, repo_root)
        if fn == "pion.toml":
            txt = open(full, "r", encoding="utf-8").read()
            for lineno, raw_line in enumerate(txt.splitlines(), 1):
                line = strip_toml_comment(raw_line).strip()
                if not line:
                    continue
                gm = GIT_URL_RE.search(line)
                if not gm:
                    continue
                git_url = gm.group(1) if gm.group(1) is not None else gm.group(2)
                if not is_invar_repo(git_url):
                    continue
                m = re.search(r'rev\s*=\s*(?:"([0-9a-f]{40})"|\'([0-9a-f]{40})\')', line)
                if not m:
                    errors.append(f"{rel}:{lineno}: AFK-surf/invar dependency without valid 40-char hex rev: {line}")
                else:
                    rev_val = m.group(1) if m.group(1) is not None else m.group(2)
                    if rel.startswith("pion/updater/"):
                        updater_toml_entries.append((rev_val, rel))
                    else:
                        ui_toml_entries.append((rev_val, rel))
        elif fn == "pion.lock":
            txt = open(full, "r", encoding="utf-8").read()
            tables = []
            if tomllib is not None:
                data = tomllib.loads(txt)
                for key in ("git", "package", "packages"):
                    val = data.get(key)
                    if isinstance(val, list):
                        tables.extend(t for t in val if isinstance(t, dict))
            else:
                tables = parse_lock_blocks_fallback(txt)
            for idx, tbl in enumerate(tables):
                git_url = str(tbl.get("git", ""))
                if not is_invar_repo(git_url):
                    continue
                rev = str(tbl.get("rev", ""))
                if not HEX40.match(rev):
                    errors.append(f"{rel} table#{idx}: AFK-surf/invar lock entry missing valid 40-char hex rev (got {rev!r})")
                    continue
                ref = str(tbl.get("ref", ""))
                if ref.startswith("rev:") and ref[4:] != rev:
                    errors.append(f"{rel} table#{idx}: AFK-surf/invar lock entry ref ({ref!r}) != rev ({rev!r})")
                    continue
                if rel.startswith("pion/updater/"):
                    updater_lock_entries.append((rev, rel))
                else:
                    ui_lock_entries.append((rev, rel))

if errors:
    for e in errors:
        print(f"ERROR: {e}", file=sys.stderr)
    sys.exit(1)

if not ui_toml_entries or not ui_lock_entries:
    print(f"ERROR: expected AFK-surf/invar entries in both UI pion.toml ({len(ui_toml_entries)}) and UI pion.lock ({len(ui_lock_entries)})", file=sys.stderr)
    sys.exit(1)

ui_revs = sorted({r for r, _ in ui_toml_entries} | {r for r, _ in ui_lock_entries})
if len(ui_revs) != 1:
    print("ERROR: multiple AFK-surf/invar pins detected across UI pion/**/pion.{toml,lock}:", file=sys.stderr)
    for r, rel in ui_toml_entries + ui_lock_entries:
        print(f"  {r} {rel}", file=sys.stderr)
    sys.exit(1)

if not updater_toml_entries or not updater_lock_entries:
    print(f"ERROR: expected AFK-surf/invar entries in both pion/updater/pion.toml ({len(updater_toml_entries)}) and pion/updater/pion.lock ({len(updater_lock_entries)})", file=sys.stderr)
    sys.exit(1)

updater_toml_rels = {rel for _, rel in updater_toml_entries}
updater_lock_rels = {rel for _, rel in updater_lock_entries}
if "pion/updater/pion.toml" not in updater_toml_rels or "pion/updater/pion.lock" not in updater_lock_rels:
    print("ERROR: missing required AFK-surf/invar pin in pion/updater/pion.toml or pion/updater/pion.lock", file=sys.stderr)
    sys.exit(1)

updater_revs = sorted({r for r, _ in updater_toml_entries} | {r for r, _ in updater_lock_entries})
if len(updater_revs) != 1:
    print("ERROR: multiple AFK-surf/invar pins detected across pion/updater/pion.{toml,lock}:", file=sys.stderr)
    for r, rel in updater_toml_entries + updater_lock_entries:
        print(f"  {r} {rel}", file=sys.stderr)
    sys.exit(1)

ui_rev = ui_revs[0]
updater_rev = updater_revs[0]

print(f"OK: UI ({len(ui_toml_entries)} pion.toml + {len(ui_lock_entries)} pion.lock) -> {ui_rev}; updater ({len(updater_toml_entries)} pion.toml + {len(updater_lock_entries)} pion.lock) -> {updater_rev}")
PY
