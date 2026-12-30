// Canonical model and strict validator for Saved Views (`kind = "chat_view"`), 1:1 with
// `pion/rules/packages/ws_records/src/chat_view.pion`. Pure, and run by Hermes too (no `Intl`, no `toSorted`).

export const CHAT_VIEW_STATUSES = ["need_human", "watching", "waiting", "working", "done"] as const;
export type ChatViewStatus = (typeof CHAT_VIEW_STATUSES)[number];

export const CHAT_VIEW_WHENS = ["created", "active", "doneAt"] as const;
export type ChatViewWhen = (typeof CHAT_VIEW_WHENS)[number];

export const CHAT_VIEW_AXES = ["status", "station", "person", "tag", "folder"] as const;
export type ChatViewAxis = (typeof CHAT_VIEW_AXES)[number];

export const CHAT_VIEW_LAYOUTS = ["list", "lanes", "table", "calendar", "timeline"] as const;
export type ChatViewLayout = (typeof CHAT_VIEW_LAYOUTS)[number];

export const CHAT_VIEW_COMPLETED = ["all", "week", "month", "hide"] as const;
export type ChatViewCompleted = (typeof CHAT_VIEW_COMPLETED)[number];

export type ChatViewPerson = { id: string } | { me: true };

export type ChatViewCond =
  | { all: ChatViewCond[] }
  | { any: ChatViewCond[] }
  | { field: "status"; op: "in"; value: ChatViewStatus[] }
  | { field: "station" | "tag" | "folder"; op: "in"; value: string[] }
  | { field: "person"; op: "in"; value: ChatViewPerson[] }
  | { field: "tag" | "folder" | "doneAt"; op: "isEmpty" }
  | { field: "unread" | "mine" | "archived"; op: "eq"; value: boolean }
  | { field: ChatViewWhen; op: "range"; value: [number, number] }
  | { field: "text"; op: "contains"; value: string };

export type ChatViewDisplay = {
  layout: ChatViewLayout;
  grouping?: ChatViewAxis;
  subGrouping?: ChatViewAxis;
  ordering?: ChatViewWhen;
  reverse?: boolean;
  hiddenProps?: string[];
  empty?: boolean;
  completed?: ChatViewCompleted;
};

export type ChatViewDef = {
  name: string;
  where?: ChatViewCond;
  display: ChatViewDisplay;
};

export const CHAT_VIEW_NAME_MAX_UNITS = 80;
export const CHAT_VIEW_MAX_DEPTH = 8;
export const CHAT_VIEW_MAX_NODES = 64;
export const CHAT_VIEW_MAX_BRANCH = 32;
export const CHAT_VIEW_MAX_SET = 64;
export const CHAT_VIEW_VALUE_MAX_UNITS = 128;
export const CHAT_VIEW_PERSON_ID_MAX_UNITS = 256;
export const CHAT_VIEW_TEXT_MAX_UNITS = 200;
export const CHAT_VIEW_HIDDEN_PROPS_MAX = 32;
export const CHAT_VIEW_PROP_MAX_UNITS = 64;
const CHAT_VIEW_BODY_MAX_BYTES = 4096;

const PROP_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

export function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 >= s.length) return true;
      const lo = s.charCodeAt(i + 1);
      if (lo < 0xdc00 || lo > 0xdfff) return true;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/// Strict RFC 8259 JSON parser (pure, Hermes-safe): rejects duplicate object keys at every nesting level
