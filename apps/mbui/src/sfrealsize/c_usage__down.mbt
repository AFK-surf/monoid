// Made by client/core-ts/test/real-size-app.test.ts (REAL_SIZE_WRITE=1): what the core sends `usage` as `down`
// happens (real-size-asked.ts CAUSES), each message the ops applied to what it holds, in order.
///|
fn init {
  let asked =
    #|{"topic":"usage","scope":"ws","days":7}
  let messages =
    #|[[{"path":["notes"],"set":["Willow 离线，按上次读到的用量计入","Ash 离线，其用量未计入"]}]]
  put_changes(asked, "down", messages)
}
