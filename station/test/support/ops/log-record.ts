// A line of the station's log as it may leave the machine (station/src/ops/log-export.ts sends it): scrubbed, and as an
// OpenTelemetry log record.
import { scrubMessage } from "./telemetry.ts";

export type Line = { ms: number; level: "INFO" | "WARN" | "ERROR"; at: string; message: string; fields: Record<string, unknown> };

/// A value is cut past this.
const MAX_VALUE = 2_000;

/// Fields whose values are what people or agents wrote, never sent.
const WRITTEN = new Set(["text", "name", "title", "command", "args", "prompt", "body", "question", "content"]);
const SEVERITY: Record<Line["level"], number> = { INFO: 9, WARN: 13, ERROR: 17 };
/// A workspace's id (its name is people's).
const WORKSPACE_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

const EMAIL = /[^\s@"'`<>()=,;:]+@[^\s@"'`<>()=,;:]+\.[A-Za-z]{2,}/g;
/// A profile's id made of an email (alice-example-com).
const EMAIL_SLUG = /\b[\w.+]+-(?:[a-z0-9]+-)*(?:com|net|org|me|io|cn|dev|ai|co|app)\b/gi;
/// JWTs, API keys and tokens by their usual prefixes, AWS access keys.
const SECRET = /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*|\b(?:sk|pk|rk|ghp|gho|ghs|ghu|github_pat|xox[abpr]|glpat)[-_][\w-]{16,}|\bAKIA[0-9A-Z]{16}\b/g;
/// Embedded credentials in URLs (e.g. proxy URLs in fetch error causes: `http://user:pass@host`).
const URL_CREDS = /([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+@)/gi;

/// A piece of the log as it may leave the machine.
export function scrubText(text: string, home: string): string {
  const cut = text.length > MAX_VALUE ? `${text.slice(0, MAX_VALUE)}…` : text;
  return scrubMessage(cut.replace(URL_CREDS, "$1<secret>@").replace(SECRET, "<secret>").replace(EMAIL, "<email>").replace(EMAIL_SLUG, "<email>"), home);
}

function scrubValue(key: string, value: unknown, home: string): unknown {
  if (WRITTEN.has(key)) return "…";
  if (key === "workspace" && typeof value === "string" && !WORKSPACE_ID.test(value)) return "…";
  if (typeof value === "string") return scrubText(value, home);
  if (Array.isArray(value)) return value.map((v) => scrubValue("", v, home));
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubValue(k, v, home)]));
  return value;
}

export const attribute = (key: string, value: unknown) => ({
  key,
  value: typeof value === "number" && Number.isSafeInteger(value) ? { intValue: String(value) }
    : typeof value === "number" ? { doubleValue: value }
    : typeof value === "boolean" ? { boolValue: value }
    : { stringValue: typeof value === "string" ? value : JSON.stringify(value) ?? String(value) },
});

/// A trace's id as OpenTelemetry has it: 32 lowercase hex digits, not all zero.
const TRACE_ID = /^(?!0{32}$)[0-9a-f]{32}$/;

/// A line as an OpenTelemetry log record, scrubbed. A line of a trace (`trace`) carries its id as the record's own
/// `traceId` too, so its span's lines are found by it (`log.trace` stays).
export function record(line: Line, home: string) {
  const fields = Object.entries(line.fields).filter(([, v]) => v !== undefined);
  const trace = line.fields.trace;
  return {
    timeUnixNano: (BigInt(Math.round(line.ms)) * 1_000_000n).toString(),
    severityNumber: SEVERITY[line.level],
    severityText: line.level,
    body: { stringValue: scrubText(line.message, home) },
    attributes: [attribute("log.target", line.at), ...fields.map(([k, v]) => attribute(`log.${k}`, scrubValue(k, v, home)))],
    ...(typeof trace === "string" && TRACE_ID.test(trace) ? { traceId: trace } : {}),
  };
}
