// What `settleBackups` (backup-config.ts) goes by on a running station: the workspaces it is in as cloud.json says, and
// what its store still holds of them and of the targets.
import type { Cloud } from "../cloud/state.ts";
import { cloudHasOf, cloudLeftThere, cloudPinnedWs } from "../store/cloud-archive.ts";
import type { Store } from "../store/store.ts";
import type { BackupStanding, NormalizedBackupConfig } from "./backup-config.ts";
import { deleteTargetScope, takersAt } from "./catalog-access.ts";

/// Null while it is in no workspace, or its removal was said: nothing is let go of then. One it is in but takes no members
/// of now (`Cloud.leftOut`) is not left: its targets, their keys and the copies there stay.
export function backupStanding(cloud: Pick<Cloud, "home" | "joinedWorkspaces">, db: Store["db"], backup: () => NormalizedBackupConfig, now: number): BackupStanding | null {
  const home = cloud.home();
  if (home === null) return null;
  return {
    home, joined: cloud.joinedWorkspaces(), now,
    wrote: (t) => cloudPinnedWs(db, deleteTargetScope(t)),
    holds: (ws) => cloudHasOf(db, ws, ws === home),
    owed: (t) => {
      const scope = deleteTargetScope(t);
      return cloudLeftThere(db, t.id, scope, t.ws ?? "", takersAt(backup().s3, scope));
    },
  };
}
