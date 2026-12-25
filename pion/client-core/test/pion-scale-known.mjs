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
  "call:chats.window | chats | d921be81c949ec39 | steps": 744,
  "call:chats.window | chats | d921be81c949ec39 | stepsMax": 744,
  "call:chat.pin | chats | 21ba4bf7285cdafa | steps": 1714,
  "call:chat.pin | chats | 21ba4bf7285cdafa | stepsMax": 1714,
  "call:chat.archive | chats | 21ba4bf7285cdafa | steps": 1714,
  "call:chat.archive | chats | 21ba4bf7285cdafa | stepsMax": 1714,
  "call:chat.pin | stations | 9af838f928339402 | steps": 1533,
  "call:chat.pin | stations | 9af838f928339402 | stepsMax": 1533,
  "call:chat.pin | stations | bd062e8d4ef51061 | steps": 1387,
  "call:chat.pin | stations | bd062e8d4ef51061 | stepsMax": 1387,
  "call:chat.pin | stations | 0b7dbc53e2254631 | new": 831,
  "call:chat.pin | stations | c8b32b2cb609ee07 | steps": 141,
  "call:chat.pin | stations | c8b32b2cb609ee07 | stepsMax": 144,
  "call:chat.pin | stations | 8062ef4000a097a5 | new": 91,
  "call:chat.pin | stations | 63eb7c2467372c7a | new": 52,
  "call:chat.archive | stations | 9af838f928339402 | steps": 1533,
  "call:chat.archive | stations | 9af838f928339402 | stepsMax": 1533,
  "call:chat.archive | stations | bd062e8d4ef51061 | steps": 1387,
  "call:chat.archive | stations | bd062e8d4ef51061 | stepsMax": 1387,
  "call:chat.archive | stations | 0b7dbc53e2254631 | new": 831,
  "call:chat.archive | stations | c8b32b2cb609ee07 | steps": 141,
  "call:chat.archive | stations | c8b32b2cb609ee07 | stepsMax": 144,
  "call:chat.archive | stations | 8062ef4000a097a5 | new": 91,
};

/// The daily run checks each violation against its own 10x upper limit. Keys use the same format as KNOWN_RUN.
/// Remove entries that no longer fail. Each fingerprint needs an explanation and a mender in WHY.
export const KNOWN_TEN = {
  "fleet | stations | ecdcf16cd4c9ccef | calls": 50,
  "fleet | stations | 9b5c994343b63ef7 | calls": 40,
  "fleet | stations | 7a00ead359814dd8 | calls": 50,
  "otherPresets | stations | 183936e5fd467a1b | new": 13,
  "tags | stations | a8d3780a0d8bd51c | calls": 50,
  "call:chats.window | chats | bb604fc30a806ae5 | new": 2504,
  "call:chat.pin | chats | 21ba4bf7285cdafa | steps": 5508,
  "call:chat.pin | chats | 21ba4bf7285cdafa | stepsMax": 5508,
  "call:chat.pin | chats | 80bf726ccb795fe0 | steps": 219,
  "call:chat.pin | chats | 80bf726ccb795fe0 | stepsMax": 219,
  "call:chat.archive | chats | 21ba4bf7285cdafa | steps": 5508,
  "call:chat.archive | chats | 21ba4bf7285cdafa | stepsMax": 5508,
  "call:chat.archive | chats | 80bf726ccb795fe0 | steps": 219,
  "call:chat.archive | chats | 80bf726ccb795fe0 | stepsMax": 219,
  "call:chats.window | stations | c1257b5195109e23 | new": 2277,
  "call:chats.window | stations | d921be81c949ec39 | steps": 873,
  "call:chats.window | stations | d921be81c949ec39 | stepsMax": 873,
  "call:chat.pin | stations | 4afa8e8771191070 | steps": 346,
  "call:chat.pin | stations | 4afa8e8771191070 | stepsMax": 347,
  "call:chat.pin | stations | c8b32b2cb609ee07 | steps": 421,
  "call:chat.pin | stations | c8b32b2cb609ee07 | stepsMax": 424,
  "call:chat.archive | stations | 4afa8e8771191070 | steps": 346,
  "call:chat.archive | stations | 4afa8e8771191070 | stepsMax": 347,
  "call:chat.archive | stations | c8b32b2cb609ee07 | steps": 421,
  "call:chat.archive | stations | c8b32b2cb609ee07 | stepsMax": 424,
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
  "d921be81c949ec39":
    "chats.window widens the list to 60 rows and fetches row cache entries joined with chat. At 3x chats more rows miss the warm chat_row cache and fall back to chat.json. Mender: the database performance line.",
  "21ba4bf7285cdafa":
    "After chat.pin or chat.archive, refresh:chats recounts projects by scanning chat_station_archive_project_top across the station's unarchived chats (606 -> 1714 steps at 3x chats). Mender: the database performance line.",
  "9af838f928339402":
    "After chat.pin or chat.archive, refresh:chats runs a per-station json_each correlated subquery over chat_visible to merge window ordering across all workspace stations. Mender: the database performance line.",
  "bd062e8d4ef51061":
    "After chat.pin or chat.archive, refresh:chats runs a per-station json_each correlated subquery over chat_visible for unarchived non-led chats across all workspace stations. Mender: the database performance line.",
  "0b7dbc53e2254631":
    "Fallback chat_visible window scan variant triggered during chat.pin or chat.archive refresh only at 3x stations. Mender: the database performance line.",
  "c8b32b2cb609ee07":
    "Reads pending changing overlay rows for all workspace stations via json_each(?), so steps grow with the number of stations on chat.pin and chat.archive. Mender: the database performance line.",
  "8062ef4000a097a5":
    "Fallback chat_visible window scan variant triggered during chat.pin or chat.archive refresh only at 3x stations. Mender: the database performance line.",
  "63eb7c2467372c7a":
    "chat_row / chat fetch variant triggered during chat.pin refresh only at 3x stations. Mender: the database performance line.",
  "bb604fc30a806ae5":
    "chats.window widening to 60 rows takes a UNION ALL chat_visible branch only at 10x chats. Mender: the database performance line.",
  "80bf726ccb795fe0":
    "After chat.pin or chat.archive, refresh:chats recounts tags via chat_tag_archive_top GROUP BY g.tag, which grows at 10x chats. Mender: the database performance line.",
  "c1257b5195109e23":
    "chats.window widening to 60 rows takes a chat_recent fallback branch only at 10x stations. Mender: the database performance line.",
  "4afa8e8771191070":
    "After chat.pin or chat.archive, refresh:chats resolves affected threads via json_each(?) joined back to chat by rowid, so steps grow at 10x stations. Mender: the database performance line.",
};
