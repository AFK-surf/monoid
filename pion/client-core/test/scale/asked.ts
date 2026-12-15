// Every way the app asks each topic of the scale corpus's workspace (`real-size.ts`): the names, topics and windows the
// TypeScript core's rig asks them by (client/core-ts/test/real-size-asked.ts `ASKED`, `WINDOWS`, `LONG`), moved here
// byte for byte with the workspace, for the Pion core's scale corpus (`pion/client-core/scripts/pion-scale-corpus-gen.mjs`).
import { CHAT, DRIVE, JOB, JOB_LOG_LINES, MOVES_ASKED, OTHER_WORKSPACE, OUTLINED, PEEKS, PEOPLE, PERSONAL_VAULT, PLAIN_WORKSPACE, SEARCH, VAULT_ITEM } from "./real-size.ts";

/// Each way the app asks a topic (apps/mbui/src: `.topic("name"`, sfbase/bars.mbt `place_reads`; a chat's and its
/// jobs' `compact`, sfbase/source.mbt `core_topic_params`), by a name of its own. The chat is held as it opens, its last
/// page read (`OPENS`), and again as `… six pages`, its six pages loaded (`LONG`).
const station = CHAT.station;
const key = CHAT.keys[0];
/// The changes of a tab the changelog's page asks first (apps/mbui/src/sfpages/changelog_node.mbt `changelog_page`).
export const CHANGELOG_PAGE = 30;
export const ASKED: Record<string, Record<string, unknown> & { topic: string }> = {
  "stations": { topic: "stations", scope: "ws" },
  "station": { topic: "station", scope: "ws", station },
  "stationPart archiving": { topic: "stationPart", scope: "ws", station, part: "archiving" },
  "stationPart automaticDecisions": { topic: "stationPart", scope: "ws", station, part: "automaticDecisions" },
  "stationPart profiles": { topic: "stationPart", scope: "ws", station, part: "profiles" },
  "stationPart machineLogins": { topic: "stationPart", scope: "ws", station, part: "machineLogins" },
  "stationPart logins": { topic: "stationPart", scope: "ws", station, part: "logins" },
  "stationPart updates": { topic: "stationPart", scope: "ws", station, part: "updates" },
  // (its window told first, `WINDOWS`)
  "chats": { topic: "chats", scope: "ws", mine: false },
  "chats mine": { topic: "chats", scope: "ws", mine: true },
  "chats grouped": { topic: "chats", scope: "ws", mine: false, groupBy: "project" },
  "projects": { topic: "projects", scope: "ws" },
  "project": { topic: "project", scope: "ws", name: "monoid" },
  "tags": { topic: "tags", scope: "ws" },
  // (a row pressed, held, swiped or pointed at: its chat's whole row, sfbase/rows.mbt whole_row; the chat's, its page's menu)
  "chatRow": { topic: "chatRow", station, session: key },
  "profiles": { topic: "profiles", scope: "ws" },
  // (an account's page on a station, sfpages/accounts.mbt: a Claude subscription of the chat's station lent to two more,
  // its allowance's resets of each kind; an account's page of all its stations by its key, settings/profile_new.mbt: the
  // ChatGPT one of the chat's station lent to three, its allowance the one read again, `quota`)
  "profileModels": { topic: "profileModels", scope: "ws", station, id: "openrouter-maple-0" },
  "profile": { topic: "profile", scope: "ws", station, id: "claude-maple-0" },
  "profile key": { topic: "profile", scope: "ws", key: `sub:codex:${PEOPLE[0]!.email}` },
  // (the Profile overview's pools, sfpages/profiles_overview.mbt: 大屏's Profile place, 概览 switched to)
  "profilesOverview": { topic: "profilesOverview", scope: "ws" },
  "modelCache": { topic: "modelCache", scope: "ws", span: "d7" },
  "modelCache/h6": { topic: "modelCache", scope: "ws", span: "h6" },
  "connects": { topic: "connects", scope: "ws", mine: false },
  "connects mine": { topic: "connects", scope: "ws", mine: true },
  // (a connect of the chat's station with sessions, of its runtime many: its page, and its choice of a session's list)
  "connect": { topic: "connect", scope: "ws", station, id: "c-slack-1" },
  "connectCandidates": { topic: "connectCandidates", scope: "ws", station, id: "c-slack-1" },
  "newChat": { topic: "newChat", scope: "ws" },
  "pick": { topic: "pick", station, of: "new" },
  "settings": { topic: "settings", scope: "ws" },
  "chat": { topic: "chat", station, session: key },
  "chat compact": { topic: "chat", station, session: key, compact: true },
  "chat six pages": { topic: "chat", station, session: key },
  "chat compact six pages": { topic: "chat", station, session: key, compact: true },
  "chatJobs compact": { topic: "chatJobs", station, session: key, compact: true },
  "chatJobs summary": { topic: "chatJobs", station, session: key, compact: true, summary: true },
  "history": { topic: "history", station, key },
  "agentCard": { topic: "agentCard", station, key },
  "usage": { topic: "usage", scope: "ws", days: 7 },
  "usage all": { topic: "usage", scope: "ws", days: 7, all: true },
  "usage prices": { topic: "usage", scope: "ws", days: 7, prices: true },
  "usageWorkload": { topic: "usageWorkload", scope: "ws", days: 7 },
  "usageWorkload 30d": { topic: "usageWorkload", scope: "ws", days: 30 },
  "usageWorkload station": { topic: "usageWorkload", scope: "ws", days: 30, station },
  "agentRates": { topic: "agentRates", scope: "ws" },
  "fleet": { topic: "fleet", scope: "ws" },
  "stationUpdates": { topic: "stationUpdates", scope: "ws" },
  "resources": { topic: "resources", scope: "ws", station },
  "workspace": { topic: "workspace", workspace: "ws" },
  "workspaceMarks": { topic: "workspaceMarks" },
  "workspaceMarks summary": { topic: "workspaceMarks", summary: true },
  "longJobs": { topic: "longJobs", scope: "ws" },
  "archive": { topic: "archive", scope: "ws", limit: 60 },
  "search": { topic: "search", scope: "ws", query: SEARCH },
  "chatSearch": { topic: "chatSearch", scope: "ws", query: SEARCH, station, limit: 8, elsewhere: true, exclude: key },
  // (the page's first page of the tab in view, none chosen; of another tab; and Home's card)
  "changelog": { topic: "changelog", limit: CHANGELOG_PAGE },
  "changelog station": { topic: "changelog", part: "station", limit: CHANGELOG_PAGE },
  "changelog news": { topic: "changelog", news: true },
  "devices": { topic: "devices", workspace: "ws" },
  // (of the chat of four weeks held whole: what it is made of is all of a chat held)
  "chatOutline": { topic: "chatOutline", station: OUTLINED.station, thread: OUTLINED.thread },
  // (the chat's agent's activity row, sfpages/chat_rows.mbt; its live state as it runs, 160 entries of its timeline)
  "live": { topic: "live", station, key },
  // (the chat's dev server's log: its last line, a job's row; the sheet's 300 lines, sfapp/sheets.mbt job_output_most;
  // the desktop's 400, sfdesk/jobs.mbt job_output_lines: each as long as the station reads, 64 KB at most)
  "jobLog line": { topic: "jobLog", station, job: JOB, lines: JOB_LOG_LINES[0] },
  "jobLog 300": { topic: "jobLog", station, job: JOB, lines: JOB_LOG_LINES[1] },
  "jobLog 400": { topic: "jobLog", station, job: JOB, lines: JOB_LOG_LINES[2] },
  // (a folder of 420, sfbase/drive_viewer.mbt drive_params; and as a place shows it: the phone's list, sfbase/browse.mbt,
  // and a desktop page's columns, sfdesk/drive.mbt, where names may be changed)
  "drive": { topic: "drive", ...DRIVE },
  "driveBrowse phone": { topic: "driveBrowse", owner: "page", place: "phone", view: "list", ...DRIVE },
  "driveBrowse columns": { topic: "driveBrowse", owner: "page", place: "p1", view: "columns", ...DRIVE, write: true },
  // (the notices page, sfpages/notifications.mbt: as many as are kept, notices.ts KEEP)
  "notices": { topic: "notices", workspace: "ws" },
  // (安全模式, sfpages/security.mbt: the twelve members' devices, the five stations)
  "lock": { topic: "lock", workspace: "ws" },
  // (the vault, sfpages/vault.mbt and vault_item.mbt: 36 secrets, the uses of the most used one)
  "vaults": { topic: "vaults", workspace: PLAIN_WORKSPACE },
  "vaultItems": { topic: "vaultItems", workspace: PLAIN_WORKSPACE, vault: PERSONAL_VAULT },
  "vaultUses": { topic: "vaultUses", workspace: PLAIN_WORKSPACE, vault: PERSONAL_VAULT, item: VAULT_ITEM },
  // (adding a station, sfapp/settings/station_add.mbt; a station's workspaces, sfpages/station_page.mbt)
  "joinable": { topic: "joinable", workspace: "ws" },
  "memberships": { topic: "memberships", station },
  // (a station's screens, sfpages/station_page.mbt; its network, sfpages/station_facts.mbt; the workspace's ways,
  // sfpages/workspace_page.mbt)
  "screens": { topic: "screens", station },
  // (a station's terminals among its screens, sfpages/station_terminals_node.mbt: none open there)
  "terminals": { topic: "terminals", station },
  "stationNet": { topic: "stationNet", station },
  "workspaceWays": { topic: "workspaceWays", workspace: "ws" },
  // (what the chat and others wrote each other, sfdesk/letters.mbt; its things, sfpages/things.mbt, and looked in)
  "chatLetters": { topic: "chatLetters", station, thread: CHAT.thread },
  "chatThings": { topic: "chatThings", station, thread: CHAT.thread },
  "chatThings q": { topic: "chatThings", station, thread: CHAT.thread, q: "png" },
  // Those of one thing whose size nothing in the core bounds, at the most their station sends: a station's presets
  // (sfpages/presets.mbt); a link's card (sfpages/peeks.mbt), a page's with its icon and picture inline, a pull
  // request's; a file a message names, a picture's peek and a text's; a message of another chat a link names; a job
  // (sfdesk/service_tab.mbt), the soak with all the notices its station shows.
  "presets": { topic: "presets", station },
  // (others' presets, asked at a press: views/presets.ts, read of the stations as it is shown)
  "otherPresets": { topic: "otherPresets", scope: "ws" },
  // (what of Maple moves to another station, sfpages/station_move_node.mbt: whether its page shows 迁移; the page, its
  // modules closed; 聊天 open, as it opens by itself; and that list scrolled to the most it shows, move.ts MOVE_SHOWN_MOST)
  "stationMove station": { topic: "stationMove", station, ...MOVES_ASKED[0]! },
  "stationMove": { topic: "stationMove", station, ...MOVES_ASKED[1]! },
  "stationMove chats": { topic: "stationMove", station, ...MOVES_ASKED[2]! },
  "stationMove chats most": { topic: "stationMove", station, ...MOVES_ASKED[3]! },
  "linkPreview page": { topic: "linkPreview", station, url: PEEKS.page },
  "linkPreview run": { topic: "linkPreview", station, url: PEEKS.run },
  "linkPreview pull": { topic: "linkPreview", station, url: PEEKS.pull },
  "filePeek picture": { topic: "filePeek", station, key, path: PEEKS.picture },
  "filePeek text": { topic: "filePeek", station, key, path: PEEKS.text },
  "messagePeek": { topic: "messagePeek", station, thread: PEEKS.message.thread, seq: PEEKS.message.seq },
  "chatPeek": { topic: "chatPeek", station, session: key },
  "job": { topic: "job", station, id: "job-maple-3" },
  // (the person's drafts of 待派发, as the device carries them: views/board-drafts.ts; last, so that it moves none of
  // the others' times on the rig's clock)
  "boardDrafts": { topic: "boardDrafts", scope: "ws" },
  // (the 远程 page's folders and bookmarks as the device keeps them: `cc_ws_records.pion`)
  "wsRecords": { topic: "wsRecords", workspace: "ws" },
  "chatSubchats q": { topic: "chatSubchats", station, session: key, q: SEARCH },
};

/// The chats' lists' windows as the app first tells them (`chats.window`; apps/mbui sfbase/rows.mbt `first_window`): the
/// rows its room shows and a screen more, rounded up to ten, the same 30 on 小屏 (390×844, rows of 66) and on a wide
/// screen (1280×800, rows of 54); `WINDOW_STEP` more as one is scrolled near its foot (`window_step`: a screen of rows,
/// 20 at least).
export const WINDOWS: Record<string, number> = { "chats": 30, "chats mine": 30, "chats grouped": 26 };
export const WINDOW_STEP = 20;
/// Those measured with the chat's six pages loaded (`CHAT_MESSAGES`), the rest with its last alone.
export const LONG = new Set(["chat six pages", "chat compact six pages"]);
