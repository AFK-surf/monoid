import { access } from "node:fs/promises";

/// What an npm install of a runtime downloads that is worth measuring: the package at its latest and, where it has one
/// for this machine, its build (an optional dependency named for the platform: `<pkg>-linux-x64`, or Codex's own
/// `npm:@openai/codex@<version>-linux-x64`), fetched by the station so how much is in can be said, then put in npm's
/// cache for the install to take. What else it depends on (small, or many) npm downloads itself, unmeasured.

export type NpmBuilds = { version: string; tarballs: string[] };

/// The builds of `pkg` at its latest in `registry` for `platform` (`linux-x64`…; null: none), `musl` where the machine's
/// libc is (a build for glibc is then not this machine's: none measured, npm picks it). Null where the registry does
/// not say them; a build it cannot say is left to npm.
export async function npmBuildsOf(registry: string, pkg: string, platform: string | null, musl: boolean, fetchJson: (url: string) => Promise<any>): Promise<NpmBuilds | null> {
  const latest = await fetchJson(`${registry}/${pkg}/latest`);
  const version = latest?.version;
  if (typeof version !== "string" || version === "") return null;
  const tarballs: string[] = [];
  if (typeof latest?.dist?.tarball === "string") tarballs.push(latest.dist.tarball);
  const build = platform === null ? null : buildSpec(pkg, latest?.optionalDependencies, platform, musl);
  if (build !== null) {
    try {
      const said = await fetchJson(`${registry}/${build.name}/${build.version}`);
      if (typeof said?.dist?.tarball === "string") tarballs.push(said.dist.tarball);
    } catch {}
  }
  return tarballs.length === 0 ? null : { version, tarballs };
}

/// Which of `optional` (a package's optionalDependencies) is its build for `platform`: its name and exact version, null
/// where none is (or it names a range, which the registry is not asked by).
export function buildSpec(pkg: string, optional: unknown, platform: string, musl: boolean): { name: string; version: string } | null {
  if (optional === null || typeof optional !== "object") return null;
  const deps = optional as Record<string, unknown>;
  const [os, arch] = platform.split("-");
  const names = musl && os === "linux" ? [`${pkg}-${platform}-musl`, `${pkg}-linuxmusl-${arch}`] : [`${pkg}-${platform}`];
  const key = names.find((n) => typeof deps[n] === "string");
  if (key === undefined) return null;
  const spec = deps[key] as string;
  if (spec.startsWith("npm:")) {
    const aliased = spec.slice("npm:".length);
    const at = aliased.lastIndexOf("@");
    if (at <= 0) return null;
    return exact(aliased.slice(0, at), aliased.slice(at + 1));
  }
  return exact(key, spec);
}

const exact = (name: string, version: string) => (/^\d+\.\d+\.\d+[-+.\w]*$/.test(version) ? { name, version } : null);

/// Whether this machine's libc is musl (as npm and the runtimes' installers tell it: by its loader's file).
export async function muslSoon(): Promise<boolean> {
  if (process.platform !== "linux") return false;
  const there = (f: string) => access(f).then(() => true, () => false);
  return (await there("/lib/libc.musl-x86_64.so.1")) || (await there("/lib/libc.musl-aarch64.so.1"));
}
