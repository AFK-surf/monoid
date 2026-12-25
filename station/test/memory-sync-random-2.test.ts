// Second half of the random-world memory-sync convergence suite (see memory-sync-random.test.ts for seeds 1..MID).
import { test } from "node:test";
import { runMemoryRandomSeed, totalSeeds } from "./_memory-sync-random-helpers.ts";

const SEEDS = totalSeeds();
const MID = Math.ceil(SEEDS / 2);

const CONCURRENCY = Math.max(1, Number(process.env.MEMORY_RANDOM_CONCURRENCY || 2) || 2);

test(`random worlds come to one memory, nothing lost, a skill made apart kept once under its station's name (seeds ${MID + 1}..${SEEDS} of ${SEEDS})`, async () => {
  if (process.env.MEMORY_RANDOM_ONLY) return;
  let next = MID + 1;
  const count = Math.max(0, SEEDS - MID);
  const workers = Array.from({ length: Math.min(CONCURRENCY, count) }, async () => {
    while (next <= SEEDS) {
      const seed = next++;
      await runMemoryRandomSeed(seed);
    }
  });
  await Promise.all(workers);
});
