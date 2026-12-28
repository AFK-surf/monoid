// The checkout's mesh addon for the tests that drive a station from outside it: the endpoint alone, with nothing of the
// Node station (station/src/mesh/native.ts adds its thumbnails, locks and settings). STILLFAIL_MESH_NATIVE says where the
// addon is, else where cargo built it.
import { fileURLToPath } from "node:url";
import { type Endpoints, loadAddon } from "./endpoint.ts";

export type { Addr, Connection, Endpoint, Stream, Traffic } from "./endpoint.ts";

let loaded: Endpoints | undefined;

/// Loaded once a process.
export function loadMesh(): Endpoints {
  loaded ??= loadAddon([
    process.env.STILLFAIL_MESH_NATIVE,
    ...["libstillfail_mesh.dylib", "libstillfail_mesh.so", "stillfail_mesh.dll"].map((file) =>
      fileURLToPath(new URL(`../../../native/mesh/target/release/${file}`, import.meta.url))),
  ]);
  return loaded;
}
