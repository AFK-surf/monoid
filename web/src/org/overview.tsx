import { Fragment } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import {
  css,
  word,
  when,
  Surface,
  TopBar,
  InlineNotice,
  MeterBar,
  EmptyState,
  Row,
} from "./primitives.tsx";
import { errorText, type ConsoleProps, type Audit } from "./model.ts";

const guards = [
  "allow_external_xshare",
  "allow_byod_station",
  "allow_member_create_ws",
  "allow_guests",
  "hub_default",
] as const;
function Policy({ p, edit = false }: { p: ConsoleProps<"overview">; edit?: boolean }) {
  const [error, fail] = useState(""),
    [busy, set] = useState(false),
    [name, rename] = useState(p.overview.name);
  useEffect(() => rename(p.overview.name), [p.overview.name]);
  async function change(body: Record<string, unknown>) {
    set(true);
    fail("");
    try {
      await p.call("", "PATCH", body);
      p.refresh();
    } catch (e) {
      rename(p.overview.name);
      fail(errorText(e));
      p.refresh();
    } finally {
      set(false);
    }
  }
  return (
    <section class={css.policy}>
      <div class={css.pair}>
        <h2>{word("policy")}</h2>
        <span data-danger={p.overview.status === "suspended" || undefined}>
          {word(p.overview.status)}
        </span>
      </div>
      {edit && (
        <form
          class={css.pair}
          onSubmit={(e) => {
            e.preventDefault();
            e.currentTarget.querySelector("input")?.blur();
          }}
        >
          <span>{word("org")}</span>
          <div>
            <input
              aria-label={word("org")}
              key={p.overview.name}
              name="name"
              value={name}
              disabled={busy}
              onInput={(e) => rename(e.currentTarget.value)}
              required
              onBlur={(e) => {
                const name = e.currentTarget.value.trim();
                if (name && name !== p.overview.name) void change({ name });
                else rename(p.overview.name);
              }}
            />
          </div>
        </form>
      )}
      <div>
        {guards.map((k) =>
          edit ? (
            <label key={k} class={css.policyRow}>
              {word(k)}
              <button
                type="button"
                role="switch"
                aria-label={word(k)}
                aria-checked={p.overview[k]}
                disabled={busy}
                onClick={() => change({ [k]: !p.overview[k] })}
              >
                <span />
              </button>
            </label>
          ) : (
            <div key={k} class={css.policyRow}>
              {word(k)}
              <span>{word(p.overview[k] ? "on" : "off")}</span>
            </div>
          ),
        )}
      </div>
      {edit && <small>{word("effective")}</small>}
      {error && <div role="alert">{error}</div>}
    </section>
  );
}
const columns = { labels: ["time", "action", "actor", "target"], tracks: "1.1fr 1.6fr 1.25fr 1fr" };
function actionLabel(action: string) {
  const label = word("action." + action);
  return label === "org.ui.action." + action ? action : label;
}
function Events({ page, jump }: { page: Audit; jump?: () => void }) {
  const [id, set] = useState("");
  if (!page.events.length) return <EmptyState />;
  return (
    <div>
      <Row {...columns} />
      {page.events.map((e) => (
        <Fragment key={e.id}>
          <Row
            {...columns}
            values={[
              <small>{when(e.created_at)}</small>,
              <span title={e.action}>{actionLabel(e.action)}</span>,
              e.actor_email || e.actor_sub,
              e.target_label || e.target_id,
            ]}
            open={jump ?? (() => set(e.id === id ? "" : e.id))}
          />
          {id === e.id && <pre class={css.json}>{JSON.stringify(e, null, 2)}</pre>}
        </Fragment>
      ))}
    </div>
  );
}
export function Overview(p: ConsoleProps<"overview" | "stations" | "audit">) {
  const stations = p.stations.stations;
  const shared = stations.filter((s) => s.multi_workspace_warning),
    old = stations.filter((s) => s.org_capable === false);
  return (
    <Surface>
      <TopBar title={word("overview")}>{p.overview.name}</TopBar>
      <section class={css.group}>
        <h2>{word("quota")}</h2>
        <div class={css.meters}>
          {(["seats", "workspaces", "stations", "rigs"] as const).map((k) => (
            <MeterBar key={k} label={word(k)} used={p.overview.used[k]} max={p.overview.max[k]} />
          ))}
        </div>
      </section>
      {(shared.length > 0 || old.length > 0) && (
        <section class={css.group}>
          <InlineNotice warn>
            <div class={css.pair}>
              <div>
                {shared.length > 0 && (
                  <div>
                    {word("shared")} ({shared.length})
                  </div>
                )}
                {old.length > 0 && (
                  <div>
                    {word("upgradeCount")} ({old.length}) {word("upgrade")}
                  </div>
                )}
              </div>
              <button onClick={() => p.go("stations")}>{word("review")}</button>
            </div>
          </InlineNotice>
        </section>
      )}
      <Policy p={p} />
      <section class={css.stack}>
        <div class={css.pair}>
          <h2>{word("recent")}</h2>
          <button onClick={() => p.go("audit")}>{word("allEvents")}</button>
        </div>
        <Events page={p.audit} jump={() => p.go("audit")} />
      </section>
    </Surface>
  );
}
export function Security(p: ConsoleProps<"overview" | "audit">) {
  const [query, filter] = useState(""),
    [page, set] = useState(p.audit),
    [error, fail] = useState(""),
    [busy, wait] = useState(false),
    [exporting, exportBusy] = useState(false),
    [pending, notify] = useState(false);
  const paged = useRef(false),
    previous = useRef(p.audit);
  const version = useRef(0);
  async function read(cursor?: string, where = query) {
    if (cursor) paged.current = true;
    else notify(false);
    const n = ++version.current;
    wait(true);
    fail("");
    try {
      const next = await p.call<Audit>(
        `/audit?limit=50${where ? "&" + where : ""}${cursor ? "&cursor=" + encodeURIComponent(cursor) : ""}`,
      );
      if (version.current === n) {
        if (!cursor) {
          paged.current = false;
          filter(where);
        }
        set((old) => (cursor ? { ...next, events: [...old.events, ...next.events] } : next));
      }
    } catch (e) {
      if (version.current === n) fail(errorText(e));
    } finally {
      if (version.current === n) wait(false);
    }
  }
  useEffect(() => {
    if (previous.current === p.audit) return;
    previous.current = p.audit;
    if (query || paged.current || busy) {
      notify(true);
      return;
    }
    fail("");
    set(p.audit);
  }, [p.audit]);
  async function download(format: string) {
    if (exporting) return;
    exportBusy(true);
    fail("");
    try {
      const file = await p.call<Blob>(`/audit/export?format=${format}${query ? "&" + query : ""}`);
      const a = document.createElement("a");
      const url = URL.createObjectURL(file);
      a.href = url;
      a.download = `${p.org.id}-audit.${format}`;
      document.body.append(a);
      try {
        a.click();
      } finally {
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30_000);
      }
    } catch (e) {
      fail(errorText(e));
    } finally {
      exportBusy(false);
    }
  }
  return (
    <Surface>
      <TopBar title={word("audit")}>{p.overview.name}</TopBar>
      <Policy p={p} edit={p.owner} />
      <section class={css.stack}>
        <div class={css.pair}>
          <h2>{word("events")}</h2>
          <div class={css.flow}>
            {["csv", "jsonl"].map((f) => (
              <button key={f} disabled={exporting || busy} onClick={() => download(f)}>
                {word("export")} {f.toUpperCase()}
              </button>
            ))}
          </div>
        </div>
        <form
          class={css.filter}
          onSubmit={(e) => {
            e.preventDefault();
            const params = new URLSearchParams();
            for (const [k, v] of new FormData(e.currentTarget)) {
              const value = String(v).trim();
              if (!value) continue;
              if (k === "from" || k === "to") {
                const ms = new Date(value + (k === "from" ? "T00:00:00" : "T23:59:59")).getTime();
                if (!Number.isNaN(ms)) params.set(k, String(Math.floor(ms / 1000)));
              } else params.set(k, value);
            }
            void read(undefined, params.toString());
          }}
        >
          {["action", "actor", "target", "from", "to"].map((k) => (
            <label key={k}>
              <small>{word(k)}</small>
              {k === "from" || k === "to" ? (
                <input name={k} type="date" />
              ) : (
                <input name={k} size={14} type="search" />
              )}
            </label>
          ))}
          <button disabled={busy}>{word("filter")}</button>
        </form>
        {error && <div role="alert">{error}</div>}
        {pending && (
          <button disabled={busy} onClick={() => read()}>
            {word("newEvents")}
          </button>
        )}
        <Events page={page} />
        {page.next_cursor && (
          <button disabled={busy} onClick={() => read(page.next_cursor!)}>
            {word("more")}
          </button>
        )}
      </section>
    </Surface>
  );
}
