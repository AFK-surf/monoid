// Operations needing a mesh connection (device proofs, bulk/file lanes, and duplex IO).
export function hubAdminPath(path: string): string {
  return path.startsWith("/admin/api/") ? path.slice("/admin/api".length) : path;
}

/// Vault writes the station takes only with a device proof (`deviceOf`: the `lockDevice` a direct iroh `hello.lock`
/// carries, which no Hub viewer has). Their reads carry none and stay on the Hub.
const DEVICE_PROVED_WRITES = new Set(["/vault/boxes", "/vault/asks", "/vault/joins", "/vault/joins/dismiss"]);

export function hubIrohOnlyPath(path: string, method = ""): boolean {
  const route = hubAdminPath(path).split("?", 1)[0]!;
  if (route === "/lock" || route.startsWith("/lock/") || route.startsWith("/mesh/leaf")
    || route === "/drive/read" || route === "/drive/upload" || route.startsWith("/preview/")) return true;
  const verb = method.toUpperCase();
  return verb !== "" && verb !== "GET" && verb !== "HEAD" && DEVICE_PROVED_WRITES.has(route);
}
