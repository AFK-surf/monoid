// The releases bucket (RELEASES, R2 on Cloudflare) of a self-hosted cloud: a directory on disk (FILES), bound to the API
// as the part of R2Bucket it uses (src/releases.ts ReleaseBucket, src/icons.ts IconBucket, src/move.ts): head, get with
// a range, list, put. What the operator serves (station releases, the apps' feeds, changelog.json) is put in that
// directory as files under the keys scripts/release.sh would put them at; icons the API puts land beside them.
import { WorkerEntrypoint } from "cloudflare:workers";

export type ReleasesEnv = { FILES: Fetcher };

/** A key as the bucket's: segments of letters, digits and ._-, none a dot's alone. */
export const validKey = (key: string) => /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(key) && !key.split("/").some((s) => /^\.+$/.test(s) || s.startsWith("."));

/** A response's content-length when the disk sent a valid non-negative integer, else null. */
const sizeOf = (answer: Response): number | null => {
  const raw = answer.headers.get("content-length");
  if (raw === null || !/^\d+$/.test(raw.trim())) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
};

/** An object's etag: of its size and when it was written (what the disk says of it), quoted as R2's httpEtag is. */
const etagOf = (answer: Response) => `"${(sizeOf(answer) ?? 0).toString(16)}-${Date.parse(answer.headers.get("last-modified") ?? "") || 0}"`;

/** Whether a storage response status is transient and must throw so retryRead retries instead of returning 404. */
const transientStatus = (status: number) => status >= 500 || status === 408 || status === 429;

const emptyStream = () => new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } });

type ListPage =
  | { objects: { key: string }[]; truncated: true; cursor: string; delimitedPrefixes: string[] }
  | { objects: { key: string }[]; truncated: false; delimitedPrefixes: string[] };

const emptyList = (): ListPage => ({ objects: [], truncated: false, delimitedPrefixes: [] });

