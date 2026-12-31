#!/usr/bin/env python3
"""Holds the copies of `view_counter_demo`, `view_signin_demo`, `view_list_demo` and
`view_github_pr` (pion/app/packages/sfplugin_fixture), `provider_stt_stream_demo` and
`provider_stt_batch_demo` (pion/client-core/packages/core_runtime's `stt_fixture_*_test.pion`) and of the speech-to-text
providers and the plugin with a view the app carries built in (`provider_stt_dashscope`, `provider_stt_gemini`,
`provider_stt_grok`: core_runtime's `builtin_stt_*.pion`; `view_github_pr` again: `builtin_view_github.pion`), each module
beside it as `builtin_*.wasm`, embedded as it is, to the examples: each manifest to the committed `manifest.json` and
each module to the one just built (`scripts/examples.sh`'s `<out-dir>`), byte for byte.

usage: check-app-fixture.py <out-dir> [--write]   (--write: the copies written again, after the examples are stamped)
"""
import base64
import pathlib
import re
import sys

root = pathlib.Path(__file__).resolve().parents[3]
FIXTURES = [
    ("view_counter", "view_counter_demo", "pion/app/packages/sfplugin_fixture/src/view_counter.pion"),
    ("view_signin", "view_signin_demo", "pion/app/packages/sfplugin_fixture/src/view_signin.pion"),
    ("view_list", "view_list_demo", "pion/app/packages/sfplugin_fixture/src/view_list.pion"),
    ("view_github", "view_github_pr", "pion/app/packages/sfplugin_fixture/src/view_github.pion"),
    ("view_chat_list", "view_chat_list_demo", "pion/app/packages/sfplugin_fixture/src/view_chat_list.pion"),
    ("view_team_views", "view_team_views", "pion/app/packages/sfplugin_fixture/src/view_team_views.pion"),
    ("stt_stream", "provider_stt_stream_demo", "pion/client-core/packages/core_runtime/src/stt_fixture_stream_test.pion"),
    ("stt_batch", "provider_stt_batch_demo", "pion/client-core/packages/core_runtime/src/stt_fixture_batch_test.pion"),
    ("stt_dashscope", "provider_stt_dashscope", "pion/client-core/packages/core_runtime/src/builtin_stt_dashscope.pion"),
    ("stt_gemini", "provider_stt_gemini", "pion/client-core/packages/core_runtime/src/builtin_stt_gemini.pion"),
    ("stt_grok", "provider_stt_grok", "pion/client-core/packages/core_runtime/src/builtin_stt_grok.pion"),
    ("view_github", "view_github_pr", "pion/client-core/packages/core_runtime/src/builtin_view_github.pion"),
    ("view_team_views", "view_team_views", "pion/client-core/packages/core_runtime/src/builtin_view_team_views.pion"),
]
copy = root / "pion/app/packages/sfplugin_fixture/src/view_counter.pion"


def lines(name: str, text: str) -> "re.Match[str]":
    m = re.search(r"pub let " + name + r" : String =\n((?:#\|[^\n]*\n)+)", text)
    if m is None:
        sys.exit(f"{copy}: no {name}")
    return m


def said(block: str) -> str:
    return "\n".join(line[2:] for line in block.splitlines())


def check(prefix: str, ex: str, at: str, out: pathlib.Path, write: bool) -> bool:
    global copy
    copy = root / at
    manifest = (root / f"pion/plugin_sdk/examples/{ex}/manifest.json").read_text(encoding="utf-8").rstrip("\n")
    wasm = (out / f"{ex}.wasm").read_bytes()
    text = copy.read_text(encoding="utf-8")
    # A built-in provider's module is its own file beside its manifest, embedded as it is (`include_bytes`); a test
    # fixture's is base64 in its source.
    module = copy.with_suffix(".wasm") if copy.name.startswith("builtin_") else None
    if write:
        bodies = [(f"{prefix}_manifest", manifest.splitlines())]
        if module is None:
            b64 = base64.b64encode(wasm).decode()
            bodies.append((f"{prefix}_wasm_b64", [b64[i : i + 116] for i in range(0, len(b64), 116)]))
        else:
            module.write_bytes(wasm)
        for name, body in bodies:
            at = lines(name, text)
            text = text[: at.start(1)] + "".join(f"#|{line}\n" for line in body) + text[at.end(1) :]
        copy.write_text(text, encoding="utf-8")
    ok = said(lines(f"{prefix}_manifest", text).group(1)).rstrip("\n") == manifest
    if module is not None:
        return ok and module.is_file() and module.read_bytes() == wasm
    return ok and base64.b64decode("".join(said(lines(f"{prefix}_wasm_b64", text).group(1)).split())) == wasm


def main() -> None:
    args = [a for a in sys.argv[1:] if a != "--write"]
    if len(args) != 1:
        sys.exit(__doc__)
    for prefix, ex, at in FIXTURES:
        if not check(prefix, ex, at, pathlib.Path(args[0]), "--write" in sys.argv):
            sys.exit(f"{copy.relative_to(root)} is not the example as built: run {sys.argv[0]} <out-dir> --write")
        print(f"the app's copy of {ex} is the example's")


main()
