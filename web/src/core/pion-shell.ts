// Only persistent opens can suspend a SQL ask. Statements and memory opens stay synchronous.
// Storage and network completion frames may arrive after the call returns.
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { checkShutdown } from "./pion-directory.ts";
import type { LoadIroh } from "./pion-iroh.ts";
import { pionNetwork } from "./pion-network.ts";
import type { PendingStorage, PionMemory } from "./pion-host.ts";
import { unpackZstd, ZstdStream } from "./pion-zstd.ts";

type Value = number | string | null | Uint8Array;
type Budget = { steps?: number; ms?: number; yield?: boolean };
type Within<T> = { done: T } | { preempted: unknown } | { refused: string };
type Meter = {
  readonly totalCalls: number;
  readonly totalUs: number;
  turn(sinceMs: number): unknown;
  table(take: boolean): unknown;
};
export type Database = {
  beginStep(budget: Budget): Within<null>;
  endStep(commit: boolean): { steps: number } | { preempted: unknown };
  readonly stepPreempted: unknown;
  execWithin(budget: Budget, sql: string): Within<void>;
  exec(sql: string): void;
  run(sql: string, params: Value[]): number;
  all(sql: string, params: Value[]): Value[][];
  runWithin(budget: Budget, sql: string, params: Value[]): Within<number>;
  allWithin(budget: Budget, sql: string, params: Value[]): Within<Value[][]>;
  inTransaction(): boolean;
  close(): void;
};
type Result<T> = T | Promise<T>;
type Storage = {
  get(key: string): Result<Uint8Array | undefined>;
  set(key: string, data: Uint8Array): Result<void>;
  delete(key: string): Result<void>;
};
type Args = Record<string, unknown>;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

function param(v: unknown): Value {
  if (v === null || typeof v === "number" || typeof v === "string") return v;
  if (typeof v === "boolean") return Number(v);
  if (Array.isArray(v)) return Uint8Array.from(v);
  return JSON.stringify(v);
}

function string(v: unknown) {
  if (typeof v !== "string") throw new Error("Expected a string");
  return v;
}

function decodeHex(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) throw new Error("Invalid hex string");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function encodeHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i]!.toString(16).padStart(2, "0");
  return out;
}

function mldsa87Seed(raw: unknown): Uint8Array {
  const bytes = decodeHex(string(raw));
  if (bytes.length !== 32) throw new Error("seed must be 32 bytes in hex");
  return bytes;
}

function mlkem768Seed(raw: unknown): Uint8Array {
  const bytes = decodeHex(string(raw));
  if (bytes.length !== 64) throw new Error("seed must be 64 bytes in hex");
  return bytes;
}

function isValidMlKem768Ek(ek: Uint8Array): boolean {
  if (ek.length !== 1184) return false;
  for (let i = 0; i < 1152; i += 3) {
    const b0 = ek[i]!;
    const b1 = ek[i + 1]!;
    const b2 = ek[i + 2]!;
    const c0 = b0 | ((b1 & 0x0f) << 8);
    const c1 = (b1 >> 4) | (b2 << 4);
    if (c0 >= 3329 || c1 >= 3329) return false;
  }
  return true;
}

