import { readFile, stat } from "node:fs/promises";

export interface MbuiValidationError {
  field: string;
  reason: string;
  suggestion: string;
}

const MBUI_MAX_FILE_BYTES = 8 * 1024 * 1024;
const MBUI_MAX_DEPTH = 24;
const MBUI_MAX_NODES = 500;
const MBUI_MAX_STATE_KEYS = 128;
const MBUI_MAX_STATE_BYTES = 16 * 1024;
const MBUI_MAX_SVG_SHAPES = 64;

const MBUI_KNOWN_TYPES = new Set([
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

function formatErr(name: string, err: MbuiValidationError): string {
  return `invalid .mbui attachment "${name}": [field: ${err.field}] ${err.reason}. Suggestion: ${err.suggestion}`;
}

export function validateMbuiJson(rawText: string): MbuiValidationError | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (e) {
    return {
      field: "root",
      reason: `invalid JSON (${e instanceof Error ? e.message : "parse error"})`,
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
  const hasType = "type" in parsed || "kind" in parsed || "chart" in parsed || "children" in parsed;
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
    if (keys.length > MBUI_MAX_STATE_KEYS) {
      return {
        field: "state",
        reason: `state has ${keys.length} keys (max ${MBUI_MAX_STATE_KEYS})`,
        suggestion: `Reduce initial state keys to at most ${MBUI_MAX_STATE_KEYS}.`,
      };
    }
    const stateBytes = Buffer.byteLength(JSON.stringify(parsed.state), "utf8");
    if (stateBytes > MBUI_MAX_STATE_BYTES) {
      return {
        field: "state",
        reason: `state size is ${stateBytes} bytes (max ${MBUI_MAX_STATE_BYTES} bytes)`,
        suggestion: "Keep `state` compact (at most 16 KiB serialized JSON).",
      };
    }
  }
  const treeRoot = hasRoot ? parsed.root : hasBody ? parsed.body : (hasType ? parsed : null);
  if (treeRoot === null || treeRoot === undefined) {
    return null;
  }
  let nodeCount = 0;
  const walk = (node: unknown, path: string, depth: number): MbuiValidationError | null => {
    if (depth > MBUI_MAX_DEPTH) {
      return {
        field: path,
        reason: `tree depth exceeds maximum of ${MBUI_MAX_DEPTH}`,
        suggestion: "Flatten nested layout containers so tree depth stays <= 24.",
      };
    }
    nodeCount += 1;
    if (nodeCount > MBUI_MAX_NODES) {
      return {
        field: path,
        reason: `node count exceeds maximum of ${MBUI_MAX_NODES}`,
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
    if (rawType !== "" && !MBUI_KNOWN_TYPES.has(rawType) && !hasCompatGuard) {
      return {
        field: `${path}.type`,
        reason: `unknown .mbui node type "${rawTypeVal}"`,
        suggestion: "Use a supported .mbui primitive type (e.g. `card`, `row`, `col`, `stat`, `chart`, `slider`, `stepper`, `segmented`, `diff`, `range_bar`, `link`) or declare `fallback`/`minApi`/`requires`.",
      };
    }
    if (rawType === "link") {
      const urlVal = typeof node.url === "string" ? node.url : typeof node.href === "string" ? node.href : "";
      if (urlVal === "" || !isSafeHttpsOrTemplateUrl(urlVal)) {
        return {
          field: `${path}.url`,
          reason: `link URL must be a valid https:// URL (got "${urlVal}")`,
          suggestion: "Provide a valid `https://...` URL with a non-empty host and no whitespace.",
        };
      }
    }
    if (rawType === "button" || rawType === "action" || rawType === "btn") {
      const checkOpenUrl = (obj: Record<string, unknown>, basePath: string): MbuiValidationError | null => {
        const u = typeof obj.openUrl === "string" ? obj.openUrl : typeof obj.open_url === "string" ? obj.open_url : null;
        if (u !== null && !isSafeHttpsOrTemplateUrl(u)) {
          return {
            field: `${basePath}.openUrl`,
            reason: `button openUrl must be a valid https:// URL (got "${u}")`,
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
    if (rawType === "slider") {
      const hasMin = typeof node.min === "number" && Number.isFinite(node.min);
      const hasMax = typeof node.max === "number" && Number.isFinite(node.max);
      if (hasMin && hasMax && !((node.min as number) < (node.max as number))) {
        return {
          field: `${path}.min`,
          reason: `slider requires min < max (got min=${node.min}, max=${node.max})`,
          suggestion: "Set `max` strictly greater than `min`.",
        };
      }
      if (typeof node.step === "number" && (!Number.isFinite(node.step) || node.step <= 0)) {
        return {
          field: `${path}.step`,
          reason: `slider requires step > 0 (got ${node.step})`,
          suggestion: "Set `step` to a positive number such as `1` or `0.1`.",
        };
      }
    }
    if (rawType === "svg" && Array.isArray(node.shapes) && node.shapes.length > MBUI_MAX_SVG_SHAPES) {
      return {
        field: `${path}.shapes`,
        reason: `svg.shapes has ${node.shapes.length} items (max ${MBUI_MAX_SVG_SHAPES})`,
        suggestion: `Reduce \`shapes\` to at most ${MBUI_MAX_SVG_SHAPES} primitives.`,
      };
    }

    if (Array.isArray(node.children)) {
      for (let i = 0; i < node.children.length; i++) {
        const err = walk(node.children[i], `${path}.children[${i}]`, depth + 1);
        if (err) return err;
      }
    } else if (isRecord(node.children)) {
      const err = walk(node.children, `${path}.children`, depth + 1);
      if (err) return err;
    }
    if (Array.isArray(node.body)) {
      for (let i = 0; i < node.body.length; i++) {
        const err = walk(node.body[i], `${path}.body[${i}]`, depth + 1);
        if (err) return err;
      }
    } else if (isRecord(node.body)) {
      const err = walk(node.body, `${path}.body`, depth + 1);
      if (err) return err;
    }
    if (rawType === "tabs") {
      const tabArr = Array.isArray(node.tabs)
        ? node.tabs
        : Array.isArray(node.items)
          ? node.items
          : Array.isArray(node.options)
            ? node.options
            : null;
      const tabKey = Array.isArray(node.tabs) ? "tabs" : Array.isArray(node.items) ? "items" : "options";
      if (tabArr) {
        for (let i = 0; i < tabArr.length; i++) {
          const tab = tabArr[i];
          if (isRecord(tab)) {
            if (Array.isArray(tab.children)) {
              for (let j = 0; j < tab.children.length; j++) {
                const err = walk(tab.children[j], `${path}.${tabKey}[${i}].children[${j}]`, depth + 1);
                if (err) return err;
              }
            } else if (isRecord(tab.children)) {
              const err = walk(tab.children, `${path}.${tabKey}[${i}].children`, depth + 1);
              if (err) return err;
            }
            if (Array.isArray(tab.body)) {
              for (let j = 0; j < tab.body.length; j++) {
                const err = walk(tab.body[j], `${path}.${tabKey}[${i}].body[${j}]`, depth + 1);
                if (err) return err;
              }
            } else if (isRecord(tab.body)) {
              const err = walk(tab.body, `${path}.${tabKey}[${i}].body`, depth + 1);
              if (err) return err;
            }
          }
        }
      }
    }
    if (isRecord(node.fallback)) {
      const err = walk(node.fallback, `${path}.fallback`, depth + 1);
      if (err) return err;
    }
    return null;
  };
  return walk(treeRoot, "root", 0);
}

export async function validateMbuiAttachment(filePath: string, name: string): Promise<void> {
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
  if (size > MBUI_MAX_FILE_BYTES) {
    throw new Error(formatErr(name, {
      field: "root",
      reason: `.mbui file is ${size} bytes (max ${MBUI_MAX_FILE_BYTES} bytes)`,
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
  if (buf.length > MBUI_MAX_FILE_BYTES) {
    throw new Error(formatErr(name, {
      field: "root",
      reason: `.mbui file is ${buf.length} bytes (max ${MBUI_MAX_FILE_BYTES} bytes)`,
      suggestion: "Keep .mbui widget files under 8 MiB.",
    }));
  }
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
  const err = validateMbuiJson(text);
  if (err !== null) {
    throw new Error(formatErr(name, err));
  }
}
