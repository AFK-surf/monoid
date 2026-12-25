// Who archived a session, and the statements that archive a conversation or show it again.

/// Archived by a person.
export const MANUAL = "manual";
/// Archived by the station, for idling (or brought back by something said).
export const AUTO = "auto";

export const OWNED_WS_SQL = "(ws IS NULL OR (ws NOT LIKE 'handed:%' AND ws NOT LIKE 'coming:%'))";

const ARCHIVE_RETURNING = "RETURNING key, conv, (SELECT json_group_array(parent) FROM opened_chats WHERE child_station = '' AND child = sessions.key AND parent_station = '' AND led = 1) AS leaders, (SELECT json_group_array(parent) FROM opened_chats WHERE child_station = '' AND child = sessions.key AND parent_station = '') AS opened_parents";
export const ARCHIVE_SESSION_SQL = `UPDATE sessions SET archived_at = ?1, archived_by = ?2
  WHERE key IN (
    SELECT ?3
    UNION
    SELECT key FROM sessions WHERE key = COALESCE((SELECT NULLIF(conv, '') FROM sessions WHERE key = ?3), ?3) AND ${OWNED_WS_SQL}
    UNION
    SELECT key FROM sessions INDEXED BY sessions_conv WHERE conv = COALESCE((SELECT NULLIF(conv, '') FROM sessions WHERE key = ?3), ?3) AND ${OWNED_WS_SQL}
  ) ${ARCHIVE_RETURNING}`;
export const UNARCHIVE_SESSION_SQL = `UPDATE sessions SET archived_at = NULL, archived_by = NULL, shown_at = COALESCE(?1, shown_at)
  WHERE key IN (
    SELECT ?2
    UNION
    SELECT key FROM sessions WHERE key = COALESCE((SELECT NULLIF(conv, '') FROM sessions WHERE key = ?2), ?2) AND ${OWNED_WS_SQL}
    UNION
    SELECT key FROM sessions INDEXED BY sessions_conv WHERE conv = COALESCE((SELECT NULLIF(conv, '') FROM sessions WHERE key = ?2), ?2) AND ${OWNED_WS_SQL}
  ) ${ARCHIVE_RETURNING}`;
