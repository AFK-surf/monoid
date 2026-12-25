// The agents' memory brought level from what stations had before it was shared, in many random worlds
// (src/share/memory.ts): first half of seeds (see memory-sync-random-2.test.ts for the second half).
// MEMORY_RANDOM_SEEDS=<n> runs more worlds than the default; MEMORY_RANDOM_ONLY=<seed> runs a single seed.
import { test } from "node:test";
import { runMemoryRandomSeed, totalSeeds } from "./_memory-sync-random-helpers.ts";

const SEEDS = totalSeeds();
const MID = Math.ceil(SEEDS / 2);

const CONCURRENCY = Math.max(1, Number(process.env.MEMORY_RANDOM_CONCURRENCY || 2) || 2);

test(`random worlds come to one memory, nothing lost, a skill made apart kept once under its station's name (seeds 1..${MID} of ${SEEDS})`, async () => {
  const only = process.env.MEMORY_RANDOM_ONLY;
  if (only) { await runMemoryRandomSeed(Number(only)); return; }
  let next = 1;
  const workers = Array.from({ length: Math.min(CONCURRENCY, MID) }, async () => {
    while (next <= MID) {
      const seed = next++;
      await runMemoryRandomSeed(seed);
    }
  });
  await Promise.all(workers);
});
