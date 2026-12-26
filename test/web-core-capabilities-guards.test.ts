import assert from "node:assert/strict";
import test from "node:test";
import { pionCapabilities } from "../web/src/core/pion-capabilities.ts";
import type { PionMemory } from "../web/src/core/pion-host.ts";

function makeMem(size = 4096) {
  const buf = new ArrayBuffer(size);
  let next = 16n;
  const freed: bigint[] = [];
  const view = (ptr: bigint, len: bigint): Uint8Array<ArrayBuffer> => {
    if (typeof ptr !== "bigint" || typeof len !== "bigint" || ptr < 0n || len < 0n ||
        (ptr === 0n && len !== 0n) || ptr + len > BigInt(buf.byteLength)) {
      throw new RangeError("Invalid Pion core memory range");
    }
    return new Uint8Array(buf, Number(ptr), Number(len));
  };
  const alloc = (len: bigint): bigint => {
    const ptr = next;
    next += len > 0n ? len : 8n;
    return ptr;
  };
  const mem: PionMemory = {
    suspending: false,
    view,
    cstr: () => "",
    alloc,
    free(ptr: bigint) {
      freed.push(ptr);
    },
    answer(bytes: Uint8Array | undefined, outLen: bigint): bigint {
      const slot = new DataView(buf, Number(outLen), 8);
      if (!bytes) {
        slot.setBigInt64(0, 0n, true);
        return 0n;
      }
      const ptr = alloc(BigInt(bytes.length));
      view(ptr, BigInt(bytes.length)).set(bytes);
      slot.setBigInt64(0, BigInt(bytes.length), true);
      return ptr;
    },
  };
  const writeBytes = (bytes: Uint8Array) => {
    const ptr = alloc(BigInt(bytes.length));
    view(ptr, BigInt(bytes.length)).set(bytes);
    return { ptr, len: BigInt(bytes.length) };
  };
  const readI64 = (ptr: bigint) => new DataView(buf, Number(ptr), 8).getBigInt64(0, true);
  return { mem, freed, writeBytes, readI64 };
}

test("pion_core_log_warn replaces ill-formed UTF-8 and isolates bad ranges or console throws", (t) => {
  const { mem, writeBytes } = makeMem();
  const caps = pionCapabilities(mem);
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: string) => warnings.push(line));

  // Ill-formed UTF-8 bytes must log with replacement characters rather than trapping the core.
  const badUtf8 = writeBytes(Uint8Array.of(0x61, 0xff, 0x62));
  assert.doesNotThrow(() => caps.pion_core_log_warn(badUtf8.ptr, badUtf8.len));
  assert.deepEqual(warnings, ["[pion-core] a\ufffdb"]);

  // Out-of-bounds range must not throw out of a diagnostic warning import.
  assert.doesNotThrow(() => caps.pion_core_log_warn(badUtf8.ptr, 999999n));

  // A failing console.warn must not trap the live core.
  t.mock.method(console, "warn", () => {
    throw new Error("console unavailable");
  });
  assert.doesNotThrow(() => caps.pion_core_log_warn(badUtf8.ptr, badUtf8.len));
});

test("pion_core_collate_names rejects ill-formed UTF-8 gracefully while preserving RangeError for negative len", () => {
  const { mem, writeBytes, readI64 } = makeMem();
  const caps = pionCapabilities(mem);
  const out = mem.alloc(8n);

  // Valid memory slice with ill-formed UTF-8 must return 0n / out=0n like malformed JSON.
  const badUtf8 = writeBytes(Uint8Array.of(0x7b, 0xff, 0x7d));
  assert.equal(caps.pion_core_collate_names(badUtf8.ptr, badUtf8.len, out), 0n);
  assert.equal(readI64(out), 0n);

  // Contract preserved from wasm-host.test.mjs: negative len still throws RangeError via mem.view.
  assert.throws(() => caps.pion_core_collate_names(badUtf8.ptr, -1n, out), RangeError);

  // Valid UTF-8 collation payload continues to work.
  const valid = writeBytes(new TextEncoder().encode('{"names":["b2","b10","b2"]}'));
  const ansPtr = caps.pion_core_collate_names(valid.ptr, valid.len, out);
  const ansLen = readI64(out);
  assert.ok(ansPtr > 0n);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(mem.view(ansPtr, ansLen))), { value: [0, 2, 0] });
});

test("pion_core_secure_free always frees non-null allocations even on negative or out-of-range len", () => {
  const { mem, freed, writeBytes } = makeMem();
  const caps = pionCapabilities(mem);

  // Normal positive length wipes every byte before freeing.
  const normal = writeBytes(Uint8Array.of(1, 2, 3, 4));
  caps.pion_core_secure_free(normal.ptr, normal.len);
  assert.deepEqual(Array.from(mem.view(normal.ptr, normal.len)), [0, 0, 0, 0]);
  assert.deepEqual(freed, [normal.ptr]);

  // Negative length matches core_secure.h: skips wiping without throwing and still frees ptr.
  const neg = writeBytes(Uint8Array.of(9, 8, 7));
  assert.doesNotThrow(() => caps.pion_core_secure_free(neg.ptr, -1n));
  assert.deepEqual(Array.from(mem.view(neg.ptr, neg.len)), [9, 8, 7]);
  assert.deepEqual(freed, [normal.ptr, neg.ptr]);

  // Out-of-bounds length still frees ptr without trapping.
  const oob = writeBytes(Uint8Array.of(5, 6));
  assert.doesNotThrow(() => caps.pion_core_secure_free(oob.ptr, 999999n));
  assert.deepEqual(freed, [normal.ptr, neg.ptr, oob.ptr]);

  // Zero length frees ptr without touching bytes; null pointer is a no-op.
  const zero = writeBytes(Uint8Array.of(42));
  caps.pion_core_secure_free(zero.ptr, 0n);
  assert.deepEqual(Array.from(mem.view(zero.ptr, zero.len)), [42]);
  caps.pion_core_secure_free(0n, 4n);
  assert.deepEqual(freed, [normal.ptr, neg.ptr, oob.ptr, zero.ptr]);
});