/// (including after `\uXXXX` unescaping) and rejects unpaired UTF-16 surrogate escapes while preserving valid pairs.
export function parseJsonStrict(text: string): unknown {
  const n = text.length;
  let pos = 0;
  let depth = 0;
  const skipWs = () => {
    while (pos < n) {
      const c = text.charCodeAt(pos);
      if (c === 32 || c === 9 || c === 10 || c === 13) pos++;
      else break;
    }
  };
  const readHex4 = (): number => {
    if (pos + 4 > n) throw new SyntaxError("invalid unicode escape");
    let v = 0;
    for (let i = 0; i < 4; i++) {
      const c = text.charCodeAt(pos + i);
      let d: number;
      if (c >= 48 && c <= 57) d = c - 48;
      else if (c >= 65 && c <= 70) d = c - 55;
      else if (c >= 97 && c <= 102) d = c - 87;
      else throw new SyntaxError("invalid unicode escape");
      v = (v << 4) | d;
    }
    pos += 4;
    return v;
  };
  const parseStr = (): string => {
    if (text.charCodeAt(pos) !== 34) throw new SyntaxError("expected string");
    pos++;
    let out = "";
    let start = pos;
    while (pos < n) {
      const c = text.charCodeAt(pos);
      if (c === 34) {
        out += text.slice(start, pos);
        pos++;
        return out;
      }
      if (c < 0x20) throw new SyntaxError("unescaped control character");
      if (c >= 0xd800 && c <= 0xdbff) {
        if (pos + 1 >= n || text.charCodeAt(pos + 1) < 0xdc00 || text.charCodeAt(pos + 1) > 0xdfff) {
          throw new SyntaxError("lone surrogate");
        }
        pos += 2;
        continue;
      }
      if (c >= 0xdc00 && c <= 0xdfff) throw new SyntaxError("lone surrogate");
      if (c === 92) {
        out += text.slice(start, pos);
        pos++;
        if (pos >= n) throw new SyntaxError("unterminated escape");
        const e = text.charCodeAt(pos++);
        if (e === 34) out += '"';
        else if (e === 92) out += "\\";
        else if (e === 47) out += "/";
        else if (e === 98) out += "\b";
        else if (e === 102) out += "\f";
        else if (e === 110) out += "\n";
        else if (e === 114) out += "\r";
        else if (e === 116) out += "\t";
        else if (e === 117) {
          const u = readHex4();
          if (u >= 0xd800 && u <= 0xdbff) {
            if (pos + 2 > n || text.charCodeAt(pos) !== 92 || text.charCodeAt(pos + 1) !== 117) {
              throw new SyntaxError("lone high surrogate");
            }
            pos += 2;
            const lo = readHex4();
            if (lo < 0xdc00 || lo > 0xdfff) throw new SyntaxError("invalid low surrogate");
            out += String.fromCharCode(u, lo);
          } else if (u >= 0xdc00 && u <= 0xdfff) {
            throw new SyntaxError("lone low surrogate");
          } else {
            out += String.fromCharCode(u);
          }
        } else {
          throw new SyntaxError("invalid escape");
        }
        start = pos;
        continue;
      }
      pos++;
    }
    throw new SyntaxError("unterminated string");
  };
  const parseNum = (): number => {
    const start = pos;
    if (text.charCodeAt(pos) === 45) pos++;
    if (pos >= n) throw new SyntaxError("invalid number");
    if (text.charCodeAt(pos) === 48) pos++;
    else if (text.charCodeAt(pos) >= 49 && text.charCodeAt(pos) <= 57) {
      while (pos < n && text.charCodeAt(pos) >= 48 && text.charCodeAt(pos) <= 57) pos++;
    } else throw new SyntaxError("invalid number");
    if (pos < n && text.charCodeAt(pos) === 46) {
      pos++;
      if (pos >= n || text.charCodeAt(pos) < 48 || text.charCodeAt(pos) > 57) throw new SyntaxError("invalid number");
      while (pos < n && text.charCodeAt(pos) >= 48 && text.charCodeAt(pos) <= 57) pos++;
    }
    if (pos < n && (text.charCodeAt(pos) === 101 || text.charCodeAt(pos) === 69)) {
      pos++;
      if (pos < n && (text.charCodeAt(pos) === 43 || text.charCodeAt(pos) === 45)) pos++;
      if (pos >= n || text.charCodeAt(pos) < 48 || text.charCodeAt(pos) > 57) throw new SyntaxError("invalid number");
      while (pos < n && text.charCodeAt(pos) >= 48 && text.charCodeAt(pos) <= 57) pos++;
    }
    return Number(text.slice(start, pos));
  };
  const parseVal = (): unknown => {
    skipWs();
    if (pos >= n) throw new SyntaxError("unexpected end of JSON");
    const c = text.charCodeAt(pos);
    if (c === 34) return parseStr();
    if (c === 116 && text.slice(pos, pos + 4) === "true") { pos += 4; return true; }
    if (c === 102 && text.slice(pos, pos + 5) === "false") { pos += 5; return false; }
    if (c === 110 && text.slice(pos, pos + 4) === "null") { pos += 4; return null; }
    if (c === 91) {
      if (++depth > 512) throw new SyntaxError("nesting depth limit exceeded");
      pos++;
      skipWs();
      const arr: unknown[] = [];
      if (pos < n && text.charCodeAt(pos) === 93) { pos++; depth--; return arr; }
      while (true) {
        arr.push(parseVal());
        skipWs();
        if (pos >= n) throw new SyntaxError("unterminated array");
        const sep = text.charCodeAt(pos++);
        if (sep === 93) { depth--; return arr; }
        if (sep !== 44) throw new SyntaxError("expected ',' or ']'");
      }
    }
    if (c === 123) {
      if (++depth > 512) throw new SyntaxError("nesting depth limit exceeded");
      pos++;
      skipWs();
      const obj: Record<string, unknown> = {};
      const seen = new Set<string>();
      if (pos < n && text.charCodeAt(pos) === 125) { pos++; depth--; return obj; }
      while (true) {
        skipWs();
        const k = parseStr();
        if (seen.has(k)) throw new SyntaxError(`duplicate object key: ${k}`);
        seen.add(k);
        skipWs();
        if (pos >= n || text.charCodeAt(pos++) !== 58) throw new SyntaxError("expected ':'");
        const val = parseVal();
        if (k === "__proto__") Object.defineProperty(obj, k, { value: val, enumerable: true, configurable: true, writable: true });
        else obj[k] = val;
        skipWs();
        if (pos >= n) throw new SyntaxError("unterminated object");
        const sep = text.charCodeAt(pos++);
        if (sep === 125) { depth--; return obj; }
        if (sep !== 44) throw new SyntaxError("expected ',' or '}'");
      }
    }
    return parseNum();
  };
  const v = parseVal();
  skipWs();
  if (pos !== n) throw new SyntaxError("trailing characters after JSON");
  return v;
}

