#!/usr/bin/env python3
"""Writes the hand-assembled schedule plugins `sched_plugin`'s tests and vectors load.

Each is a tiny `monoid-plugin-v1` module (the canonical exports over a bump allocator) whose
`monoid_plugin_invoke` answers a fixed envelope or misbehaves on purpose: loops forever, traps,
reads out of bounds, grows memory past the sandbox, imports what a schedule hook may not, or
answers bytes no host should accept. They are made here, not by pionc, so each misbehaviour is
exactly the instruction it names and nothing a compiler adds. The real plugin the vectors run,
`sched_vn_affinity.wasm`, is pionc's build of `pion/plugin_sdk/examples/sched_vn_affinity` (its
hash is the one that example's manifest commits; `sched_plugin`'s tests hold the copy to it).

usage: gen_plugins.py [--check]     (--check: exit 1 when a committed file differs)
"""

import hashlib
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))

I32, I64 = 0x7F, 0x7E
OP_FILTER, OP_SCORE = 0x0101, 0x0102


def uleb(n):
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        if n:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)


def sleb(n):
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        if (n == 0 and not b & 0x40) or (n == -1 and b & 0x40):
            out.append(b)
            return bytes(out)
        out.append(b | 0x80)


def vec(items):
    return uleb(len(items)) + b"".join(items)


def name(s):
    b = s.encode()
    return uleb(len(b)) + b


def section(sid, body):
    return bytes([sid]) + uleb(len(body)) + body


def i32c(n):
    return b"\x41" + sleb(n)


def i64c(n):
    if n >= 1 << 63:
        n -= 1 << 64
    return b"\x42" + sleb(n)


def gget(i):
    return b"\x23" + uleb(i)


def gset(i):
    return b"\x24" + uleb(i)


def lget(i):
    return b"\x20" + uleb(i)


UNREACHABLE = b"\x00"
END = b"\x0b"

HEAP0 = 8192
INIT_AT = 512
DATA_AT = 1024


def packed(ptr, n):
    return (ptr << 32) | n


def build(answers, invoke_body=None, imports=(), abi=1, init=b'{"status":"done","data":null}', mem_min=1, start_loop=False):
    """answers: {op: bytes}, the answer `monoid_plugin_invoke` gives for an op (else an error envelope)."""
    data = {INIT_AT: init}
    at = DATA_AT
    packs = {}
    for op in sorted(answers):
        data[at] = answers[op]
        packs[op] = packed(at, len(answers[op]))
        at += (len(answers[op]) + 7) & ~7
    other = b'{"status":"error","code":"unsupported_op","message":"no such op"}'
    data[at] = other
    other_pack = packed(at, len(other))
    assert at + len(other) < HEAP0

    types = [
        (b"", bytes([I32])),  # 0: () -> i32
        (bytes([I32]), bytes([I32])),  # 1: (i32) -> i32
        (bytes([I32]), b""),  # 2: (i32) -> ()
        (bytes([I32, I32]), bytes([I64])),  # 3: (i32, i32) -> i64
        (bytes([I32, I32, I32]), bytes([I64])),  # 4: (i32, i32, i32) -> i64
        (b"", b""),  # 5: () -> ()
    ]
    imp_types = []
    for (_m, _n, params, results) in imports:
        sig = (bytes(params), bytes(results))
        if sig not in types:
            types.append(sig)
        imp_types.append(types.index(sig))
    type_sec = vec([b"\x60" + vec([bytes([p]) for p in t[0]]) + vec([bytes([r]) for r in t[1]]) for t in types])
    imp_sec = vec([name(m) + name(n) + b"\x00" + uleb(t) for (m, n, _p, _r), t in zip(imports, imp_types)])
    ni = len(imports)

    # alloc(n): old = heap; heap = (heap + n + 7) & ~7; grow while heap > size; return old
    alloc = (
        b"\x01" + uleb(1) + bytes([I32])  # one local: old
        + gget(0) + b"\x21\x01"  # old = heap
        + gget(0) + lget(0) + b"\x6a" + i32c(7) + b"\x6a" + i32c(-8) + b"\x71" + gset(0)
        + b"\x02\x40\x03\x40"  # block loop
        + gget(0) + b"\x3f\x00" + i32c(16) + b"\x74" + b"\x4d" + b"\x0d\x01"  # heap <= size<<16 -> break
        + i32c(1) + b"\x40\x00" + i32c(-1) + b"\x46" + b"\x04\x40" + UNREACHABLE + END
        + b"\x0c\x00" + END + END
        + lget(1) + END
    )
    free = b"\x00" + END
    abi_body = b"\x00" + i32c(abi) + END
    init_body = b"\x00" + i64c(packed(INIT_AT, len(init))) + END
    if invoke_body is None:
        # heap = HEAP0 (the request is never read); answer by op
        chain = b""
        for op in sorted(packs):
            chain += lget(0) + i32c(op) + b"\x46" + b"\x04\x40" + i64c(packs[op]) + b"\x0f" + END
        invoke_body = b"\x00" + i32c(HEAP0) + gset(0) + chain + i64c(other_pack) + END
    funcs = [(1, alloc), (2, free), (0, abi_body), (3, init_body), (4, invoke_body)]
    if start_loop:
        funcs.append((5, b"\x00\x03\x40\x0c\x00" + END + END))
    func_sec = vec([uleb(t) for t, _ in funcs])
    mem_sec = vec([b"\x00" + uleb(mem_min)])
    glob_sec = vec([bytes([I32, 1]) + i32c(HEAP0) + END])
    exports = [
        ("memory", 2, 0),
        ("pion_plugin_alloc", 0, ni + 0),
        ("pion_plugin_free", 0, ni + 1),
        ("monoid_plugin_abi", 0, ni + 2),
        ("monoid_plugin_init", 0, ni + 3),
        ("monoid_plugin_invoke", 0, ni + 4),
    ]
    exp_sec = vec([name(n) + bytes([k]) + uleb(i) for n, k, i in exports])
    code_sec = vec([uleb(len(body)) + body for _, body in funcs])
    data_sec = vec([b"\x00" + i32c(off) + END + uleb(len(d)) + d for off, d in sorted(data.items())])
    out = b"\x00asm\x01\x00\x00\x00" + section(1, type_sec)
    if imports:
        out += section(2, imp_sec)
    out += section(3, func_sec) + section(5, mem_sec) + section(6, glob_sec) + section(7, exp_sec)
    if start_loop:
        out += section(8, uleb(ni + 5))
    out += section(10, code_sec) + section(11, data_sec)
    return out


