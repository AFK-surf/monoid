// Personal folder context for the initial agent launch only.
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
