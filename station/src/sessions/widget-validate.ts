import { readFile, stat } from "node:fs/promises";

export interface WidgetValidationError {
  field: string;
  reason: string;
  suggestion: string;
}

const WIDGET_MAX_FILE_BYTES = 8 * 1024 * 1024;
const WIDGET_MAX_DEPTH = 24;
const WIDGET_MAX_NODES = 500;
const WIDGET_MAX_STATE_KEYS = 128;
const WIDGET_MAX_STATE_BYTES = 16 * 1024;
const WIDGET_MAX_SVG_SHAPES = 64;
const WIDGET_MAX_SVG_TEXTS = 64;
const WIDGET_MAX_RANGE_LANES = 64;

// Types whose `items`/`options` the client draws as child nodes (its viz_children_of): containers, and a node with no
// type (an implicit column). Every other type's `items`/`options` are its data (a table's, a chart's, a segmented's).
const WIDGET_CONTAINER_TYPES = new Set([
  "", "show", "col", "column", "widget", "stack", "vstack", "row", "controls", "hstack", "grid", "card",
  "details", "collapse", "accordion",
]);

const WIDGET_KNOWN_TYPES = new Set([
  "show",
  "col", "column", "widget", "stack", "vstack",
  "row", "controls", "hstack",
  "grid",
  "card",
  "stat", "metric", "kpi",
  "text", "p", "h1", "h2", "h3", "label",
  "badge", "pill",
  "dot", "status",
  "callout", "alert", "banner",
  "code", "pre",
  "kv", "descriptions",
  "table",
  "flow", "steps", "pipeline",
  "progress",
  "tabs",
  "details", "collapse", "accordion",
  "switch", "toggle", "check", "checkbox",
  "button", "action", "btn",
  "chart",
  "spark", "sparkline",
  "svg",
  "divider", "sep", "hr",
  "slider",
  "stepper",
  "segmented",
  "diff",
  "range_bar", "timeline",
  "link",
]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function isSafeHttpsUrl(raw: string): boolean {
  const trimmed = raw.trim();
  const byteLen = Buffer.byteLength(trimmed, "utf8");
  if (byteLen <= 8 || byteLen > 2048) return false;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  if (!trimmed.slice(0, 8).toLowerCase().startsWith("https://")) return false;
  const rest = trimmed.slice(8);
  let hostEnd = rest.length;
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i];
    if (ch === "/" || ch === "?" || ch === "#") {
      hostEnd = i;
      break;
    }
  }
  if (hostEnd === 0) return false;
  const hostPort = rest.slice(0, hostEnd);
  if (hostPort.includes("@") || hostPort.startsWith(":") || hostPort.startsWith(".")) return false;
  return true;
}

export function isSafeHttpsOrTemplateUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed.includes("{")) return isSafeHttpsUrl(trimmed);
  const byteLen = Buffer.byteLength(trimmed, "utf8");
  if (byteLen === 0 || byteLen > 2048) return false;
  const low = trimmed.toLowerCase();
  if (!low.startsWith("https://") && !low.startsWith("{")) return false;
  let braceDepth = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "{") {
      braceDepth += 1;
    } else if (ch === "}") {
      if (braceDepth > 0) braceDepth -= 1;
    } else if (braceDepth === 0) {
      const code = trimmed.charCodeAt(i);
      if (code <= 0x20 || code === 0x7f) return false;
    }
  }
  return true;
}

function formatErr(name: string, err: WidgetValidationError): string {
  return `invalid .mbui attachment "${name}": [field: ${err.field}] ${err.reason}. Suggestion: ${err.suggestion}`;
}

