// Made by client/core-ts/test/real-size-app.test.ts (REAL_SIZE_WRITE=1): what the core sends `usageWorkload 30d` as `workload`
// happens (real-size-asked.ts CAUSES), each message the ops applied to what it holds, in order.
///|
fn init {
  let asked =
    #|{"topic":"usageWorkload","scope":"ws","days":30}
  let messages =
    #|[[{"path":["buckets"],"key":["at"],"patch":1791266400000,"ops":[{"path":["agent"],"set":3660},{"path":["cpu"],"set":19050},{"path":["mem"],"set":242189598},{"path":["st"],"set":"2Z0lB,6ttZR,pPu,lJdYK,"}]},{"path":["stations"],"key":["id"],"patch":"ws/maple","ops":[{"path":["cpuText"],"set":"4.5 / 16 核"}]}]]
  put_changes(asked, "workload", messages)
}
