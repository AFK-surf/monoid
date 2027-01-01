// node --test test/web-profile-split.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { get } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
// @ts-expect-error: the profiler is plain JavaScript
import { calibratedIds, coldIds, hits, inspect, samples, smallBranches, branchScan, staticClosures, summarize, takeTrial } from "../pion/app/scripts/profile-web-binary.mjs";
// @ts-expect-error: the profiler is plain JavaScript
import { heldFixture, prepareVisit } from "../pion/app/scripts/profile-web-fixture.mjs";
// @ts-expect-error: the profiler is plain JavaScript
import { holdChat, holdList, holdLogin, loginOpening, loginReady, observeReconnect, observeWasm, readProfile, replies } from "../pion/app/scripts/profile-web-probe.mjs";
// @ts-expect-error: the profiler is plain JavaScript
import { bundle, checkTraffic, publish, serve, settleProfile, snapshot } from "../pion/app/scripts/profile-web-split.mjs";

test("only stripped, optimized release input can supply a profile", () => {
  // A valid module with one empty function. Pin the count to the code section.
  const header = Buffer.from("0061736d01000000010401600000030201000a040102000b", "hex");
  const custom = (name: string, value: string) => {
    const text = Buffer.from(name + value);
    return Buffer.concat([Buffer.from([0, text.length + 1, name.length]), text]);
  };
  const build = (release: boolean, wasm_opt: string) => Buffer.concat([header,
    custom("pion.provenance", JSON.stringify({ build: { release, wasm_opt } }))]);
  assert.throws(() => inspect(header), /provenance/);
  assert.throws(() => inspect(build(false, "applied")), /optimized/);
  assert.throws(() => inspect(build(true, "skipped")), /optimized/);
  const optimized = build(true, "applied");
  assert.deepEqual(inspect(optimized), [2]);
  assert.throws(() => inspect(Buffer.concat([optimized, custom("name", "")])), /stripped/);
});

function profile(...ids: number[]) {
  const p = Buffer.alloc(8 + 4 * 5);
  p.writeBigUInt64LE(42n);
  for (const id of ids) p.writeUInt32LE(256, 8 + 4 * id);
  return p;
}

test("Binaryen uses a size query and a private allocation, even after memory grows", () => {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const bytes = profile(4), trace: (bigint | number[])[] = [];
  const result = readProfile({
    memory,
    __write_profile(ptr: number, size: number) {
      trace.push([ptr, size]);
      if (size) new Uint8Array(memory.buffer, ptr, size).set(bytes);
      return bytes.length;
    },
  }, {
    pion_ptr_alloc(n: bigint) { trace.push(n); memory.grow(1); return 65536n; },
    pion_ptr_free(p: bigint) { trace.push(p); new Uint8Array(memory.buffer).fill(0); },
  });
  assert.deepEqual(trace, [[0, 0], 28n, [65536, 28], 65536n]);
  assert.deepEqual(Buffer.from(result), bytes);
});

test("the test host ignores other Wasm modules and refuses a second profile writer", async () => {
  const runtime = {};
  const writer = { __write_profile() {} };
  const host = {
    btoa,
    WebAssembly: {
      instantiate: async (exports: object, _imports: object) => ({ exports }),
      instantiateStreaming: async (exports: object, _imports: object) => ({ instance: { exports } }),
    },
    read(exports: object, rt: object) {
      assert.equal(exports, writer);
      assert.equal(rt, runtime);
      return profile(1);
    },
  };
  const take = runInNewContext(`(${observeWasm})("capture", read); takeProfile`, host) as () => string;
  await host.WebAssembly.instantiate({ memory: {} }, {});
  assert.throws(() => take(), /No instrumented instance/);
  await host.WebAssembly.instantiateStreaming(writer, { pion_rt: runtime });
  assert.deepEqual(Buffer.from(take(), "base64"), profile(1));
  await assert.rejects(host.WebAssembly.instantiate(writer, {}), /Unexpected instrumented/);
});

async function captureWake(onWake: (...args: bigint[]) => Promise<bigint>) {
  const writer = { __write_profile() {}, pion_core_runtime_on_wake: onWake };
  function promising(this: unknown, fn: typeof onWake): typeof onWake {
    assert.equal(this, host.WebAssembly);
    return fn;
  }
  const host = {
    btoa,
    WebAssembly: { promising, instantiate: async (exports: object, _imports: object) => ({ exports }) },
    read: () => profile(1),
  };
  const take = runInNewContext(`(${observeWasm})("capture", read); takeProfile`, host) as () => string | undefined;
  await host.WebAssembly.instantiate(writer, { pion_rt: {} });
  const other = async () => 0n;
  assert.equal(host.WebAssembly.promising(other), other);
  const wake = host.WebAssembly.promising(writer.pion_core_runtime_on_wake);
  assert.equal(host.WebAssembly.promising, promising);
  return { wake, take };
}

test("capture includes the work between immediate core wakes and stops at the next timer", async () => {
  const next = Promise.withResolvers<bigint>();
  let step = () => next.promise;
  const { wake, take } = await captureWake(() => step());
  const first = wake();
  assert.equal(take(), undefined);
  next.resolve(0n);
  assert.equal(await first, 0n);
  assert.equal(take(), undefined);
  for (const delay of [0n, 100n, 0n, -1n]) {
    step = async () => delay;
    assert.equal(await wake(), delay);
    if (delay === 0n) assert.equal(take(), undefined);
    else assert.deepEqual(Buffer.from(take()!, "base64"), profile(1));
  }
});

test("capture passes through a rejected wake and can read the profile again", async () => {
  const error = Error("core trapped");
  const { wake, take } = await captureWake(async (...args) => {
    assert.deepEqual(args, [1n, 2n]);
    throw error;
  });
  const pending = wake(1n, 2n);
  assert.equal(take(), undefined);
  await assert.rejects(pending, reason => reason === error);
  assert.deepEqual(Buffer.from(take()!, "base64"), profile(1));
});

test("calibration leaves WebAssembly.promising alone even when the modules export a wake", async () => {
  const wake = async () => 0n;
  const promising = (fn: typeof wake) => fn;
  const host = {
    WebAssembly: { promising, Suspending: class {}, instantiate: async (exports: object, _imports: object) => ({ exports }) },
  };
  runInNewContext(`(${observeWasm})("calibrate")`, host);
  const primary = { pion_core_runtime_on_wake: wake };
  await host.WebAssembly.instantiate(primary, { "deferred.deferred": {} });
  assert.equal(host.WebAssembly.promising, promising);
  await host.WebAssembly.instantiate({ __write_profile() {}, pion_core_runtime_on_wake: wake }, { primary });
  assert.equal(host.WebAssembly.promising, promising);
});

test("a module ID alone, no hits and a short write cannot pass", () => {
  for (const size of [0, 8, 17]) {
    assert.throws(() => readProfile({ __write_profile: () => size }, {}), /size/);
  }
  for (const short of [true, false]) {
    let freed = 0;
    const memory = new WebAssembly.Memory({ initial: 1 });
    const runtime = { pion_ptr_alloc: () => 8n, pion_ptr_free: () => freed++ };
    function write(p: number, size: number) {
      if (!size) return 28;
      new Uint8Array(memory.buffer, p, size).set(profile());
      return short ? size - 4 : size;
    }
    assert.throws(() => readProfile({ memory, __write_profile: write }, runtime), short ? /Incomplete/ : /Empty/);
    assert.equal(freed, 1);
  }
});