function message(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

// shell_pion.c bsh_frame: an empty byte payload is different from no payload.
function frame(id: bigint, text: string, bytes?: Uint8Array, failed = false) {
  const data = encoder.encode(text);
  const answer = new Uint8Array(13 + data.length + (bytes?.length ?? 0));
  const header = new DataView(answer.buffer);
  header.setBigUint64(0, id, true);
  header.setUint8(8, failed ? 2 : bytes ? 1 : 0);
  header.setUint32(9, data.length, true);
  answer.set(data, 13);
  if (bytes) answer.set(bytes, 13 + data.length);
  return answer;
}

async function verifiedFrame(id: bigint, value: Uint8Array, sha256: string, subtle: SubtleCrypto) {
  // The storage view can change or detach while WebCrypto runs. Reply with exactly what we hash.
  const bytes = new Uint8Array(value);
  let digest: ArrayBuffer;
  try {
    digest = await subtle.digest("SHA-256", bytes);
  } catch {
    return frame(id, "{}", bytes);
  }
  const actual = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
  return actual === sha256 ? frame(id, '{"verified":true}', bytes) : frame(id, '{"damaged":true}');
}

export type PionShellOptions = {
  loadIroh?: LoadIroh;
  deleteDatabase?: (mem: PionMemory, dir: string, name: string) => void;
};

export function pionShell(
  mem: PionMemory,
  dir: string,
  storage: Storage,
  open: (name: string) => Result<Database>,
  meter: Meter,
  wake: () => void,
  pendingStorage?: PendingStorage,
  options?: PionShellOptions,
) {
  const { loadIroh, deleteDatabase } = options ?? {};
  let started = false;
  let generation = 0;
  const network = pionNetwork(frame, loadIroh);
  let waitingForAnswer: (() => void) | undefined;
  let next = 0;
  const dbs = new Map<number, { name: string; db: Database }>();
  const zstdStreams = new Map<number, ZstdStream>();
  const failedCloses = new Set<string>();
  let opening = false;
  const answers: { bytes: Uint8Array; call: Promise<unknown> | undefined }[] = [];
  // A timer deadline of -1 says nothing about shell replies. Wake once off the Wasm stack,
  // clearing the ticket first so a reply made during the wake gets its own turn (core_pion.c).
  // Stopping invalidates the ticket, even if this same instance starts again on the same stack.
  let pending: symbol | undefined;
  function notify() {
    if (!started || pending) return;
    const ticket = pending = Symbol();
    queueMicrotask(() => {
      if (pending !== ticket) return;
      pending = undefined;
      wake();
    });
  }
  function take(out: bigint) {
    const answer = answers.shift();
    const ptr = mem.answer(answer?.bytes, out);
    if (answer?.call) pendingStorage?.delivered(answer.call);
    return ptr;
  }
  function enqueue(bytes: Uint8Array, call?: Promise<unknown>) {
    answers.push({ bytes, call });
    waitingForAnswer?.();
    notify();
  }

  let waiting = 0n;
  function queued() {
    if (!waiting) throw new Error("Missing Pion queue counter");
    const bytes = mem.view(waiting, 8n);
    return new DataView(bytes.buffer, bytes.byteOffset, 8).getBigInt64(0, true);
  }
  function ask(op: string, text: string) {
    if (!started) throw new Error("the shell is not started");
    if (op === "fetch.cancel") return { value: network.cancel(text) };
    const args: Args = JSON.parse(text);
    if (op === "tap.opus" || op === "istream.datagrams" || op.startsWith("iroh.") || op.startsWith("conn.")) {
      return { value: network.ask(op, args) };
    }
    if (op === "crypto.mldsa87Keygen") {
      const seed = args.seed == null ? crypto.getRandomValues(new Uint8Array(32)) : mldsa87Seed(args.seed);
      const { publicKey, secretKey } = ml_dsa87.keygen(seed);
      try {
        return { value: { seed: encodeHex(seed), publicKey: encodeHex(publicKey) } };
      } finally {
        secretKey.fill(0);
        seed.fill(0);
      }
    }
    if (op === "crypto.mldsa87Sign") {
      const seed = mldsa87Seed(args.seed);
      const message = decodeHex(string(args.message));
      const { secretKey } = ml_dsa87.keygen(seed);
      try {
        const signature = ml_dsa87.sign(message, secretKey);
        return { value: { signature: encodeHex(signature) } };
      } finally {
        secretKey.fill(0);
        seed.fill(0);
      }
    }
    if (op === "crypto.mldsa87Verify") {
      const message = decodeHex(string(args.message));
      let ok = false;
      try {
        const publicKey = decodeHex(string(args.publicKey));
        const signature = decodeHex(string(args.signature));
        ok = publicKey.length === 2592 && signature.length === 4627 && ml_dsa87.verify(signature, message, publicKey);
      } catch {
        ok = false;
      }
      return { value: { ok } };
    }
    if (op === "crypto.mlkem768Public") {
      const seed = mlkem768Seed(args.seed);
      const { publicKey, secretKey } = ml_kem768.keygen(seed);
      secretKey.fill(0);
      seed.fill(0);
      return { value: { publicKey: encodeHex(publicKey) } };
    }
    if (op === "crypto.mlkem768ValidatePublic") {
      let ok = false;
      try {
        ok = isValidMlKem768Ek(decodeHex(string(args.publicKey)));
      } catch {
        ok = false;
      }
      return { value: { ok } };
    }
    if (op === "crypto.mlkem768Encapsulate") {
      const publicKey = decodeHex(string(args.publicKey));
      if (!isValidMlKem768Ek(publicKey)) throw new Error("publicKey must be 1184 bytes in hex");
      const coins = typeof args.coins === "string" ? decodeHex(args.coins) : undefined;
      if (coins !== undefined && coins.length !== 32) throw new Error("coins must be 32 bytes in hex");
      const { cipherText, sharedSecret } = coins ? ml_kem768.encapsulate(publicKey, coins) : ml_kem768.encapsulate(publicKey);
      try {
        return { value: { ciphertext: encodeHex(cipherText), sharedSecret: encodeHex(sharedSecret) } };
      } finally {
        sharedSecret.fill(0);
        coins?.fill(0);
      }
    }
    if (op === "crypto.mlkem768Decapsulate") {
      const seed = mlkem768Seed(args.seed);
      const ciphertext = decodeHex(string(args.ciphertext));
      if (ciphertext.length !== 1088) throw new Error("ciphertext must be 1088 bytes in hex");
      const { secretKey } = ml_kem768.keygen(seed);
      let sharedSecret: Uint8Array | undefined;
      try {
        sharedSecret = ml_kem768.decapsulate(ciphertext, secretKey);
        return { value: { sharedSecret: encodeHex(sharedSecret) } };
      } finally {
        sharedSecret?.fill(0);
        secretKey.fill(0);
        seed.fill(0);
      }
    }
    if (op === "sql.total") return { value: { calls: meter.totalCalls, us: meter.totalUs } };
    if (op === "sql.turn") return { value: meter.turn(performance.now() - Number(args.ms ?? 0)) };
    if (op === "sql.meter") {
      if ("strict" in args || "waiting" in args) throw new Error("Unsupported SQL meter test controls");
      return { value: meter.table(args.take === true) };
    }
    if (op === "sql.open" || op === "sql.delete") {
      if (op === "sql.delete" && !deleteDatabase) throw new Error("no operation sql.delete");
      const name = string(args.name);
      if (opening) throw new Error("Database open in progress");
      // SAH pool files have one writer. Keep the original handle until the core closes it.
      if (name !== ":memory:") {
        if (failedCloses.has(name)) throw new Error("Database close failed");
        for (const entry of dbs.values()) {
          if (entry.name === name) throw new Error("Database already open");
        }
      }
      if (op === "sql.delete") {
        deleteDatabase!(mem, dir, name);
        return { value: null };
      }
      function keep(db: Database) {
        dbs.set(++next, { name, db });
        return { value: { id: next } };
      }
      const result = open(name);
      if (!(result instanceof Promise)) return keep(result);
      if (!mem.suspending) {
        void result.then(db => db.close(), () => {});
        throw new Error("Asynchronous database opens require JSPI");
      }
      const ticket = generation;
      opening = true;
      return result.then(db => {
        if (ticket !== generation) {
          db.close();
          return;
        }
        opening = false;
        return keep(db);
      }, error => {
        if (ticket === generation) opening = false;
        throw error;
      });
    }
    if (op === "sql.all.bin") throw new Error("no operation sql.all.bin");
    const id = args.id;
    if (typeof id !== "number" || !dbs.has(id)) throw new Error("Invalid database handle");
    const { db, name } = dbs.get(id)!;
    if (op === "sql.close") {
      dbs.delete(id);
      try { db.close() } catch (error) {
        if (deleteDatabase) failedCloses.add(name);
        throw error;
      }
      return { value: null };
    }
    if (op === "sql.inTransaction") return { value: db.inTransaction() };
    const budget = args.budget as Budget | undefined;
    if (op === "sql.begin") {
      const begun = db.beginStep(budget ?? {});
      return "done" in begun ? { value: null } : begun;
    }
    if (op === "sql.end") return { value: db.endStep(args.commit === true) };
    if (db.stepPreempted) return { preempted: db.stepPreempted };
    try {
      return statement(db, op, args, budget);
    } catch (e) {
      if (db.stepPreempted) return { preempted: db.stepPreempted };
      throw e;
    }
  }

  function statement(db: Database, op: string, args: Args, budget: Budget | undefined) {
    const sql = string(args.sql);
    const params = Array.isArray(args.params) ? args.params.map(param) : [];
    switch (op) {
      case "sql.exec": {
        const result = budget ? db.execWithin(budget, sql) : { done: db.exec(sql) };
        return "done" in result ? { value: null } : result;
      }
      case "sql.run": {
        if (!budget) return { value: db.run(sql, params) };
        const result = db.runWithin(budget, sql, params);
        return "done" in result ? { value: result.done } : result;
      }
      case "sql.all": {
        const result = budget ? db.allWithin(budget, sql, params) : { done: db.all(sql, params) };
        if (!("done" in result)) return result;
        return { value: result.done.map(row => row.map(v => v instanceof Uint8Array ? [...v] : v)) };
      }
      default: throw new Error("no operation " + op);
    }
  }
  function complete<T>(value: Result<T>, encode: (result: T) => Result<Uint8Array>) {
    return value instanceof Promise ? value.then(encode) : encode(value);
  }
  function call(id: bigint, op: string, args: Args, payload: Uint8Array<ArrayBuffer> | undefined) {
    if (!started) throw new Error("the shell is not started");
    if (op.startsWith("iroh.") || op.startsWith("conn.") || op.startsWith("istream.")) {
      return network.iroh(id, op, args, payload);
    }
    switch (op) {
      case "ws.open":
      case "ws.next":
      case "ws.send":
      case "ws.close":
      case "fetch":
      case "stream.open":
      case "stream.read":
      case "stream.close":
        return network.call(id, op, args, payload);
      case "storage.get": {
        const { sha256 } = args;
        return complete(storage.get(string(args.key)), value => {
          if (value === undefined) return frame(id, '{"none":true}');
          if (typeof sha256 === "string" && /^[0-9a-f]{64}$/.test(sha256)) {
            const subtle = globalThis.crypto?.subtle;
            if (typeof subtle?.digest === "function") return verifiedFrame(id, value, sha256, subtle);
          }
          return frame(id, "{}", value);
        });
      }
      case "storage.set":
        return complete(storage.set(string(args.key), payload ?? new Uint8Array()), () => frame(id, "{}"));
      case "storage.delete":
        return complete(storage.delete(string(args.key)), () => frame(id, "{}"));
      case "zstd.unpack": {
        const most = args.most;
        if (typeof most !== "number" || !Number.isSafeInteger(most) || most < 0) throw new Error("most is required");
        const bytes = unpackZstd(payload ?? new Uint8Array(0), most);
        return frame(id, "{}", bytes);
      }
      case "zstd.open": {
        const handle = ++next;
        zstdStreams.set(handle, new ZstdStream());
        return frame(id, JSON.stringify({ id: handle }));
      }
      case "zstd.push": {
        const handle = args.id;
        if (typeof handle !== "number" || !zstdStreams.has(handle)) throw new Error("no handle " + String(handle));
        const most = args.most === undefined ? Number.MAX_SAFE_INTEGER : args.most;
        if (typeof most !== "number" || !Number.isSafeInteger(most) || most < 0) throw new Error("invalid zstd output limit");
        const { bytes, whole } = zstdStreams.get(handle)!.push(payload ?? new Uint8Array(0), most);
        return frame(id, JSON.stringify({ whole }), bytes);
      }
      case "zstd.close": {
        const handle = args.id;
        if (typeof handle !== "number" || !Number.isSafeInteger(handle)) throw new Error("missing id");
        zstdStreams.delete(handle);
        return frame(id, "{}");
      }
      default: throw new Error("no operation " + op);
    }
  }
  function reject(id: bigint, reason: string, call?: Promise<unknown>) {
    enqueue(frame(id, reason, undefined, true), call);
  }
  // Both the Wasm import and the lock owner's fallback retire this shell.
  function shutdown() {
    if (!started) return;
    started = false;
    generation++;
    waitingForAnswer?.();
    pending = undefined;
    waiting = 0n;
    answers.length = 0;
    zstdStreams.clear();
    network.shutdown();
    opening = false;
    const errors: unknown[] = [];
    for (const [id, { db }] of dbs) {
      dbs.delete(id);
      try { db.close() } catch (e) { errors.push(e) }
    }
    checkShutdown(errors);
  }
  const imports = {
    bsh_start(path: bigint) {
      if (started || !dir || mem.cstr(path) !== dir) return 0;
      started = true;
      return 1;
    },
    bsh_stop: shutdown,
    bsh_set_waiting(word: bigint) {
      if (word) mem.view(word, 8n);
      waiting = word;
    },
    mb_core_queued: queued,
    bsh_now: () => BigInt(Math.floor(performance.now())),
    bsh_random(n: number) {
      if (n <= 0) return 0n;
      const ptr = mem.alloc(BigInt(n));
      const bytes = mem.view(ptr, BigInt(n));
      for (let i = 0; i < n; i += 65536) crypto.getRandomValues(bytes.subarray(i, i + 65536));
      return ptr;
    },
    bsh_free: mem.free,
    bsh_ask(op: bigint, json: bigint, len: bigint, out: bigint) {
      const name = mem.cstr(op);
      const text = decoder.decode(mem.view(json, len));
      const ticket = generation;
      // Do not retain a view into Wasm across reserve(). A stopped shell no longer owns out.
      const answer = (reply: unknown) => ticket === generation
        ? mem.answer(encoder.encode(JSON.stringify(reply)), out) : 0n;
      const failed = (error: unknown) => answer({ error: message(error) });
      let reply;
      try {
        reply = ask(name, text);
      } catch (error) {
        return failed(error);
      }
      return reply instanceof Promise ? reply.then(answer, failed) : answer(reply);
    },
    bsh_call(id: bigint, op: bigint, json: bigint, len: bigint, ptr: bigint, size: bigint, has: number) {
      const name = mem.cstr(op);
      const text = decoder.decode(mem.view(json, len));
      const payload = has ? mem.view(ptr, size).slice() : undefined;
      try {
        const ticket = generation;
        const result = call(id, name, JSON.parse(text), payload);
        if (result instanceof Promise) {
          const stored = name.startsWith("storage.") ? result : undefined;
          if (stored) pendingStorage?.issued(stored);
          result.then(
            answer => { if (ticket === generation) enqueue(answer, stored) },
            error => { if (ticket === generation) reject(id, message(error), stored) },
          );
        } else enqueue(result);
      } catch (e) {
        reject(id, message(e));
      }
    },
    bsh_wait(ms: bigint, out: bigint) {
      if (answers.length || ms === 0n) return take(out);
      if (!pendingStorage || ms < 0n) throw new Error("A worker cannot block for a pending shell reply");
      if (waitingForAnswer) throw new Error("Concurrent shell wait");
      const ticket = generation;
      return new Promise<bigint>((resolve, rejectWait) => {
        const timer = setTimeout(finish, Number(ms));
        waitingForAnswer = finish;
        function finish() {
          clearTimeout(timer);
          waitingForAnswer = undefined;
          try {
            // Memory may have grown while suspended. Never touch a prior generation's output.
            resolve(ticket === generation ? take(out) : 0n);
          } catch (e) {
            rejectWait(e);
          }
        }
      });
    },
  };
  return { imports, reject, notify, shutdown };
}
