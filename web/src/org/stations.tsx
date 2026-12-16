import { useEffect, useRef, useState } from "preact/hooks";
import type { OrgProvisionKeyView, OrgBindingView } from "../../../cloud/src/types.ts";
import {
  errorText,
  shared,
  caps,
  bindingKey,
  externalCount,
  undoRisk,
  type Station,
  type ConsoleProps,
} from "./model.ts";
import {
  css,
  Identifier,
  shortId,
  word,
  when,
  Surface,
  TopBar,
  InlineNotice,
  Row,
  Drawer,
  ConfirmDialog,
  Field,
  field,
  CopyField,
  EmptyState,
  SegmentedFilter,
} from "./primitives.tsx";

const columns = {
  labels: ["station", "version", "full", "oneway"],
  tracks: "1.6fr 1.2fr 1fr .65fr",
};
const commands = ["command", "install", "installWindows", "installDocker"] as const;
type Commands = Record<(typeof commands)[number], string>;
function Enrollment({ made, close }: { made: Commands; close: () => void }) {
  const [platform, pick] = useState<(typeof commands)[number]>("command");
  return (
    <ConfirmDialog title="command" close={close}>
      <select
        aria-label={word("platform")}
        value={platform}
        onChange={(e) => pick(e.currentTarget.value as typeof platform)}
      >
        {commands.map((k) => (
          <option key={k} value={k}>
            {word(k === "command" ? "cli" : k)}
          </option>
        ))}
      </select>
      <CopyField key={platform} value={made[platform]} />
    </ConfirmDialog>
  );
}
function Warning({ station }: { station: Station }) {
  const warning = station.multi_workspace_warning;
  if (!warning) return null;
  const local = warning.workspaces.filter((w) => w.id);
  return (
    <InlineNotice warn>
      <strong>{word("shared")}</strong>
      {word("risk")}
      <div class={css.flow}>
        {local.map((w) => (
          <span key={w.id} class={css.tag}>
            {w.name}
          </span>
        ))}
        {warning.shared_count > local.length && (
          <span class={css.tag}>
            {word("external")} ({warning.shared_count - local.length})
          </span>
        )}
      </div>
    </InlineNotice>
  );
}
export function Stations(p: ConsoleProps<"stations" | "workspaces">) {
  const [id, select] = useState(""),
    [modal, open] = useState(""),
    [command, show] = useState<Commands>();
  const station = p.stations.stations.find((s) => s.id === id),
    unclaimed = p.stations.unclaimed.find((s) => s.id === id);
  const close = () => {
    select("");
    open("");
  };
  return (
    <>
      <Surface>
        <TopBar title={word("stations")}>
          <button
            onClick={() => {
              select("");
              open("keys");
            }}
          >
            {word("keys")}
          </button>
          {p.edit && (
            <button data-primary onClick={() => open("enroll")}>
              {word("enroll")}
            </button>
          )}
        </TopBar>
        <section class={css.group}>
          <div>
            <Row {...columns} />
            {p.stations.stations.map((s) => (
              <Row
                key={s.id}
                {...columns}
                selected={s === station}
                open={() => {
                  open("");
                  select(s.id);
                }}
                values={[
                  <>
                    <strong>{s.name || shortId(s.id)}</strong>
                    {s.multi_workspace_warning && <span class={css.caution}>{word("shared")}</span>}
                    {s.org_capable === false && <span class={css.caution}>{word("upgrade")}</span>}
                  </>,
                  <>
                    {s.version ?? "—"}
                    <small>{when(s.last_seen)}</small>
                  </>,
                  s.bindings
                    .filter((b) => b.access === "full")
                    .map((b) => (
                      <span key={b.workspace} class={css.tag}>
                        {b.workspace_name}
                      </span>
                    )),
                  s.bindings.filter((b) => b.access === "oneway").length,
                ]}
              />
            ))}
          </div>
          {!p.stations.stations.length && <EmptyState />}
        </section>
        {p.stations.unclaimed.length > 0 && (
          <section class={css.stack}>
            <h2>{word("unclaimed")}</h2>
            {p.stations.unclaimed.map((s) => (
              <div key={s.id} class={css.pair}>
                <span>
                  {s.name}
                  <small>{s.workspaces.map((w) => w.name).join(", ")}</small>
                </span>
                {p.edit && (
                  <button
                    onClick={() => {
                      select(s.id);
                      open("claim");
                    }}
                  >
                    {word("claim")}
                  </button>
                )}
              </div>
            ))}
          </section>
        )}
      </Surface>
      {station && <Inspector key={station.id} station={station} p={p} close={close} />}
      {modal === "claim" && unclaimed && (
        <ConfirmDialog
          title="claim"
          action="claim"
          close={close}
          submit={async () => {
            await p.call("/stations/" + id + "/claim", "POST", {});
            open("");
            p.refresh();
          }}
        >
          <InlineNotice>
            {unclaimed.name}
            <Identifier id={id} />
          </InlineNotice>
          {word("claimNote")}
        </ConfirmDialog>
      )}
      {modal === "keys" && <Keys p={p} close={close} />}
      {modal === "enroll" && (
        <ConfirmDialog
          title="enroll"
          close={() => open("")}
          action="generate"
          submit={async (d) => {
            const made = await p.call<Commands>("/stations/enrollments", "POST", {
              name: field(d, "name"),
              workspace: field(d, "workspace") || null,
            });
            show(made);
            open("command");
          }}
        >
          <Field name="name" />
          <select name="workspace" aria-label={word("workspace")}>
            <option value="">{word("inventory")}</option>
            {p.workspaces.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
        </ConfirmDialog>
      )}
      {modal === "command" && command && (
        <Enrollment
          made={command}
          close={() => {
            open("");
            show(undefined);
          }}
        />
      )}
    </>
  );
}
function Inspector({
  p,
  station: s,
  close,
}: {
  p: ConsoleProps<"workspaces">;
  station: Station;
  close: () => void;
}) {
  const [draft, set] = useState(s.bindings),
    [modal, setModal] = useState(""),
    [error, fail] = useState(""),
    [busy, wait] = useState(false);
  const [checked, confirm] = useState(false);
  function open(action: string) {
    confirm(false);
    setModal(action);
  }
  const risk = modal === "bind" || (modal === "undoIsolation" && undoRisk(s));
  const external = externalCount(s);
  const path = "/stations/" + s.id;
  const revision = JSON.stringify([bindingKey(s.bindings), s.isolated, external]);
  useEffect(() => {
    set(s.bindings);
    open("");
  }, [revision]);
  const bindings = new Map(draft.map((b) => [b.workspace, b]));
  const one = draft.filter((b) => b.access === "oneway");
  const write = async (suffix: string, method: string, body?: unknown) => {
    wait(true);
    fail("");
    try {
      await p.call(path + suffix, method, body);
      open("");
      p.refresh();
    } finally {
      wait(false);
    }
  };
  const save = () =>
    write("/bindings", "PUT", {
      bindings: draft.map(({ workspace, access, caps }) => ({ workspace, access, caps })),
    });
  const attempt = (run: Promise<void>) => run.catch((e) => fail(errorText(e)));
  function change(id: string, next?: OrgBindingView) {
    const rest = draft.filter((b) => b.workspace !== id);
    set(next ? [...rest, next] : rest);
  }
  return (
    <Drawer title={word("stationDetails")} close={close}>
      <div class={css.pair}>
        <strong>{s.name || shortId(s.id)}</strong>
        {p.edit && <button onClick={() => open("rename")}>{word("rename")}</button>}
      </div>
      {s.org_capable === false && <InlineNotice warn>{word("upgrade")}</InlineNotice>}
      <Warning station={s} />
      <label class={css.check}>
        <input
          type="checkbox"
          checked={s.isolated}
          disabled={!p.edit || busy}
          onChange={(e) => {
            const value = e.currentTarget.checked;
            e.currentTarget.checked = s.isolated;
            open(value ? "isolate" : "undoIsolation");
          }}
        />
        {word("isolated")}
      </label>
      <h2>{word("matrix")}</h2>
      {!p.edit && !draft.length && <small>{word("noBindings")}</small>}
      {p.workspaces.map((w) => {
        const b = bindings.get(w.id);
        if (!p.edit && !b) return null;
        return (
          <div class={css.stack} key={w.id}>
            <div class={css.pair}>
              <strong>{w.name}</strong>
              {p.edit ? (
                <SegmentedFilter
                  label="access"
                  value={b?.access ?? "unbound"}
                  choices={["unbound", "full", "oneway"]}
                  set={(access) =>
                    change(
                      w.id,
                      access === "unbound"
                        ? undefined
                        : {
                            workspace: w.id,
                            workspace_name: w.name,
                            ...(access === "oneway"
                              ? { access, caps: ["tasks"] }
                              : { access: "full" }),
                          },
                    )
                  }
                />
              ) : (
                word(b!.access)
              )}
            </div>
            {b?.access === "oneway" &&
              caps.map((c) => (
                <label key={c} class={css.check}>
                  <input
                    type="checkbox"
                    checked={b.caps?.includes(c) ?? false}
                    disabled={!p.edit}
                    onChange={(e) =>
                      change(w.id, {
                        ...b,
                        caps: e.currentTarget.checked
                          ? [...(b.caps ?? []), c]
                          : (b.caps ?? []).filter((v) => v !== c),
                      })
                    }
                  />
                  {word(c)}
                </label>
              ))}
          </div>
        );
      })}
      {one.length > 0 && <small>{word("boundary")}</small>}
      {error && <div role="alert">{error}</div>}
      {p.edit && (
        <div class={css.pair}>
          <button
            data-primary
            disabled={
              busy ||
              one.some((b) => !b.caps?.length) ||
              bindingKey(s.bindings) === bindingKey(draft)
            }
            onClick={() => (shared(s, draft.length) ? open("bind") : attempt(save()))}
          >
            {word("saveAccess")}
          </button>
          <button data-danger onClick={() => open("release")}>
            {word("release")}
          </button>
        </div>
      )}
      <Identifier id={s.id} />
      {modal && (
        <ConfirmDialog
          disabled={risk && !checked}
          danger={modal === "release"}
          title={modal}
          action={modal}
          close={() => open("")}
          submit={async (d) => {
            if (modal === "bind") await save();
            else if (modal === "release") {
              await write("", "DELETE");
              close();
            } else
              await write(
                "",
                "PATCH",
                modal === "rename" ? { name: field(d, "name") } : { isolated: modal === "isolate" },
              );
          }}
        >
          <InlineNotice>{s.name || shortId(s.id)}</InlineNotice>
          {modal === "rename" ? (
            <Field name="name" value={s.name} />
          ) : modal === "release" ? (
            word("releaseNote")
          ) : modal === "isolate" ? (
            word("isolationNote")
          ) : !risk ? (
            word("undoNote")
          ) : (
            <>
              <InlineNotice warn>{word("risk")}</InlineNotice>
              {modal === "bind" &&
                draft.map((b) => (
                  <div key={b.workspace} class={css.pair}>
                    {b.workspace_name}
                    <small>{word(b.access)}</small>
                  </div>
                ))}
              {modal === "bind" && external > 0 && (
                <div class={css.pair}>
                  {word("external")}
                  <span>{external}</span>
                </div>
              )}
              <label class={css.check}>
                <input
                  type="checkbox"
                  required
                  checked={checked}
                  onChange={(e) => confirm(e.currentTarget.checked)}
                />
                {word("accept")}
              </label>
            </>
          )}
        </ConfirmDialog>
      )}
    </Drawer>
  );
}
function Keys({ p, close }: { p: ConsoleProps<"stations">; close: () => void }) {
  const [keys, set] = useState<OrgProvisionKeyView[]>([]),
    [error, fail] = useState(""),
    [modal, open] = useState(""),
    [secret, show] = useState("");
  const version = useRef(0);
  const read = () => {
    const n = ++version.current;
    p.call<{ keys: OrgProvisionKeyView[] }>("/provision-keys").then(
      (r) => {
        if (n === version.current) {
          set(r.keys);
          fail("");
        }
      },
      (e) => {
        if (n === version.current) fail(errorText(e));
      },
    );
  };
  useEffect(read, [p.stations]);
  const target = keys.find((k) => k.id === modal);
  return (
    <Drawer title={word("keys")} close={close}>
      {p.edit && (
        <button data-primary onClick={() => open("newKey")}>
          {word("newKey")}
        </button>
      )}
      {error && <div role="alert">{error}</div>}
      {keys.map((k) => (
        <section key={k.id} class={css.stack}>
          <div class={css.pair}>
            <strong>{k.name}</strong>
            {k.revoked_at
              ? word("revoked")
              : p.edit && (
                  <button data-danger onClick={() => open(k.id)}>
                    {word("revoke")}
                  </button>
                )}
          </div>
          <small>{k.prefix}</small>
          <small>
            {word("creator")} {k.created_by}
          </small>
          <small>
            {word("used")} {when(k.last_used_at)}
          </small>
        </section>
      ))}
      {modal === "newKey" && (
        <ConfirmDialog
          title="newKey"
          close={() => open("")}
          action="generate"
          submit={async (d) => {
            const made = await p.call<{ key: string }>("/provision-keys", "POST", {
              name: field(d, "name"),
              days: Number(field(d, "days")) || null,
            });
            show(made.key);
            open("copy");
            read();
          }}
        >
          <Field name="name" />
          <Field type="number" name="days" optional />
        </ConfirmDialog>
      )}
      {modal === "copy" && (
        <ConfirmDialog
          title="keys"
          close={() => {
            show("");
            open("");
          }}
        >
          <CopyField value={secret} />
        </ConfirmDialog>
      )}
      {target && (
        <ConfirmDialog
          title="revoke"
          danger
          action="revoke"
          close={() => open("")}
          submit={async () => {
            await p.call("/provision-keys/" + target.id, "DELETE");
            open("");
            read();
          }}
        >
          <InlineNotice>
            {target.name}
            <small>{target.prefix}</small>
          </InlineNotice>
        </ConfirmDialog>
      )}
    </Drawer>
  );
}
