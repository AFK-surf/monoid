// A copy of a station's chats as another station keeps it, made of a store by the station's own exporter (`stillfail-pion
// --builder replica-export`), and put where a new station takes one back from as it starts (`<data>/restore/`).
import { copyFileSync, cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { Program } from "../read/reader.ts";

/// Whose copy: the station it is of, by its id and its name, and the workspace the store's chats are in.
export type CopyOf = { origin: string; workspace: string; name: string };
/// One made: its generation's name and directory, and the directory of the files it names.
export type CopyMade = CopyOf & { gen: string; dir: string; files: string };

type Passed = { heads: Record<string, { gen: string; files: Record<string, unknown> }>; more: boolean };

/// The copy of the store at `<data>/stillfail.db`, whole, made at `now` by the exporter `reader`.
export async function exportCopy(reader: string, data: string, of: CopyOf, now: number): Promise<CopyMade> {
  const replica = join(data, "replica");
  const program = new Program(["--builder", "replica-export", "--db", join(data, "stillfail.db"), "--replica", replica, "--data-dir", data, "--origin", of.origin, "--sep", sep], reader);
  let id = 0;
  const ask = async (line: { type: string; [more: string]: unknown }): Promise<unknown> => {
    const said = await program.ask({ ...line, id: ++id, now });
    if (said.error !== undefined) throw new Error(`replica-export ${line.type}: ${said.error}`);
    return said.answer;
  };
  try {
    await ask({ type: "places", places: { home: of.workspace, workspaces: [{ workspace: of.workspace, name: of.name }] } });
    const told = { sessions: [], threads: [], removedSessions: [], removedThreads: [], marks: [] };
    let passed: Passed;
    do passed = (await ask({ type: "pass", told })) as Passed;
    while (passed.more);
    const head = passed.heads[of.workspace];
    if (head === undefined) throw new Error(`the export made no head of ${of.workspace}: ${JSON.stringify(passed)}`);
    const files = join(data, "exported-files");
    mkdirSync(files, { recursive: true });
    const sources = (await ask({ type: "sources", hashes: Object.keys(head.files) })) as Record<string, string>;
    for (const [hash, path] of Object.entries(sources)) copyFileSync(path, join(files, hash));
    return { ...of, gen: head.gen, dir: join(replica, "own", of.workspace, head.gen), files };
  } finally {
    await program.close();
  }
}

/// Puts `copy`, as it came from the station `from`, where the station of `data` takes it back as it starts; `headless`
/// leaves out the head, without which it is no copy.
export function stageCopy(copy: CopyMade, data: string, from: string, headless = false): void {
  const to = join(data, "restore", "copy");
  mkdirSync(to, { recursive: true });
  cpSync(copy.dir, join(to, copy.gen), { recursive: true });
  cpSync(copy.files, join(to, "files"), { recursive: true });
  if (headless) rmSync(join(to, copy.gen, "head.json"));
  writeFileSync(join(data, "restore", "ready.json"), JSON.stringify({ origin: copy.origin, workspace: copy.workspace, gen: copy.gen, name: copy.name, from }));
}