test("coverage is the exact union per module, with both list timings counted once", () => {
  assert.deepEqual(samples, ["login", "migrate", "list", "list-slow", "chat"]);
  const input = [profile(0), profile(3), profile(1), profile(1, 2), profile(0, 2)];
  const result = profile(0, 1, 2, 3);
  assert.deepEqual(summarize(input, result, 5), {
    login: { hits: 1, added: 0 }, list: { hits: 2, added: 2 }, migrate: { hits: 1, added: 1 },
    chat: { hits: 2, added: 1 }, merged: 4, count: 5,
  });
  // A repeated visit adds to the union, not to the counts of the five visits.
  const repeated = summarize([...input, profile(4)], profile(0, 1, 2, 3, 4), 5);
  assert.deepEqual([repeated.merged, repeated.chat], [5, { hits: 2, added: 1 }]);
  assert.throws(() => summarize([...input, profile(4)], result, 5), /union/);
  assert.throws(() => hits(result, 6), /entries/);
  assert.throws(() => hits(profile(), 5), /Empty/);
  assert.throws(() => summarize(input.slice(1), result, 5), /Missing visit/);
  assert.throws(() => summarize(input, profile(0, 1, 2), 5), /union/);
  assert.throws(() => summarize(input, profile(0, 1, 2, 3, 4), 5), /union/);
  input[2]!.writeBigUInt64LE(43n);
  assert.throws(() => summarize(input, result, 5), /different modules/);
});

test("follow small direct calls and tagged closures to a fixed point", () => {
  const bodies = [
    "(call $1)(call $1)(call $2)(call $fimport$2)(i32.const 1062)(i64.const 10)(i64.const 11)" +
      "(i32.const 6)(i64.const 12)(i32.const 37)(i64.const 13)",
    "(call $3)(i32.const 6)(i64.const 11)", "(call $7)", "", "(call $4)", "(call $1)", "(call $7)", "",
  ];
  const wat = "(elem $0 (i32.const 10) $4 $5)(elem $1 (i32.const 12) $6 $7)" +
    bodies.map((body, id) => "(func $" + id + " (type $0)" + body + ")").join("");
  const sizes = [5100, 1536, 1537, 32, 257, 1536, 1537, 200];
  const hot = new Set([0]);
  assert.deepEqual(smallBranches(wat, hot, sizes), [1, 3, 4, 5]);
  assert.deepEqual([...hot], [0]);
  assert.deepEqual(smallBranches(wat, new Set([0, 1, 4]), sizes), [3, 5]);
  assert.deepEqual(smallBranches(wat, new Set([0, 1, 3, 4, 5]), sizes), []);
  assert.throws(() => smallBranches("", hot, sizes), /table/);
  assert.throws(() => smallBranches(wat, hot, [40]), /names/);
  assert.throws(() => smallBranches(wat.replace("(call $1)", "(call $25)"), hot, sizes), /target/);
});

test("an imported table entry occupies a slot but has no definition to keep", () => {
  const wat = "(elem $0 (i32.const 5) $1 $fimport$3 $2 $3)" +
    "(func $0 (type $0)(i32.const 6)(i64.const 6)(i64.const 7))" +
    "(func $1 (type $0))(func $2 (type $0))(func $3 (type $0))";
  assert.deepEqual(smallBranches(wat, new Set([0]), [2000, 20, 100, 100]), [1, 2]);
});

test("the last function ends after its nested calls and before code-like data", () => {
  const wat = "(elem $0 (i32.const 1) $0 $1)" +
    "(func $0 (type $0))(func $1 (type $0))" +
    "(func $2 (type $0)(block(nop)(call $0)))" +
    '(data $0 (i32.const 0) "(call $1)(i32.const 6)(i64.const 2)")';
  assert.deepEqual(smallBranches(wat, new Set([2]), [100, 100, 2000]), [0]);
});

test("a tagged pair covers both slots, never a third, an untagged pair or an oversized target", () => {
  const bodies = [
    "(i32.const 3174)(i64.const 7)(i64.const 8)(i64.const 9)" +
    "(i32.const 37)(i64.const 9)(i64.const 10)(i32.const 6)(i64.const 7)(i64.const 11)",
    "", "", "", "", "",
  ];
  const wat = "(elem $0 (i32.const 7) $1 $2 $3 $4 $5)" +
    bodies.map((body, id) => "(func $" + id + " (type $0)" + body + ")").join("");
  assert.deepEqual(smallBranches(wat, new Set([0]), [2500, 72, 1536, 72, 72, 1537]), [1, 2]);
});

test("only a stack closure constructor gives its second argument a table slot", () => {
  const helper = "(param $0 i64)(param $1 i64)(param $2 i64)(result i64)" +
    "(i64.store(i32.wrap_i64(local.get $0))(i64.const 0))" +
    "(i64.store offset=8(i32.wrap_i64(local.get $0))(i64.const 844450699935745))" +
    "(i64.store offset=16(i32.wrap_i64(local.get $0))(i64.const 0))" +
    "(i64.store(i32.wrap_i64(local.tee $0(i64.add(local.get $0)(i64.const 24))))(local.get $1))" +
    "(i64.store offset=8(i32.wrap_i64(local.get $0))(local.get $2))(local.get $0)";
  const calls = "(call $1(local.get $7)(i64.const 10)(i64.const 12))" +
    "(call $1(i64.extend_i32_u(i32.add(local.get $6)(i32.const 16)))(i64.const 11)(i64.const 12))" +
    "(call $1(local.get $7)(local.get $8)(i64.const 12))(call $1(local.get $7)(i64.const 13)(local.get $8))";
  function added(constructor: string) {
    const wat = "(elem $0 (i32.const 10) $2 $3 $4 $5)" +
      [calls, constructor, "", "", "", ""].map((body, id) => "(func $" + id + " (type $0)" + body + ")").join("");
    return smallBranches(wat, new Set([0, 1]), [2000, 60, 512, 1536, 120, 1537]);
  }
  assert.deepEqual(added(helper.replace("844450699935745", "0")), []);
  // When the payload comes from $2 instead of $1, only $2 (slot 12, $4) is kept.
  assert.deepEqual(added(helper.replace("(local.get $1)", "(local.get $2)")), [4]);
  assert.deepEqual(added(helper), [2, 3]);
});

