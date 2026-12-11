// What scale-reads.test.ts finds over now (scripts/scale-gate.ts), each kept at the most its measure came to at three
// times the station: `KNOWN_RUN` a defect found and not mended yet (`<read> | station | * | pages`: the pages it touched
// cold), `GROWS_RUN` a growth the product means, `FULLSCAN` a whole table read while a device waits; `WHY` what each
// statement they name is and who mends it; `ANSWER_GROWS` the reads whose answer grows with the station, and why. All
// only fall. SCALE_READS_PRINT=1 prints them as they would be.

/// `<read> | station | <fingerprint> | <kind>`: the most of its measure at three times the station.
export const KNOWN_RUN: Record<string, number> = {
  "chatHistoryMessages | station | ipc-ask-bytes | steps": 7742,
  "chatMarks | station | 00976c5ed791b4d0 | steps": 2413,
  "chatMarks | station | 00976c5ed791b4d0 | stepsMax": 2413,
  "chatMarks | station | 0e9e6305c6872319 | calls": 150,
  "chatMarks | station | 1bece64ab1029aa2 | steps": 1368,
  "chatMarks | station | 1bece64ab1029aa2 | stepsMax": 1368,
  "chatMarks | station | 313294b377a5db3e | calls": 150,
  "chatMarks | station | 3151ed7eb1245907 | steps": 5708,
  "chatMarks | station | 3151ed7eb1245907 | stepsMax": 5708,
  "chatMarks | station | 4daf2f34ced0d5c5 | steps": 775,
  "chatMarks | station | 4daf2f34ced0d5c5 | stepsMax": 775,
  "chatMarks | station | 56e069b5ab60b29b | steps": 779,
  "chatMarks | station | 56e069b5ab60b29b | stepsMax": 779,
  "chatMarks | station | 65e812284111cee6 | calls": 150,
  "chatMarks | station | 680cde19871eaf8e | steps": 776,
  "chatMarks | station | 680cde19871eaf8e | stepsMax": 776,
  "chatMarks | station | 78b46a3dfb28fb3e | calls": 300,
  "chatMarks | station | 7fbcd9c7825705cf | calls": 150,
  "chatMarks | station | 9d40629f0f79431b | steps": 776,
  "chatMarks | station | 9d40629f0f79431b | stepsMax": 776,
  "chatMarks | station | a45795232eaad9ad | calls": 150,
  "chatMarks | station | ae0497b08333943b | steps": 2733,
  "chatMarks | station | ae0497b08333943b | stepsMax": 2733,
  "chatMarks | station | bd6cb4c4c4179514 | calls": 150,
  "chatMarks | station | c1b408d73c06da3d | calls": 150,
  "chatMarks | station | d4afb9fe0f3f3b5b | calls": 300,
  "chatMarks | station | d7e18ac7d395aa3c | steps": 1367,
  "chatMarks | station | d7e18ac7d395aa3c | stepsMax": 1367,
  "chatMarks | station | f019f66c6d0b9d01 | calls": 150,
  "chatMarks | station | f674a9fce8e713e4 | steps": 3318,
  "chatMarks | station | f674a9fce8e713e4 | stepsMax": 3318,
  "chatMarks | station | ipc-ask-bytes | steps": 7930,
  "chatRows | station | ipc-ask-bytes | steps": 7986,
  "deliveryCardState | station | ipc-ask-bytes | steps": 7734,
  "entries | station | ipc-ask-bytes | steps": 7956,
  "historyPendingCard | station | ipc-ask-bytes | steps": 7729,
  "internalCardEditPage | station | ipc-ask-bytes | steps": 7760,
  "internalCardMessagePage | station | ipc-ask-bytes | steps": 7763,
  "internalProfileHours | station | ipc-ask-bytes | steps": 7776,
  "latestMessages | station | ipc-ask-bytes | steps": 7737,
  "letters | station | ipc-ask-bytes | steps": 7956,
  "openJobs | station | ipc-ask-bytes | steps": 7930,
  "openedChatSaid | station | ipc-ask-bytes | steps": 7762,
  "outflowChats | station | ipc-ask-bytes | stepsPerG": 7927,
  "outflowMessages | station | ipc-ask-bytes | steps": 7727,
  "outflowUsage | station | ipc-ask-bytes | steps": 7950,
  "pendingDeliveries | station | ipc-ask-bytes | steps": 7730,
  "policyChecks | station | ipc-ask-bytes | steps": 7924,
  "recentChatList | station | ipc-ask-bytes | steps": 7745,
  "recentConnectPeople | station | * | pages": 650,
  "recentConnectPeople | station | d15a5f0fb14b3e52 | steps": 49744,
  "recentConnectPeople | station | d15a5f0fb14b3e52 | stepsMax": 49744,
  "recentConnectPeople | station | ipc-ask-bytes | steps": 7743,
  "reviewPendingCard | station | ipc-ask-bytes | steps": 7729,
  "saidNotices | station | ipc-ask-bytes | steps": 7980,
  "searchChatList | station | * | pages": 717,
  "searchChatList | station | b04e758181906df5 | steps": 387030,
  "searchChatList | station | b04e758181906df5 | stepsMax": 387030,
  "searchChatList | station | ipc-ask-bytes | steps": 7762,
  "session | station | ipc-ask-bytes | steps": 7943,
  "sessionsAtWork | station | * | pages": 281,
  "sessionsAtWork | station | 35ccfaa0daad98c2 | steps": 8430,
  "sessionsAtWork | station | 35ccfaa0daad98c2 | stepsMax": 8430,
  "sessionsAtWork | station | ipc-ask-bytes | steps": 7735,
  "sharedChats | station | ipc-ask-bytes | steps": 7971,
  "sharedOf | station | ipc-ask-bytes | steps": 7776,
  "statePendingCard | station | ipc-ask-bytes | steps": 7730,
  "stateQuestion | station | ipc-ask-bytes | steps": 7768,
  "summary | station | ipc-ask-bytes | steps": 7943,
  "thread | station | ipc-ask-bytes | steps": 7939,
  "turnNotices | station | ipc-ask-bytes | steps": 7874,
  "usage | station | ipc-ask-bytes | steps": 7974,
  "usageCalls | station | ipc-ask-bytes | steps": 8005,
  "usageTurns | station | ipc-ask-bytes | steps": 7758,
  "usageWorkload | station | 15344d5b153d15f1 | steps": 7615,
  "usageWorkload | station | 15344d5b153d15f1 | stepsMax": 7615,
  "usageWorkload | station | ipc-ask-bytes | steps": 7989,
};

