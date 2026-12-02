// Made by client/core-ts/test/real-size-app.test.ts (REAL_SIZE_WRITE=1): what the core sends `usageWorkload station` as `workload`
// happens (real-size-asked.ts CAUSES), each message the ops applied to what it holds, in order.
///|
fn init {
  let asked =
    #|{"topic":"usageWorkload","scope":"ws","days":30,"station":"ws/maple"}
  let messages =
    #|[[{"path":["buckets"],"key":["at"],"patch":1791266400000,"ops":[{"path":["agent"],"set":3660},{"path":["cpu"],"set":7200},{"path":["cpuPeak"],"set":9000},{"path":["mem"],"set":86161490},{"path":["peak"],"set":6}]},{"path":["cpu","avgValue"],"set":"4.5 核"},{"path":["stations"],"key":["id"],"patch":"ws/maple","ops":[{"path":["cpuText"],"set":"4.5 / 16 核"}]}]]
  put_changes(asked, "workload", messages)
}
