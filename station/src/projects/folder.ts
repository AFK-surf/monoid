// A folder's own prompt for the agents of its chats: a project of `PROJECTS.jsonl` (its `note` and `refs`) said to a
// chat's agent as its process opens (after the workspace's instructions and memory, before a preset's) and, as the
// chat is moved to another folder or its folder's prompt changes, once in the head of the next message, never by
// opening its process again (its prompt cache kept). A folder with neither says nothing. The Pion twin is
// `pion/station-host/host_sessions/src/projects_folder.pion`, byte for byte.
import { createHash } from "node:crypto";
import type { ProjectsInfoDoc } from "./info.ts";

/// Escapes a folder name for an XML-like attribute (`&`, `"`, `<`, `>`).
export function folderAttr(name: string): string {
  return name.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/// What the agent of a chat in folder `name` is told of it: "" where the folder has no note and no refs (0 bytes).
export function folderInstructions(name: string, note: string | undefined, refs: readonly string[] | undefined): string {
  const n = note ?? "";
  const rs = refs ?? [];
  if (name === "" || (n === "" && rs.length === 0)) return "";
  const lines = [
    `This chat belongs to the folder "${name}". Follow its context and instructions below (priority: current user turn > preset instructions > folder instructions > global MEMORY.md):`,
    `<folder-instructions name="${folderAttr(name)}">`,
  ];
  if (n !== "") lines.push(n);
  if (rs.length > 0) {
    lines.push("References:");
    for (const r of rs) lines.push(`- ${r}`);
  }
  lines.push("</folder-instructions>");
  return lines.join("\n");
}

/// The folder's prompt of a chat in `project` as `PROJECTS.jsonl` (`doc`) says it.
export function folderInstructionsOf(doc: ProjectsInfoDoc, project: string | null): string {
  if (project === null || project === "") return "";
  const e = doc.projects[project];
  return folderInstructions(project, e?.note, e?.refs);
}

/// Whether any folder of `doc` has a prompt (a note or refs): none, and no chat's folder need be read.
export function hasFolderPrompts(doc: ProjectsInfoDoc): boolean {
  for (const name of Object.keys(doc.projects)) {
    const e = doc.projects[name];
    if ((e?.note ?? "") !== "" || (e?.refs?.length ?? 0) > 0) return true;
  }
  return false;
}

/// What a session was last told of its folder: its name and its prompt's hash.
export type FolderTold = { name: string; hash: string };

export const folderHash = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/// The head of the next message where the session's folder or its prompt changed since it was told (`told`), and what
/// it is told now. Nothing told yet: what is now is taken as told (its process opens with it), saying nothing.
export function folderContextDelta(told: FolderTold | undefined, name: string, text: string): { text: string; now: FolderTold } | null {
  const now = { name, hash: folderHash(text) };
  if (told === undefined) return { text: "", now };
  if (told.name === name && told.hash === now.hash) return null;
  if (text !== "") return { text: `<folder-context-changed folder="${folderAttr(name)}">\n${text}\n</folder-context-changed>`, now };
  // (out of a folder, or into one with no prompt: said only where a prompt was told before)
  if (told.hash !== folderHash("")) return { text: '<folder-context-changed folder="" />', now };
  return { text: "", now };
}
