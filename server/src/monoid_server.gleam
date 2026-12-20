//// Monoid enterprise Org control-plane server entrypoint.
//// Uses compile-time opaque scopes (`auth`), typed repository boundary (`org_repo`),
//// single-source-of-truth route table (`ops`), honest error mapping (`errors`),
//// and delegates runtime execution to `monoid_server_app`.

import monoid_server/auth
import monoid_server/errors
import monoid_server/ops
import monoid_server/org_repo

pub fn main() {
  let _ = ops.all_ops()
  let _ = auth.org_id
  let _ = org_repo.get_org
  let _ = errors.outcome_unknown
  start_server()
}

@external(erlang, "monoid_server_app", "start_from_env")
pub fn start_server() -> Nil