function utf8BytesLen(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && s.charCodeAt(i + 1) >= 0xdc00 && s.charCodeAt(i + 1) <= 0xdfff) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

function sortDedup(xs: string[]): string[] {
  const arr = xs.slice();
  for (let i = 1; i < arr.length; i++) {
    const cur = arr[i]!;
    let j = i - 1;
    while (j >= 0 && arr[j]! > cur) {
      arr[j + 1] = arr[j]!;
      j--;
    }
    arr[j + 1] = cur;
  }
  const out: string[] = [];
  for (const x of arr) if (out.length === 0 || out[out.length - 1] !== x) out.push(x);
  return out;
}

function objStrict(raw: unknown, allowed: readonly string[], what: string, refuse: (m: string, c: string) => never): Record<string, unknown> {
  if (!isObj(raw)) return refuse(`${what}: an object`, "badBody");
  for (const k of Object.keys(raw)) {
    if (!allowed.includes(k)) return refuse(`${what}: unknown key ${k}`, "badBody");
  }
  return raw;
}

function stringSet(v: unknown, maxItems: number, maxUnits: number, what: string, refuse: (m: string, c: string) => never): string[] {
  if (!Array.isArray(v)) return refuse(`${what}: an array`, "badBody");
  if (v.length < 1 || v.length > maxItems) return refuse(`${what}: 1 to ${maxItems} items`, "badBody");
  const xs: string[] = [];
  for (const item of v) {
    if (typeof item !== "string" || item.length < 1 || item.length > maxUnits || item.trim() === "" || hasLoneSurrogate(item)) {
      return refuse(`${what}: invalid string item`, "badBody");
    }
    xs.push(item);
  }
  return sortDedup(xs);
}

function personSet(v: unknown, refuse: (m: string, c: string) => never): ChatViewPerson[] {
  if (!Array.isArray(v)) return refuse("person.value: an array", "badBody");
  if (v.length < 1 || v.length > CHAT_VIEW_MAX_SET) return refuse(`person.value: 1 to ${CHAT_VIEW_MAX_SET} items`, "badBody");
  let hasMe = false;
  const ids: string[] = [];
  for (const item of v) {
    if (!isObj(item)) return refuse("person.value: {id} or {me:true}", "badBody");
    const keys = Object.keys(item);
    if (keys.length !== 1) return refuse("person.value: {id} or {me:true}", "badBody");
    const k = keys[0]!;
    if (k === "me") {
      if (item.me !== true) return refuse("person.value.me: must be true", "badBody");
      hasMe = true;
    } else if (k === "id") {
      const id = item.id;
      if (typeof id !== "string" || id.length < 1 || id.length > CHAT_VIEW_PERSON_ID_MAX_UNITS || id.trim() === "" || hasLoneSurrogate(id)) {
        return refuse("person.value.id: invalid id", "badBody");
      }
      ids.push(id);
    } else {
      return refuse(`person.value: unknown key ${k}`, "badBody");
    }
  }
  const out: ChatViewPerson[] = [];
  if (hasMe) out.push({ me: true });
  for (const id of sortDedup(ids)) out.push({ id });
  return out;
}

