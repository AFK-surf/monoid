// What pion-scale-gate.test.mjs finds over now (scripts/scale-gate.ts), each kept at the most its measure came to with a
// knob three times: `KNOWN_RUN` a defect found and not mended yet, `GROWS_RUN` a growth the product means, `FULLSCAN` a
// whole table read while a person waits; `WHY` what each statement they name is and who mends it. All only fall.
// PION_SCALE_PRINT=1 prints them as they would be.

/// `<way> | <knob> | <fingerprint> | <kind>`: the most of its measure with the knob three times.
export const KNOWN_RUN = {
  "fleet | stations | ecdcf16cd4c9ccef | calls": 15,
  "fleet | stations | 9b5c994343b63ef7 | calls": 12,
  "fleet | stations | 7a00ead359814dd8 | calls": 15,
  "tags | stations | a8d3780a0d8bd51c | calls": 15,
};

/// The daily run checks each violation against its own 10x upper limit. Keys use the same format as KNOWN_RUN.
/// Remove entries that no longer fail. Each fingerprint needs an explanation and a mender in WHY.
export const KNOWN_TEN = {
  "fleet | stations | ecdcf16cd4c9ccef | calls": 50,
  "fleet | stations | 9b5c994343b63ef7 | calls": 40,
  "fleet | stations | 7a00ead359814dd8 | calls": 50,
  "otherPresets | stations | 183936e5fd467a1b | new": 13,
  "tags | stations | a8d3780a0d8bd51c | calls": 50,
};

export const GROWS_RUN = {};

export const FULLSCAN = {};

/// What each statement the tables name is (its fingerprint; `*` a whole way's), and who mends it.
export const WHY = {
  "183936e5fd467a1b":
    "The station row cache checks one hit every 64 calls (cc_topics_workspace.pion, station_rows_of). With fifty stations otherPresets spans calls 292 through 373. Call 320 checks row (320/64)%50 = 5 and reads station_fit once. With five stations calls 40 through 49 include no check. Mender: the Pion core line.",
  "ecdcf16cd4c9ccef":
    "Fleet checks the active time range once per authorized station on first read. Mender: the database performance line.",
  "9b5c994343b63ef7":
    "Fleet reads one running count per online station by primary key. Mender: the database performance line.",
  "7a00ead359814dd8":
    "Run once a station or a row more as the data grows (chat). Mender: the database performance line, ordering it by what core.held shows in use.",
  "a8d3780a0d8bd51c":
    "Read the kept tag counts once per authorized station. Calls grow with the number of stations in the workspace. Mender: the database performance line.",
};