test("an outlined closure wrapper keeps its tagged table slot even when reordered", () => {
  const allocator = "(param $0 i32)(param $1 i64)(param $2 i64)(result i64)" +
    "(i32.and(local.get $0)(i32.const 15))";
  const wrapper = "(param $0 f64)(param $1 i64)(param $2 i32)(param $3 i32)(result i64)" +
    "(call $1(local.get $2)(local.get $1)(i64.const 0))";
  const calls = "(call $2(f64.const 0)(i64.const 10)(i32.const 7398)(i32.const 50))" +
    "(call $2(f64.const 0)(i64.const 11)(i32.const 37)(i32.const 50))" +
    "(call $2(f64.const 0)(i64.const 12)(i32.const 6)(i32.const 50))" +
    "(call $2(f64.const 0)(i64.const 13)(i32.const 6)(i32.const 50))";
  function added(allocBody: string) {
    const wat = "(elem $0 (i32.const 10) $3 $4 $fimport$0 $5)" +
      [calls, allocBody, wrapper, "", "", ""].map((body, id) => "(func $" + id + " (type $0)" + body + ")").join("");
    return smallBranches(wat, new Set([0, 1, 2]), [2000, 120, 60, 148, 120, 1537]);
  }
  assert.deepEqual(added(allocator.replace("15", "7")), []);
  assert.deepEqual(added(allocator), [3]);
});

test("an outlined closure wrapper with a folded closure tag keeps its table slot", () => {
  const allocator = "(param $0 i32)(param $1 i64)(param $2 i64)(result i64)" +
    "(i32.and(local.get $0)(i32.const 15))";
  // Pad past 600 chars to cover wrappers like $80522 (~1000 chars) while staying <= 1500.
  const pad = "(drop(local.get $0))".repeat(35);
  const makeWrapper = (tag: number) =>
    "(param $0 i64)(param $1 i64)(result i64)" + pad +
    `(call $1(i32.const ${tag})(local.get $1)(local.get $0))`;
  const calls = "(call $2(local.get $0)(i64.const 10))" +
    "(call $2(local.get $0)(i64.const 11))" +
    "(call $2(local.get $0)(i64.const 12))";
  function added(allocBody: string, tag: number) {
    const wat = "(elem $0 (i32.const 10) $3 $fimport$0 $4)" +
      [calls, allocBody, makeWrapper(tag), "", ""].map((body, id) => "(func $" + id + " (type $0)" + body + ")").join("");
    return smallBranches(wat, new Set([0, 1, 2]), [2000, 120, 900, 456, 1537]);
  }
  assert.deepEqual(added(allocator.replace("15", "7"), 15846), []);
  assert.deepEqual(added(allocator, 37), []);
  assert.deepEqual(added(allocator, 15846), [3]);
});

test("a closure whose header is written by a helper keeps the slot its caller stores", () => {
  const helper = "(param $0 i64)(param $1 i32)(result i64)(i64.store(i32.wrap_i64(local.get $0))(i64.const 0))" +
    "(i64.store offset=8(i32.wrap_i64(local.get $0))(i64.or(i64.shl(i64.extend_i32_u(local.get $1))(i64.const 32))(i64.const 1)))" +
    "(i64.add(local.get $0)(i64.const 24))";
  const site = (tag: number, slot: number) =>
    `(i64.store(i32.wrap_i64(local.tee $6(call $1(local.get $6)(i32.const ${tag}))))(i64.const ${slot}))`;
  const calls = site(196614, 10) + site(196613, 11) + site(196614, 12) + site(196614, 13) +
    "(i64.store offset=8(i32.wrap_i64(local.get $6))(i64.const 11))" +
    // Here no store takes the address, and the constant after it is no slot.
    "(i64.add(call $1(local.get $6)(i32.const 196614))(i64.const 11))";
  function added(helperBody: string) {
    const wat = "(elem $0 (i32.const 10) $2 $3 $fimport$0 $4)" +
      [calls, helperBody, "", "", ""].map((body, id) => "(func $" + id + " (type $0)" + body + ")").join("");
    return smallBranches(wat, new Set([0, 1]), [2000, 38, 334, 334, 1537]);
  }
  assert.deepEqual(added(helper.replace("(i64.const 32)", "(i64.const 8)")), []);
  assert.deepEqual(added(helper), [2]);
});

test("a function handed to a helper that keeps it in a closure is hot, through short forwarders too", () => {
  // $1 captures its last i64 parameter, $2 forwards one to $1 and $3 only stores a value.
  const captures = "(param $0 i64)(param $1 i64)(result i64)" +
    "(i64.store(i32.wrap_i64(local.tee $2(call $9(i32.const 16)(i32.const 6)(i64.const 0))))(i64.const 99))" +
    "(i64.store offset=8(i32.wrap_i64(local.get $2))(local.get $1))";
  const forwards = "(param $0 i32)(param $1 i64)(param $2 i64)(call $1(local.get $1)(local.get $2))";
  const stores = "(param $0 i64)(param $1 i64)(i64.store(i32.wrap_i64(local.get $0))(local.get $1))";
  const calls = "(call $1(i64.const 11)(i64.const 10))(call $2(i32.const 1)(i64.const 11)(i64.const 12))" +
    "(call $3(local.get $0)(i64.const 13))(call $1(local.get $0)(i64.const 14))";
  function added(tag: number) {
    const wat = "(elem $0 (i32.const 10) $4 $5 $6 $7 $8)" +
      [calls, captures.replace("(i32.const 6)", `(i32.const ${tag})`), forwards, stores, "", "", "", "", "", ""]
        .map((body, id) => "(func $" + id + " (type $0)" + body + ")").join("");
    return smallBranches(wat, new Set([0, 1, 2, 3, 9]), [2000, 67, 20, 20, 67, 67, 67, 67, 1537, 200]);
  }
  assert.deepEqual(added(5), []);
  assert.deepEqual(added(6), [4, 6]);
});

test("a function that a visit ran keeps the small closures it makes, an added one only the tiny ones", () => {
  const allocate = (tag: number, slot: number) =>
    `(i64.store(i32.wrap_i64(local.tee $2(call $1(i32.const 48)(i32.const ${tag})(i64.const -63))))(i64.const ${slot}))`;
  // The address can also be worked out from the allocation, whose size can be a local.
  const inlined = "(i64.store(i32.wrap_i64(i64.add(call $1(local.get $3)(i32.const 6)(i64.const 0))(i64.const 24)))(i64.const 17))";
  const plain = "(i64.store(i32.wrap_i64(local.get $2))(i64.const 11))(i64.store offset=8(i32.wrap_i64(local.get $2))(i64.const 11))";
  const ran = allocate(6, 10) + allocate(5, 11) + allocate(6, 12) + inlined + plain + "(i64.const 13)";
  // $2 is hot only because $0 allocates it. Of the closures it allocates, $7 is tiny.
  const bodies = [ran, "", allocate(6, 13) + allocate(6, 15) + "(call $6)", "", "", "", "", "", "", ""];
  const wat = "(elem $0 (i32.const 10) $2 $3 $4 $5 $8 $7 $8 $9)" +
    bodies.map((body, id) => "(func $" + id + " (type $0)" + body + ")").join("");
  const scan = branchScan(wat, [2000, 200, 334, 334, 513, 129, 334, 128, 334, 512]);
  assert.deepEqual(scan(new Set([0, 1])), [2, 6, 7, 9]);
  // The calibration adds $2 to the functions a visit ran. The same scan then takes its small closures too.
  assert.deepEqual(scan(new Set([0, 1, 2])), [5, 6, 7, 9]);
});