export function validateWidgetJson(rawText: string): WidgetValidationError | null {
  // (a mini-program's module written as `wasm:base64:…`, as the client reads it)
  if (rawText.trimStart().startsWith("wasm:base64:")) {
    return rawText.trim().length > "wasm:base64:".length ? null : {
      field: "root",
      reason: "empty wasm:base64: module",
      suggestion: "Give the module's base64 after `wasm:base64:`, or write a JSON widget.",
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    // (never the parser's words: they quote what was written)
    return {
      field: "root",
      reason: "invalid JSON",
      suggestion: "Provide a valid UTF-8 JSON object for the .mbui widget.",
    };
  }
  if (!isRecord(parsed)) {
    return {
      field: "root",
      reason: "top-level value must be a JSON object",
      suggestion: "Wrap the widget definition in a JSON object with `root`, `body`, `type`, or `wasm`/`wasm_hex`.",
    };
  }
  const hasRoot = "root" in parsed;
  const hasBody = "body" in parsed;
  // (a top-level `items` is an implicit column, as the client draws it)
  const hasType = "type" in parsed || "kind" in parsed || "chart" in parsed || "children" in parsed || "items" in parsed || "options" in parsed;
  const hasWasm = "wasm" in parsed || "wasm_base64" in parsed || "wasmBase64" in parsed || "wasm_hex" in parsed || "wasmHex" in parsed;
  if (!hasRoot && !hasBody && !hasType && !hasWasm) {
    return {
      field: "root",
      reason: "missing widget root (`root`, `body`, `type`, `children`, or `wasm`/`wasm_hex`)",
      suggestion: "Add a `root` (or `body`/`type`/`children`) node or a `wasm`/`wasm_hex` module.",
    };
  }
  if ("state" in parsed && parsed.state !== undefined && parsed.state !== null) {
    if (!isRecord(parsed.state)) {
      return {
        field: "state",
        reason: "`state` must be a JSON object",
        suggestion: "Set `state` to a flat JSON object of initial key/value pairs.",
      };
    }
    const keys = Object.keys(parsed.state);
    if (keys.length > WIDGET_MAX_STATE_KEYS) {
      return {
        field: "state",
        reason: `state has ${keys.length} keys (max ${WIDGET_MAX_STATE_KEYS})`,
        suggestion: `Reduce initial state keys to at most ${WIDGET_MAX_STATE_KEYS}.`,
      };
    }
    const stateBytes = Buffer.byteLength(JSON.stringify(parsed.state), "utf8");
    if (stateBytes > WIDGET_MAX_STATE_BYTES) {
      return {
        field: "state",
        reason: `state size is ${stateBytes} bytes (max ${WIDGET_MAX_STATE_BYTES} bytes)`,
        suggestion: "Keep `state` compact (at most 16 KiB serialized JSON).",
      };
    }
  }
  // (a node, a list of them, or words: what the client draws as a root)
  if (hasRoot && !isRecord(parsed.root) && !Array.isArray(parsed.root) && typeof parsed.root !== "string") {
    return {
      field: "root",
      reason: "`root` must be a node object, an array of nodes or text",
      suggestion: "Set `root` to a node such as `{ \"type\": \"card\", \"children\": [...] }`.",
    };
  }
  if (!hasRoot && hasBody && !isRecord(parsed.body) && !Array.isArray(parsed.body) && typeof parsed.body !== "string") {
    return {
      field: "body",
      reason: "`body` must be a node object, an array of nodes or text",
      suggestion: "Set `body` to an array of nodes such as `[{ \"type\": \"text\", \"text\": \"...\" }]`.",
    };
  }
  const treeRoot = hasRoot ? parsed.root : hasBody ? parsed.body : (hasType ? parsed : null);
  if (treeRoot === null || treeRoot === undefined) {
    return null;
  }
  let nodeCount = 0;
  const walk = (node: unknown, path: string, depth: number): WidgetValidationError | null => {
    if (depth > WIDGET_MAX_DEPTH) {
      return {
        field: path,
        reason: `tree depth exceeds maximum of ${WIDGET_MAX_DEPTH}`,
        suggestion: "Flatten nested layout containers so tree depth stays <= 24.",
      };
    }
    nodeCount += 1;
    if (nodeCount > WIDGET_MAX_NODES) {
      return {
        field: path,
        reason: `node count exceeds maximum of ${WIDGET_MAX_NODES}`,
        suggestion: "Simplify or summarize the widget tree to stay within 500 nodes.",
      };
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        const err = walk(node[i], `${path}[${i}]`, depth + 1);
        if (err) return err;
      }
      return null;
    }
    if (!isRecord(node)) return null;

    const rawTypeVal = typeof node.type === "string"
      ? node.type
      : typeof node.kind === "string"
        ? node.kind
        : "chart" in node
          ? "chart"
          : "";
    const rawType = rawTypeVal.trim().toLowerCase();
    const hasCompatGuard = "fallback" in node || "minApi" in node || "requires" in node || "children" in node;
    if (rawType !== "" && !WIDGET_KNOWN_TYPES.has(rawType) && !hasCompatGuard) {
      return {
        field: `${path}.type`,
        reason: "unknown .mbui node type",
        suggestion: "Use a supported .mbui primitive type (e.g. `card`, `row`, `col`, `stat`, `chart`, `slider`, `stepper`, `segmented`, `diff`, `range_bar`, `link`) or declare `fallback`/`minApi`/`requires`.",
      };
    }
    if (rawType === "link") {
      const urlVal = typeof node.url === "string" ? node.url : typeof node.href === "string" ? node.href : "";
      if (urlVal === "" || !isSafeHttpsOrTemplateUrl(urlVal)) {
        return {
          field: `${path}.url`,
          reason: "link URL must be a valid https:// URL",
          suggestion: "Provide a valid `https://...` URL with a non-empty host and no whitespace.",
        };
      }
    }
    if (rawType === "button" || rawType === "action" || rawType === "btn") {
      const checkOpenUrl = (obj: Record<string, unknown>, basePath: string): WidgetValidationError | null => {
        const u = typeof obj.openUrl === "string" ? obj.openUrl : typeof obj.open_url === "string" ? obj.open_url : null;
        if (u !== null && !isSafeHttpsOrTemplateUrl(u)) {
          return {
            field: `${basePath}.openUrl`,
            reason: "button openUrl must be a valid https:// URL",
            suggestion: "Use a valid `https://...` URL for `openUrl`/`open_url`.",
          };
        }
        return null;
      };
      const uErr = checkOpenUrl(node, path);
      if (uErr) return uErr;
      if (isRecord(node.action)) {
        const aErr = checkOpenUrl(node.action, `${path}.action`);
        if (aErr) return aErr;
      }
    }
    if (rawType === "slider" || rawType === "stepper") {
      // (a number, or words that are one, as the client reads them)
      const num = (v: unknown): number | null => {
        if (typeof v === "number") return Number.isFinite(v) ? v : null;
        // (JSON's own number syntax, as the client parses words: never ".5" nor "0x10")
        if (typeof v === "string" && /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(v.trim())) {
          const n = Number(v.trim());
          return Number.isFinite(n) ? n : null;
        }
        return null;
      };
      const min = num(node.min);
      const max = num(node.max);
      // (a slider's bound not given is the client's own: 0 and 100; a stepper keeps to the bounds it gives alone)
      const lo = rawType === "slider" ? (min ?? 0) : min;
      const hi = rawType === "slider" ? (max ?? 100) : max;
      if (lo !== null && hi !== null && (rawType === "slider" ? !(lo < hi) : !(lo <= hi))) {
        return {
          field: `${path}.${min !== null ? "min" : "max"}`,
          reason: rawType === "slider" ? "slider requires min < max (unset: min 0, max 100)" : "stepper requires min <= max",
          suggestion: rawType === "slider" ? "Set `max` strictly greater than `min`, giving both where either is outside 0..100." : "Set `max` at least `min`.",
        };
      }
      const step = num(node.step);
      if (node.step !== undefined && !(step !== null && step > 0)) {
        return {
          field: `${path}.step`,
          reason: `${rawType} requires step > 0`,
          suggestion: "Set `step` to a positive number such as `1` or `0.1`.",
        };
      }
    }
    if (rawType === "svg" && Array.isArray(node.shapes) && node.shapes.length > WIDGET_MAX_SVG_SHAPES) {
      return {
        field: `${path}.shapes`,
        reason: `svg.shapes has ${node.shapes.length} items (max ${WIDGET_MAX_SVG_SHAPES})`,
        suggestion: `Reduce \`shapes\` to at most ${WIDGET_MAX_SVG_SHAPES} primitives.`,
      };
    }
    if (rawType === "svg" && Array.isArray(node.texts) && node.texts.length > WIDGET_MAX_SVG_TEXTS) {
      return {
        field: `${path}.texts`,
        reason: `svg.texts has ${node.texts.length} items (max ${WIDGET_MAX_SVG_TEXTS})`,
        suggestion: `Reduce \`texts\` to at most ${WIDGET_MAX_SVG_TEXTS} labels.`,
      };
    }
    if (rawType === "range_bar" || rawType === "timeline") {
      const filled = (k: string) => Array.isArray(node[k]) && (node[k] as unknown[]).length > 0;
      const lanesKey = filled("lanes") ? "lanes" : filled("items") ? "items" : "rows";
      const lanes = node[lanesKey];
      if (Array.isArray(lanes) && lanes.length > WIDGET_MAX_RANGE_LANES) {
        return {
          field: `${path}.${lanesKey}`,
          reason: `${rawType} has ${lanes.length} lanes (max ${WIDGET_MAX_RANGE_LANES})`,
          suggestion: `Show at most ${WIDGET_MAX_RANGE_LANES} lanes; summarize the rest.`,
        };
      }
    }

    // (the one list it draws as nodes, as the client picks it: a container's first of `body`, `children`, `items`,
    // `options` with any in it; a tabs' `items` else `options`, each tab's own the same way; never data, never a
    // callout's `body` of words)
    // (an array with any in it, or for `body` and `children` one node alone: an `items: {}` is no list)
    const firstFilled = (owner: Record<string, unknown>, keys: string[]): string | null => {
      for (const k of keys) {
        const v = owner[k];
        if ((Array.isArray(v) && v.length > 0) || (isRecord(v) && (k === "body" || k === "children"))) return k;
      }
      return null;
    };
    const walkKey = (owner: Record<string, unknown>, base: string, k: string | null): WidgetValidationError | null => {
      if (k === null) return null;
      const v = owner[k];
      if (Array.isArray(v)) {
        for (let i = 0; i < v.length; i++) {
          const err = walk(v[i], `${base}.${k}[${i}]`, depth + 1);
          if (err) return err;
        }
      } else if (isRecord(v)) {
        return walk(v, `${base}.${k}`, depth + 1);
      }
      return null;
    };
    const childKeys = ["body", "children", "items", "options"];
    if (rawType === "tabs") {
      const tabKey = firstFilled(node, ["items", "options"]);
      const tabArr = tabKey === null ? null : node[tabKey];
      if (Array.isArray(tabArr)) {
        for (let i = 0; i < tabArr.length; i++) {
          const tab = tabArr[i];
          if (isRecord(tab)) {
            const err = walkKey(tab, `${path}.${tabKey}[${i}]`, firstFilled(tab, childKeys));
            if (err) return err;
          }
        }
      }
    } else if (WIDGET_CONTAINER_TYPES.has(rawType) || !WIDGET_KNOWN_TYPES.has(rawType)) {
      const kidsErr = walkKey(node, path, firstFilled(node, childKeys));
      if (kidsErr) return kidsErr;
    }
    if (isRecord(node.fallback)) {
      const err = walk(node.fallback, `${path}.fallback`, depth + 1);
      if (err) return err;
    }
    return null;
  };
  return walk(treeRoot, "root", 0);
}

