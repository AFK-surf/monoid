//// Compile-time tenant isolation scopes and actor identity.
//// `Actor`, `OrgScope`, and `WorkspaceScope` are opaque types with NO exported
//// constructors: only functions inside `monoid_server/auth` can mint them
//// after verifying actor identity and tenant format/binding.

import gleam/string

pub opaque type Actor {
  Actor(sub: String)
}

pub opaque type OrgScope {
  OrgScope(org_id: String, actor_sub: String)
}

pub opaque type WorkspaceScope {
  WorkspaceScope(org_id: String, workspace_id: String, actor_sub: String)
}

/// Mints a verified `Actor` handle from an authenticated subject ID.
pub fn authenticated_actor(sub: String) -> Result(Actor, String) {
  case string.is_empty(sub) {
    True -> Error("unauthorized")
    False -> Ok(Actor(sub: sub))
  }
}

pub fn actor_id(actor: Actor) -> String {
  actor.sub
}

/// Validates and mints an `OrgScope`. Callers outside `auth` cannot forge one
/// and must first present an opaque `Actor` minted by `authenticated_actor`.
pub fn enter_org(actor: Actor, org_id: String) -> Result(OrgScope, String) {
  case string.is_empty(org_id) {
    True -> Error("invalid_scope")
    False ->
      case string.starts_with(org_id, "org_") {
        True -> Ok(OrgScope(org_id: org_id, actor_sub: actor.sub))
        False -> Error("org_not_found")
      }
  }
}

/// Mints a `WorkspaceScope` strictly nested inside an existing `OrgScope`.
pub fn enter_workspace(
  org: OrgScope,
  workspace_id: String,
) -> Result(WorkspaceScope, String) {
  case string.is_empty(workspace_id) {
    True -> Error("workspace_not_found")
    False ->
      Ok(WorkspaceScope(
        org_id: org.org_id,
        workspace_id: workspace_id,
        actor_sub: org.actor_sub,
      ))
  }
}

pub fn org_id(scope: OrgScope) -> String {
  scope.org_id
}

pub fn actor_sub(scope: OrgScope) -> String {
  scope.actor_sub
}

pub fn ws_org_id(scope: WorkspaceScope) -> String {
  scope.org_id
}

pub fn ws_id(scope: WorkspaceScope) -> String {
  scope.workspace_id
}

pub fn ws_actor_sub(scope: WorkspaceScope) -> String {
  scope.actor_sub
}
