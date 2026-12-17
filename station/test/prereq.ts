// A test that needs a native part this run was not given (the reader, `stillfail-pion`) skips naming what is missing
// (station/AGENTS.md, Tests), but only where it may: on a person's machine. A CI run (GITHUB_ACTIONS=true) or one that
// asks (STILLFAIL_REQUIRE_NATIVES=1) is given every part it tests with (`node ../scripts/native.ts run … pion-reader`),
// so one missing there fails the test, never showing green for what never ran. A test that does not apply on a
// platform (Windows, a POSIX-only call) skips as before: that is no missing part.
const required = () => process.env.STILLFAIL_REQUIRE_NATIVES === "1" || process.env.GITHUB_ACTIONS === "true";

const refusal = (why: string) =>
  new Error(`${why}: this run must have it (CI or STILLFAIL_REQUIRE_NATIVES=1); run under \`node ../scripts/native.ts run pion-reader -- …\` (STILLFAIL_PION_READER)`);

/// Inside a test: skips it saying what is missing, or fails it where the run must have it.
export function missing(t: { skip(message?: string): void }, why: string): void {
  if (required()) throw refusal(why);
  t.skip(why);
}

/// A test's `skip` option for the reader: false with it, the reason without it, and where the run must have it, the
/// file fails as it loads.
export function readerSkip(reader: unknown, why: string): string | false {
  if (reader !== null && reader !== undefined && reader !== false && reader !== "") return false;
  if (required()) throw refusal(why);
  return why;
}

/// A test's `skip` option for a part only another workflow gives (the full Pion station: `pion-station-main.yml` sets
/// STILLFAIL_MB_STATION_BIN for these files, and a given one that is not there fails as it is read, mb-harness.ts; the
/// readops harness, which `pion-station.yml`'s build-linux builds and runs):
/// false with it, the reason without it, never a failure, since the pipeline's own station jobs run these files without
/// it by design. Never for the reader, which every station job is given (`readerSkip`).
export function givenElsewhere(part: unknown, why: string): string | false {
  return part !== null && part !== undefined && part !== false && part !== "" ? false : why;
}
