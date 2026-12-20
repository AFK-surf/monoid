import gleam/dynamic
import monoid_server/org_repo

pub fn bypass(conn: dynamic.Dynamic) {
  // MUST fail compilation: org_repo.get_org requires opaque OrgScope, not a raw String.
  org_repo.get_org("org_forged", conn, 1)
}
