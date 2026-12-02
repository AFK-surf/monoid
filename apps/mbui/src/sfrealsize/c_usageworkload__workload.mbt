// Made by client/core-ts/test/real-size-app.test.ts (REAL_SIZE_WRITE=1): what the core sends `usageWorkload` as `workload`
// happens (real-size-asked.ts CAUSES), each message the ops applied to what it holds, in order.
///|
fn init {
  let asked =
    #|{"topic":"usageWorkload","scope":"ws","days":7}
  let messages =
    #|[[{"path":["buckets"],"key":["at"],"patch":1791273600000,"ops":[{"path":["cpu"],"set":21650},{"path":["mem"],"set":258631270},{"path":["st"],"set":"qpaRX,b9C-U,8P4jR,8eUtq,"}]}]]
  put_changes(asked, "workload", messages)
}