export class Releases extends WorkerEntrypoint<ReleasesEnv> {
  async #ask(key: string, method: "GET" | "HEAD"): Promise<Response | null> {
    if (!validKey(key)) return null;
    const answer = await this.env.FILES.fetch(new Request(`http://files/${key}`, { method }));
    if (transientStatus(answer.status)) {
      await answer.body?.cancel();
      throw new Error(`${method.toLowerCase()} ${key}: ${answer.status}`);
    }
    if (!answer.ok || (answer.headers.get("content-type")?.startsWith("application/json") && !key.endsWith(".json"))) {
      await answer.body?.cancel();
      return null;
    }
    return answer;
  }

  async head(key: string): Promise<{ size: number; httpEtag: string } | null> {
    const answer = await this.#ask(key, "HEAD");
    if (!answer) return null;
    await answer.body?.cancel();
    return { size: sizeOf(answer) ?? 0, httpEtag: etagOf(answer) };
  }

  async get(key: string, options?: { range?: { offset: number; length: number } }): Promise<{ body: ReadableStream<Uint8Array>; size: number; httpEtag: string } | null> {
    const answer = await this.#ask(key, "GET");
    if (!answer) return null;
    const total = sizeOf(answer);
    const size = total ?? 0, httpEtag = etagOf(answer);
    const body = answer.body ?? emptyStream();
    const range = options?.range;
    if (!range) return { body, size, httpEtag };
    // (the disk takes no ranges: the bytes before the range are read past, those after not read)
    const rawOffset = Number.isFinite(range.offset) ? Math.max(0, Math.floor(range.offset)) : 0;
    const rawLength = Number.isFinite(range.length) ? Math.max(0, Math.floor(range.length)) : 0;
    const start = total !== null ? Math.min(rawOffset, total) : rawOffset;
    const end = total !== null ? Math.min(start + rawLength, total) : start + rawLength;
    if (start >= end) {
      await answer.body?.cancel();
      return { body: emptyStream(), size: 0, httpEtag };
    }
    const reader = body.getReader();
    let at = 0;
    const sliced = new ReadableStream<Uint8Array>({
      async pull(controller) {
        while (at < end) {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          const from = Math.max(start - at, 0), to = Math.min(end - at, value.length);
          at += value.length;
          if (from < to) {
            controller.enqueue(value.subarray(from, to));
            if (at >= end) {
              controller.close();
              await reader.cancel().catch(() => {});
            }
            return;
          }
        }
        controller.close();
        await reader.cancel().catch(() => {});
      },
      async cancel(reason) {
        await reader.cancel(reason).catch(() => {});
      },
    });
    return { body: sliced, size: end - start, httpEtag };
  }

  async list(options?: { prefix?: string; limit?: number; cursor?: string }): Promise<ListPage> {
    const prefix = options?.prefix ?? "";
    const cursor = options?.cursor;
    const rawLimit = options?.limit;
    const limit = rawLimit === undefined ? 1000 : Number.isFinite(rawLimit) ? Math.max(1, Math.min(1000, Math.floor(rawLimit))) : 1000;
    let rootDir = "";
    if (prefix.endsWith("/")) {
      const dir = prefix.slice(0, -1);
      if (!validKey(dir)) return emptyList();
      rootDir = dir;
    } else if (prefix !== "") {
      const slash = prefix.lastIndexOf("/");
      const dir = slash === -1 ? "" : prefix.slice(0, slash);
      const tail = slash === -1 ? prefix : prefix.slice(slash + 1);
      if ((dir !== "" && !validKey(dir)) || tail.startsWith(".") || !/^[A-Za-z0-9._-]*$/.test(tail)) return emptyList();
      rootDir = dir;
    }

    const keys: string[] = [];
    const seen = new Set<string>();
    const walk = async (dir: string): Promise<void> => {
      if (seen.has(dir)) return;
      seen.add(dir);
      const url = dir ? `http://files/${dir}/` : "http://files/";
      const answer = await this.env.FILES.fetch(new Request(url, { method: "GET" }));
      if (transientStatus(answer.status)) {
        await answer.body?.cancel();
        throw new Error(`list ${dir || "/"}: ${answer.status}`);
      }
      if (!answer.ok || !answer.headers.get("content-type")?.startsWith("application/json")) {
        await answer.body?.cancel();
        return;
      }
      let entries: unknown;
      try {
        entries = await answer.json();
      } catch {
        throw new Error(`list ${dir || "/"}: invalid listing`);
      }
      if (!Array.isArray(entries)) return;
      for (const entry of entries) {
        if (!entry || typeof entry !== "object") continue;
        const name = (entry as { name?: unknown }).name;
        const type = (entry as { type?: unknown }).type;
        if (typeof name !== "string" || !name || name.includes("/")) continue;
        const key = dir ? `${dir}/${name}` : name;
        if (!validKey(key)) continue;
        if (type === "file") {
          if (key.startsWith(prefix)) keys.push(key);
        } else if (type === "directory" && (key.startsWith(prefix) || prefix.startsWith(`${key}/`))) {
          await walk(key);
        }
      }
    };

    await walk(rootDir);
    keys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const rest = cursor !== undefined ? keys.filter((k) => k > cursor) : keys;
    const page = rest.slice(0, limit);
    const objects = page.map((key) => ({ key }));
    if (rest.length > limit) {
      return { objects, truncated: true, cursor: page[page.length - 1]!, delimitedPrefixes: [] };
    }
    return { objects, truncated: false, delimitedPrefixes: [] };
  }

  async put(key: string, value: Uint8Array | ArrayBuffer | string): Promise<{ key: string } | null> {
    if (!validKey(key)) throw new Error("invalid_key");
    const answer = await this.env.FILES.fetch(new Request(`http://files/${key}`, { method: "PUT", body: value }));
    await answer.body?.cancel();
    if (!answer.ok) throw new Error(`put ${key}: ${answer.status}`);
    return { key };
  }
}

export default { fetch: () => new Response("Not found", { status: 404 }) } satisfies ExportedHandler<ReleasesEnv>;
