//// Compile-time tenant-isolated repository boundary for Org and Workspace ops.
//// Every function requires an opaque `OrgScope` or `WorkspaceScope` minted by
//// `monoid_server/auth` as its first tenant argument. Passing a raw `String`
//// fails `gleam build`.

import gleam/dynamic.{type Dynamic}
import monoid_server/auth.{type OrgScope, type WorkspaceScope}
import monoid_server/errors.{type ApiError}

fn map_res(res: Result(Dynamic, #(Int, String))) -> Result(Dynamic, ApiError) {
  case res {
    Ok(v) -> Ok(v)
    Error(#(status, code)) -> Error(errors.from_status(status, code))
  }
}

pub fn get_org(scope: OrgScope, conn: Dynamic, now: Int) -> Result(Dynamic, ApiError) {
  raw_get_org(conn, auth.org_id(scope), auth.actor_sub(scope), now) |> map_res
}

pub fn update_org(scope: OrgScope, conn: Dynamic, input: Dynamic, now: Int) -> Result(Dynamic, ApiError) {
  raw_update_org(conn, auth.org_id(scope), auth.actor_sub(scope), input, now) |> map_res
}

pub fn org_teams(scope: OrgScope, conn: Dynamic, now: Int) -> Result(Dynamic, ApiError) {
  raw_org_teams(conn, auth.org_id(scope), auth.actor_sub(scope), now) |> map_res
}

pub fn create_team(scope: OrgScope, conn: Dynamic, input: Dynamic, now: Int) -> Result(Dynamic, ApiError) {
  raw_create_team(conn, auth.org_id(scope), auth.actor_sub(scope), input, now) |> map_res
}

pub fn update_team(scope: OrgScope, conn: Dynamic, team_id: String, input: Dynamic, now: Int) -> Result(Dynamic, ApiError) {
  raw_update_team(conn, auth.org_id(scope), auth.actor_sub(scope), team_id, input, now) |> map_res
}

pub fn delete_team(scope: OrgScope, conn: Dynamic, team_id: String, now: Int) -> Result(Dynamic, ApiError) {
  raw_delete_team(conn, auth.org_id(scope), auth.actor_sub(scope), team_id, now) |> map_res
}

pub fn set_team_member(scope: OrgScope, conn: Dynamic, team_id: String, target_sub: String, on: Bool, now: Int) -> Result(Dynamic, ApiError) {
  raw_set_team_member(conn, auth.org_id(scope), auth.actor_sub(scope), team_id, target_sub, on, now) |> map_res
}

pub fn org_roles(scope: OrgScope, conn: Dynamic, now: Int) -> Result(Dynamic, ApiError) {
  raw_org_roles(conn, auth.org_id(scope), auth.actor_sub(scope), now) |> map_res
}

pub fn create_role(scope: OrgScope, conn: Dynamic, input: Dynamic, now: Int) -> Result(Dynamic, ApiError) {
  raw_create_role(conn, auth.org_id(scope), auth.actor_sub(scope), input, now) |> map_res
}

pub fn update_role(scope: OrgScope, conn: Dynamic, role_id: String, input: Dynamic, now: Int) -> Result(Dynamic, ApiError) {
  raw_update_role(conn, auth.org_id(scope), auth.actor_sub(scope), role_id, input, now) |> map_res
}

pub fn delete_role(scope: OrgScope, conn: Dynamic, role_id: String, now: Int) -> Result(Dynamic, ApiError) {
  raw_delete_role(conn, auth.org_id(scope), auth.actor_sub(scope), role_id, now) |> map_res
}

pub fn org_bindings(scope: OrgScope, conn: Dynamic, now: Int) -> Result(Dynamic, ApiError) {
  raw_org_bindings(conn, auth.org_id(scope), auth.actor_sub(scope), now) |> map_res
}

pub fn add_binding(scope: OrgScope, conn: Dynamic, input: Dynamic, now: Int) -> Result(Dynamic, ApiError) {
  raw_add_binding(conn, auth.org_id(scope), auth.actor_sub(scope), input, now) |> map_res
}

pub fn remove_binding(scope: OrgScope, conn: Dynamic, binding_id: String, now: Int) -> Result(Dynamic, ApiError) {
  raw_remove_binding_org(conn, auth.org_id(scope), auth.actor_sub(scope), binding_id, now) |> map_res
}

pub fn org_workspaces(scope: OrgScope, conn: Dynamic, now: Int) -> Result(Dynamic, ApiError) {
  raw_org_workspaces(conn, auth.org_id(scope), auth.actor_sub(scope), now) |> map_res
}

pub fn create_workspace(scope: OrgScope, conn: Dynamic, input: Dynamic, now: Int) -> Result(Dynamic, ApiError) {
  raw_create_org_workspace(conn, auth.org_id(scope), auth.actor_sub(scope), input, now) |> map_res
}

pub fn update_workspace(scope: WorkspaceScope, conn: Dynamic, input: Dynamic, now: Int) -> Result(Dynamic, ApiError) {
  raw_update_org_workspace(conn, auth.ws_org_id(scope), auth.ws_actor_sub(scope), auth.ws_id(scope), input, now) |> map_res
}

pub fn delete_workspace(scope: WorkspaceScope, conn: Dynamic, now: Int) -> Result(Dynamic, ApiError) {
  raw_delete_org_workspace(conn, auth.ws_org_id(scope), auth.ws_actor_sub(scope), auth.ws_id(scope), now) |> map_res
}

pub fn access_rules(scope: WorkspaceScope, conn: Dynamic, now: Int) -> Result(Dynamic, ApiError) {
  raw_access_rules(conn, auth.ws_org_id(scope), auth.ws_actor_sub(scope), auth.ws_id(scope), now) |> map_res
}

pub fn add_access(scope: WorkspaceScope, conn: Dynamic, input: Dynamic, now: Int) -> Result(Dynamic, ApiError) {
  raw_add_access(conn, auth.ws_org_id(scope), auth.ws_actor_sub(scope), auth.ws_id(scope), input, now) |> map_res
}

pub fn remove_access(scope: WorkspaceScope, conn: Dynamic, rule_id: String, now: Int) -> Result(Dynamic, ApiError) {
  raw_remove_access(conn, auth.ws_org_id(scope), auth.ws_actor_sub(scope), auth.ws_id(scope), rule_id, now) |> map_res
}

pub fn org_members(scope: OrgScope, conn: Dynamic, now: Int) -> Result(Dynamic, ApiError) {
  raw_org_members(conn, auth.org_id(scope), auth.actor_sub(scope), now) |> map_res
}

pub fn add_org_members(scope: OrgScope, conn: Dynamic, input: Dynamic, now: Int) -> Result(Dynamic, ApiError) {
  raw_add_org_members(conn, auth.org_id(scope), auth.actor_sub(scope), input, now) |> map_res
}

pub fn update_org_member(scope: OrgScope, conn: Dynamic, target_sub: String, input: Dynamic, now: Int) -> Result(Dynamic, ApiError) {
  raw_update_org_member(conn, auth.org_id(scope), auth.actor_sub(scope), target_sub, input, now) |> map_res
}

pub fn offboard_member(scope: OrgScope, conn: Dynamic, target_sub: String, mode: String, now: Int) -> Result(Dynamic, ApiError) {
  raw_offboard_member(conn, auth.org_id(scope), auth.actor_sub(scope), target_sub, mode, now) |> map_res
}

pub fn org_pools(scope: OrgScope, conn: Dynamic, now: Int) -> Result(Dynamic, ApiError) {
  raw_org_pools(conn, auth.org_id(scope), auth.actor_sub(scope), now) |> map_res
}

pub fn create_pool(scope: OrgScope, conn: Dynamic, input: Dynamic, now: Int) -> Result(Dynamic, ApiError) {
  raw_create_pool(conn, auth.org_id(scope), auth.actor_sub(scope), input, now) |> map_res
}

pub fn update_pool(scope: OrgScope, conn: Dynamic, pool_id: String, input: Dynamic, now: Int) -> Result(Dynamic, ApiError) {
  raw_update_pool(conn, auth.org_id(scope), auth.actor_sub(scope), pool_id, input, now) |> map_res
}

pub fn delete_pool(scope: OrgScope, conn: Dynamic, pool_id: String, now: Int) -> Result(Dynamic, ApiError) {
  raw_delete_pool(conn, auth.org_id(scope), auth.actor_sub(scope), pool_id, now) |> map_res
}

pub fn bind_pool(scope: WorkspaceScope, conn: Dynamic, pool_id: String, input: Dynamic, now: Int) -> Result(Dynamic, ApiError) {
  raw_bind_pool(conn, auth.ws_org_id(scope), auth.ws_actor_sub(scope), pool_id, auth.ws_id(scope), input, now) |> map_res
}

pub fn org_stations(scope: OrgScope, conn: Dynamic, now: Int) -> Result(Dynamic, ApiError) {
  raw_org_stations(conn, auth.org_id(scope), auth.actor_sub(scope), now) |> map_res
}

pub fn create_enrollment(scope: OrgScope, conn: Dynamic, input: Dynamic, now: Int) -> Result(Dynamic, ApiError) {
  raw_create_org_enrollment(conn, auth.org_id(scope), auth.actor_sub(scope), input, now) |> map_res
}

pub fn update_station(scope: OrgScope, conn: Dynamic, station_id: String, input: Dynamic, now: Int) -> Result(Dynamic, ApiError) {
  raw_update_org_station(conn, auth.org_id(scope), auth.actor_sub(scope), station_id, input, now) |> map_res
}

pub fn remove_station(scope: OrgScope, conn: Dynamic, station_id: String, now: Int) -> Result(Dynamic, ApiError) {
  raw_remove_org_station(conn, auth.org_id(scope), auth.actor_sub(scope), station_id, now) |> map_res
}

pub fn audit_list(scope: OrgScope, conn: Dynamic, query: Dynamic, now: Int) -> Result(Dynamic, ApiError) {
  raw_audit_list(conn, auth.org_id(scope), auth.actor_sub(scope), query, now) |> map_res
}

pub fn audit_export(scope: OrgScope, conn: Dynamic, query: Dynamic, format: String, now: Int) -> Result(Dynamic, ApiError) {
  raw_audit_export(conn, auth.org_id(scope), auth.actor_sub(scope), query, format, now) |> map_res
}

pub fn verify_org_reader(scope: OrgScope, conn: Dynamic, now: Int) -> Result(Dynamic, ApiError) {
  raw_verify_org_reader(conn, auth.org_id(scope), auth.actor_sub(scope), now) |> map_res
}

@external(erlang, "monoid_orgs_ffi", "get_org")
fn raw_get_org(conn: Dynamic, org_id: String, sub: String, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "update_org")
fn raw_update_org(conn: Dynamic, org_id: String, sub: String, input: Dynamic, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "org_teams")
fn raw_org_teams(conn: Dynamic, org_id: String, sub: String, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "create_team")
fn raw_create_team(conn: Dynamic, org_id: String, sub: String, input: Dynamic, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "update_team")
fn raw_update_team(conn: Dynamic, org_id: String, sub: String, team_id: String, input: Dynamic, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "delete_team")
fn raw_delete_team(conn: Dynamic, org_id: String, sub: String, team_id: String, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "set_team_member")
fn raw_set_team_member(conn: Dynamic, org_id: String, sub: String, team_id: String, target: String, on: Bool, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "org_roles")
fn raw_org_roles(conn: Dynamic, org_id: String, sub: String, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "create_role")
fn raw_create_role(conn: Dynamic, org_id: String, sub: String, input: Dynamic, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "update_role")
fn raw_update_role(conn: Dynamic, org_id: String, sub: String, role_id: String, input: Dynamic, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "delete_role")
fn raw_delete_role(conn: Dynamic, org_id: String, sub: String, role_id: String, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "org_bindings")
fn raw_org_bindings(conn: Dynamic, org_id: String, sub: String, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "add_binding")
fn raw_add_binding(conn: Dynamic, org_id: String, sub: String, input: Dynamic, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "remove_binding_org")
fn raw_remove_binding_org(conn: Dynamic, org_id: String, sub: String, binding_id: String, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "org_workspaces")
fn raw_org_workspaces(conn: Dynamic, org_id: String, sub: String, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "create_org_workspace")
fn raw_create_org_workspace(conn: Dynamic, org_id: String, sub: String, input: Dynamic, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "update_org_workspace")
fn raw_update_org_workspace(conn: Dynamic, org_id: String, sub: String, ws_id: String, input: Dynamic, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "delete_org_workspace")
fn raw_delete_org_workspace(conn: Dynamic, org_id: String, sub: String, ws_id: String, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "access_rules")
fn raw_access_rules(conn: Dynamic, org_id: String, sub: String, ws_id: String, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "add_access")
fn raw_add_access(conn: Dynamic, org_id: String, sub: String, ws_id: String, input: Dynamic, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "remove_access")
fn raw_remove_access(conn: Dynamic, org_id: String, sub: String, ws_id: String, rule_id: String, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "org_members")
fn raw_org_members(conn: Dynamic, org_id: String, sub: String, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "add_org_members")
fn raw_add_org_members(conn: Dynamic, org_id: String, sub: String, input: Dynamic, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "update_org_member")
fn raw_update_org_member(conn: Dynamic, org_id: String, sub: String, target_sub: String, input: Dynamic, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "offboard_member")
fn raw_offboard_member(conn: Dynamic, org_id: String, sub: String, target_sub: String, mode: String, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "org_pools")
fn raw_org_pools(conn: Dynamic, org_id: String, sub: String, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "create_pool")
fn raw_create_pool(conn: Dynamic, org_id: String, sub: String, input: Dynamic, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "update_pool")
fn raw_update_pool(conn: Dynamic, org_id: String, sub: String, pool_id: String, input: Dynamic, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "delete_pool")
fn raw_delete_pool(conn: Dynamic, org_id: String, sub: String, pool_id: String, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "bind_pool")
fn raw_bind_pool(conn: Dynamic, org_id: String, sub: String, pool_id: String, ws_id: String, input: Dynamic, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "org_stations")
fn raw_org_stations(conn: Dynamic, org_id: String, sub: String, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "create_org_enrollment")
fn raw_create_org_enrollment(conn: Dynamic, org_id: String, sub: String, input: Dynamic, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "update_org_station")
fn raw_update_org_station(conn: Dynamic, org_id: String, sub: String, station_id: String, input: Dynamic, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "remove_org_station")
fn raw_remove_org_station(conn: Dynamic, org_id: String, sub: String, station_id: String, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "audit_list")
fn raw_audit_list(conn: Dynamic, org_id: String, sub: String, query: Dynamic, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "audit_export")
fn raw_audit_export(conn: Dynamic, org_id: String, sub: String, query: Dynamic, format: String, now: Int) -> Result(Dynamic, #(Int, String))

@external(erlang, "monoid_orgs_ffi", "verify_org_reader")
fn raw_verify_org_reader(conn: Dynamic, org_id: String, sub: String, now: Int) -> Result(Dynamic, #(Int, String))
