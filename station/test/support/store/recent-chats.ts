// The recent chat_list's statement, and the parts of it the station's other lists of chats are made of
// (src/store/chat-list.ts): what a page of chat_list holds, whatever index it is read by.
/// A chat with a home belongs there; otherwise it belongs to any of its sessions' workspaces, or the home workspace
/// when it has none. Unknown sessions, and sessions with no workspace, belong to the home workspace too.
const CHAT_SAID = `LEFT JOIN thread_state s ON s.thread = t.id
  LEFT JOIN entries e ON e.thread = t.id AND e.n = s.said_n AND e.kind = 'message'`;
export const CHAT_FROM = `FROM threads t
  LEFT JOIN sessions h ON h.key = t.home
  ${CHAT_SAID}`;
/// Neither a workspace nor the archive reads the home session: no lookup of it a chat.
export const CHAT_FROM_NO_HOME = `FROM threads t
  ${CHAT_SAID}`;
export const CHAT_SCOPE = `?1 IS NULL OR CASE
    WHEN t.home IS NOT NULL THEN COALESCE(h.ws, ?2) = ?1
    WHEN NOT EXISTS (SELECT 1 FROM thread_sessions m WHERE m.thread = t.id) THEN ?2 = ?1
    ELSE EXISTS (SELECT 1 FROM thread_sessions m LEFT JOIN sessions a ON a.key = m.session
                 WHERE m.thread = t.id AND COALESCE(a.ws, ?2) = ?1)
  END`;
const SCOPED_CHATS = `${CHAT_FROM}\n  WHERE ${CHAT_SCOPE}`;
const CHAT_ORDER = "ORDER BY COALESCE(e.at, t.created_at) DESC, COALESCE(e.at, 0) DESC, t.created_at DESC, t.id DESC";
export const RECENT_CHAT_LIST = `SELECT t.id, COUNT(*) OVER () AS total ${SCOPED_CHATS} ${CHAT_ORDER} LIMIT ?3`;
