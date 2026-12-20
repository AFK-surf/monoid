//// Single Source of Truth for all HTTP routes, auth metadata, and OpenAPI 3.1.
//// The actual HTTP router, `/__meta/ops`, and `/openapi.json` are all projected
//// mechanically from `all_ops()`.

import gleam/list
import gleam/option.{type Option, None, Some}
import gleam/string

pub type OpSpec {
  OpSpec(
    id: String,
    method: String,
    pattern: String,
    auth_mode: String,
    permission: String,
    scope_kind: String,
    summary: String,
  )
}

pub type MatchedOp {
  MatchedOp(spec: OpSpec, params: List(#(String, String)))
}

pub fn all_ops() -> List(OpSpec) {
  [
    OpSpec("healthz", "GET", "/healthz", "public", "none", "none", "Liveness and DB/Port health"),
    OpSpec("openapi", "GET", "/openapi.json", "public", "none", "none", "Projected OpenAPI 3.1 spec"),
    OpSpec("meta_ops", "GET", "/__meta/ops", "public", "none", "none", "Projected route ops metadata"),
    OpSpec("admin_orgs_list", "GET", "/v1/admin/orgs", "operator", "operator", "global", "List all orgs"),
    OpSpec("admin_orgs_create", "POST", "/v1/admin/orgs", "operator", "operator", "global", "Create an org"),
    OpSpec("admin_orgs_get", "GET", "/v1/admin/orgs/:org", "operator", "operator", "org", "Get an org as operator"),
    OpSpec("admin_orgs_update", "PATCH", "/v1/admin/orgs/:org", "operator", "operator", "org", "Update org quotas/status"),
    OpSpec("orgs_list", "GET", "/v1/orgs", "account", "none", "global", "List caller orgs"),
    OpSpec("org_get", "GET", "/v1/orgs/:org", "org_scope", "org.read", "org", "Get org summary"),
    OpSpec("org_update", "PATCH", "/v1/orgs/:org", "org_scope", "org.settings.write", "org", "Update org settings"),
    OpSpec("teams_list", "GET", "/v1/orgs/:org/teams", "org_scope", "org.read", "org", "List org teams"),
    OpSpec("teams_create", "POST", "/v1/orgs/:org/teams", "org_scope", "people.manage", "team", "Create org team"),
    OpSpec("teams_update", "PATCH", "/v1/orgs/:org/teams/:team", "org_scope", "people.manage", "team", "Update/move org team"),
    OpSpec("teams_delete", "DELETE", "/v1/orgs/:org/teams/:team", "org_scope", "people.manage", "team", "Delete org team"),
    OpSpec("team_member_add", "PUT", "/v1/orgs/:org/teams/:team/members/:sub", "org_scope", "people.manage", "team", "Add member to team"),
    OpSpec("team_member_remove", "DELETE", "/v1/orgs/:org/teams/:team/members/:sub", "org_scope", "people.manage", "team", "Remove member from team"),
    OpSpec("roles_list", "GET", "/v1/orgs/:org/roles", "org_scope", "org.read", "org", "List org roles"),
    OpSpec("roles_create", "POST", "/v1/orgs/:org/roles", "org_scope", "roles.manage", "org", "Create custom role"),
    OpSpec("roles_update", "PATCH", "/v1/orgs/:org/roles/:role", "org_scope", "roles.manage", "org", "Update custom role"),
    OpSpec("roles_delete", "DELETE", "/v1/orgs/:org/roles/:role", "org_scope", "roles.manage", "org", "Delete custom role"),
    OpSpec("bindings_list", "GET", "/v1/orgs/:org/bindings", "org_scope", "org.read", "org", "List role bindings"),
    OpSpec("bindings_create", "POST", "/v1/orgs/:org/bindings", "org_scope", "bindings.manage", "org", "Create role binding"),
    OpSpec("bindings_delete", "DELETE", "/v1/orgs/:org/bindings/:binding", "org_scope", "bindings.manage", "org", "Delete role binding"),
    OpSpec("workspaces_list", "GET", "/v1/orgs/:org/workspaces", "org_scope", "org.read", "org", "List org workspaces"),
    OpSpec("workspaces_create", "POST", "/v1/orgs/:org/workspaces", "org_scope", "workspaces.manage", "team", "Create org workspace"),
    OpSpec("workspaces_update", "PATCH", "/v1/orgs/:org/workspaces/:ws", "org_scope", "workspaces.manage", "workspace", "Update org workspace"),
    OpSpec("workspaces_delete", "DELETE", "/v1/orgs/:org/workspaces/:ws", "org_scope", "workspaces.manage", "workspace", "Delete org workspace"),
    OpSpec("ws_access_list", "GET", "/v1/orgs/:org/workspaces/:ws/access", "org_scope", "org.read", "workspace", "List workspace access rules"),
    OpSpec("ws_access_add", "POST", "/v1/orgs/:org/workspaces/:ws/access", "org_scope", "workspaces.manage", "workspace", "Add workspace access rule"),
    OpSpec("ws_access_remove", "DELETE", "/v1/orgs/:org/workspaces/:ws/access/:rule", "org_scope", "workspaces.manage", "workspace", "Remove workspace access rule"),
    OpSpec("members_list", "GET", "/v1/orgs/:org/members", "org_scope", "org.read", "org", "List org members"),
    OpSpec("members_add", "POST", "/v1/orgs/:org/members", "org_scope", "people.manage", "org", "Add/invite org members"),
    OpSpec("members_update", "PATCH", "/v1/orgs/:org/members/:sub", "org_scope", "people.manage", "org", "Update org member status"),
    OpSpec("members_offboard", "POST", "/v1/orgs/:org/members/:sub/offboard", "org_scope", "people.manage", "org", "Offboard org member"),
    OpSpec("pools_list", "GET", "/v1/orgs/:org/pools", "org_scope", "org.read", "org", "List compute pools"),
    OpSpec("pools_create", "POST", "/v1/orgs/:org/pools", "org_scope", "infra.manage", "team", "Create compute pool"),
    OpSpec("pools_update", "PATCH", "/v1/orgs/:org/pools/:pool", "org_scope", "infra.manage", "pool", "Update compute pool"),
    OpSpec("pools_delete", "DELETE", "/v1/orgs/:org/pools/:pool", "org_scope", "infra.manage", "pool", "Delete compute pool"),
    OpSpec("pool_ws_bind", "PUT", "/v1/orgs/:org/pools/:pool/workspaces/:ws", "org_scope", "infra.manage", "pool", "Bind pool to workspace"),
    OpSpec("pool_ws_unbind", "DELETE", "/v1/orgs/:org/pools/:pool/workspaces/:ws", "org_scope", "infra.manage", "pool", "Unbind pool from workspace"),
    OpSpec("stations_list", "GET", "/v1/orgs/:org/stations", "org_scope", "org.read", "org", "List org stations"),
    OpSpec("stations_enroll", "POST", "/v1/orgs/:org/stations/enrollments", "org_scope", "infra.manage", "org", "Enroll org station"),
    OpSpec("stations_update", "PATCH", "/v1/orgs/:org/stations/:station", "org_scope", "infra.manage", "org", "Update/place org station"),
    OpSpec("stations_delete", "DELETE", "/v1/orgs/:org/stations/:station", "org_scope", "infra.manage", "org", "Remove org station"),
    OpSpec("audit_list", "GET", "/v1/orgs/:org/audit", "org_scope", "audit.read", "org", "List org audit events"),
    OpSpec("audit_export", "GET", "/v1/orgs/:org/audit/export", "org_scope", "audit.read", "org", "Export org audit log as JSONL or CSV"),
    OpSpec("pion_verify", "POST", "/v1/orgs/:org/pion/verify", "org_scope", "org.read", "org", "Verify lock/canonical rules via Pion Port"),
    OpSpec("pion_sched", "POST", "/v1/orgs/:org/pion/sched", "org_scope", "org.read", "org", "Run sched_core policy/decision via Pion Port"),
  ]
}

pub fn match_route(method: String, path: String) -> Option(MatchedOp) {
  let req_segs = split_path(path)
  find_match(all_ops(), string.uppercase(method), req_segs)
}

fn find_match(
  specs: List(OpSpec),
  method: String,
  req_segs: List(String),
) -> Option(MatchedOp) {
  case specs {
    [] -> None
    [spec, ..rest] ->
      case spec.method == method {
        False -> find_match(rest, method, req_segs)
        True ->
          case match_segs(split_path(spec.pattern), req_segs, []) {
            Some(params) -> Some(MatchedOp(spec: spec, params: params))
            None -> find_match(rest, method, req_segs)
          }
      }
  }
}

fn split_path(path: String) -> List(String) {
  path
  |> string.split("/")
  |> list.filter(fn(s) { !string.is_empty(s) })
}

fn match_segs(
  pat: List(String),
  req: List(String),
  acc: List(#(String, String)),
) -> Option(List(#(String, String))) {
  case pat, req {
    [], [] -> Some(list.reverse(acc))
    [p, ..prest], [r, ..rrest] ->
      case string.starts_with(p, ":") {
        True -> {
          let name = string.drop_start(p, 1)
          match_segs(prest, rrest, [#(name, r), ..acc])
        }
        False ->
          case p == r {
            True -> match_segs(prest, rrest, acc)
            False -> None
          }
      }
    _, _ -> None
  }
}

pub fn openapi_path(pattern: String) -> String {
  pattern
  |> string.split("/")
  |> list.map(fn(seg) {
    case string.starts_with(seg, ":") {
      True -> "{" <> string.drop_start(seg, 1) <> "}"
      False -> seg
    }
  })
  |> string.join("/")
}

pub fn route_key(spec: OpSpec) -> String {
  spec.method
  <> " "
  <> spec.pattern
  <> "|"
  <> spec.auth_mode
  <> "|"
  <> spec.permission
  <> "|"
  <> spec.scope_kind
}

/// Checks three-way equality across `{actual_routes, ops_specs, openapi_routes}`
/// including auth metadata, rejecting duplicates and any missing/extra entry.
pub fn check_consistency(
  actual_routes: List(String),
  ops_specs: List(OpSpec),
  openapi_routes: List(String),
) -> Result(Int, String) {
  let ops_keys = list.map(ops_specs, route_key)
  let actual_sorted = list.sort(actual_routes, string.compare)
  let ops_sorted = list.sort(ops_keys, string.compare)
  let openapi_sorted = list.sort(openapi_routes, string.compare)
  case has_duplicate(ops_sorted) {
    True -> Error("duplicate_ops_route")
    False ->
      case has_duplicate(actual_sorted) {
        True -> Error("duplicate_actual_route")
        False ->
          case has_duplicate(openapi_sorted) {
            True -> Error("duplicate_openapi_route")
            False ->
              case actual_sorted == ops_sorted {
                False -> Error("actual_ops_mismatch")
                True ->
                  case openapi_sorted == ops_sorted {
                    False -> Error("openapi_ops_mismatch")
                    True -> Ok(list.length(ops_sorted))
                  }
              }
          }
      }
  }
}

fn has_duplicate(sorted: List(String)) -> Bool {
  case sorted {
    [] | [_] -> False
    [a, b, ..rest] ->
      case a == b {
        True -> True
        False -> has_duplicate([b, ..rest])
      }
  }
}

@external(erlang, "monoid_server_app", "ops_json")
pub fn ops_json() -> String

@external(erlang, "monoid_server_app", "openapi_json")
pub fn openapi_json() -> String
