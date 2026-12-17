#!/usr/bin/env bash
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
repo=$(cd "$here/../.." && pwd)
out=${STILLFAIL_ORG_OUT:-$repo/dist/cloud-org}
PIONC=${PIONC:-pionc}
export PION_WASM_OPT=${PION_WASM_OPT:-$(command -v wasm-opt || true)}
if ! test -x "$PION_WASM_OPT"; then
  echo "org-console: wasm-opt is required (set PION_WASM_OPT)" >&2
  exit 1
fi
rev=$(sed -n 's/^ui = .*rev = "\([^"]*\)".*/\1/p' "$here/pion.toml")
cache="${PION_CACHE_DIR:-$HOME/.cache/pion}/git"
find_web() {
  for web in "${INVAR_WEB_DIR:-}" "$cache/checkouts/$rev/web" "$cache/sparse/$rev/web"; do
    if [ -n "$web" ] && [ -f "$web/host.js" ]; then return 0; fi
  done
  return 1
}
if ! find_web; then
  "$PIONC" fetch "$here"
  find_web || { echo "org-console: missing Invar web host at $rev" >&2; exit 1; }
fi
mkdir -p "$out"
python3 - "$out" "$repo" <<'CLEAN'
from pathlib import Path
import shutil,sys
out,repo=[Path(x).resolve() for x in sys.argv[1:]]
if out == repo or out in repo.parents or out == Path.home() or Path(sys.argv[1]).is_symlink():
    sys.exit("org-console: refusing to clean unrelated directory "+str(out))
if any(out.iterdir()) and not (out/'.org-build').exists():
    index=out/'index.html'
    if not index.is_file() or 'org_console_web' not in index.read_text():
        sys.exit("org-console: unrelated files in "+str(out))
for f in out.iterdir():
    if f.is_symlink() or f.is_file(): f.unlink()
    else: shutil.rmtree(f)
(out/'.org-build').touch()
CLEAN
mkdir -p "$out/assets"
unset PION_NO_WASM_OPT
echo "Optimizing with $PION_WASM_OPT"
"${PIONC:-pionc}" build --release --target wasm32 "$here/packages/org_console_web" -o "$out/org_console_web.wasm"
cp "$here/web/index.html" "$out/"
for file in "$web"/{host.js,host_webgpu.js,pion_host_bridge.mjs,pion_wasm_rt_web.mjs} "$here"/web/*.mjs "$here"/web/theme.js; do
  target="$out/$(basename "$file")"
  if command -v "${ESBUILD:-esbuild}" >/dev/null; then
    "${ESBUILD:-esbuild}" "$file" --minify --target=es2022 --outfile="$target"
  else
    cat "$file" > "$target"
  fi
done
python3 - "$repo" "$out" <<'PY'
import gzip,hashlib,json,sys
from pathlib import Path
repo,out=map(Path,sys.argv[1:])
files={'inter.woff2':(repo/'website/assets/fonts/inter-latin.woff2').read_bytes(),
       'jetbrains_mono.ttf':(repo/'pion/ui/packages/sf_assets_data/src/jetbrains_mono.ttf').read_bytes()}
if hashlib.sha256(files['jetbrains_mono.ttf']).hexdigest() != '9a4444c811d0f6a513e2390a4490a1da6acf9a63e7cce7eb763850856a4038fa':
    sys.exit('org-console: unexpected JetBrains Mono SHA-256')
fonts={}
for name,b in files.items():
    path=Path(name)
    asset='assets/'+path.stem+'-'+hashlib.sha256(b).hexdigest()[:8]+path.suffix
    (out/asset).write_bytes(b)
    fonts[name]='/'+asset
(out/'fonts.mjs').write_text('export const fonts = '+json.dumps(fonts)+';\n')
# Hash leaves before modules that import them, and the HTML entry last.
names={}
def emit(name):
    source=out/name
    data=source.read_bytes()
    for old,new in names.items():
        data=data.replace(('/'+old).encode(),('/'+new).encode())
    target=source.stem+'-'+hashlib.sha256(data).hexdigest()[:8]+source.suffix
    (out/'assets'/target).write_bytes(data)
    source.unlink()
    names[name]=target
    return data
b=emit('org_console_web.wasm')
for name in ['theme.js','host_webgpu.js','host.js','pion_wasm_rt_web.mjs','pion_host_bridge.mjs','org_bridge.mjs','fonts.mjs','org_console_web.mjs']:
    emit(name)
index=out/'index.html'
html=index.read_text()
for name in ['org_console_web.mjs','host.js','theme.js']:
    html=html.replace('/'+name,'/assets/'+names[name])
index.write_text(html)
(out/'.org-build').unlink()
for f in out.rglob('*'):
    if f.is_file() and f.stat().st_size>20*1024*1024: sys.exit(str(f)+' exceeds 20 MiB')
print('org_console_web.wasm raw',len(b),'gzip',len(gzip.compress(b)))
PY
