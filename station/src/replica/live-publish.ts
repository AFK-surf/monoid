// A partial head and its successor each publish through their own fence.
import { bundleEligible } from "./bundle.ts";
import type { Catalog } from "./catalog.ts";
import { sfb1Seal, sfb1Open } from "./crypto.ts";
import { BATCH, type FileMeta, type Head, genMade } from "./format.ts";
import { importLegacyFile, liveExists, liveInventory, MissingLocalFile, sendLiveFile, verifyLegacyReuse } from "./live-files.ts";
import { LiveView, collectLiveRefs, liveKey, liveObjectsOf, type LiveHead } from "./live-roots.ts";
import { CHUNK_SOURCE_BATCH, LOCAL_SOURCE_BATCH, behind, type Known, type Levelled, type Own } from "./places.ts";
import { S3HttpError, type S3Client } from "./s3.ts";
import { withCatalogWriteLock } from "./catalog-access.ts";

export { CHUNK_SOURCE_BATCH, LOCAL_SOURCE_BATCH };

// The remaining heads keep their logs. Only this generation can repair a missing batch.
async function publishLogs(view: LiveView, own: Own, current: LiveHead | undefined,
    retained: Iterable<LiveHead>, hot: boolean) {
  const { cat, client, ws, origin } = view;
  const { gen, batches } = own.head;
  const logs = new Map<string, string>();
  if (hot && current) {
    for (const [i, batch] of batches.entries()) {
      if (current.head.batches[i] !== batch) break;
      logs.set(batch, current.logs.get(batch)!);
    }
  } else {
    const required = new Set<string>();
    for (const h of retained) for (const key of h.logs.values()) required.add(key);
    for (const batch of batches) {
      const key = current?.logs.get(batch);
      if (key) logs.set(batch, key);
    }
    const listed = required.size + logs.size > 1
      ? new Set(await client.listPrefix(cat.base + "/objects/log/")) : null;
    for (const key of required) {
      if (listed ? !listed.has(key) : !await liveExists(client, key)) throw new Error("Missing retained S3 copy log");
    }
    for (const [batch, key] of logs) {
      if (listed ? !listed.has(key) : !await liveExists(client, key)) logs.delete(batch);
    }
  }
  for (const batch of batches) {
    if (logs.has(batch)) continue;
    const key = cat.allocate("log");
    const ctx = { ws, origin, logicalPath: "log/" + gen + "/" + batch };
    await client.putObject(key, sfb1Seal(view.key, ctx, await own.batch(batch)));
    logs.set(batch, key);
  }
  return logs;
}

async function publish(view: LiveView, heads: Map<string, LiveHead>, own: Own, head: Head, retire: boolean, hot: boolean) {
  const { cat, client, ws, tag } = view;
  const before = collectLiveRefs(view, heads.values());
  const previous = liveObjectsOf(heads.values());
  const gen = head.gen;
  const first = !hot && !(await cat.entries("h:")).length;
  const current = heads.get(gen);
  heads.delete(gen);
  if (retire) for (const g of heads.keys()) {
    if (genMade(g) > genMade(gen)) continue;
    await cat.set("h:" + g, "-");
    await cat.set("g:" + g, null);
    heads.delete(g);
  }
  const logs = await publishLogs(view, own, current, heads.values(), hot);
  const key = cat.allocate("head");
  const s3Logs = head.batches.map(batch => liveKey(cat, "log", logs.get(batch)!).slice(-68, -4));
  const bytes = Buffer.from(JSON.stringify({ ...head, s3Logs }));
  await client.putObject(key, sfb1Seal(view.key, { ws, origin: tag, logicalPath: "head/" + gen }, bytes));
  if (first) {
    const hint = view.base + "origin.enc";
    const ctx = { ws, origin: tag, logicalPath: "origin" };
    try {
      await client.putConditional(hint, sfb1Seal(view.key, ctx, Buffer.from(head.origin)), null);
    } catch (e) {
      if (!(e instanceof S3HttpError && (e.status === 409 || e.status === 412))) throw e;
      if (!sfb1Open(view.key, ctx, await client.getObject(hint, 1024)).equals(Buffer.from(head.origin))) throw e;
    }
  }
  await cat.set("h:" + gen, key);
  await cat.set("g:" + gen, cat.ledger);
  heads.set(gen, { key, head, logs, legacy: false, chunks: new Set(Object.keys(head.transcriptFiles ?? {})), manifests: new Set() });
  const kept = liveObjectsOf(heads.values());
  for (const path of previous) if (!kept.has(path)) await cat.retire(path);
  const after = collectLiveRefs(view, heads.values());
  for (const old of before.legacy) {
    if (old.startsWith(view.base) && !after.legacy.has(old)) await cat.retireLegacy(old);
  }
  for (const hash of before.stored) {
    if (after.stored.has(hash)) continue;
    await cat.set("f:" + hash, null);
    await cat.releaseCas(hash);
  }
  for (const hash of after.stored) {
    if (!before.stored.has(hash)) await cat.set("f:" + hash, "1");
  }
  await cat.commit([]);
}

