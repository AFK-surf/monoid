// Made by client/core-ts/test/real-size-app.test.ts (REAL_SIZE_WRITE=1): what the core sends `usageWorkload 30d` as `workload`
// happens (real-size-asked.ts CAUSES), each message the ops applied to what it holds, in order.
///|
fn init {
  let asked =
    #|{"topic":"usageWorkload","scope":"ws","days":30}
  let messages =
    #|[[{"path":["buckets"],"key":["at"],"patch":1791266400000,"ops":[{"path":["agent"],"set":5860},{"path":["cpu"],"set":18400},{"path":["mem"],"set":218701496}]}]]
  put_changes(asked, "workload", messages)
}