test("inline stack closures follow the ran and added closure budgets and reject non-closures", () => {
  const inlineI32 = (hdr: string, slot: number, base16 = "$7", base24 = "$7", offset = 24, tee = true, zero = "0") => {
    const add = `(i64.extend_i32_u(i32.add(local.get ${base24})(i32.const ${offset})))`;
    const ptr = tee ? `(local.tee $15${add})` : add;
    return `(i64.store offset=8 align=4(local.get $7)(i64.const ${hdr}))` +
      `(i64.store offset=16 align=4(local.get ${base16})(i64.const ${zero}))` +
      `(i64.store(i32.wrap_i64${ptr})(i64.const ${slot}))`;
  };
  const inlineI64 = (hdr: string, slot: number, tee = true) => {
    const add = "(i64.add(local.get $0)(i64.const 24))";
    const ptr = tee ? `(local.tee $0${add})` : add;
    return `(i64.store offset=8(i32.wrap_i64(local.get $0))(i64.const ${hdr}))` +
      `(i64.store offset=16(i32.wrap_i64(local.get $0))(i64.const 0))` +
      `(i64.store(i32.wrap_i64${ptr})(i64.const ${slot}))`;
  };
  const okHdr = "844450699935745"; // 0x3000600000001
  const negHdr = "-9222527586154840063"; // 0x8003000600000001
  const badTag = "844446404968449"; // 0x3000500000001
  const badRefcount = "844450699935746"; // 0x3000600000002
  // Slots 10..14: valid forms from measured $0. Slots 15..20: invalid forms.
  // Slot 21: oversized (513) from measured $0.
  const ran =
    inlineI32(okHdr, 10) +
    inlineI32(okHdr, 11, "$7", "$7", 24, false) +
    inlineI64(okHdr, 12) +
    inlineI64(okHdr, 13, false) +
    inlineI32(negHdr, 14) +
    inlineI32(badTag, 15) +
    inlineI32(badRefcount, 16) +
    inlineI32(okHdr, 17, "$7", "$7", 24, true, "38654705664") +
    inlineI32(okHdr, 18, "$8", "$7") +
    inlineI32(okHdr, 19, "$7", "$8") +
    inlineI32(okHdr, 20, "$7", "$7", 32) +
    inlineI32(okHdr, 21);
  // $1 is added because $0 allocates slot 10; $1 makes closures for slots 22 (128 B) and 23 (129 B).
  const added = inlineI32(okHdr, 22) + inlineI32(okHdr, 23);
  // Slots 10..23 map to funcs $1..$14.
  const bodies = [ran, added, ...Array(13).fill("")];
  const sizes = [
    2000, // $0 measured
    512,  // $1 slot 10 (i32 + tee, exact ran limit)
    300,  // $2 slot 11 (i32, no tee)
    300,  // $3 slot 12 (i64 + tee)
    300,  // $4 slot 13 (i64, no tee)
    300,  // $5 slot 14 (signed negative tag-6 header)
    300,  // $6 slot 15 (bad tag)
    300,  // $7 slot 16 (refcount != 1)
    300,  // $8 slot 17 (non-zero offset=16)
    300,  // $9 slot 18 (offset=16 base mismatch)
    300,  // $10 slot 19 (+24 base mismatch)
    300,  // $11 slot 20 (offset != 24)
    513,  // $12 slot 21 (over ran limit)
    128,  // $13 slot 22 (exact added limit)
    129,  // $14 slot 23 (over added limit)
  ];
  const wat = "(elem $0 (i32.const 10) $1 $2 $3 $4 $5 $6 $7 $8 $9 $10 $11 $12 $13 $14)" +
    bodies.map((body, id) => "(func $" + id + " (type $0)" + body + ")").join("");
  const scan = branchScan(wat, sizes);
  assert.deepEqual(scan(new Set([0])), [1, 2, 3, 4, 5, 13]);
  assert.deepEqual(scan(new Set([0, 1])), [2, 3, 4, 5, 13, 14]);
});

test("a short helper storing a parameter in an inline stack closure forwards its table slot", () => {
  const makeHelper = (hdr: string) =>
    "(param $0 i64)(param $1 i64)(param $2 i64)" +
    "(i64.store offset=8(i32.wrap_i64(local.get $0))(i64.const 0))" +
    "(i64.store offset=8 align=4(local.get $8)(i64.const " + hdr + "))" +
    "(i64.store offset=16 align=4(local.get $8)(i64.const 0))" +
    "(i64.store(i32.wrap_i64(local.tee $6(i64.extend_i32_u(i32.add(local.get $8)(i32.const 24)))))(local.get $1))" +
    // An unrelated store of $2 must not mark $2 as a closure slot.
    "(i64.store offset=8(i32.wrap_i64(local.get $6))(local.get $2))";
  const forward = "(param $0 i32)(param $1 i64)(call $1(local.get $1)(local.get $1)(i64.const 0))";
  const calls = "(call $1(local.get $0)(i64.const 10)(i64.const 11))" +
    "(call $2(i32.const 1)(i64.const 12))" +
    "(call $1(local.get $0)(i64.const 13)(i64.const 0))";
  function added(hdr: string) {
    const bodies = [calls, makeHelper(hdr), forward, "", "", "", ""];
    const wat = "(elem $0 (i32.const 10) $3 $4 $5 $6)" +
      bodies.map((body, id) => "(func $" + id + " (type $0)" + body + ")").join("");
    return smallBranches(wat, new Set([0, 1, 2]), [2000, 150, 40, 200, 200, 200, 1537]);
  }
  assert.deepEqual(added("844446404968449"), []);
  assert.deepEqual(added("844450699935745"), [3, 5]);
});

test("a closure in the data segments belongs to the code that holds its address", () => {
  const word = (low: number, high: number) => [low, high].map(v => {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32LE(v);
    return [...bytes].map(b => "\\" + b.toString(16).padStart(2, "0")).join("");
  }).join("");
  const closure = (tag: number, slot: number) => word(1, tag) + word(0, 0) + word(slot, 0);
  // The segment starts 4 bytes before an aligned address. The last closure has lost its zeros.
  const segment = "\\22\\\\\\n(" + closure(0x30006, 11) + closure(0x30005, 12) + closure(0x80030006, 13) +
    closure(0x30006, 15).slice(0, -12) + "\\01\\00\\00\\00" + word(1, 0x30006) + word(0, 0) + "\\0e";
  const data = `(data $0 (i32.const 1004) "${segment}")(data $1 (i32.const 2000) "text")`;
  assert.deepEqual([...staticClosures(data)], [[1024, 11], [1072, 13], [1120, 14]]);
  const bodies = ["(call $6(i64.const 1024)(i64.const 1048)(i64.const 1072)(i32.const 1120)(i64.const 2000))", "", "", "", "", "", ""];
  const wat = "(elem $0 (i32.const 10) $1 $2 $3 $4 $5)" + data +
    bodies.map((body, id) => "(func $" + id + " (type $0)" + body + ")").join("");
  assert.deepEqual(smallBranches(wat, new Set([0]), [2000, 200, 200, 200, 513, 200, 200]), [2, 5, 6]);
});

// Name each slot as a constant, as the code of an app does.
const slots = (first: number, last: number) =>
  Array.from({ length: last - first + 1 }, (_, i) => `(global $g${i} i64 (i64.const ${first + i}))`).join("");

