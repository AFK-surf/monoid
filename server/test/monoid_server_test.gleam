import gleam/list
import gleam/option.{None, Some}
import monoid_server/auth
import monoid_server/errors
import monoid_server/ops

pub fn main() {
  test_opaque_scopes()
  test_ops_three_way_consistency_and_mutation()
  test_honest_errors()
  test_ui_and_audit_helpers()
  assert_ok(True, "all_unit_tests_passed")
}

fn test_opaque_scopes() {
  let assert Error("unauthorized") = auth.authenticated_actor("")
  let assert Ok(actor) = auth.authenticated_actor("u1")
  let assert "u1" = auth.actor_id(actor)
  let assert Error("invalid_scope") = auth.enter_org(actor, "")
  let assert Error("org_not_found") = auth.enter_org(actor, "bad_prefix")
  let assert Ok(org) = auth.enter_org(actor, "org_abc")
  let assert "org_abc" = auth.org_id(org)
  let assert "u1" = auth.actor_sub(org)
  let assert Error("workspace_not_found") = auth.enter_workspace(org, "")
  let assert Ok(ws) = auth.enter_workspace(org, "ws_1")
  let assert "org_abc" = auth.ws_org_id(ws)
  let assert "ws_1" = auth.ws_id(ws)
  let assert "u1" = auth.ws_actor_sub(ws)
}

fn test_ops_three_way_consistency_and_mutation() {
  let specs = ops.all_ops()
  let actual = actual_route_keys()
  let openapi = openapi_route_keys()
  let assert Ok(count) = ops.check_consistency(actual, specs, openapi)
  let assert True = count == list.length(specs)
  let assert True = count >= 46

  // Mutation verification: removing ANY single mounted handler from dispatch_handlers()
  // MUST turn 3-way consistency red (proving actual_route_keys is non-tautological).
  let assert True = handler_mutation_turns_red(specs, openapi)

  // Mutation verification: deleting any single route from actual/openapi MUST turn red.
  let assert [_, ..mutated_actual] = actual
  let assert Error("actual_ops_mismatch") =
    ops.check_consistency(mutated_actual, specs, openapi)

  let assert [_, ..mutated_openapi] = openapi
  let assert Error("openapi_ops_mismatch") =
    ops.check_consistency(actual, specs, mutated_openapi)

  // Duplicate verification: duplicating any route MUST fail.
  let assert [first, ..] = actual
  let assert Error("duplicate_actual_route") =
    ops.check_consistency([first, ..actual], specs, openapi)

  // Route matching, path_params, success_status, and healthz summary verification
  let assert Some(m) = ops.match_route("GET", "/v1/orgs/org_1/teams")
  let assert "teams_list" = m.spec.id
  let assert [#("org", "org_1")] = m.params
  let assert None = ops.match_route("DELETE", "/healthz")

  let assert [] = ops.path_params("/healthz")
  let assert ["org"] = ops.path_params("/v1/orgs/:org")
  let assert ["org", "team"] = ops.path_params("/v1/orgs/:org/teams/:team")
  let assert ["org", "team", "sub"] =
    ops.path_params("/v1/orgs/:org/teams/:team/members/:sub")

  let created_ids =
    specs
    |> list.filter(fn(s) { s.success_status == 201 })
    |> list.map(fn(s) { s.id })
  let assert [
    "admin_orgs_create",
    "teams_create",
    "roles_create",
    "bindings_create",
    "workspaces_create",
    "ws_access_add",
    "pools_create",
    "stations_enroll",
  ] = created_ids
  let assert True =
    list.all(specs, fn(s) { s.success_status == 200 || s.success_status == 201 })

  let assert Some(hz) = ops.match_route("GET", "/healthz")
  let assert "Process liveness check" = hz.spec.summary
}

fn handler_mutation_turns_red(
  specs: List(ops.OpSpec),
  openapi: List(String),
) -> Bool {
  let assert True = handler_mutation_check(specs, openapi)
  True
}

fn test_honest_errors() {
  let e503 = errors.service_unavailable("db_busy", 0)
  let assert 503 = e503.status
  let assert 1 = e503.retry_after
  let e504 = errors.outcome_unknown("commit_dropped")
  let assert 504 = e504.status
  let assert "outcome_unknown" = e504.code
  let e500 = errors.internal("boom")
  let assert 500 = e500.status
  let mapped = errors.from_status(503, "db_down")
  let assert 503 = mapped.status
  let assert 1 = mapped.retry_after
}

fn test_ui_and_audit_helpers() {
  let assert True = run_erlang_unit_checks()
}

fn assert_ok(cond: Bool, _label: String) {
  let assert True = cond
  Nil
}

@external(erlang, "monoid_server_app", "actual_route_keys")
fn actual_route_keys() -> List(String)

@external(erlang, "monoid_server_app", "openapi_route_keys")
fn openapi_route_keys() -> List(String)

@external(erlang, "monoid_unit_checks", "run_all")
fn run_erlang_unit_checks() -> Bool

@external(erlang, "monoid_unit_checks", "handler_mutation_check")
fn handler_mutation_check(
  specs: List(ops.OpSpec),
  openapi: List(String),
) -> Bool
