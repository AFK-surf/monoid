// What a relay's enrollment is asked under (station/src/mesh/enrollment-door.ts answers it): its protocol's name, and the
// scope a workspace is.
import { createHash } from "node:crypto";

export const ENROLLMENT_ALPN = Buffer.from("stillfail/mesh-enrollment/1");
// app.monoid.build answers still.fail's workspaces as its guest (cloud/deploy.py `guests`): one cloud, so one scope,
// named by still.fail's origin as the scopes kept before it.
export function workspaceScope(origin: string, workspace: string): string {
  const trimmed = origin.replace(/\/+$/, "");
  const cloud = trimmed === "https://app.monoid.build" ? "https://app.still.fail" : trimmed;
  return createHash("sha256").update("mesh-workspace/v1\0").update(cloud).update("\0").update(workspace).digest("hex");
}