function validateCond(raw: unknown, scope: "team" | "personal", depth: number, budget: { nodes: number }, refuse: (m: string, c: string) => never): ChatViewCond {
  if (depth > CHAT_VIEW_MAX_DEPTH) return refuse("where: nesting too deep", "badBody");
  budget.nodes += 1;
  if (budget.nodes > CHAT_VIEW_MAX_NODES) return refuse("where: too many conditions", "badBody");
  if (!isObj(raw)) return refuse("where: an object", "badBody");
  const keys = Object.keys(raw);
  if (keys.length === 0) return refuse("where: empty condition", "badBody");
  const firstKey = keys[0]!;
  if (firstKey === "all" || firstKey === "any") {
    const o = objStrict(raw, [firstKey], `where.${firstKey}`, refuse);
    const arr = o[firstKey];
    if (!Array.isArray(arr) || arr.length < 1 || arr.length > CHAT_VIEW_MAX_BRANCH) {
      return refuse(`where.${firstKey}: 1 to ${CHAT_VIEW_MAX_BRANCH} items`, "badBody");
    }
    const out = arr.map((child) => validateCond(child, scope, depth + 1, budget, refuse));
    return firstKey === "all" ? { all: out } : { any: out };
  }
  if ("all" in raw || "any" in raw) return refuse("where: all/any cannot mix with field conditions", "badBody");
  const op = raw.op;
  if (typeof op !== "string") return refuse("where.op: string required", "badBody");
  const allowed = op === "isEmpty" ? (["field", "op"] as const) : (["field", "op", "value"] as const);
  const o = objStrict(raw, allowed, "where", refuse);
  const field = o.field;
  if (typeof field !== "string") return refuse("where.field: string required", "badBody");
  if (scope === "team" && field === "folder") return refuse("team chat_view cannot reference private folder", "privateFolder");
  if (op === "isEmpty") {
    if (field !== "tag" && field !== "folder" && field !== "doneAt") return refuse(`where.isEmpty: invalid field ${field}`, "badBody");
    return { field, op: "isEmpty" };
  }
  if (!("value" in o)) return refuse("where.value: required", "badBody");
  const val = o.value;
  if (op === "in") {
    if (field === "status") {
      const xs = stringSet(val, 5, 16, "where.status", refuse);
      for (const s of xs) if (!(CHAT_VIEW_STATUSES as readonly string[]).includes(s)) return refuse(`where.status: invalid status ${s}`, "badBody");
      return { field: "status", op: "in", value: xs as ChatViewStatus[] };
    }
    if (field === "station" || field === "tag" || field === "folder") {
      return { field, op: "in", value: stringSet(val, CHAT_VIEW_MAX_SET, CHAT_VIEW_VALUE_MAX_UNITS, `where.${field}`, refuse) };
    }
    if (field === "person") {
      return { field: "person", op: "in", value: personSet(val, refuse) };
    }
    return refuse(`where.in: invalid field ${field}`, "badBody");
  }
  if (op === "eq") {
    if (field !== "unread" && field !== "mine" && field !== "archived") return refuse(`where.eq: invalid field ${field}`, "badBody");
    if (typeof val !== "boolean") return refuse("where.eq.value: boolean required", "badBody");
    return { field, op: "eq", value: val };
  }
  if (op === "range") {
    if (!(CHAT_VIEW_WHENS as readonly string[]).includes(field)) return refuse(`where.range: invalid field ${field}`, "badBody");
    if (!Array.isArray(val) || val.length !== 2) return refuse("where.range.value: [fromMs, untilMs] required", "badBody");
    const [fromMs, untilMs] = val;
    if (!Number.isSafeInteger(fromMs)) return refuse("where.range.value[0]: safe integer required", "badBody");
    if (!Number.isSafeInteger(untilMs)) return refuse("where.range.value[1]: safe integer required", "badBody");
    if ((fromMs as number) >= (untilMs as number)) return refuse("where.range.value: fromMs must be less than untilMs", "badBody");
    return { field: field as ChatViewWhen, op: "range", value: [fromMs as number, untilMs as number] };
  }
  if (op === "contains") {
    if (field !== "text") return refuse(`where.contains: invalid field ${field}`, "badBody");
    if (typeof val !== "string" || hasLoneSurrogate(val)) return refuse("where.contains.value: string required", "badBody");
    const t = val.trim();
    if (t.length < 1 || t.length > CHAT_VIEW_TEXT_MAX_UNITS) return refuse(`where.contains.value: 1 to ${CHAT_VIEW_TEXT_MAX_UNITS} characters`, "badBody");
    return { field: "text", op: "contains", value: t };
  }
  return refuse(`where.op: invalid op ${op}`, "badBody");
}

