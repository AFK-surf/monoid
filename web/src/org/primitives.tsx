import { errorText } from "./model.ts";
import { createContext, Fragment, type ComponentChildren as Child } from "preact";
import { useContext, useLayoutEffect, useRef, useState } from "preact/hooks";
import { Close } from "@stillfail/ui/icons.tsx";
import { t } from "../i18n.ts";
import * as css from "./tokens.css.ts";
export { css };
export const word = (key: string) => t(`org.ui.${key}`);
export const when = (seconds: number | null) =>
  seconds ? new Date(seconds * 1000).toLocaleString() : "—";
type Content = { children?: Child };
export const Shell = ({ children }: Content) => <div class={css.shell}>{children}</div>;
export const Sidebar = ({ children }: Content) => <aside class={css.side}>{children}</aside>;
export const TopBar = ({ title, children }: Content & { title: string }) => (
  <header class={css.top}>
    <h1>{title}</h1>
    <div class={css.flow}>{children}</div>
  </header>
);
export const RefreshNotice = createContext<Child>(null);
export const Surface = ({ children }: Content) => (
  <main class={css.surface}>
    {useContext(RefreshNotice)}
    {children}
  </main>
);
export const BadgeMuted = ({ children }: Content) => <span class={css.quiet}>{children}</span>;
export const shortId = (id: string) => (id.length > 13 ? id.slice(0, 8) + "…" + id.slice(-4) : id);
export function Identifier({ id }: { id: string }) {
  const [state, set] = useState("copy");
  return (
    <div class={css.pair}>
      <code class={css.quiet} title={id}>
        {state === "manual" ? id : shortId(id)}
      </code>
      <button
        type="button"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(id);
            set("copied");
          } catch {
            set("manual");
          }
        }}
      >
        {word(state)}
      </button>
    </div>
  );
}
export const InlineNotice = ({ warn, children }: Content & { warn?: boolean }) => (
  <div class={css.notice} data-warn={warn || undefined}>
    {children}
  </div>
);
export const EmptyState = ({ children }: Content) => (
  <div class={css.empty}>{children ?? word("empty")}</div>
);
export function PropList({ items }: { items: [string, Child][] }) {
  return (
    <dl class={css.prop}>
      {items.map(([k, v]) => (
        <Fragment key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </Fragment>
      ))}
    </dl>
  );
}
export function Row({
  tracks,
  labels,
  values,
  open,
  selected,
}: {
  tracks: string;
  labels: string[];
  values?: Child[];
  open?: () => void;
  selected?: boolean;
}) {
  const style = { "--tracks": tracks };
  if (!values)
    return (
      <div class={css.header} style={style}>
        {labels.map((l) => (
          <span key={l}>{word(l)}</span>
        ))}
      </div>
    );
  const cells = values.map((v, i) => (
    <span key={labels[i]!}>
      <small class={css.compact}>{word(labels[i]!)}</small>
      {v}
    </span>
  ));
  return open ? (
    <button type="button" class={css.row} style={style} onClick={open} aria-pressed={selected}>
      {cells}
    </button>
  ) : (
    <div class={css.row} style={style}>
      {cells}
    </div>
  );
}
export function SegmentedFilter({
  value,
  choices,
  set,
  label,
}: {
  value: string;
  choices: string[];
  set: (v: string) => void;
  label: string;
}) {
  return (
    <select aria-label={word(label)} value={value} onChange={(e) => set(e.currentTarget.value)}>
      {choices.map((c) => (
        <option key={c} value={c}>
          {word(c)}
        </option>
      ))}
    </select>
  );
}
export function MeterBar({ label, used, max }: { label: string; used: number; max: number }) {
  const pct = max ? (used / max) * 100 : used ? 100 : 0;
  return (
    <div>
      <div class={css.pair}>
        <strong>{label}</strong>
        <BadgeMuted>{Math.round(pct)}%</BadgeMuted>
      </div>
      <div>
        {used} / {max}
      </div>
      <div class={css.meter}>
        <span
          data-danger={pct >= 100 || undefined}
          data-hot={pct > 85 || undefined}
          style={{ width: `${Math.min(pct, 100)}%` }}
        />
      </div>
    </div>
  );
}
export function CopyField({ value }: { value: string }) {
  const [state, set] = useState("copy");
  return (
    <InlineNotice>
      <small>{word("once")}</small>
      <code>{value}</code>
      <button
        type="button"
        onClick={() =>
          navigator.clipboard.writeText(value).then(
            () => set("copied"),
            () => set("manual"),
          )
        }
      >
        {word(state)}
      </button>
    </InlineNotice>
  );
}
export function Drawer({ title, close, children }: Content & { title: string; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const el = ref.current!,
      screen = matchMedia("(min-width: 1080px)");
    const show = () => {
      el.close();
      if (screen.matches) el.show();
      else el.showModal();
    };
    show();
    screen.addEventListener("change", show);
    return () => {
      screen.removeEventListener("change", show);
      el.close();
    };
  }, []);
  return (
    <dialog
      class={css.drawer}
      aria-label={title}
      ref={ref}
      onCancel={close}
      onKeyDown={(e) => {
        if (
          e.key === "Escape" &&
          e.target instanceof Element &&
          e.target.closest("dialog") === ref.current
        )
          close();
      }}
    >
      <TopBar title={title}>
        <button type="button" aria-label={word("close")} onClick={close}>
          <Close size={16} />
        </button>
      </TopBar>
      <div class={css.stack}>{children}</div>
    </dialog>
  );
}
export function ConfirmDialog({
  title,
  close,
  children,
  submit,
  action,
  danger,
  disabled,
}: Content & {
  title: string;
  close: () => void;
  submit?: (data: FormData) => Promise<unknown>;
  action?: string;
  danger?: boolean;
  disabled?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [busy, set] = useState(false),
    [error, fail] = useState("");
  useLayoutEffect(() => {
    const el = ref.current!;
    el.showModal();
    el.querySelector("h2")?.focus();
    return () => el.close();
  }, []);
  return (
    <dialog
      class={css.dialog}
      ref={ref}
      aria-label={word(title)}
      onCancel={(e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!busy) close();
      }}
    >
      <form
        class={css.stack}
        onSubmit={(e) => {
          e.preventDefault();
          if (!submit || busy || disabled) return;
          set(true);
          fail("");
          submit(new FormData(e.currentTarget))
            .catch((err) => fail(errorText(err)))
            .finally(() => set(false));
        }}
      >
        <h2 tabIndex={-1}>{word(title)}</h2>
        {children}
        {error && <div role="alert">{error}</div>}
        <footer class={css.footer}>
          {submit && (
            <button
              data-primary={!danger || undefined}
              data-danger={danger || undefined}
              disabled={disabled || busy}
            >
              {word(action ?? "save")}
            </button>
          )}
          <button type="button" disabled={busy} onClick={close}>
            {word(submit ? "cancel" : "close")}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
export function Field({
  name,
  value = "",
  type = "text",
  optional = false,
  label = name,
}: {
  name: string;
  value?: string | number;
  type?: "text" | "email" | "number";
  optional?: boolean;
  label?: string;
}) {
  return (
    <label>
      <small>{word(label)}</small>
      {type === "number" ? (
        <input
          type="number"
          min={1}
          max={name === "days" ? 3650 : name === "max_members" ? 100000 : 10000}
          name={name}
          defaultValue={value}
          required={!optional}
        />
      ) : type === "email" ? (
        <input name={name} defaultValue={value} type="email" required={!optional} />
      ) : (
        <input name={name} defaultValue={value} type="text" required={!optional} />
      )}
    </label>
  );
}
export const field = (d: FormData, k: string) => String(d.get(k) ?? "").trim();
export function Search({ set }: { set: (s: string) => void }) {
  return (
    <input
      type="search"
      aria-label={word("search")}
      placeholder={word("search")}
      onInput={(e) => set(e.currentTarget.value.trim().toLowerCase())}
    />
  );
}