test("a tiny table entry that nothing refers to is hot with its callees, and never adds one", () => {
  const bodies = ["(call $1)", "", "(call $1)", "(call $1)(call $8)", "(call $1)", "(call $1)", "(call $1)", "(return_call $8)", ""];
  // Code holds slot 13 and the data slot 14. A longer entry waits for a sample.
  const wat = "(elem $0 (i32.const 9) $fimport$0 $2 $3 $4 $5 $6 $7)" + slots(13, 13) + '(data $0 (i32.const 1024) "\\00\\00\\00\\00\\0e")' +
    bodies.map((body, id) => "(func $" + id + " (type $0)" + body + ")").join("");
  assert.deepEqual(smallBranches(wat, new Set([0]), [2000, 300, 64, 30, 65, 30, 30, 30, 300]), [1, 2]);
});

test("short table leaves are extra roots", () => {
  const bodies = ["", "(i64.const 200)", "(call $0)", "(call_indirect (type $0))", "(call_ref $0)", "", ""];
  const wat = "(elem $0 (i32.const 2) $1 $2 $3 $4 $5 $1)" + slots(2, 7) +
    bodies.map((body, id) => "(func $" + id + " (type $0)" + body + ")").join("");
  assert.deepEqual(smallBranches(wat, new Set([0]), [100, 64, 5, 16, 5, 65, 5]), [1]);
});

test("a short table bridge must make just one call, directly to a host import", () => {
  const call = "(call $fimport$12(f64.reinterpret_i64(local.get $1)))";
  const bodies = ["", call, call + call, call + "(call $0)", "(call_indirect (type $0))" + call,
    "(call_ref $0)" + call, call, "(return_call $0)", call];
  const wat = "(elem $0 (i32.const 3) $1 $2 $3 $4 $5 $6 $7)" + slots(3, 9) +
    bodies.map((body, id) => "(func $" + id + " (type $0)" + body + ")").join("");
  assert.deepEqual(smallBranches(wat, new Set([0]), [100, 64, 30, 30, 30, 30, 65, 10, 12]), [1]);
});

test("calibration skips imports and maps each actual cold hit back to the original module once", () => {
  const symbols = ["0:fimport$0", "1:4", "2:1", "3:0", "4:3", "5:5"].join("\n");
  const ids = coldIds(symbols, 1, new Set([2]), 6);
  assert.deepEqual(ids, [4, 1, 0, 3, 5]);
  const profiles = { login: null, list: profile(0, 4), "list-slow": profile(0, 2), chat: profile(3) };
  assert.deepEqual(calibratedIds(ids, profiles), {
    counts: { login: 0, list: 2, "list-slow": 2, chat: 1 }, extra: [0, 3, 4, 5],
  });
  assert.throws(() => coldIds(symbols.replace("1:4", "1:1"), 1, new Set([2]), 6), /Duplicate/);
  assert.throws(() => coldIds(symbols, 1, new Set([0]), 6), /symbol/);
  assert.throws(() => coldIds(symbols, 1, new Set(), 6), /Incomplete/);
  assert.throws(() => coldIds(symbols, 0, new Set(), 6), /symbol/);
  profiles.chat.writeBigUInt64LE(50n);
  assert.throws(() => calibratedIds(ids, profiles), /Mixed/);
});

