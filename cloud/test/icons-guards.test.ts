import assert from "node:assert/strict";
import test from "node:test";
import type { Env } from "../src/env.ts";
import { iconUrl, isIconUrl, keptIcon, serveIcon, type IconBucket } from "../src/icons.ts";

interface StoredObject {
  bytes: Uint8Array;
  contentType: string;
  cacheControl: string;
  httpEtag?: string;
}

function makeEnv(opts: { origin?: string; omitEtag?: boolean } = {}) {
  const stored = new Map<string, StoredObject>();
  const bucket: IconBucket = {
    async put(key, value, options) {
      stored.set(key, {
        bytes: value.slice(),
        contentType: options.httpMetadata.contentType,
        cacheControl: options.httpMetadata.cacheControl,
        httpEtag: opts.omitEtag ? undefined : `"etag-${key}"`,
      });
    },
    async get(key) {
      const obj = stored.get(key);
      if (!obj) return null;
      return {
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(obj.bytes);
            controller.close();
          },
        }),
        httpEtag: obj.httpEtag as string,
      };
    },
  };
  const env = {
    PUBLIC_ORIGIN: opts.origin ?? "https://app.still.fail",
    RELEASES: bucket,
  } as unknown as Env;
  return { env, stored };
}

const VALID_PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const VALID_GIF87A = Uint8Array.from([..."GIF87a"].map((c) => c.charCodeAt(0)).concat([0x01, 0x00]));
const VALID_GIF89A = Uint8Array.from([..."GIF89a"].map((c) => c.charCodeAt(0)).concat([0x01, 0x00]));
const VALID_JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const VALID_WEBP = Uint8Array.from([..."RIFF"].map((c) => c.charCodeAt(0)).concat([0x10, 0x00, 0x00, 0x00], [..."WEBP"].map((c) => c.charCodeAt(0))));

test("iconUrl and isIconUrl normalize trailing slashes and reject empty origins", () => {
  const name = "0123456789abcdef0123456789abcdef.png";
  const canonical = `https://app.still.fail/v1/icons/${name}`;

  assert.equal(iconUrl("https://app.still.fail/", name), canonical);
  assert.equal(iconUrl("  https://app.still.fail///  ", name), canonical);
  assert.equal(isIconUrl("https://app.still.fail/", canonical), true);
  assert.equal(isIconUrl("  https://app.still.fail/ ", canonical), true);
  assert.equal(isIconUrl("", `/v1/icons/${name}`), false);
  assert.equal(isIconUrl("   ", `/v1/icons/${name}`), false);
});

test("keptIcon accepts uppercase RFC 2397 prefixes and MIME-wrapped base64 while keeping canonical lowercase keys", async () => {
  const { env, stored } = makeEnv({ origin: "https://app.still.fail/" });
  const pngB64 = Buffer.from(VALID_PNG).toString("base64");
  const wrappedPng = `data:image/PNG;BASE64,${pngB64.slice(0, 6)}\r\n ${pngB64.slice(6)}\n`;

  const url = await keptIcon(env, wrappedPng);
  assert.match(url, /^https:\/\/app\.still\.fail\/v1\/icons\/[0-9a-f]{32}\.png$/);
  const key = `icons/${url.slice("https://app.still.fail/v1/icons/".length)}`;
  const obj = stored.get(key);
  assert.ok(obj);
  assert.equal(obj.contentType, "image/png");
  assert.deepEqual(obj.bytes, VALID_PNG);

  const jpegB64 = Buffer.from(VALID_JPEG).toString("base64");
  const jpegUrl = await keptIcon(env, `DATA:image/JPEG;base64,${jpegB64.slice(0, 4)}\n${jpegB64.slice(4)}`);
  assert.match(jpegUrl, /^https:\/\/app\.still\.fail\/v1\/icons\/[0-9a-f]{32}\.jpeg$/);

  await assert.rejects(() => keptIcon(env, "data:image/png;base64,   \r\n "), /invalid_icon/);
  await assert.rejects(() => keptIcon(env, `data:image/png;base64,${pngB64.slice(0, 8)}=AAAA`), /invalid_icon/);
});

test("keptIcon enforces full PNG and GIF magic headers while accepting valid PNG, GIF87a, GIF89a, JPEG, and WebP", async () => {
  const { env } = makeEnv();

  // Truncated 4-byte PNG signature and bogus GIF8xx header must be rejected.
  const fakePng = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x00, 0x00]).toString("base64")}`;
  const fakeGif = `data:image/gif;base64,${Buffer.from("GIF8xx1234", "ascii").toString("base64")}`;
  await assert.rejects(() => keptIcon(env, fakePng), /invalid_icon/);
  await assert.rejects(() => keptIcon(env, fakeGif), /invalid_icon/);

  // Valid signatures across all four image formats succeed.
  assert.match(await keptIcon(env, `data:image/png;base64,${Buffer.from(VALID_PNG).toString("base64")}`), /\.png$/);
  assert.match(await keptIcon(env, `data:image/gif;base64,${Buffer.from(VALID_GIF87A).toString("base64")}`), /\.gif$/);
  assert.match(await keptIcon(env, `data:image/gif;base64,${Buffer.from(VALID_GIF89A).toString("base64")}`), /\.gif$/);
  assert.match(await keptIcon(env, `data:image/jpeg;base64,${Buffer.from(VALID_JPEG).toString("base64")}`), /\.jpeg$/);
  assert.match(await keptIcon(env, `data:image/webp;base64,${Buffer.from(VALID_WEBP).toString("base64")}`), /\.webp$/);
});

test("serveIcon omits etag when httpEtag is missing or empty instead of emitting literal undefined", async () => {
  const { env } = makeEnv({ omitEtag: true });
  const url = await keptIcon(env, `data:image/png;base64,${Buffer.from(VALID_PNG).toString("base64")}`);
  const name = url.slice("https://app.still.fail/v1/icons/".length);

  const res = await serveIcon(env, name);
  assert.ok(res);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("etag"), null);
  assert.equal(res.headers.get("content-type"), "image/png");
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), VALID_PNG);

  const withEtag = makeEnv({ omitEtag: false });
  const url2 = await keptIcon(withEtag.env, `data:image/png;base64,${Buffer.from(VALID_PNG).toString("base64")}`);
  const name2 = url2.slice("https://app.still.fail/v1/icons/".length);
  const res2 = await serveIcon(withEtag.env, name2);
  assert.ok(res2);
  assert.equal(res2.headers.get("etag"), `"etag-icons/${name2}"`);
  await res2.arrayBuffer();
});
