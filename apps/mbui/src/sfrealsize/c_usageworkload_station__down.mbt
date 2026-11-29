// Made by client/core-ts/test/real-size-app.test.ts (REAL_SIZE_WRITE=1): what the core sends `usageWorkload station` as `down`
// happens (real-size-asked.ts CAUSES), each message the ops applied to what it holds, in order.
///|
fn init {
  let asked =
    #|{"topic":"usageWorkload","scope":"ws","days":30,"station":"ws/maple"}
  let messages =
    #|[[{"path":["stations"],"key":["id"],"patch":"ws/willow","ops":[{"path":["online"],"set":false}]}]]
  put_changes(asked, "down", messages)
}
