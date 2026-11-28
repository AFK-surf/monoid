// Made by client/core-ts/test/real-size-app.test.ts (REAL_SIZE_WRITE=1): what the core sends `usageWorkload station` as `workload`
// happens (real-size-asked.ts CAUSES), each message the ops applied to what it holds, in order.
///|
fn init {
  let asked =
    #|{"topic":"usageWorkload","scope":"ws","days":30,"station":"ws/maple"}
  let messages =
    #|[[{"path":["buckets"],"key":["at"],"patch":1791266400000,"ops":[{"path":["agent"],"set":2700},{"path":["cpu"],"set":5250},{"path":["cpuPeak"],"set":7050},{"path":["mem"],"set":72068628},{"path":["peak"],"set":5}]}]]
  put_changes(asked, "workload", messages)
}