/// The daily run checks each violation against its own 10x upper limit. Keys use the same format as KNOWN_RUN.
/// Remove entries that no longer fail. Each fingerprint needs an explanation and a mender in WHY.
export const KNOWN_TEN: Record<string, number> = {
  "archiveLook | station | 5a4596b2c11cecbd | fullscan": 499,
  "archiveLook | station | 948d8e0e2e76ca23 | fullscan": 2,
  "archiveLook | station | 95712d176a219971 | fullscan": 4999,
  "changed chats | station | 3151ed7eb1245907 | fullscan": 499,
  "changed chats | station | 88c8dde87fbbccb8 | fullscan": 4999,
  "changed sharedChats | station | 3151ed7eb1245907 | fullscan": 499,
  "changed sharedChats | station | 88c8dde87fbbccb8 | fullscan": 4999,
  "changed threads | station | 5a92f3ce6b49a27b | fullscan": 4999,
  "chatHistoryMessages | station | ipc-ask-bytes | steps": 26292,
  "chatMarks | station | 00976c5ed791b4d0 | steps": 8013,
  "chatMarks | station | 00976c5ed791b4d0 | stepsMax": 8013,
  "chatMarks | station | 0e9e6305c6872319 | calls": 500,
  "chatMarks | station | 1bece64ab1029aa2 | steps": 4518,
  "chatMarks | station | 1bece64ab1029aa2 | stepsMax": 4518,
  "chatMarks | station | 313294b377a5db3e | calls": 500,
  "chatMarks | station | 3151ed7eb1245907 | fullscan": 499,
  "chatMarks | station | 3151ed7eb1245907 | steps": 19008,
  "chatMarks | station | 3151ed7eb1245907 | stepsMax": 19008,
  "chatMarks | station | 4daf2f34ced0d5c5 | steps": 2525,
  "chatMarks | station | 4daf2f34ced0d5c5 | stepsMax": 2525,
  "chatMarks | station | 56e069b5ab60b29b | steps": 2529,
  "chatMarks | station | 56e069b5ab60b29b | stepsMax": 2529,
  "chatMarks | station | 65e812284111cee6 | calls": 500,
  "chatMarks | station | 680cde19871eaf8e | steps": 2526,
  "chatMarks | station | 680cde19871eaf8e | stepsMax": 2526,
  "chatMarks | station | 78b46a3dfb28fb3e | calls": 1000,
  "chatMarks | station | 7fbcd9c7825705cf | calls": 500,
  "chatMarks | station | 9d40629f0f79431b | steps": 2526,
  "chatMarks | station | 9d40629f0f79431b | stepsMax": 2526,
  "chatMarks | station | a45795232eaad9ad | calls": 500,
  "chatMarks | station | ae0497b08333943b | steps": 9033,
  "chatMarks | station | ae0497b08333943b | stepsMax": 9033,
  "chatMarks | station | bd6cb4c4c4179514 | calls": 500,
  "chatMarks | station | c1b408d73c06da3d | calls": 500,
  "chatMarks | station | d4afb9fe0f3f3b5b | calls": 1000,
  "chatMarks | station | d7e18ac7d395aa3c | steps": 4517,
  "chatMarks | station | d7e18ac7d395aa3c | stepsMax": 4517,
  "chatMarks | station | f019f66c6d0b9d01 | calls": 500,
  "chatMarks | station | f674a9fce8e713e4 | steps": 11018,
  "chatMarks | station | f674a9fce8e713e4 | stepsMax": 11018,
  "chatMarks | station | ipc-ask-bytes | steps": 26480,
  "chatRows | station | ipc-ask-bytes | steps": 26536,
  "chats archived | station | 040e5703f35418a2 | fullscan": 4999,
  "chats archived | station | 2aac72e57224e212 | fullscan": 4999,
  "chats archived | station | ab91ebe1d4ce0a4c | fullscan": 4999,
  "chats archived | station | d1f64df17eff7e82 | fullscan": 4999,
  "chats archived | station | dbab52dbdc3b393a | fullscan": 4999,
  "chats archived | station | f90ee8e090bb0438 | fullscan": 4999,
  "chats archived | station | fe4b6c3c4472e53d | fullscan": 4999,
  "chats | station | 3151ed7eb1245907 | fullscan": 499,
  "chats | station | 88c8dde87fbbccb8 | fullscan": 4999,
  "deliveryCardState | station | ipc-ask-bytes | steps": 26284,
  "entries | station | ipc-ask-bytes | steps": 26506,
  "historyPendingCard | station | ipc-ask-bytes | steps": 26279,
  "internalCardEditPage | station | ipc-ask-bytes | steps": 26310,
  "internalCardMessagePage | station | a5616f5e4815ea8e | fullscan": 18,
  "internalCardMessagePage | station | ipc-ask-bytes | steps": 26313,
  "internalProfileHours | station | ipc-ask-bytes | steps": 26326,
  "latestMessages | station | ipc-ask-bytes | steps": 26287,
  "letters | station | ipc-ask-bytes | steps": 26506,
  "openJobs | station | ipc-ask-bytes | steps": 26480,
  "openedChatSaid | station | ipc-ask-bytes | steps": 26312,
  "outflowChats | station | ipc-ask-bytes | stepsPerG": 26477,
  "outflowMessages | station | ipc-ask-bytes | steps": 26277,
  "outflowUsage | station | ipc-ask-bytes | steps": 26500,
  "pendingDeliveries | station | ipc-ask-bytes | steps": 26280,
  "policyChecks | station | ipc-ask-bytes | steps": 26474,
  "recentChatList | station | 2fda11798f46633f | fullscan": 9,
  "recentChatList | station | ipc-ask-bytes | steps": 26295,
  "recentConnectPeople | station | * | pages": 2155,
  "recentConnectPeople | station | d15a5f0fb14b3e52 | fullscan": 5008,
  "recentConnectPeople | station | d15a5f0fb14b3e52 | steps": 172244,
  "recentConnectPeople | station | d15a5f0fb14b3e52 | stepsMax": 172244,
  "recentConnectPeople | station | ipc-ask-bytes | steps": 26293,
  "reviewPendingCard | station | ipc-ask-bytes | steps": 26279,
  "saidNotices | station | ipc-ask-bytes | steps": 26530,
  "searchChatList | station | * | pages": 2381,
  "searchChatList | station | b04e758181906df5 | fullscan": 4999,
  "searchChatList | station | b04e758181906df5 | steps": 1290030,
  "searchChatList | station | b04e758181906df5 | stepsMax": 1290030,
  "searchChatList | station | ipc-ask-bytes | steps": 26312,
  "session | station | ipc-ask-bytes | steps": 26493,
  "sessionsAtWork | station | * | pages": 936,
  "sessionsAtWork | station | 35ccfaa0daad98c2 | fullscan": 499,
  "sessionsAtWork | station | 35ccfaa0daad98c2 | steps": 28030,
  "sessionsAtWork | station | 35ccfaa0daad98c2 | stepsMax": 28030,
  "sessionsAtWork | station | ipc-ask-bytes | steps": 26285,
  "sharedChats | station | ipc-ask-bytes | steps": 26521,
  "sharedOf | station | ipc-ask-bytes | steps": 26326,
  "statePendingCard | station | ipc-ask-bytes | steps": 26280,
  "stateQuestion | station | ipc-ask-bytes | steps": 26318,
  "summary | station | ipc-ask-bytes | steps": 26493,
  "thread | station | ipc-ask-bytes | steps": 26489,
  "threadList | station | 7d84ac30a11bab4c | fullscan": 4999,
  "threads | station | 5a92f3ce6b49a27b | fullscan": 4999,
  "turnNotices | station | ipc-ask-bytes | steps": 26424,
  "usage | station | ipc-ask-bytes | steps": 26524,
  "usageCalls | station | ipc-ask-bytes | steps": 26555,
  "usageTurns | station | ipc-ask-bytes | steps": 26308,
  "usageWorkload | station | * | pages": 57,
  "usageWorkload | station | 15344d5b153d15f1 | steps": 25399,
  "usageWorkload | station | 15344d5b153d15f1 | stepsMax": 25399,
  "usageWorkload | station | ipc-ask-bytes | steps": 26539,
};