// A receipt belongs to one successful publication in this process. Consume it
// before any I/O. The next attempt after an error must rebuild the inventory.
type Receipt = { client: S3Client; pin: string; key: string; watermark: number };
const receipts = new WeakMap<Known, Receipt>();

async function previousHead(view: LiveView, head: Head, receipt: Receipt | undefined,
    watermark: number | null): Promise<LiveHead | undefined> {
  const { cat, client } = view;
  if (!receipt || receipt.client !== client || receipt.watermark !== watermark || cat.replayed ||
      cat.ws !== head.workspace || cat.origin !== head.origin || cat.owner !== head.origin || cat.revisionHash !== receipt.pin || head.partial || head.v !== 1 ||
      await cat.get("h:" + head.gen) !== receipt.key || await cat.get("g:" + head.gen) !== cat.ledger) return;
  // Reopen the exact authenticated head instead of caching a second manifest.
  return view.head(head.gen, liveKey(cat, "head", receipt.key));
}

function canAdvance(base: LiveHead, head: Head, tf: Record<string, number>): boolean {
  const old = base.head;
  if (old.partial || old.transcriptManifest || head.to <= old.to || head.chats < old.chats || head.messages < old.messages ||
      head.batches.length === 0 || head.batches.every((b, i) => old.batches[i] === b)) return false;
  for (const hash in old.files) if (head.files[hash] !== old.files[hash] || !old.fileMeta?.[hash]) return false;
  for (const hash in old.transcriptFiles) if (tf[hash] !== old.transcriptFiles[hash]) return false;
  return true;
}

