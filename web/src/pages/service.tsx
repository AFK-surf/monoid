// A web service on a station's machine on a page of its own (its "open on its own"): the whole window its frame, on the
// preview host (cloud/src/preview.ts), whose requests and WebSockets go to the station through the core
// (previewBridge.ts), found by its job (the `job` topic), known by its name, never its port. Stopped or not found, it
// says so in its place.
import { render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { I18nRoot, t } from "@stillfail/ui/i18n.ts";
import { core, useTopic } from "../core/react.ts";
import type { Job } from "../core/shapes.ts";
import { attachPreviewFrame } from "../previewBridge.ts";
import { accounts, signInHere, takeSignedIn } from "./core.ts";
import * as css from "./service.css.ts";
import { PREVIEW_ORIGIN } from "../previewOrigin.ts";

const ORIGIN = PREVIEW_ORIGIN;

function readNonBlank(obj: object, key: "message" | "code"): string | null {
  try {
    const value = (obj as Record<string, unknown>)[key];
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  } catch {
    return null;
  }
}

function errorText(error: unknown): string {
  if (typeof error === "string") return error.trim();
  if (typeof error === "object" && error !== null) {
    const msg = readNonBlank(error, "message");
    if (msg !== null) return msg;
    const code = readNonBlank(error, "code");
    if (code !== null) return code;
    try {
      if (error instanceof Error) return "";
    } catch {
      return "";
    }
  }
  if (error == null) return "";
  try {
    return String(error);
  } catch {
    return "";
  }
}

function makeNonce(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function isValidPort(port: unknown): port is number {
  return typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65535;
}

function Frame({ station, port, name }: { station: string; port: number; name: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [nonce] = useState(makeNonce);
  useEffect(() => attachPreviewFrame(() => frame.current?.contentWindow, ORIGIN, nonce, {
    call: (n, p, b, on, signal) => core().callBytes(n, p, b, on, signal),
    station,
    service: port,
  }), [nonce, station, port]);
  return <iframe ref={frame} className={css.frame} title={name} src={`${ORIGIN}/_stillfail/frame?n=${nonce}&path=${encodeURIComponent("/")}`} />;
}

function ServicePage({ station, service }: { station: string; service: string }) {
  const found = useTopic<Job>({ topic: "job", station, id: service });
  const job = found.value ?? null;
  const title = typeof job?.name === "string" && job.name.trim() !== "" ? job.name : "";
  useEffect(() => { if (title) document.title = title; }, [title]);
  if (!job && found.error) return <p className={css.missing}>{t("web-main.preview.noService", { error: errorText(found.error) })}</p>;
  if (!job) return null;
  const label = title || service;
  if (!job.open || !isValidPort(job.port)) return <p className={css.missing}>{t("web-main.preview.stopped", { name: label })}</p>;
  return <Frame key={`${station}\0${job.port}`} station={station} port={job.port} name={label} />;
}

function showError(root: HTMLElement, error: unknown): void {
  root.replaceChildren();
  render(<I18nRoot><p className={css.missing}>{t("web-main.preview.noService", { error: errorText(error) })}</p></I18nRoot>, root);
}

export async function show(root: HTMLElement, station: string, service: string): Promise<void> {
  if (!station.trim() || !service.trim()) {
    showError(root, "invalid_service");
    return;
  }
  try {
    await takeSignedIn();
    const signed = await accounts();
    if (!Array.isArray(signed) || signed.length === 0) return location.replace(signInHere());
  } catch (error) {
    showError(root, error);
    return;
  }
  // (in place of the splash index.html paints first)
  root.replaceChildren();
  render(<I18nRoot><ServicePage station={station} service={service} /></I18nRoot>, root);
}
