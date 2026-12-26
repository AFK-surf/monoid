# Shared words and station notice codes (for agents)

- Never change, rename or remove a shipped `station.*` key in `catalog/*/station.json` or `catalog/*/station.refused.json` (its placeholders or its meaning); add a new key instead. Codes are stored in `entries.notice` and sent by older stations, so a changed or removed key makes stored notices fall back to the station's text or be re-said in new words.
- A shipped `station.refused.*` key whose last use goes is listed in `RETIRED` (`station/test/refusal-catalog.test.ts`) with the day and the reason, its words kept for older stations. Drop the key and its entry together only once `OLDEST_STATION` is past the last build that sent it.