export async function levelLive(client: S3Client, own: Own, open: () => Promise<Catalog>, retire: boolean,
    progress: (to: number) => void | Promise<void>, known: Known | null = null, watermark: number | null = 0, complete?: () => Promise<void>,
    signal?: AbortSignal): Promise<Levelled> {
  const receipt = known && known.gen === own.head.gen ? receipts.get(known) : undefined;
  if (known) receipts.delete(known);
  // All attachment records stay in the immutable log. Keep their index for
  // restore and preserve previously stored originals when uploads are disabled.
  const head = own.head.lightFiles ? { ...own.head, files: { ...own.head.files, ...own.head.lightFiles } } : own.head;
  const originals = client.target.includeAttachments !== false;
  const { workspace: ws, origin, gen } = head;
  if (new Set(head.batches).size !== head.batches.length || head.batches.some(b => !BATCH.test(b))) {
    throw new Error("Invalid S3 copy batches");
  }
  const tf = !client.target.includeTranscripts ? {} : head.transcriptManifest ? await own.loadTranscriptFiles!() : head.transcriptFiles ?? {};
  const files = Object.keys(head.files);
  // (one file both an attachment and a chunk is one length, or it is not that chunk: one kept from before too)
  if (files.some((hash) => Object.hasOwn(tf, hash) && head.files[hash] !== tf[hash])) throw new Error("Missing local transcript chunk");
  for (let pass = 0; ; pass++) {
    // One writer of this fence at a time here (cloud-archive.ts seals into the same catalog), let go before
    // `progress` and `complete` (which retires a former root under its own fence).
    const done = await withCatalogWriteLock(client.target, ws, origin, () => levelPass(pass), signal);
    if (done === "again") continue;
    if (done.behind) return { behind: true };
    const { cat, heads, missing, partial, single } = done;
    if (partial) {
      await progress(head.to);
      continue;
    }
    const next: Known = {
      gen, to: head.to, made: head.made, files: new Set(), batches: new Set(), others: new Set(), hasOlderGens: heads.size > 1,
    };
    if (single && !retire && !missing && !head.partial && !cat.replayed && watermark !== null && cat.committedHash && cat.owner === origin) {
      receipts.set(next, { client, pin: cat.committedHash, key: heads.get(gen)!.key, watermark });
    }
    if (!missing && !head.partial) await complete?.();
    return { behind: false, missing, to: head.to, known: next };
  }

  type Pass = "again" | { behind: true } |
    { behind: false; cat: Catalog; heads: Map<string, LiveHead>; missing: number; partial: boolean; single: boolean };
  async function levelPass(pass: number): Promise<Pass> {
    const cat = await open();
    // (the lock is this fence's: a catalog of another workspace or origin is not under it)
    if (cat.ws !== ws || cat.origin !== origin) throw new Error("Invalid live backup workspace");
    const view = new LiveView(client, ws, origin, cat);
    const previous = !retire && !pass ? await previousHead(view, head, receipt, watermark) : undefined;
    const base = previous && canAdvance(previous, head, tf) ? previous : undefined;
    const heads = base ? new Map([[gen, base]]) : await view.all(previous);
    const single = heads.size === 0 || (heads.size === 1 && heads.get(gen)?.legacy === false);
    const current = heads.get(gen)?.head;
    const gens = Array.from(heads.values(), ({ head }) => ({ gen: head.gen, head, batches: head.batches }));
    if (behind(head, { gens, files: [] }) || (current && current.to > head.to) || await cat.get("h:" + gen) === "-") return { behind: true };
    if (current?.to === head.to && (JSON.stringify(current.batches) !== JSON.stringify(head.batches) ||
        Object.keys(current.files).some((hash) => head.files[hash] !== current.files[hash]))) throw new Error("Conflicting S3 copy head");
    const chunks = Object.keys(tf).filter((h) => !Object.hasOwn(head.files, h));
    const wanted = new Set(chunks);
    // A deletion can roll the generation. Keep stored originals still named by
    // the new log even when this target no longer uploads them.
    const previousMeta = originals ? current?.fileMeta ?? {} : { ...current?.fileMeta };
    if (!originals) for (const prior of heads.values()) {
      if (prior.legacy || prior.head.gen === gen) continue;
      for (const hash in prior.head.fileMeta) {
        if (Object.hasOwn(head.files, hash)) previousMeta[hash] ??= prior.head.fileMeta[hash]!;
      }
    }
    for (const hash of files) wanted.add(previousMeta[hash]?.storedSha256 ?? hash);
    const held = base && originals ? collectLiveRefs(view, [base]).stored : new Set<string>();
    for (const hash of held) wanted.delete(hash);
    const legacy = base ? [] : [...heads.values()].filter(h => h.legacy);
    const inventory = await liveInventory(view, wanted);
    if (legacy.length) inventory.written = new Set();
    for (const hash of held) inventory.present.add(hash);
    const meta: Record<string, FileMeta> = {};
    const need = files.filter((hash) => {
      if (!originals && !Object.hasOwn(head.lightFiles ?? {},hash) && !Object.hasOwn(tf,hash)) {
        const stored = previousMeta[hash];
        if (stored && stored.origSize === head.files[hash] && inventory.present.has(stored.storedSha256)) meta[hash] = stored;
        return false;
      }
      const m = current?.fileMeta?.[hash];
      if (!m || m.origSize !== head.files[hash] || !inventory.present.has(m.storedSha256)) return true;
      meta[hash] = m;
      return false;
    });
    const pending = chunks.filter((hash) => !inventory.present.has(hash));
    const partial = !pass && !!pending.length && !current;
    // An attachment that is also a transcript chunk can come from the chunk cache: asked for like the chunks.
    const shared = need.filter((hash) => Object.hasOwn(tf, hash));
    const local = need.filter((hash) => !Object.hasOwn(tf, hash));
    const paths = new Map<string, string>();
    const remake = (hash: string) => async () => (await own.sources([hash])).get(hash);
    if (base && need.length) cat.trackUnpublished();
    let missing = 0;
    let localAt = 0;
    let sharedAt = 0;
    for (const hash of need) {
      const chunk = Object.hasOwn(tf, hash);
      if (chunk) {
        if (sharedAt++ % CHUNK_SOURCE_BATCH === 0) {
          for (const [h, p] of await own.sources(shared.slice(sharedAt - 1, sharedAt - 1 + CHUNK_SOURCE_BATCH))) paths.set(h, p);
        }
      } else if (localAt++ % LOCAL_SOURCE_BATCH === 0) {
        for (const [h, p] of await own.sources(local.slice(localAt - 1, localAt - 1 + LOCAL_SOURCE_BATCH))) paths.set(h, p);
      }
      const path = paths.get(hash);
      const size = head.files[hash]!;
      if (path) {
        try {
          meta[hash] = await sendLiveFile(view, inventory, path, hash, size, true, false, chunk ? remake(hash) : undefined);
          continue;
        } catch (e) {
          if (!(e instanceof MissingLocalFile)) throw e;
          if (Object.hasOwn(tf, hash)) throw e.cause;
        }
      } else if (Object.hasOwn(tf, hash)) throw new Error("Missing local transcript chunk");
      const imported = await importLegacyFile(view, inventory, legacy, hash, size);
      if (imported) meta[hash] = imported;
      else missing++;
    }
    // A missing attachment invalidates the receipt. Recheck the entire inventory once.
    if (base && missing) {
      await cat.discardUnpublished();
      return "again";
    }
    if (inventory.written) await verifyLegacyReuse(view, legacy, meta, inventory.written);
    if (!partial) {
      // An attachment can supply a pending stored hash. Keep a lone new chunk in its own object.
      let small = 0;
      for (const hash of pending) {
        if (inventory.present.has(hash) || !bundleEligible(tf[hash]!)) continue;
        if (++small === 2) break;
      }
      for (let i = 0; i < pending.length; i += CHUNK_SOURCE_BATCH) {
        const batch = pending.slice(i, i + CHUNK_SOURCE_BATCH).filter((hash) => !inventory.present.has(hash));
        if (!batch.length) continue;
        const found = await own.sources(batch);
        for (const hash of batch) {
          if (inventory.present.has(hash)) continue;
          const path = found.get(hash);
          if (!path) throw new Error("Missing local transcript chunk");
          await sendLiveFile(view, inventory, path, hash, tf[hash]!, false, small >= 2, remake(hash));
        }
      }
    }
    const transcriptFiles: Record<string, number> = {};
    for (const hash in tf) if (inventory.present.has(hash) || meta[hash]) transcriptFiles[hash] = tf[hash]!;
    const { transcriptManifest: _, ...rest } = head;
    const wire: Head = { ...rest, fileMeta: meta, transcriptFiles, ...(partial ? { partial: true } : {}) };
    await publish(view, heads, own, wire, retire && !partial && !missing && !head.partial, !!base);
    return { behind: false, cat, heads, missing, partial, single };
  }
}