export const GROWS_RUN: Record<string, number> = {};

export const FULLSCAN: Record<string, number> = {
  "archiveLook | station | 5a4596b2c11cecbd | fullscan": 149,
  "archiveLook | station | 948d8e0e2e76ca23 | fullscan": 2,
  "archiveLook | station | 95712d176a219971 | fullscan": 1499,
  "changed chats | station | 3151ed7eb1245907 | fullscan": 149,
  "changed chats | station | 88c8dde87fbbccb8 | fullscan": 1499,
  "changed sharedChats | station | 3151ed7eb1245907 | fullscan": 149,
  "changed sharedChats | station | 88c8dde87fbbccb8 | fullscan": 1499,
  "changed threads | station | 5a92f3ce6b49a27b | fullscan": 1499,
  "chatMarks | station | 3151ed7eb1245907 | fullscan": 149,
  "chats archived | station | 040e5703f35418a2 | fullscan": 1499,
  "chats archived | station | 2aac72e57224e212 | fullscan": 1499,
  "chats archived | station | ab91ebe1d4ce0a4c | fullscan": 1499,
  "chats archived | station | d1f64df17eff7e82 | fullscan": 1499,
  "chats archived | station | dbab52dbdc3b393a | fullscan": 1499,
  "chats archived | station | f90ee8e090bb0438 | fullscan": 1499,
  "chats archived | station | fe4b6c3c4472e53d | fullscan": 1499,
  "chats | station | 3151ed7eb1245907 | fullscan": 149,
  "chats | station | 88c8dde87fbbccb8 | fullscan": 1499,
  "internalCardMessagePage | station | a5616f5e4815ea8e | fullscan": 18,
  "recentChatList | station | 2fda11798f46633f | fullscan": 9,
  "recentConnectPeople | station | d15a5f0fb14b3e52 | fullscan": 1508,
  "searchChatList | station | b04e758181906df5 | fullscan": 1499,
  "sessionsAtWork | station | 35ccfaa0daad98c2 | fullscan": 149,
  "threadList | station | 7d84ac30a11bab4c | fullscan": 1499,
  "threads | station | 5a92f3ce6b49a27b | fullscan": 1499,
};

