import assert from "node:assert/strict";
import { test } from "node:test";
import { aheadOf, doomedOf } from "../scripts/release-prune.ts";

const NOW = 1_800_000_000;
const sha = (c: string) => c.repeat(64);

const stationArchive = (ch: "stable" | "beta", build: number, c: string, platform = "linux-x64") =>
  `station/archive/${ch}/${build}-${sha(c)}-${platform}.tar.gz`;

const stationDelta = (ch: "stable" | "beta", build: number, c: string, from: number, base: string) =>
  `station/archive/${ch}/${build}-${sha(c)}-linux-x64.from-${from}-${sha(base).slice(0, 16)}.delta`;

const stationFeed = (
  build: number,
  archives: Record<string, string>,
  opts: {
    included?: string;
    deltas?: Record<string, { file: string; base: string }[]>;
  } = {},
) => {
  const words = {
    kind: "stillfail-station-release",
    version: `0.1.${build}`,
    build,
    builds: Object.fromEntries(Object.entries(archives).map(([p, s]) => [p, { sha256: s }])),
    ...(opts.included ? { included: { file: opts.included, sha256: sha("9"), size: 128 } } : {}),
  };
  return JSON.stringify({
    version: `0.1.${build}`,
    build,
    release: Buffer.from(JSON.stringify(words)).toString("base64"),
    ...(opts.deltas ? { deltas: opts.deltas } : {}),
  });
};

test("unreadable station feed keeps its channel archives, deltas, and all shared station/included manifests", () => {
  const stableLive = stationArchive("stable", 100, "a");
  const stableOld = stationArchive("stable", 95, "b");
  const betaLive = stationArchive("beta", 105, "c");
  const betaOld = stationArchive("beta", 101, "d");
  const betaInFlight = stationArchive("beta", 106, "e");
  const betaDelta = stationDelta("beta", 105, "c", 104, "f");
  const incStable = "station/included/100-aaaaaaaaaaaaaaaa.json";
  const incBeta = "station/included/105-cccccccccccccccc.json";
  const incOld = "station/included/90-0000000000000000.json";
  const incInFlight = "station/included/106-eeeeeeeeeeeeeeee.json";

  const keys = [
    stableLive,
    stableOld,
    betaLive,
    betaOld,
    betaInFlight,
    betaDelta,
    incStable,
    incBeta,
    incOld,
    incInFlight,
  ];

  const badFeeds = [
    "{not valid json",
    JSON.stringify({ version: "0.1.105", release: "!!!not-base64-json!!!" }),
    JSON.stringify({ version: "0.1.105", release: Buffer.from(JSON.stringify({ builds: {} })).toString("base64") }),
    JSON.stringify({ version: "0.1.105", release: Buffer.from(JSON.stringify({ build: "bad", builds: {} })).toString("base64") }),
    JSON.stringify({ version: "0.1.105", release: Buffer.from(JSON.stringify({ build: 105 })).toString("base64") }),
    JSON.stringify({ version: "0.1.105", release: Buffer.from(JSON.stringify({ build: 105, builds: { "linux-x64": {} } })).toString("base64") }),
    JSON.stringify({
      version: "0.1.105",
      release: Buffer.from(JSON.stringify({ build: 105, builds: { "linux-x64": { sha256: sha("c") } } })).toString("base64"),
      deltas: { "linux-x64": "corrupted" },
    }),
  ];

  for (const bad of badFeeds) {
    // Corrupted beta feed with valid stable feed: keep all beta archives/deltas and all shared included manifests;
    // still prune unreferenced old stable archives.
    const doomedBetaBad = new Set(
      doomedOf(keys, {
        "station.json": stationFeed(100, { "linux-x64": sha("a") }, { included: incStable }),
        "station-beta.json": bad,
      }, null, NOW),
    );
    assert.deepEqual([...doomedBetaBad], [stableOld], `bad beta feed must only doom stableOld: ${bad}`);

    // Corrupted stable feed with valid beta feed: keep all stable archives and all shared included manifests
    // (including stable's live manifest 100 <= beta's 105); still prune unreferenced old beta archives/deltas.
    const doomedStableBad = new Set(
      doomedOf(keys, {
        "station.json": bad,
        "station-beta.json": stationFeed(105, { "linux-x64": sha("c") }, { included: incBeta }),
      }, null, NOW),
    );
    assert.deepEqual([...doomedStableBad], [betaOld, betaDelta], `bad stable feed must only doom old beta items: ${bad}`);
  }
});

test("absent station feeds keep all station/included manifests instead of wiping them", () => {
  const keys = [
    "station/included/100-aaaaaaaaaaaaaaaa.json",
    "station/included/105-cccccccccccccccc.json",
    stationArchive("stable", 100, "a"),
    stationArchive("beta", 105, "c"),
  ];
  assert.deepEqual(doomedOf(keys, {}, null, NOW), []);
});