test("taking the trial inputs removes both symbol maps and all trial binaries", t => {
  const dir = mkdtempSync(join(tmpdir(), "split-trial-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hot = join(dir, "core.trial.hot.wasm"), cold = join(dir, "core.trial.cold.wasm");
  const instrumented = join(dir, "core.trial.instrumented.wasm");
  for (const file of [hot, cold, hot + ".symbols", cold + ".symbols", instrumented]) writeFileSync(file, file);
  const inputs = takeTrial("core", hot, cold, instrumented);
  assert.equal(inputs["core.hot.wasm"].toString(), hot);
  assert.equal(inputs["core.cold.wasm"].toString(), instrumented);
  assert.deepEqual(readdirSync(dir), []);
});

test("cold counters use the matching primary allocator and imported memory only after a link", async () => {
  const memory = {}, runtime = {};
  let finish = () => {};
  const loading = new Promise<void>(resolve => { finish = resolve; });
  const host = {
    btoa, performance, WebAssembly: { Suspending: class { call; constructor(call: () => Promise<void>) { this.call = call; } }, instantiate: async (exports: object, _imports: object) => ({ exports }) },
    read(exports: { memory: object }, rt: object) {
      assert.equal(exports.memory, memory);
      assert.equal(rt, runtime);
      return profile(0);
    },
  };
  const take = runInNewContext(`(${observeWasm})("calibrate", read); takeProfile`, host) as () => string | null;
  const marker = new host.WebAssembly.Suspending(() => loading);
  const primary = { memory, __indirect_function_table: { get() { return () => {}; } } };
  await host.WebAssembly.instantiate(primary, { "deferred.deferred": { 1: marker }, pion_rt: runtime });
  assert.equal(take(), null);
  const cold = marker.call();
  assert.equal(take(), undefined);
  const writer = { __write_profile() {} };
  await assert.rejects(host.WebAssembly.instantiate(writer, { primary: {} }), /cold module/);
  await host.WebAssembly.instantiate(writer, { primary });
  assert.equal(take(), undefined);
  finish();
  await cold;
  assert.deepEqual(Buffer.from(take()!, "base64"), profile(0));
});

async function runSnapshot(mode: "capture" | "calibrate", web: unknown[], core: unknown[], requests: string[] = []) {
  // Each host gives its next answer, then keeps the last one.
  const host = (...answers: unknown[]) => ({ evaluate: async () => answers.length > 1 ? answers.shift() : answers[0] });
  let time = 0;
  const delay = async (ms: number) => { time += ms; };
  const reports = await snapshot([host(...web), host(...core)], requests, mode, { now: () => time, delay, limit: 1000 });
  return { reports, time };
}

test("capture waits for either or both profiles and names the module that timed out", async () => {
  const run = (web: unknown[], core: unknown[]) => runSnapshot("capture", web, core);
  assert.deepEqual(await run(["web"], [undefined, undefined, "core"]), { reports: ["web", "core"], time: 500 });
  assert.deepEqual(await run([undefined, "web"], ["core"]), { reports: ["web", "core"], time: 250 });
  assert.deepEqual(await run([undefined, "web"], [undefined, "core"]), { reports: ["web", "core"], time: 500 });
  await assert.rejects(run(["web"], [undefined]), /core wake sequence did not finish in 1 s/);
  await assert.rejects(run([undefined], ["core"]), /stillfail_web profile did not finish in 1 s/);
});

test("a cold call in flight as the profile is read finishes first, and one that never does fails", async () => {
  const run = (web: unknown[], core: unknown[], requests: string[]) => runSnapshot("calibrate", web, core, requests);
  assert.deepEqual(await run([null], ["core"], []), { reports: [null, "core"], time: 0 });
  // The page has made the call, or the server has its request. Then 250 ms pass after the return.
  assert.deepEqual(await run([undefined, undefined, "early", "web"], ["core"], []), { reports: ["web", "core"], time: 750 });
  assert.deepEqual(await run(["web"], [null, "early", "core"], ["core.cold.wasm"]), { reports: ["web", "core"], time: 500 });
  await assert.rejects(run([undefined], [null], []), /cold call in stillfail_web did not finish in 1 s/);
  await assert.rejects(run([null], [null], ["core.cold.wasm"]), /cold call in core did not finish in 1 s/);
});

test("the profile includes two frames and the next 250 ms before reading counters", async () => {
  const frames: (() => void)[] = [], timers: { f: () => void; ms: number }[] = [];
  const sample = runInNewContext(`(${settleProfile})()`, {
    requestAnimationFrame: (f: () => void) => frames.push(f),
    setTimeout: (f: () => void, ms: number) => timers.push({ f, ms }),
    checkpoint: {}, performance: { now: () => 282 },
  });
  assert.equal(frames.length, 1);
  frames.shift()!();
  assert.equal(timers.length, 0);
  frames.shift()!();
  await Promise.resolve();
  assert.equal(frames.length, 0);
  assert.deepEqual(timers.map(t => t.ms), [250]);
  timers[0]!.f();
  assert.equal(await sample, 282);
});

test("only the second events dial completes the slow visit", async () => {
  let now = 10;
  const calls: [string, string[] | undefined][] = [];
  class Socket {
    url: string;
    constructor(url: string, protocols?: string[]) { this.url = url; calls.push([url, protocols]); }
  }
  const host = { URL, WebSocket: Socket, performance: { timeOrigin: 500, now: () => now } };
  const retry = runInNewContext(`(${observeReconnect})(); eventsRetry`, host) as Promise<number[]>;
  const url = "wss://127.0.0.1/v1/events";
  const protocols = ["stillfail-events"];
  let resolved = false;
  const ready = retry.then(value => { resolved = true; return value; });
  assert(new host.WebSocket(url, protocols) instanceof Socket);
  new host.WebSocket(url + "/other");
  await Promise.resolve();
  assert.equal(resolved, false);
  assert.deepEqual(calls[0], [url, protocols]);
  now += 1000;
  new host.WebSocket(url);
  const result = await ready;
  new host.WebSocket(url);
  assert.deepEqual([...result], [510, 1510]);
  assert.equal(calls.length, 4);
});

test("a disabled or still opening sign-in button is not a checkpoint", () => {
  const button = { innerText: "Sign in or sign up", disabled: false, getAttribute: () => null };
  assert(loginReady(button));
  assert(!loginReady({ ...button, disabled: true }));
  assert(!loginReady({ ...button, getAttribute: () => "true" }));
  assert(!loginReady({ ...button, innerText: "Opening" }));
});

test("a button disabled by aria-disabled alone is opening", () => {
  // Invar's page does not set the native property (the app that carries it is only built in the merge queue).
  const button = { innerText: "Opening", disabled: false, getAttribute: (name: string) => name === "aria-disabled" ? "true" : null };
  assert(loginOpening(button));
  assert(!loginOpening({ ...button, getAttribute: () => null }));
  assert(!loginOpening({ ...button, innerText: "Sign in or sign up" }));
});

test("hold only the matching auth reply, then return that reply once", async () => {
  const worker = new EventTarget(), received: unknown[] = [];
  const seen: { loginId?: number; openingAt?: number } = {};
  const release = holdLogin(worker, seen);
  worker.addEventListener("message", e => { assert(e instanceof MessageEvent); received.push(e.data); });
  const send = (data: unknown) => worker.dispatchEvent(new MessageEvent("message", { data }));
  const reply = { id: 7, ok: { url: "https://example.invalid/login" } };
  seen.loginId = 7;
  send({ id: 7, value: 1 });
  send({ id: 8, ok: true });
  send(reply);
  assert.deepEqual(received, [{ id: 7, value: 1 }, { id: 8, ok: true }]);
  await assert.rejects(release(), /Unexpected/);
  seen.openingAt = performance.now();
  await release();
  assert.equal(received[2], reply);
  await assert.rejects(release(), /Unexpected/);
  assert.equal(received.length, 3);
  const other = new EventTarget();
  const late = holdLogin(other, { loginId: 9, openingAt: 0 })();
  other.dispatchEvent(new MessageEvent("message", { data: { id: 9, error: { message: "offline" } } }));
  await assert.rejects(late, /Missing auth.begin URL/);
});

const data = { user: { sub: "example" }, workspace: "ws", station: "ws/example", session: "chat", thread: 3,
  title: "Notes", body: "A post in another thread", draft: "Unsent text" };

test("a reopened list requires the saved workspace, language and appearance together", () => {
  const { seen, sent, received } = replies(data, "list");
  sent({ id: 1, subscribe: { topic: "prefs" } });
  const prefs = { workspace: data.workspace, lang: "en", appearance: "light" };
  for (const change of [{ workspace: "other" }, { lang: "ja" }, { appearance: "system" }]) {
    const value = { ...prefs, ...change };
    received({ id: 1, value });
    assert.equal(seen.prefs, false);
    assert.deepEqual(seen.observedPrefs, value);
  }
  received({ id: 1, value: prefs });
  assert.equal(seen.prefs, true);
});

test("chat profiling waits for the matching jobs reply and a different chat", () => {
  const { seen, sent, received } = replies(data, "chat");
  const { station, session } = data;
  const sub = { topic: "chatJobs", station, session, summary: true };
  sent({ id: 1, subscribe: sub });
  sent({ id: 2, subscribe: { ...sub, session: "other" } });
  received({ id: 2, value: [] });
  assert(seen.jobs && seen.summaryAt == null);
  received({ id: 1, value: [] });
  assert(seen.summaryAt != null);
  seen.switchAt = performance.now();
  seen.nextTitle = "Another";
  const value = { title: seen.nextTitle, thread: { id: 4 } };
  sent({ id: 3, subscribe: { topic: "chat", station, session } });
  received({ id: 3, value });
  assert.equal(seen.switchedAt, undefined);
  sent({ id: 4, subscribe: { topic: "chat", station, session: "other" } });
  received({ id: 4, value });
  assert(seen.switchedAt >= seen.switchAt);
});

test("a stale reply, wrong chat, empty list or uncommitted edit cannot advance the visit", () => {
  const { seen, sent, received } = replies(data);
  const { workspace, station, title, session, user, draft, body } = data;
  const key = station + ":" + session;
  const watch = (id: number, topic: string, fields: object = {}) => sent({ id, subscribe: { topic, ...fields } });
  watch(1, "accounts");
  received({ id: 1, value: [] });
  assert(seen.empty && !seen.signIn);
  sent({ call: "auth.begin" });
  assert(seen.signIn);
  received({ id: 1, value: [user] });
  watch(2, "prefs");
  received({ id: 2, value: { workspace, lang: "en", appearance: "light" } });
  assert(!seen.empty && seen.prefs && seen.account);
  const list = { days: [{ items: [{ station, session, title }] }] };
  watch(3, "chats", { scope: "other" });
  received({ id: 3, value: list });
  watch(4, "chats", { scope: workspace });
  received({ id: 4, value: { days: [] } });
  assert(!seen.list);
  received({ id: 4, value: list });
  assert(seen.list);
  const chat = { title, thread: { id: data.thread }, elsewhere: [{ text: body }] };
  watch(5, "chat", { station, session: "other" });
  received({ id: 5, value: chat });
  watch(6, "chat", { station, session });
  sent({ id: 6, unsubscribe: true });
  received({ id: 6, value: chat });
  watch(7, "chat", { station, session });
  received({ id: 7, value: { ...chat, elsewhere: [] } });
  assert(!seen.chat);
  received({ id: 7, value: { ...chat, thread: { id: data.thread + 1 } } });
  assert(!seen.chat);
  received({ id: 7, value: chat });
  watch(8, "composer", { key });
  received({ id: 8, value: { text: draft, ready: true } });
  sent({ id: 9, call: "composer.text", params: { key, text: draft + "z" } });
  received({ id: 10, ok: { contentRev: 2 } });
  assert(seen.chat && seen.draft && !seen.edited);
  received({ id: 9, ok: { contentRev: 2 } });
  assert(seen.edited);
  for (const message of [{ warmCore: true }, { call: "migrate" }]) {
    const observer = replies(data);
    observer.sent(message);
    assert(observer.seen.error);
  }
});

test("only the first visit imports the database, subsequent pages require persisted summaries", async () => {
  const fixture = heldFixture(), state = { files: new Map(), requests: [] as string[] };
  const values = new Map<string, string>(), tabs = new Map<string, string>(), visits: string[] = [];
  let terminated = 0, sums = 0, imports = 0;
  class Worker {
    onmessage!: (event: { data: unknown }) => void;
    postMessage: (message: { sample: string }) => void;
    constructor(url: string) {
      assert.equal(url, "/snapshot.mjs");
      // Exercise the actual worker against a pool that needs exclusive locking
      // before the first read, as when the previous core used WAL.
      const image = state.files.get("/snapshot.sqlite");
      const pool = {
        importDb(_path: string, bytes: Uint8Array) {
          imports++;
          assert.equal(Buffer.from(bytes.subarray(0, 15)).toString(), "SQLite format 3");
        },
        OpfsSAHPoolDb: class {
          locked = false;
          rows = [720, 1600, 2, data.body, sums];
          exec(sql: string) {
            if (!this.locked) assert.equal(sql, "PRAGMA locking_mode = EXCLUSIVE;");
            this.locked = true;
          }
          selectValue() { assert(this.locked); return this.rows.shift(); }
          selectObject() { assert(this.locked); return { ...data, agent: "agent" }; }
          close() {}
        },
        pauseVfs() {},
      };
      const script = state.files.get(url)[1].replace('import("/sqlite.mjs")', "sqliteModule");
      const start = runInNewContext(script, {
        sqliteModule: { default: () => ({ installOpfsSAHPoolVfs: () => pool }) },
        fetch: () => ({ arrayBuffer: () => image[1] }),
        postMessage: (result: unknown) => this.onmessage({ data: structuredClone(result) }),
      });
      this.postMessage = message => {
        visits.push(message.sample);
        assert.equal(Boolean(image), message.sample === "migrate");
        start({ data: message });
      };
    }
    terminate() { terminated++; }
  }
  const page = {
    goto(url: string) { assert.equal(url, "https://127.0.0.1/seed"); },
    evaluate(fn: () => unknown, arg: unknown) {
      return runInNewContext(`(${fn})(arg)`, {
        Worker, arg, navigator: { locks: { request: async (name: string, f: () => void) => { assert.equal(name, "stillfail-core"); f(); } } },
        localStorage: { getItem: values.get.bind(values), setItem: values.set.bind(values) },
        sessionStorage: { setItem: tabs.set.bind(tabs) },
      });
    },
  };
  const open = (sample: string) => prepareVisit(page, "https://127.0.0.1", state, sample, fixture);
  const visit = await open("migrate");
  assert.equal(JSON.parse(values.get("stillfail.signedIn")!)[0].sub, fixture.data.user.sub);
  assert.equal(tabs.get("stillfail.tabWorkspace"), visit.workspace);
  assert.deepEqual(visit.stations.map((s: { name: string }) => s.name), ["Maple", "Willow"]);
  assert(!state.files.has("/snapshot.sqlite"));
  await assert.rejects(open("list"), /Unfinished handover/);
  values.clear();
  await assert.rejects(open("list"), /persisted/);
  sums = 7;
  for (const sample of ["list", "list-slow", "chat"]) assert.equal((await open(sample)).sums, sums);
  assert(!values.size);
  assert.deepEqual(visits, ["migrate", "list", "list", "list-slow", "chat"]);
  assert.equal(imports, 1);
  assert.equal(terminated, visits.length);
  state.requests.push("core.wasm");
  await assert.rejects(open("list"), /Core ran/);
});

test("handover needs one queued account, core readiness, a matching reply and real list rows", () => {
  const user = { ...data.user, access: "test", refresh: "test" };
  const start = { id: 7, call: "migrate", params: { accounts: [user] } };
  const answer = { id: 7, ok: null, conn: 1, authGen: 2 };
  const visit = () => replies({ ...data, stations: [{ address: data.station }] }, "migrate");
  const { sent, received, seen } = visit();
  sent(start);
  received({ coreReady: true });
  received({ id: 0, auth: { global: 1 } });
  sent({ id: 3, subscribe: { topic: "accounts" } });
  received({ ...answer, id: 6 });
  assert.equal(seen.migratedAt, undefined);
  received(answer);
  received({ id: 0, auth: { global: 2 } });
  assert(seen.migrateAt <= seen.readyAt && seen.readyAt <= seen.migratedAt);
  assert.equal(seen.initialAuth, 1);
  assert.equal(seen.currentAuth, seen.authGen);
  sent({ id: 4, subscribe: { topic: "chats", scope: data.workspace } });
  const list = (station: string) => ({ id: 4, value: { days: [{ items: [{ station, session: data.session, title: data.title }] }] } });
  received(list("elsewhere"));
  assert(!seen.list);
  received(list(data.station));
  assert(seen.list && !seen.error);
  sent(start);
  assert(seen.error);
  for (const message of [{ ...start, params: { accounts: [] } }, { warmCore: true }, { ...start, params: { accounts: [{}] } }]) {
    const v = visit();
    v.sent(message);
    assert(v.seen.error);
  }
  for (const message of [answer, { ...answer, error: "failed" }, { id: 7, ok: null }]) {
    const v = visit();
    v.sent(start);
    if (message !== answer) v.received({ coreReady: true });
    v.received(message);
    assert(v.seen.error && !v.seen.migratedAt);
  }
});

test("a slow list holds the workspace, list and blank new chat across the deadline, then forwards each reply once", () => {
  const worker = new EventTarget(), received: unknown[] = [], seen = {};
  const pending = new Map(["workspaces", "workspace", "chats", "newChat"].map((topic, id) => [id, { topic }]));
  let now = 40;
  const release = runInNewContext(`(${holdList})(worker, seen, pending)`, {
    MessageEvent, worker, seen, pending, performance: { now: () => now },
  });
  worker.addEventListener("message", e => { assert(e instanceof MessageEvent); received.push(e.data); });
  const messages = [0, 1, 2, 3, 2].map(id => ({ id, value: {} }));
  const send = (m: unknown) => worker.dispatchEvent(new MessageEvent("message", { data: m }));
  messages.forEach(send);
  assert.deepEqual(received, [messages[0]]);
  now += 1000;
  assert.throws(release, /Missed/);
  now++;
  release();
  assert.deepEqual(received, messages);
  assert.throws(release, /Missed/);
  send(messages[2]);
  assert.equal(received.at(-1), messages[2]);
  assert.equal(received.length, 6);
});

test("a slow chat holds its address, then its messages with the new chat's reply, then its draft, and forwards each once", () => {
  const worker = new EventTarget(), received: unknown[] = [], seen = {};
  const pending = new Map(["chats", "link", "chat", "newChat", "composer"].map((topic, id) => [id, { topic }]));
  let now = 40;
  const release = runInNewContext(`(${holdChat})(worker, seen, pending)`, {
    MessageEvent, worker, seen, pending, performance: { now: () => now },
  });
  worker.addEventListener("message", e => { assert(e instanceof MessageEvent); received.push(e.data); });
  const [list, link, chat, fresh, draft] = [0, 1, 2, 3, 4].map(id => ({ id, value: {} }));
  const send = (m: unknown) => worker.dispatchEvent(new MessageEvent("message", { data: m }));
  assert.throws(() => release("link"), /Missed slow link/);
  [list, fresh, link].forEach(send);
  assert.deepEqual(received, [list]);
  now += 400;
  assert.throws(() => release("link"), /Missed slow link/);
  now++;
  release("link");
  assert.deepEqual(received, [list, link]);
  assert.throws(() => release("link"), /Missed slow link/);
  // The reply for the new chat does not count as the chat's.
  assert.throws(() => release("chat"), /Missed slow chat/);
  [chat, draft, chat].forEach(send);
  now += 401;
  release("chat");
  assert.deepEqual(received, [list, link, fresh, chat, chat]);
  assert.throws(() => release("chat"), /Missed slow chat/);
  release("composer");
  assert.deepEqual(received.slice(5), [draft]);
  [chat, draft].forEach(send);
  assert.equal(received.length, 8);
});

test("the offline server cannot serve chat history or an early cold module", async t => {
  const unexpected = Promise.withResolvers<Error>();
  const entries = ["/src/app/start.ts", "/src/core/worker.ts"];
  const files = new Map(entries.map(path => [path, ["text/javascript", "globalThis.__PROFILE_VISIT__"]]));
  const server = await serve(".", { files, inputs: { "core.cold.wasm": "cold" } });
  t.after(() => server.close());
  const state = server.startVisit("replay", "list", unexpected.resolve);
  assert.match(server.origin, /^https:\/\/127\.0\.0\.1:\d+$/);
  function request(url: URL | string, signal?: AbortSignal) {
    return new Promise<{ status: number | undefined; text: string }>((resolve, reject) => {
      get(url, { ca: server.cert, signal }, res => {
        let text = "";
        res.on("data", chunk => { text += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, text }));
      }).on("error", reject);
    });
  }
  assert.match(bundle.toString(), /--define:__APP_VERSION__=globalThis\.__PROFILE_VISIT__/);
  for (const path of entries) {
    const script = await request(server.origin + path);
    assert.equal(script.status, 200);
    assert.equal(runInNewContext(script.text), state.id);
  }
  const url = new URL("/threads/1/entries", server.origin);
  assert.equal((await request(url)).status, 503);
  const cold = server.origin + "/mbui/core.cold.wasm";
  const block = new AbortController();
  const blocked = request(cold, block.signal).catch(() => null);
  const error = await Promise.race([unexpected.promise, blocked]);
  block.abort();
  assert(error instanceof Error);
  assert.match(error.message, /Cold request before checkpoint/);
  assert.deepEqual(state.requests, ["core.cold.wasm"]);
  state.release = true;
  assert.equal((await request(cold)).text, "cold");
});

test("a late cold request from a closed page cannot affect the next visit on the same origin", async t => {
  const name = "stillfail_web.cold.wasm";
  const server = await serve(".", { files: new Map(), inputs: { [name]: "cold" } });
  t.after(() => server.close());
  const failures: Error[] = [];
  const fail = (error: Error) => failures.push(error);
  const first = server.startVisit("calibrate", "list", assert.fail);
  first.closed = true;
  const next = server.startVisit("calibrate", "list-slow", fail);
  assert.notEqual(first.id, next.id);
  const request = (id?: string) => new Promise<number | undefined>((resolve, reject) => {
    const url = new URL("/mbui/" + name, server.origin);
    if (id !== undefined) url.searchParams.set("b", id);
    get(url, { ca: server.cert }, res => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    }).on("error", reject);
  });
  assert.equal(await request(first.id), 410);
  assert.deepEqual(first.requests, []);
  assert.deepEqual(next.requests, []);
  assert.equal(failures.length, 0);
  assert.equal(await request("visit-missing"), 400);
  assert.deepEqual(failures.map(error => error.message), ["Unknown profile visit"]);
  assert.deepEqual(next.requests, []);
  // Both marked and unmarked requests from the active visit count during setup.
  assert.equal(await request(next.id), 200);
  assert.equal(await request(), 200);
  assert.equal(await request("profile"), 200);
  assert.deepEqual(next.requests, [name, name, name]);
  assert.equal(failures.length, 1);
  next.closed = true;
  assert.equal(await request(), 410);
  assert.deepEqual(next.requests, [name, name, name]);
  assert.equal(failures.length, 1);
});