def done(data):
    return json.dumps({"status": "done", "data": data}, separators=(",", ":")).encode()


KEEP = done({"keep": [True]})
DENY = done({"keep": [False]})


def score(delta, reason):
    return done({"scores": [{"delta": delta, "reason": reason}]})


def invoke_then(prefix):
    """An invoke body that runs `prefix` (which may trap or loop) and then answers like `flat`."""
    return b"\x00" + i32c(HEAP0) + gset(0) + prefix + i64c(0) + END


def plugins():
    p = {}
    both = ["filter", "score"]
    p["flat_bonus"] = (["score"], {}, build({OP_SCORE: score(15, "flat-bonus")}))
    p["deny_all"] = (["filter"], {}, build({OP_FILTER: DENY}))
    p["keep_all"] = (["filter", "score"], {}, build({OP_FILTER: KEEP, OP_SCORE: score(-5, "keep-all-tax")}))
    p["loop"] = (both, {"fuelPerCall": 100000}, build({}, invoke_body=b"\x00\x03\x40\x0c\x00" + END + i64c(0) + END))
    # traps on filter only: the next score call after the reset answers normally
    trap_filter = (
        b"\x00" + i32c(HEAP0) + gset(0)
        + lget(0) + i32c(OP_FILTER) + b"\x46" + b"\x04\x40" + UNREACHABLE + END
        + i64c(packed(DATA_AT, len(score(7, "after-reset")))) + END
    )
    p["trap_filter"] = (both, {}, build({OP_SCORE: score(7, "after-reset")}, invoke_body=trap_filter))
    p["oob"] = (both, {}, build({}, invoke_body=invoke_then(i32c(-16) + b"\x28\x02\x00" + b"\x1a")))
    p["div_zero"] = (both, {}, build({}, invoke_body=invoke_then(i32c(1) + i32c(0) + b"\x6d" + b"\x1a")))
    # asks for 64 MiB more: the sandbox's memory.grow answers -1, and the plugin gives up as an allocator would
    grow = i32c(1024) + b"\x40\x00" + i32c(-1) + b"\x46" + b"\x04\x40" + UNREACHABLE + END
    p["grow"] = (both, {}, build({}, invoke_body=invoke_then(grow)))
    p["inf_score"] = (["score"], {}, build({OP_SCORE: b'{"status":"done","data":{"scores":[{"delta":1e999,"reason":"inf"}]}}'}))
    p["float_score"] = (["score"], {}, build({OP_SCORE: b'{"status":"done","data":{"scores":[{"delta":0.5,"reason":"half"}]}}'}))
    p["nan_text"] = (["score"], {}, build({OP_SCORE: b'{"status":"done","data":{"scores":[{"delta":NaN,"reason":"nan"}]}}'}))
    p["malformed"] = (both, {}, build({OP_FILTER: b'{"status":"done","data":{"keep":[tru', OP_SCORE: b'{"status":"done","data":{"scores":[{"delta":'}))
    p["wrong_count"] = (both, {}, build({OP_FILTER: done({"keep": [True, False]}), OP_SCORE: done({"scores": []})}))
    p["error_status"] = (both, {}, build({OP_FILTER: b'{"status":"error","code":"boom","message":"no"}', OP_SCORE: b'{"status":"error","code":"boom","message":"no"}'}))
    p["pending"] = (both, {}, build({OP_FILTER: b'{"status":"pending","effects":[{"id":1,"kind":"kv_get","key":"k"}],"state":"s"}'}))
    # answers (ptr 0, 2 MiB): over the envelope's 1 MiB before a byte is read
    p["huge"] = (both, {}, build({}, invoke_body=b"\x00" + i64c(packed(0, 2 * 1024 * 1024)) + END))
    # answers a pointer past linear memory
    p["wild_answer"] = (both, {}, build({}, invoke_body=b"\x00" + i64c(packed(0x7FFF0000, 64)) + END))
    log_call = i32c(0) + i32c(DATA_AT) + i32c(4) + b"\x10\x00"
    log_imp = [("monoid", "log", [I32, I32, I32], [])]
    log_body = b"\x00" + i32c(HEAP0) + gset(0) + log_call + i64c(packed(DATA_AT, len(score(3, "logged")))) + END
    p["log"] = (["score"], {}, build({OP_SCORE: score(3, "logged")}, invoke_body=log_body, imports=log_imp))
    p["bad_abi"] = (both, {}, build({OP_FILTER: KEEP}, abi=2))
    p["init_fails"] = (both, {}, build({OP_FILTER: KEEP}, init=b'{"status":"error","code":"bad_config","message":"no"}'))
    p["start_loop"] = (both, {"fuelPerCall": 100000}, build({OP_FILTER: KEEP}, start_loop=True))
    p["big_memory"] = (both, {}, build({OP_FILTER: KEEP}, mem_min=65))
    for key, mod, nm, params, results in [
        ("imp_http", "monoid", "http_request", [I32, I32], [I32]),
        ("imp_kv", "monoid", "kv_get", [I32, I32, I32], [I32]),
        ("imp_secret", "monoid", "secret_get", [I32, I32], [I32]),
        ("imp_now", "monoid", "now_ms", [], [I64]),
        ("imp_random", "monoid", "random_bytes", [I32, I32], [I32]),
        ("imp_sha", "monoid", "crypto_sha256", [I32, I32, I32], [I32]),
        ("imp_pion_rt", "pion_rt", "pion_double_to_str", [I64], [I32]),
        ("imp_env", "env", "abort", [I32], []),
    ]:
        p[key] = (both, {}, build({OP_FILTER: KEEP}, imports=[(mod, nm, params, results)]))
    return p


