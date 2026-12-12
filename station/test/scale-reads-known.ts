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
  "usageWorkload | station | 01de48eaed2349b3 | steps": 4813,
  "usageWorkload | station | 01de48eaed2349b3 | stepsMax": 4813,
  "usageWorkload | station | ipc-ask-bytes | steps": 7989,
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
    "The read's statements or steps for each item it answers grow with the station. Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "00976c5ed791b4d0":
    "Its steps a run grow with the station (thread_sessions). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "01de48eaed2349b3":
    "Its steps a run grow with the station (turn_workload_ended, sessions). Covering table reduced steps from 7615 to 4813; pre-aggregated bucket counts remain future work.",
  "040e5703f35418a2":
    "Reads thread_state, merged whole (a full scan). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "0e9e6305c6872319":
    "Runs once a chat more as the station grows: an N+1 (entries). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "1bece64ab1029aa2":
    "Its steps a run grow with the station (chat_shares, json_each). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "2aac72e57224e212":
    "Reads letters, letter_deliveries, threads, reads whole (a full scan). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "2fda11798f46633f":
    "Reads recent_chat_rows whole (a full scan). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "313294b377a5db3e":
    "Runs once a chat more as the station grows: an N+1 (dismissed). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "3151ed7eb1245907":
    "Reads sessions whole (a full scan); its steps a run grow with the station (sessions). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "35ccfaa0daad98c2":
    "Reads sessions, json_each whole (a full scan); its steps a run grow with the station (sessions, json_each). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "4daf2f34ced0d5c5":
    "Its steps a run grow with the station (muted_chats, json_each). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "56e069b5ab60b29b":
    "Its steps a run grow with the station (opened_chats, sessions, json_each). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "5a4596b2c11cecbd":
    "Reads sessions whole (a full scan). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "5a92f3ce6b49a27b":
    "Reads threads, reads whole (a full scan). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "65e812284111cee6":
    "Runs once a chat more as the station grows: an N+1 (entries). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "680cde19871eaf8e":
    "Its steps a run grow with the station (opened_chats, sessions, json_each). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "78b46a3dfb28fb3e":
    "Runs once a chat more as the station grows: an N+1 (threads). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "7d84ac30a11bab4c":
    "Reads threads, reads whole (a full scan). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "7fbcd9c7825705cf":
    "Runs once a chat more as the station grows: an N+1 (pending_system_cards, closed_cards). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "88c8dde87fbbccb8":
    "Reads thread_sessions, sessions whole (a full scan). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "948d8e0e2e76ca23":
    "Reads archive_mark_meta whole (a full scan). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "95712d176a219971":
    "Reads sessions whole (a full scan). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "9d40629f0f79431b":
    "Its steps a run grow with the station (reads, json_each). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "a45795232eaad9ad":
    "Runs once a chat more as the station grows: an N+1 (kept_chats). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "a5616f5e4815ea8e":
    "Reads entries, page whole (a full scan). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "ab91ebe1d4ce0a4c":
    "Reads ? whole (a full scan). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "ae0497b08333943b":
    "Its steps a run grow with the station (archive_suggestions, json_each, archive_verdicts). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "b04e758181906df5":
    "Reads merged whole (a full scan); its steps a run grow with the station (merged). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "bd6cb4c4c4179514":
    "Runs once a chat more as the station grows: an N+1 (entries). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "c1b408d73c06da3d":
    "Runs once a chat more as the station grows: an N+1 (turns). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "d15a5f0fb14b3e52":
    "Reads threads, thread_state, entries whole (a full scan); its steps a run grow with the station (threads, thread_state, entries). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "d1f64df17eff7e82":
    "Reads deliveries, letter_deliveries whole (a full scan). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "d4afb9fe0f3f3b5b":
    "Runs once a chat more as the station grows: an N+1 (thread_sessions). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "d7e18ac7d395aa3c":
    "Its steps a run grow with the station (pending_cards, json_each). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "dbab52dbdc3b393a":
    "Reads thread_sessions whole (a full scan). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "f019f66c6d0b9d01":
    "Runs once a chat more as the station grows: an N+1 (entries). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "f674a9fce8e713e4":
    "Its steps a run grow with the station (threads, json_each, hidden_chats, shown_chats). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "f90ee8e090bb0438":
    "Reads thread_people whole (a full scan). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "fe4b6c3c4472e53d":
    "Reads sessions whole (a full scan). Mender: none yet; the database performance line orders it by what core.held shows in use.",
  "ipc-ask-bytes":
    "What crosses to the reader for each read: pool.ts give() gives every ask the station's people's names and its sessions at work whole (names, processes(), clientKeys()), so each read's ask grows with the station whatever it reads. Mender: none yet; the database performance line orders it by what core.held shows in use.",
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
