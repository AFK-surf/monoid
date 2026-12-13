// Pure applier for topic deltas (both plain and keyed ops), shared between the core and web clients.

export type Segment = string | number;

export type Op =
  | { path: Segment[]; set: unknown }
  | { path: Segment[]; append: unknown[] }
  | { path: Segment[]; remove: true };

/// A key as it goes out: the one field's value, or the fields' values in order.
export type Key = unknown;

export type KeyedOp =
  | { path: Segment[]; key: string[]; put: unknown; before?: Key | null }
  | { path: Segment[]; key: string[]; patch: Key; ops: AnyOp[] }
  | { path: Segment[]; key: string[]; drop: Key }
  | { path: Segment[]; key: string[]; move: Key; before: Key | null };

export type AnyOp = Op | KeyedOp;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/// An item's key: the fields' values (a field missing is null).
export function keyOf(item: unknown, fields: string[]): Key {
  const v = (f: string) => (isObject(item) && item[f] !== undefined ? item[f] : null);
  return fields.length === 1 ? v(fields[0]!) : fields.map(v);
}

const text = (k: Key) => JSON.stringify(k);

/// Applies ops, keyed or not, to a value without changing it: only what is along each op's path is copied, so items
/// that did not change stay the same objects (as the UIs' appliers do). An op that does not fit is skipped.
export function applyKeyed(value: unknown, ops: AnyOp[]): unknown {
  return ops.reduce((v, op) => applyOne(v, op, 0), value);
}

function applyOne(node: unknown, op: AnyOp, depth: number): unknown {
  if (depth === op.path.length) {
    if ("key" in op) return Array.isArray(node) ? applyList(node, op) : node;
    if ("set" in op) return op.set;
    if ("append" in op) return Array.isArray(node) ? [...node, ...op.append] : node;
    return node;
  }
  const key = op.path[depth];
  if (Array.isArray(node)) {
    if (typeof key !== "number" || key >= node.length) return node;
    const copy = node.slice();
    copy[key] = applyOne(node[key], op, depth + 1);
    return copy;
  }
  if (!isObject(node) || typeof key !== "string") return node;
  if ("remove" in op && depth === op.path.length - 1) {
    const rest = { ...node };
    delete rest[key];
    return rest;
  }
  if (!(key in node) && !("set" in op && depth === op.path.length - 1)) return node;
  return { ...node, [key]: applyOne(node[key], op, depth + 1) };
}

function applyList(list: unknown[], op: KeyedOp): unknown[] {
  const find = (k: Key) => {
    const want = text(k);
    return list.findIndex((item) => text(keyOf(item, op.key)) === want);
  };
  const out = list.slice();
  const place = (item: unknown, before: Key | null) => {
    const at = before === null ? -1 : out.findIndex((x) => text(keyOf(x, op.key)) === text(before));
    if (at < 0) out.push(item);
    else out.splice(at, 0, item);
  };
  if ("drop" in op) {
    const i = find(op.drop);
    if (i >= 0) out.splice(i, 1);
  } else if ("patch" in op) {
    const i = find(op.patch);
    if (i >= 0) out[i] = applyKeyed(out[i], op.ops);
  } else if ("move" in op) {
    const i = find(op.move);
    if (i < 0) return list;
    const [item] = out.splice(i, 1);
    place(item, op.before);
  } else {
    const i = find(keyOf(op.put, op.key));
    if (i >= 0 && op.before === undefined) out[i] = op.put;
    else {
      if (i >= 0) out.splice(i, 1);
      place(op.put, op.before ?? null);
    }
  }
  return out;
}