def manifest(key, hooks, limits, wasm):
    m = {
        "schema": 1,
        "id": "test.sched." + key.replace("_", "-"),
        "version": "0.1.0",
        "name": "Test " + key,
        "summary": "A hand-assembled schedule plugin for sched_plugin's tests.",
        "abi": "monoid-plugin-v1",
        "wasm": {"file": key + ".wasm", "sha256": hashlib.sha256(wasm).hexdigest(), "profile": "core1+bulk+signext"},
        "contributes": {"sched": {"hooks": hooks}},
        "limits": dict({"maxMemoryPages": 64, "fuelPerCall": 2000000}, **limits),
    }
    return (json.dumps(m, indent=2) + "\n").encode()


def main():
    check = "--check" in sys.argv[1:]
    stale = []
    for key, (hooks, limits, wasm) in sorted(plugins().items()):
        for fname, data in [(key + ".wasm", wasm), (key + ".manifest.json", manifest(key, hooks, limits, wasm))]:
            path = os.path.join(HERE, fname)
            have = open(path, "rb").read() if os.path.exists(path) else None
            if have != data:
                if check:
                    stale.append(fname)
                else:
                    with open(path, "wb") as f:
                        f.write(data)
    if stale:
        sys.exit("gen_plugins.py: out of date (run it): " + ", ".join(stale))


if __name__ == "__main__":
    main()
