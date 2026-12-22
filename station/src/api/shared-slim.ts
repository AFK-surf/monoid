// Mirrors readops_core/shared_slim.pion. The log and shared baseline stay full
// for a different client resuming at the same id.
import { digest } from "../../../shared/digest.ts";

export function sharedSlim(headers: Record<string, string> = {}): boolean {
  return Object.entries(headers).some(([k, v]) => k.toLowerCase() === "stillfail-shared-slim" && v === "1");
}

type Row = Record<string, unknown>;
const object = (v: unknown): v is Row => v !== null && typeof v === "object" && !Array.isArray(v);
const messageKeys = new Set(["text", "author", "authorName", "agentIdentity", "ts", "createdAt", "editedAt"]);

export function sharedSlimRow(row: Row): Row {
  if (!["opened", "openedCounts", "openedDigest", "answered", "answeredBy", "card", "decision", "need"].some((key) => Object.hasOwn(row, key))) return row;
  const { opened, card, decision } = row;
  const out = { ...row };
  delete out.answered;
  delete out.answeredBy;
  delete out.opened;
  delete out.openedCounts;
  delete out.openedDigest;
  if (object(card) && object(card.card) && object(decision) && typeof card.seq === "number" && Number.isInteger(card.seq) &&
    card.seq >= 0 && card.seq === decision.seq && (card.dismissed === true) === (decision.dismissed === true)) delete out.decision;
  for (const key of ["card", "decision", "need"]) {
    const ask = out[key];
    if (!object(ask)) continue;
    const kept = { ...ask };
    delete kept.before;
    if (object(ask.message)) kept.message = Object.fromEntries(Object.entries(ask.message).filter(([k]) => messageKeys.has(k)));
    out[key] = kept;
  }
  if (Array.isArray(opened) && opened.length) {
    let active = 0;
    let asking = 0;
    for (const child of opened) {
      if (!object(child) || child.led !== true || child.active !== true) continue;
      active++;
      if (child.asks === true) asking++;
    }
    out.openedCounts = [opened.length, active, asking];
    out.openedDigest = digest(opened);
  }
  return out;
}

const marker = "\nevent: chat-shared\ndata: ";
export function sharedSlimFrame(text: string, live?: unknown): string {
  const at = text.indexOf(marker);
  if (at < 0) return text;
  const start = at + marker.length;
  const row: unknown = live ?? JSON.parse(text.slice(start));
  if (!object(row)) return text;
  const slim = sharedSlimRow(row);
  return slim === row ? text : text.slice(0, start) + JSON.stringify(slim) + "\n\n";
}