/// What each statement the tables name is (its fingerprint; `*` a whole read's), and who mends it.
export const WHY: Record<string, string> = {
  "*":
    "The read's statements or steps for each item it answers grow with the station. Ten times: usageWorkload's pages read cold (19 → 57) are its 24 hours' turns, ten times as many in a day at ten times the station (turns by turns_ended, joined to sessions by key: every turn of the window read for its 96 buckets), under the threshold at three times (15344d5b153d15f1's steps in KNOWN_RUN); buckets kept as turns end would bound it. Mender: the database performance line.",
  "00976c5ed791b4d0":
    "Its steps a run grow with the station (thread_sessions). Mender: the database performance line, ordering it by what core.held shows in use.",
  "040e5703f35418a2":
    "Reads thread_state, merged whole (a full scan). Mender: the database performance line, ordering it by what core.held shows in use.",
  "0e9e6305c6872319":
    "Runs once a chat more as the station grows: an N+1 (entries). Mender: the database performance line, ordering it by what core.held shows in use.",
  "15344d5b153d15f1":
    "Its steps a run grow with the station (turns, sessions). Mender: the database performance line, ordering it by what core.held shows in use.",
  "1bece64ab1029aa2":
    "Its steps a run grow with the station (chat_shares, json_each). Mender: the database performance line, ordering it by what core.held shows in use.",
  "2aac72e57224e212":
    "Reads letters, letter_deliveries, threads, reads whole (a full scan). Mender: the database performance line, ordering it by what core.held shows in use.",
  "2fda11798f46633f":
    "Reads recent_chat_rows whole (a full scan). Mender: the database performance line, ordering it by what core.held shows in use.",
  "313294b377a5db3e":
    "Runs once a chat more as the station grows: an N+1 (dismissed). Mender: the database performance line, ordering it by what core.held shows in use.",
  "3151ed7eb1245907":
    "Reads sessions whole (a full scan); its steps a run grow with the station (sessions). Mender: the database performance line, ordering it by what core.held shows in use.",
  "35ccfaa0daad98c2":
    "Reads sessions, json_each whole (a full scan); its steps a run grow with the station (sessions, json_each). Mender: the database performance line, ordering it by what core.held shows in use.",
  "4daf2f34ced0d5c5":
    "Its steps a run grow with the station (muted_chats, json_each). Mender: the database performance line, ordering it by what core.held shows in use.",
  "56e069b5ab60b29b":
    "Its steps a run grow with the station (opened_chats, sessions, json_each). Mender: the database performance line, ordering it by what core.held shows in use.",
  "5a4596b2c11cecbd":
    "Reads sessions whole (a full scan). Mender: the database performance line, ordering it by what core.held shows in use.",
  "5a92f3ce6b49a27b":
    "Reads threads, reads whole (a full scan). Mender: the database performance line, ordering it by what core.held shows in use.",
  "65e812284111cee6":
    "Runs once a chat more as the station grows: an N+1 (entries). Mender: the database performance line, ordering it by what core.held shows in use.",
  "680cde19871eaf8e":
    "Its steps a run grow with the station (opened_chats, sessions, json_each). Mender: the database performance line, ordering it by what core.held shows in use.",
  "78b46a3dfb28fb3e":
    "Runs once a chat more as the station grows: an N+1 (threads). Mender: the database performance line, ordering it by what core.held shows in use.",
  "7d84ac30a11bab4c":
    "Reads threads, reads whole (a full scan). Mender: the database performance line, ordering it by what core.held shows in use.",
  "7fbcd9c7825705cf":
    "Runs once a chat more as the station grows: an N+1 (pending_system_cards, closed_cards). Mender: the database performance line, ordering it by what core.held shows in use.",
  "88c8dde87fbbccb8":
    "Reads thread_sessions, sessions whole (a full scan). Mender: the database performance line, ordering it by what core.held shows in use.",
  "948d8e0e2e76ca23":
    "Reads archive_mark_meta whole (a full scan). Mender: the database performance line, ordering it by what core.held shows in use.",
  "95712d176a219971":
    "Reads sessions whole (a full scan). Mender: the database performance line, ordering it by what core.held shows in use.",
  "9d40629f0f79431b":
    "Its steps a run grow with the station (reads, json_each). Mender: the database performance line, ordering it by what core.held shows in use.",
  "a45795232eaad9ad":
    "Runs once a chat more as the station grows: an N+1 (kept_chats). Mender: the database performance line, ordering it by what core.held shows in use.",
  "a5616f5e4815ea8e":
    "Reads entries, page whole (a full scan). Mender: the database performance line, ordering it by what core.held shows in use.",
  "ab91ebe1d4ce0a4c":
    "Reads ? whole (a full scan). Mender: the database performance line, ordering it by what core.held shows in use.",
  "ae0497b08333943b":
    "Its steps a run grow with the station (archive_suggestions, json_each, archive_verdicts). Mender: the database performance line, ordering it by what core.held shows in use.",
  "b04e758181906df5":
    "Reads merged whole (a full scan); its steps a run grow with the station (merged). Mender: the database performance line, ordering it by what core.held shows in use.",
  "bd6cb4c4c4179514":
    "Runs once a chat more as the station grows: an N+1 (entries). Mender: the database performance line, ordering it by what core.held shows in use.",
  "c1b408d73c06da3d":
    "Runs once a chat more as the station grows: an N+1 (turns). Mender: the database performance line, ordering it by what core.held shows in use.",
  "d15a5f0fb14b3e52":
    "Reads threads, thread_state, entries whole (a full scan); its steps a run grow with the station (threads, thread_state, entries). Mender: the database performance line, ordering it by what core.held shows in use.",
  "d1f64df17eff7e82":
    "Reads deliveries, letter_deliveries whole (a full scan). Mender: the database performance line, ordering it by what core.held shows in use.",
  "d4afb9fe0f3f3b5b":
    "Runs once a chat more as the station grows: an N+1 (thread_sessions). Mender: the database performance line, ordering it by what core.held shows in use.",
  "d7e18ac7d395aa3c":
    "Its steps a run grow with the station (pending_cards, json_each). Mender: the database performance line, ordering it by what core.held shows in use.",
  "dbab52dbdc3b393a":
    "Reads thread_sessions whole (a full scan). Mender: the database performance line, ordering it by what core.held shows in use.",
  "f019f66c6d0b9d01":
    "Runs once a chat more as the station grows: an N+1 (entries). Mender: the database performance line, ordering it by what core.held shows in use.",
  "f674a9fce8e713e4":
    "Its steps a run grow with the station (threads, json_each, hidden_chats, shown_chats). Mender: the database performance line, ordering it by what core.held shows in use.",
  "f90ee8e090bb0438":
    "Reads thread_people whole (a full scan). Mender: the database performance line, ordering it by what core.held shows in use.",
  "fe4b6c3c4472e53d":
    "Reads sessions whole (a full scan). Mender: the database performance line, ordering it by what core.held shows in use.",
  "ipc-ask-bytes":
    "What crosses to the reader for each read: pool.ts give() gives every ask the station's people's names and its sessions at work whole (names, processes(), clientKeys()), so each read's ask grows with the station whatever it reads. Mender: the database performance line, ordering it by what core.held shows in use.",
};

