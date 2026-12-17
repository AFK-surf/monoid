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
