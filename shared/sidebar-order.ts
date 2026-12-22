// GET and PUT /sidebar-order. Devices carry only groups edited since the upgrade.
// An offline first move competes at rev 1 with its original time, even if a station
// has a newer order. Keep these rules in step with pion/rules' ws_records.
export type SidebarOrder = { keys: string[]; rev: number; at: number };
export type SidebarOrders = Record<string, SidebarOrder>;
export type SidebarDocument = { orders: SidebarOrders };

function object(x: unknown): x is Record<string, unknown> {
  return !!x && typeof x === "object" && !Array.isArray(x);
}

function refuse(): never {
  throw new Error("invalid sidebar order");
}

function fits(orders: SidebarOrders): void {
  const live: [string, string[]][] = [];
  let gone = 0;
  for (const [name, { keys }] of Object.entries(orders)) {
    if (name === "top") {
      if (Buffer.byteLength(JSON.stringify(keys)) > 65536) refuse();
    } else if (!keys.length) gone++;
    else live.push([name.slice(7), keys]);
  }
  if (gone > 200 || live.length > 200 || Buffer.byteLength(JSON.stringify(Object.fromEntries(live))) > 65536) refuse();
}

export function sidebarOrdersOf(doc: unknown): SidebarOrders {
  if (!object(doc) || Object.keys(doc).length !== 1 || !object(doc.orders)) refuse();
  const groups = Object.keys(doc.orders);
  if (groups.length > 401) refuse();
  const out: SidebarOrders = {};
  for (const name of groups.sort()) {
    const top = name === "top";
    if (!top && (!name.startsWith("folder:") || name.length <= 7 || name.length > 87)) refuse();
    const row = doc.orders[name];
    if (!object(row) || Object.keys(row).length !== 3) refuse();
    const { keys, rev, at } = row;
    if (typeof rev !== "number" || !Number.isSafeInteger(rev) || rev < 1 ||
        typeof at !== "number" || !Number.isSafeInteger(at) || at < 0 ||
        !Array.isArray(keys) || keys.length > (top ? 400 : 200)) refuse();
    const seen = new Set<string>();
    for (const key of keys) {
      if (typeof key !== "string" || !key || key.length > 200 || seen.has(key)) refuse();
      if (top && !(key.startsWith("pin:") && key.length > 4 || key.startsWith("project:") && key.length > 8)) refuse();
      seen.add(key);
    }
    out[name] = { keys, rev, at };
  }
  fits(out);
  return out;
}

function wins(a: SidebarOrder, b: SidebarOrder): boolean {
  if (a.rev !== b.rev) return a.rev > b.rev;
  if (a.at !== b.at) return a.at > b.at;
  if (!a.keys.length || !b.keys.length) return b.keys.length > 0;
  for (let i = 0; i < Math.min(a.keys.length, b.keys.length); i++) {
    if (a.keys[i] !== b.keys[i]) return a.keys[i]! > b.keys[i]!;
  }
  return a.keys.length > b.keys.length;
}

export function mergeSidebarOrders(left: SidebarOrders, right: SidebarOrders): SidebarOrders {
  const out: SidebarOrders = {};
  const gone: string[] = [];
  for (const name of Object.keys({ ...left, ...right }).sort()) {
    const a = left[name], b = right[name];
    const row = !a ? b! : !b || wins(a, b) ? a : b;
    out[name] = row;
    if (name !== "top" && !row.keys.length) gone.push(name);
  }
  // Stable sort leaves ties in UTF-16 group order. The top has its own deletion.
  gone.sort((x, y) => out[x]!.at - out[y]!.at || out[x]!.rev - out[y]!.rev);
  for (let i = 0; i < gone.length - 200; i++) delete out[gone[i]!];
  fits(out);
  return out;
}
