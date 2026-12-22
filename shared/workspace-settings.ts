// Workspace-wide settings shared across a workspace's stations and members (api/routes/workspace-settings.ts and
// views/workspace-settings.ts): each device carries the newest record for a workspace to that workspace's stations,
// as progress-prefs.ts does per person. Pure.
import { RecordRefusal, canonical } from "./preset-records.ts";

/// Reserved `user_folders.sub` key for workspace-shared folders (cannot collide with any auth subject).
export const SHARED_FOLDERS_SUB = "*shared*";
/// Reserved `pins.viewer` key for workspace-shared folder assignments (cannot collide with any member email).
export const SHARED_FOLDER_VIEWER = "*shared*";

/// Workspace-wide switches carried across a workspace's stations and devices.
export type WorkspaceSettingsChoice = {
  /// Experimental: send Antigravity (`agy`) chat messages as temporary pasted-text files read by the agent.
  agyFileInput: boolean;
  /// Share sidebar folders and folder assignments across all workspace members (`false` / omitted keeps folders personal).
  sharedFolders?: boolean;
};

/// A workspace's settings as kept: `at` when changed, `rev` strictly above what it replaced so the latest change wins.
export type WorkspaceSettings = WorkspaceSettingsChoice & { rev: number; at: number };

export const WORKSPACE_SETTINGS_DEFAULT: WorkspaceSettingsChoice = Object.freeze({ agyFileInput: false, sharedFolders: false });

const count = (v: unknown, least: number): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= least;

/// A record as a device or station sends it, checked: throws a RecordRefusal saying what is wrong.
export function workspaceSettingsOf(raw: unknown): WorkspaceSettings {
  const v = raw as Partial<WorkspaceSettings> | null | undefined;
  if (v === null || typeof v !== "object") throw new RecordRefusal("workspaceSettings: {agyFileInput, rev, at}");
  if (typeof v.agyFileInput !== "boolean") throw new RecordRefusal("workspaceSettings: agyFileInput is a boolean");
  if (v.sharedFolders !== undefined && typeof v.sharedFolders !== "boolean") {
    throw new RecordRefusal("workspaceSettings: sharedFolders is a boolean");
  }
  if (!count(v.rev, 1) || !count(v.at, 0)) throw new RecordRefusal("workspaceSettings: rev and at are whole numbers");
  return {
    agyFileInput: v.agyFileInput,
    ...(v.sharedFolders ? { sharedFolders: true } : {}),
    rev: v.rev,
    at: v.at,
  };
}

/// The newer of two records: higher `rev`, then later `at`, then one order for all.
export function newerWorkspaceSettings(a: WorkspaceSettings, b: WorkspaceSettings): WorkspaceSettings {
  if (a.rev !== b.rev) return a.rev > b.rev ? a : b;
  if (a.at !== b.at) return a.at > b.at ? a : b;
  return canonical(a) >= canonical(b) ? a : b;
}
