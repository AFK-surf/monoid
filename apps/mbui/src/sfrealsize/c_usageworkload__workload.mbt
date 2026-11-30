// Made by client/core-ts/test/real-size-app.test.ts (REAL_SIZE_WRITE=1): what the core sends `usageWorkload` as `workload`
// happens (real-size-asked.ts CAUSES), each message the ops applied to what it holds, in order.
///|
fn init {
  let asked =
    #|{"topic":"usageWorkload","scope":"ws","days":7}
  let messages =
    #|[[{"path":["buckets"],"key":["at"],"patch":1791273600000,"ops":[{"path":["agent"],"set":10260},{"path":["cpu"],"set":22950},{"path":["mem"],"set":279770563}]},{"path":["concurrent","peakValue"],"set":"13.5"}]]
  put_changes(asked, "workload", messages)
}