function validateDisplay(raw: unknown, scope: "team" | "personal", refuse: (m: string, c: string) => never): ChatViewDisplay {
  const o = objStrict(raw, ["layout", "grouping", "subGrouping", "ordering", "reverse", "hiddenProps", "empty", "completed"], "display", refuse);
  const layout = o.layout;
  if (typeof layout !== "string" || !(CHAT_VIEW_LAYOUTS as readonly string[]).includes(layout)) {
    return refuse("display.layout: list, lanes, table, calendar or timeline", "badBody");
  }
  const out: ChatViewDisplay = { layout: layout as ChatViewLayout };
  for (const axisKey of ["grouping", "subGrouping"] as const) {
    if (!(axisKey in o)) continue;
    const v = o[axisKey];
    if (typeof v !== "string" || !(CHAT_VIEW_AXES as readonly string[]).includes(v)) return refuse(`display.${axisKey}: invalid axis`, "badBody");
    if (scope === "team" && v === "folder") return refuse("team chat_view cannot group by private folder", "privateFolder");
    out[axisKey] = v as ChatViewAxis;
  }
  if ("ordering" in o) {
    const v = o.ordering;
    if (typeof v !== "string" || !(CHAT_VIEW_WHENS as readonly string[]).includes(v)) return refuse("display.ordering: created, active or doneAt", "badBody");
    out.ordering = v as ChatViewWhen;
  }
  if ("reverse" in o) {
    if (typeof o.reverse !== "boolean") return refuse("display.reverse: boolean required", "badBody");
    out.reverse = o.reverse;
  }
  if ("hiddenProps" in o) {
    const arr = o.hiddenProps;
    if (!Array.isArray(arr) || arr.length < 1 || arr.length > CHAT_VIEW_HIDDEN_PROPS_MAX) return refuse(`display.hiddenProps: 1 to ${CHAT_VIEW_HIDDEN_PROPS_MAX} items`, "badBody");
    const xs: string[] = [];
    for (const item of arr) {
      if (typeof item !== "string" || !PROP_NAME_RE.test(item)) return refuse("display.hiddenProps: invalid property name", "badBody");
      xs.push(item);
    }
    const norm = sortDedup(xs);
    if (norm.length > 0) out.hiddenProps = norm;
  }
  if ("empty" in o) {
    if (typeof o.empty !== "boolean") return refuse("display.empty: boolean required", "badBody");
    out.empty = o.empty;
  }
  if ("completed" in o) {
    const v = o.completed;
    if (typeof v !== "string" || !(CHAT_VIEW_COMPLETED as readonly string[]).includes(v)) return refuse("display.completed: all, week, month or hide", "badBody");
    out.completed = v as ChatViewCompleted;
  }
  return out;
}

export function validateChatViewBody(raw: unknown, scope: "team" | "personal", refuse: (m: string, c: string) => never): ChatViewDef {
  if (scope !== "team" && scope !== "personal") return refuse("scope: team or personal", "badScope");
  const o = objStrict(raw, ["name", "where", "display"], "body", refuse);
  if (typeof o.name !== "string" || hasLoneSurrogate(o.name)) return refuse("name: text", "badName");
  const name = o.name.trim();
  if (name.length < 1 || name.length > CHAT_VIEW_NAME_MAX_UNITS) return refuse(`name: 1 to ${CHAT_VIEW_NAME_MAX_UNITS} characters`, "badName");
  const where = "where" in o ? validateCond(o.where, scope, 1, { nodes: 0 }, refuse) : undefined;
  if (!("display" in o)) return refuse("display: required", "badBody");
  const display = validateDisplay(o.display, scope, refuse);
  const out: ChatViewDef = where !== undefined ? { name, where, display } : { name, display };
  if (utf8BytesLen(JSON.stringify(out)) > CHAT_VIEW_BODY_MAX_BYTES) return refuse(`body: at most ${CHAT_VIEW_BODY_MAX_BYTES} bytes`, "bodyTooLarge");
  return out;
}

export function validateChatViewCond(raw: unknown, scope: "team" | "personal", refuse: (m: string, c: string) => never): ChatViewCond {
  return validateCond(raw, scope, 1, { nodes: 0 }, refuse);
}