test("skewed dual desktop feeds keep every version named by either feed in both directions", () => {
  const mac = (n: number) => `desktop/stillfail-0.1.${n}-arm64-mac.zip`;
  const win = (n: number) => `desktop/stillfail-beta-0.1.${n}-x64-win.exe`;
  const macKeys = [4, 5, 6, 7, 8, 9].flatMap((n) => [mac(n), `${mac(n)}.blockmap`, `${mac(n)}.sig`]);
  const macDeltas = [`${mac(8)}.from-7.delta`, `${mac(8)}.from-6.delta`, `${mac(5)}.from-4.delta`];

  // Case 1: yml feed lags behind json feed (yml=5, json=8 with delta from 7).
  // Both 5 (pinned by yml) and 8 (pinned by json) plus 7 (delta base) and 9 (in-flight) must stay; 6 and 4 go.
  const ymlBehindFeeds = {
    "desktop/stillfail-mac.yml": `version: 0.1.5\nfiles:\n  - url: stillfail-0.1.5-arm64-mac.zip\npath: stillfail-0.1.5-arm64-mac.zip\n`,
    "mac/latest.json": JSON.stringify({
      versionCode: 8,
      file: mac(8),
      deltas: [{ from: 7, file: `${mac(8)}.from-7.delta` }],
    }),
  };
  const doomedYmlBehind = new Set(doomedOf([...macKeys, ...macDeltas], ymlBehindFeeds, null, NOW));
  for (const keep of [mac(5), mac(7), mac(8), mac(9), `${mac(8)}.from-7.delta`]) {
    assert.ok(!doomedYmlBehind.has(keep), `expected ${keep} to stay when yml lags json`);
  }
  for (const drop of [mac(4), mac(6), `${mac(8)}.from-6.delta`, `${mac(5)}.from-4.delta`]) {
    assert.ok(doomedYmlBehind.has(drop), `expected ${drop} to be pruned when yml lags json`);
  }
  assert.deepEqual(aheadOf(macKeys, ymlBehindFeeds), [mac(9)]);

  // Case 2: json feed lags behind yml feed (yml=8, json=5 offering delta from 4).
  // Both 8 (pinned by yml) and 5 (pinned by json) plus 4 (delta base) and its offered delta must stay; 7 and 6 go.
  const jsonBehindFeeds = {
    "desktop/stillfail-mac.yml": `version: 0.1.8\nfiles:\n  - url: stillfail-0.1.8-arm64-mac.zip\npath: stillfail-0.1.8-arm64-mac.zip\n`,
    "mac/latest.json": JSON.stringify({
      versionCode: 5,
      file: mac(5),
      deltas: [{ from: 4, file: `${mac(5)}.from-4.delta` }],
    }),
  };
  const doomedJsonBehind = new Set(doomedOf([...macKeys, ...macDeltas], jsonBehindFeeds, null, NOW));
  for (const keep of [mac(4), mac(5), mac(8), mac(9), ...macDeltas]) {
    assert.ok(!doomedJsonBehind.has(keep), `expected ${keep} to stay when json lags yml`);
  }
  for (const drop of [mac(6), mac(7)]) {
    assert.ok(doomedJsonBehind.has(drop), `expected ${drop} to be pruned when json lags yml`);
  }
  assert.deepEqual(aheadOf(macKeys, jsonBehindFeeds), [mac(9)]);

  // Case 3: beta Windows yml lags more than 30 builds behind json.
  // The pinned beta version keeps its exe, .raw.zst, .blockmap, and .sig even past the 30-blockmap window.
  const winNums = Array.from({ length: 35 }, (_, i) => i + 1);
  const winKeys = winNums.flatMap((n) => [win(n), `${win(n)}.raw.zst`, `${win(n)}.blockmap`, `${win(n)}.sig`]);
  const betaSkewFeeds = {
    "desktop/stillfail-beta.yml": `version: 0.1.2\nfiles:\n  - url: stillfail-beta-0.1.2-x64-win.exe\npath: stillfail-beta-0.1.2-x64-win.exe\n`,
    "win/beta/latest.json": JSON.stringify({
      versionCode: 35,
      file: win(35),
      deltas: [{ from: 34, file: `${win(35)}.from-34.delta` }],
    }),
  };
  const doomedBetaSkew = new Set(doomedOf(winKeys, betaSkewFeeds, null, NOW));
  for (const keep of [win(2), `${win(2)}.raw.zst`, `${win(2)}.blockmap`, `${win(2)}.sig`, win(34), win(35)]) {
    assert.ok(!doomedBetaSkew.has(keep), `expected ${keep} to stay while pinned by beta yml`);
  }
  for (const drop of [win(1), `${win(1)}.raw.zst`, `${win(1)}.blockmap`, `${win(1)}.sig`, win(3), `${win(3)}.raw.zst`, `${win(3)}.blockmap`, `${win(3)}.sig`]) {
    assert.ok(doomedBetaSkew.has(drop), `expected unpinned ${drop} past 30-build window to be pruned`);
  }
});

for (const [platform, yml, json, suffix] of [
  ["Mac", "desktop/stillfail-mac.yml", "mac/latest.json", "arm64-mac.zip"],
  ["Windows", "desktop/stillfail.yml", "win/latest.json", "x64-win.exe"],
] as const) {
  test(`${platform} keeps new deltas until the JSON feed catches up with YML`, () => {
    const file = (n: number) => `desktop/stillfail-0.1.${n}-${suffix}`;
    const offered = `${file(8)}.from-7.delta`;
    const unused = `${file(8)}.from-6.delta`;
    const keys = [offered, unused];
    const feeds = {
      [yml]: `path: ${file(8).slice("desktop/".length)}\n`,
      [json]: JSON.stringify({ versionCode: 7, file: file(7), deltas: [] }),
    };
    assert.deepEqual(doomedOf(keys, feeds, null, NOW), []);
    feeds[json] = JSON.stringify({ versionCode: 8, file: file(8), deltas: [{ from: 7, file: offered }] });
    assert.deepEqual(doomedOf(keys, feeds, null, NOW), [unused]);
  });
}