test("both cold downloads must come from one real call each and must fill every slot", () => {
  const hot = ["core.hot.wasm", "stillfail_web.hot.wasm"];
  const cold = ["core.cold.wasm", "stillfail_web.cold.wasm"];
  const both = hot.concat(cold);
  const fresh = { slots: 3, attempts: [], links: 0, resumes: 0 };
  const linked = { slots: 3, attempts: [2], links: 1, resumes: 1, samePrimary: true, stale: 0 };
  checkTraffic(hot, [fresh, fresh], false);
  checkTraffic(both, [linked, linked], true);
  assert.throws(() => checkTraffic(hot, [fresh, { ...fresh, attempts: [2] }], false), /calls/);
  assert.throws(() => checkTraffic(both, [fresh, fresh], false), /requests/);
  assert.throws(() => checkTraffic([...both, cold[0]], [linked, linked], true), /requests/);
  assert.throws(() => checkTraffic(["core.wasm", hot[1]], [fresh, fresh], false), /requests/);
  for (const bad of [{ slots: 0 }, { attempts: [] }, { resumes: 0 }, { links: 2 }, { stale: 1 }, { samePrimary: false }]) {
    assert.throws(() => checkTraffic(both, [linked, { ...linked, ...bad }], true));
  }
});

test("a blocked demand cannot publish even a partially written set", async t => {
  const root = mkdtempSync(join(tmpdir(), "split-check-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await assert.rejects(publish(join(root, "release"), async (stage: string) => {
    writeFileSync(join(stage, "core.hot.wasm"), "partial");
    checkTraffic(["core.hot.wasm", "stillfail_web.hot.wasm", "core.cold.wasm"], [], false);
  }), /requests/);
  assert.deepEqual(readdirSync(root), []);
});
