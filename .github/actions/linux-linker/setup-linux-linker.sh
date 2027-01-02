#!/usr/bin/env bash
set -euo pipefail

# Install pinned mold (bin/mold + bin/ld.mold only) on Linux x86_64 or aarch64 with SHA-256 verification
# and fail-open fallback to lld/gold. Writes a cc-fast wrapper that only adds -fuse-ld= when linking.

MOLD_VERSION="${MOLD_VERSION:-2.42.1}"
MOLD_ARCH="${LINK_ARCH:-$(uname -m)}"
# (empty: no mold is pinned for this machine)
case "$MOLD_ARCH" in
  x86_64) pinned_sha256=6ff270c9bf07d2bec5c98aa324eb7c4daf6a1a4d815c05ff1708049616047855 ;;
  aarch64) pinned_sha256=16b025652d3d7456689e6025a77e1903bb2a15e7630877c26cc133f5df95b9c6 ;;
  *) pinned_sha256="" ;;
esac
MOLD_SHA256="${MOLD_SHA256:-$pinned_sha256}"
MOLD_CACHE_DIR="${MOLD_CACHE_DIR:-$HOME/.cache/pion-linux-linker/mold-v${MOLD_VERSION}}"
MOLD_DOWNLOAD_URL="${MOLD_DOWNLOAD_URL:-https://github.com/rui314/mold/releases/download/v${MOLD_VERSION}/mold-${MOLD_VERSION}-${MOLD_ARCH}-linux.tar.gz}"
MOLD_OS="${RUNNER_OS:-Linux}"
OUT_DIR="${RUNNER_TEMP:-/tmp}"

emit_output() {
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    printf '%s=%s\n' "$1" "$2" >> "$GITHUB_OUTPUT"
  fi
}

downloaded=false

if [ "$MOLD_OS" = "Linux" ] && [ -n "$pinned_sha256" ]; then
  if [ -x "$MOLD_CACHE_DIR/bin/mold" ] && [ -e "$MOLD_CACHE_DIR/bin/ld.mold" ] && "$MOLD_CACHE_DIR/bin/mold" --version >/dev/null 2>&1; then
    :
  else
    tmp_dir="$(mktemp -d "${OUT_DIR%/}/mold-setup.XXXXXX")"
    cleanup() {
      rm -rf "$tmp_dir"
    }
    trap cleanup EXIT

    install_ok=1
    if ! curl -fsSL --connect-timeout 5 --max-time 20 -o "$tmp_dir/mold.tar.gz" "$MOLD_DOWNLOAD_URL"; then
      echo "::warning::mold v${MOLD_VERSION} download failed; falling back to lld/gold"
      install_ok=0
    fi

    if [ "$install_ok" -eq 1 ]; then
      got_sha="$(sha256sum "$tmp_dir/mold.tar.gz" | awk '{print $1}')"
      if [ "$got_sha" != "$MOLD_SHA256" ]; then
        echo "::warning::mold v${MOLD_VERSION} SHA-256 mismatch (got ${got_sha}, expected ${MOLD_SHA256}); falling back to lld/gold"
        install_ok=0
      fi
    fi

    if [ "$install_ok" -eq 1 ]; then
      mkdir -p "$tmp_dir/bin"
      if ! tar -xzf "$tmp_dir/mold.tar.gz" -C "$tmp_dir/bin" --strip-components=2 "mold-${MOLD_VERSION}-${MOLD_ARCH}-linux/bin/mold"; then
        echo "::warning::mold v${MOLD_VERSION} extract failed; falling back to lld/gold"
        install_ok=0
      else
        ln -sf mold "$tmp_dir/bin/ld.mold"
        if ! "$tmp_dir/bin/mold" --version >/dev/null 2>&1; then
          echo "::warning::mold v${MOLD_VERSION} --version probe failed; falling back to lld/gold"
          install_ok=0
        fi
      fi
    fi

    if [ "$install_ok" -eq 1 ]; then
      mkdir -p "$MOLD_CACHE_DIR"
      rm -rf "$MOLD_CACHE_DIR/bin"
      mv "$tmp_dir/bin" "$MOLD_CACHE_DIR/bin"
      downloaded=true
    fi
  fi

  if [ -x "$MOLD_CACHE_DIR/bin/mold" ] && [ -e "$MOLD_CACHE_DIR/bin/ld.mold" ] && "$MOLD_CACHE_DIR/bin/mold" --version >/dev/null 2>&1; then
    PATH="$MOLD_CACHE_DIR/bin:$PATH"
    export PATH
    if [ -n "${GITHUB_PATH:-}" ]; then
      printf '%s\n' "$MOLD_CACHE_DIR/bin" >> "$GITHUB_PATH"
    fi
  fi
fi

chosen="default"
probe_bin="$(mktemp "${OUT_DIR%/}/ld-probe.XXXXXX")"
rm -f "$probe_bin"
for ld_name in mold lld gold; do
  if printf 'int main(void){return 0;}\n' | cc -x c - -fuse-ld="$ld_name" -o "$probe_bin" 2>/dev/null; then
    rm -f "$probe_bin"
    wrapper="$OUT_DIR/cc-fast"
    cat > "$wrapper" <<SH
#!/bin/sh
has_link=1
if [ "\$#" -eq 0 ]; then
  has_link=0
elif [ "\$#" -eq 1 ] && [ "\$1" = "-v" ]; then
  has_link=0
fi
for a in "\$@"; do
  case "\$a" in
    -c|-S|-E|-fsyntax-only|-M|-MM|--version|-dumpversion|-dumpmachine|-print-*)
      has_link=0
      break
      ;;
  esac
done
if [ "\$has_link" -eq 1 ]; then
  exec cc -fuse-ld=${ld_name} "\$@"
fi
exec cc "\$@"
SH
    chmod +x "$wrapper"
    if [ "$MOLD_ARCH" = "x86_64" ]; then
      echo "Skipping CC export on x86_64 so Pion v0.4.8 built-in elf_link_x64 stays active"
    elif [ -n "${GITHUB_ENV:-}" ]; then
      printf 'CC=%s\n' "$wrapper" >> "$GITHUB_ENV"
    fi
    chosen="$ld_name"
    break
  fi
  rm -f "$probe_bin"
done

echo "Using fast linker: $chosen"
emit_output "linker" "$chosen"
emit_output "downloaded" "$downloaded"