export const ANSWER_GROWS: Record<string, string> = {
  "archiveLook":
    "The archive review's batch read of the chats to look at, every one past its idle time by design. 30 \u2192 130 items.",
  "changed chats":
    "A device's list read whole by design: the device keeps the list whole and reads it again by what changed (changed/*). 50 \u2192 150 items.",
  "changed sessions":
    "A device's list read whole by design: the device keeps the list whole and reads it again by what changed (changed/*). 50 \u2192 150 items.",
  "changed sharedChats":
    "A device's list read whole by design: the device keeps the list whole and reads it again by what changed (changed/*). 50 \u2192 150 items.",
  "changed threads":
    "A device's list read whole by design: the device keeps the list whole and reads it again by what changed (changed/*). 500 \u2192 1500 items.",
  "chats":
    "A device's interactive read answering every item of the station whole: a defect (to be paged). 50 \u2192 150 items.",
  "chats archived":
    "A device's interactive read answering every item of the station whole: a defect (to be paged). 450 \u2192 1350 items.",
  "outflowChats":
    "A batch read for Comma and the workspace's other stations, its window of a month whole by design, a page of 1000 at most. 500 \u2192 1000 items.",
  "sessions":
    "A device's list read whole by design: the device keeps the list whole and reads it again by what changed (changed/*). 50 \u2192 150 items.",
  "threadList":
    "A device's list read whole by design: the device keeps the list whole and reads it again by what changed (changed/*). 500 \u2192 1500 items.",
  "threads":
    "A device's list read whole by design: the device keeps the list whole and reads it again by what changed (changed/*). 500 \u2192 1500 items.",
};