export async function validateWidgetAttachment(filePath: string, name: string): Promise<void> {
  if (!name.toLowerCase().endsWith(".mbui")) return;
  let size: number;
  try {
    size = (await stat(filePath)).size;
  } catch {
    throw new Error(formatErr(name, {
      field: "root",
      reason: "cannot read .mbui file",
      suggestion: "Ensure the .mbui file exists and is readable.",
    }));
  }
  if (size > WIDGET_MAX_FILE_BYTES) {
    throw new Error(formatErr(name, {
      field: "root",
      reason: `.mbui file is ${size} bytes (max ${WIDGET_MAX_FILE_BYTES} bytes)`,
      suggestion: "Keep .mbui widget files under 8 MiB.",
    }));
  }
  let buf: Buffer;
  try {
    buf = await readFile(filePath);
  } catch {
    throw new Error(formatErr(name, {
      field: "root",
      reason: "cannot read .mbui file",
      suggestion: "Ensure the .mbui file exists and is readable.",
    }));
  }
  if (buf.length > WIDGET_MAX_FILE_BYTES) {
    throw new Error(formatErr(name, {
      field: "root",
      reason: `.mbui file is ${buf.length} bytes (max ${WIDGET_MAX_FILE_BYTES} bytes)`,
      suggestion: "Keep .mbui widget files under 8 MiB.",
    }));
  }
  // (a mini-program's module itself, as the client reads it)
  if (buf.length >= 8 && buf[0] === 0x00 && buf[1] === 0x61 && buf[2] === 0x73 && buf[3] === 0x6d) return;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    throw new Error(formatErr(name, {
      field: "root",
      reason: "invalid UTF-8 encoding",
      suggestion: "Encode the .mbui JSON file as valid UTF-8.",
    }));
  }
  const err = validateWidgetJson(text);
  if (err !== null) {
    throw new Error(formatErr(name, err));
  }
}
