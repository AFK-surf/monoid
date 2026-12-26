// The statements a search reads a thread's messages by, a batch at a time.

/// The next message numbers, in order, before the end captured for this search. The two indexes are merged before
/// fetching the messages and their edits, so a batch does not walk intervening edits. As with LAST_MESSAGE, a missing
/// entries_letters index or old letter metadata on non-messages can make the legacy lookup walk more entries.
const searchMessageKeys = (range: string, limit: string, legacy = false) => `
  SELECT n FROM ${legacy ? "legacy_said" : "entries INDEXED BY entries_said"}
    WHERE thread = ?1 AND ${range}${legacy ? "" : " AND kind = 'message' AND letter IS NULL"}
  UNION ALL
  SELECT n FROM entries
    WHERE thread = ?1 AND ${range} AND kind = 'message' AND letter IS NOT NULL
  ORDER BY n LIMIT ${limit}`;
const searchMessages = (range: string, limit: string, legacy = false) =>
  `SELECT * FROM merged WHERE thread = ?1 AND n IN (${searchMessageKeys(range, limit, legacy)}\n) ORDER BY n`;
const searchMessageTimes = (range: string, limit: string, legacy = false) =>
  `SELECT n, at FROM entries WHERE thread = ?1 AND kind = 'message' AND n IN (${searchMessageKeys(range, limit, legacy)}\n) ORDER BY n`;
export const SEARCH_FIRST_MESSAGES = searchMessages("n <= ?2", "?3");
export const SEARCH_NEXT_MESSAGES = searchMessages("n > ?2 AND n <= ?3", "?4");
export const LEGACY_SEARCH_FIRST_MESSAGES = searchMessages("n <= ?2", "?3", true);
export const LEGACY_SEARCH_NEXT_MESSAGES = searchMessages("n > ?2 AND n <= ?3", "?4", true);
export const SEARCH_FIRST_MESSAGE_TIMES = searchMessageTimes("n <= ?2", "?3");
export const SEARCH_NEXT_MESSAGE_TIMES = searchMessageTimes("n > ?2 AND n <= ?3", "?4");
export const LEGACY_SEARCH_FIRST_MESSAGE_TIMES = searchMessageTimes("n <= ?2", "?3", true);
export const LEGACY_SEARCH_NEXT_MESSAGE_TIMES = searchMessageTimes("n > ?2 AND n <= ?3", "?4", true);
