import { useEffect, useState, useRef } from "preact/hooks";
import type { OrgWorkspaceView, OrgMemberView } from "../../../cloud/src/types.ts";
import { errorText, type ConsoleProps } from "./model.ts";
import {
  css,
  Identifier,
  word,
  Surface,
  TopBar,
  InlineNotice,
  Row,
  Search,
  SegmentedFilter,
  Drawer,
  ConfirmDialog,
  Field,
  field,
  EmptyState,
  PropList,
} from "./primitives.tsx";

const roles = ["owner", "admin", "member"];
const orgRoles = ["owner", "admin", "auditor", "member"];
function Role({
  name = "role",
  options = roles,
  value = "member",
}: {
  name?: string;
  options?: string[];
  value?: string;
}) {
  return (
    <select name={name} aria-label={word("role")} defaultValue={value}>
      {options.map((r) => (
        <option key={r} value={r}>
          {word(r)}
        </option>
      ))}
    </select>
  );
}
function useWrite(p: ConsoleProps, id: string) {
  const [error, fail] = useState("");
  const generation = useRef(0);
  useEffect(() => {
    generation.current++;
    fail("");
  }, [id]);
  async function write(path: string, method: string, body?: unknown) {
    const started = ++generation.current;
    fail("");
    try {
      await p.call(path, method, body);
      p.refresh();
    } catch (e) {
      if (generation.current === started) fail(errorText(e));
    }
  }
  return { error, write };
}
const wsColumns = {
  labels: ["workspace", "members", "stations", "hub", "max_members", "max_stations"],
  tracks: "2fr 1fr 1fr .8fr 1fr 1fr",
};
type Preview = {
  workspace: string;
  guests: { email: string; role: string }[];
  shared_stations: { id: string }[];
};
export function Workspaces(p: ConsoleProps<"overview" | "workspaces" | "members">) {
  const [id, select] = useState(""),
    [search, set] = useState(""),
    [modal, open] = useState(""),
    [preview, show] = useState<Preview>();
  const { error, write } = useWrite(p, id);
  const ws = p.workspaces.find((w) => w.id === id),
    path = "/workspaces/" + id;
  const list = p.workspaces.filter((w) => (w.name + " " + w.id).toLowerCase().includes(search));
  function close() {
    open("");
    show(undefined);
  }
  const inside = p.members.filter((m) => m.workspaces.some((w) => w.id === id) && m.sub);
  const [match, check] = useState("");
  const [created, remember] = useState("");
  async function submit(d: FormData) {
    if (modal === "adopt") {
      const result = await p.call<Preview>("/workspaces/adopt", "POST", {
        workspace: preview?.workspace ?? field(d, "workspace"),
        dry_run: !preview,
      });
      if (!preview) {
        show(result);
        return;
      }
    } else if (modal === "join") {
      await p.call(path + "/join-self", "POST", { reason: field(d, "reason") });
    } else if (modal === "delete") {
      if (!ws || match !== ws.name) return;
      await p.call(path, "DELETE");
      select("");
    } else if (modal === "add") {
      await p.call(path + "/members", "PUT", {
        members: [{ email: field(d, "email"), role: field(d, "role") }],
      });
    } else {
      const limit = (key: string) => (field(d, key) ? Number(field(d, key)) : null);
      const body = {
        name: field(d, "name"),
        max_members: limit("max_members"),
        max_stations: limit("max_stations"),
      };
      const hub = d.has("hub");
      if (modal === "create") {
        // The create call uses hub_default. A failed second step must never create the workspace twice.
        const made = await p.call<OrgWorkspaceView>("/workspaces", "POST", {
          ...body,
          ...(field(d, "email") ? { owners: [field(d, "email")] } : {}),
        });
        select(made.id);
        if (hub !== made.hub_enabled) {
          try {
            await p.call("/workspaces/" + made.id, "PATCH", { hub_enabled: hub });
          } catch {
            remember(made.id);
          }
        }
      } else {
        await p.call(path, "PATCH", { ...body, hub_enabled: hub });
        remember("");
      }
    }
    close();
    p.refresh();
  }
  return (
    <>
      <Surface>
        <TopBar title={word("workspaces")}>
          {p.edit && (
            <>
              <button
                onClick={() => {
                  select("");
                  open("adopt");
                }}
              >
                {word("adopt")}
              </button>
              <button
                data-primary
                onClick={() => {
                  select("");
                  open("create");
                }}
              >
                {word("create")}
              </button>
            </>
          )}
        </TopBar>
        <div class={css.stack}>
          <Search set={set} />
          <div>
            <Row {...wsColumns} />
            {list.map((w) => (
              <Row
                key={w.id}
                {...wsColumns}
                selected={id === w.id}
                open={() => select(w.id)}
                values={[
                  <strong>{w.name}</strong>,
                  w.members,
                  w.stations,
                  word(w.hub_enabled ? "on" : "off"),
                  w.max_members ?? "—",
                  w.max_stations ?? "—",
                ]}
              />
            ))}
          </div>
          {!list.length && <EmptyState />}
        </div>
      </Surface>
      {ws && (
        <Drawer title={word("editDetails")} close={() => select("")}>
          <h2>{ws.name}</h2>
          <Identifier key={ws.id} id={ws.id} />
          <PropList
            items={[
              [word("members"), ws.members],
              [word("stations"), ws.stations],
              [word("hub"), word(ws.hub_enabled ? "on" : "off")],
              [word("max_members"), ws.max_members ?? "—"],
              [word("max_stations"), ws.max_stations ?? "—"],
            ]}
          />
          {created === id && <InlineNotice>{word("hubFailed")}</InlineNotice>}
          {p.edit && (
            <div class={css.flow}>
              <button onClick={() => open("edit")}>{word("edit")}</button>
              <button onClick={() => open("join")}>{word("join")}</button>
            </div>
          )}
          <div class={css.pair}>
            <h2>{word("orgMembers")}</h2>
            {p.edit && <button onClick={() => open("add")}>{word("add")}</button>}
          </div>
          {inside.map((m) => (
            <div key={m.sub!} class={css.pair}>
              <span>
                {m.name || m.email}
                <small>{m.name && m.email}</small>
              </span>
              <div class={css.flow}>
                <small>{word(m.workspaces.find((w) => w.id === id)!.role)}</small>
                {p.edit && (
                  <button
                    onClick={() => write(path + "/members/" + encodeURIComponent(m.sub!), "DELETE")}
                  >
                    {word("remove")}
                  </button>
                )}
              </div>
            </div>
          ))}
          {error && <div role="alert">{error}</div>}
          {p.edit && (
            <button
              data-danger
              onClick={() => {
                check("");
                open("delete");
              }}
            >
              {word("delete")}
            </button>
          )}
        </Drawer>
      )}
      {modal && p.edit && (modal === "create" || modal === "adopt" || ws) && (
        <ConfirmDialog
          title={modal}
          close={close}
          submit={submit}
          action={modal === "adopt" && !preview ? "preview" : modal === "edit" ? "save" : modal}
          danger={modal === "delete"}
          disabled={modal === "delete" && match !== ws?.name}
        >
          {ws && modal !== "adopt" && <InlineNotice>{ws.name}</InlineNotice>}
          {modal === "create" || modal === "edit" ? (
            <>
              <Field name="name" value={ws?.name ?? ""} />
              {!ws && (
                <>
                  <small>{word("managed")}</small>
                  <Field type="email" name="email" label="firstOwner" optional />
                </>
              )}
              <Field name="max_members" type="number" value={ws?.max_members ?? ""} optional />
              <Field name="max_stations" type="number" value={ws?.max_stations ?? ""} optional />
              <label class={css.flow}>
                <input
                  type="checkbox"
                  name="hub"
                  defaultChecked={ws?.hub_enabled ?? p.overview.hub_default}
                />
                {word("hub")}
              </label>
            </>
          ) : modal === "adopt" ? (
            preview ? (
              <>
                <InlineNotice>
                  {preview.workspace}
                  <small>{word("unlocked")}</small>
                </InlineNotice>
                <strong>
                  {word("guests")} ({preview.guests.length})
                </strong>
                {preview.guests.map((g) => (
                  <div key={g.email} class={css.pair}>
                    {g.email}
                    <small>{word(g.role)}</small>
                  </div>
                ))}
                {preview.shared_stations.length > 0 && (
                  <InlineNotice warn>
                    {word("risk")}
                    {preview.shared_stations.map((s) => (
                      <Identifier key={s.id} id={s.id} />
                    ))}
                  </InlineNotice>
                )}
              </>
            ) : (
              <Field name="workspace" label="wsId" />
            )
          ) : modal === "join" ? (
            <>
              <p>{word("notify")}</p>
              <Field name="reason" />
            </>
          ) : modal === "add" ? (
            <>
              <Field name="email" type="email" />
              <Role />
            </>
          ) : (
            <label>
              {word("typeName")}
              <input required onInput={(e) => check(e.currentTarget.value)} />
            </label>
          )}
        </ConfirmDialog>
      )}
    </>
  );
}

const peopleColumns = {
  labels: ["identity", "role", "status", "workspaces"],
  tracks: "1.5fr .85fr .8fr 1.5fr",
};
export function Members(p: ConsoleProps<"members" | "workspaces">) {
  const [id, select] = useState(""),
    [search, set] = useState(""),
    [modal, open] = useState(""),
    [role, filter] = useState("roles"),
    [status, state] = useState("statuses");
  const m = p.members.find((person) => (person.sub ?? person.email) === id);
  const list = p.members.filter(
    (person) =>
      (role === "roles" || person.role === role) &&
      (status === "statuses" || person.status === status) &&
      (person.email + " " + person.name).toLowerCase().includes(search),
  );
  const options = p.owner ? orgRoles : orgRoles.slice(1);
  const allowed = p.edit && m && (p.owner || m.role !== "owner");
  const { error, write } = useWrite(p, id);
  const path = "/members/" + encodeURIComponent(id);
  async function submit(d: FormData) {
    if (modal === "batch") {
      await p.call("/members", "POST", {
        emails: field(d, "emails")
          .split(/[\s,;\uFF0C]+/) // non-ui: email separators, including the full-width comma
          .filter(Boolean),
        role: field(d, "role"),
        workspaces: d.getAll("ws").map((k) => ({ id: k, role: field(d, String(k)) })),
      });
    } else if (modal === "offboard" && m?.sub && allowed) {
      await p.call(path + "/offboard", "POST", { mode: field(d, "mode") });
      select("");
    }
    open("");
    p.refresh();
  }
  return (
    <>
      <Surface>
        <TopBar title={word("members")}>
          {p.edit && (
            <button data-primary onClick={() => open("batch")}>
              {word("batch")}
            </button>
          )}
        </TopBar>
        <div class={css.stack}>
          <div class={css.flow}>
            <div>
              <Search set={set} />
            </div>
            <SegmentedFilter
              label="role"
              choices={["roles", ...orgRoles]}
              value={role}
              set={filter}
            />
            <SegmentedFilter
              label="status"
              choices={["statuses", "active", "pending", "suspended"]}
              value={status}
              set={state}
            />
          </div>
          <div>
            <Row {...peopleColumns} />
            {list.map((person) => (
              <Row
                key={person.sub ?? person.email}
                {...peopleColumns}
                selected={person === m}
                open={() => select(person.sub ?? person.email)}
                values={[
                  <>
                    <strong>{person.name || person.email}</strong>
                    {person.name && <small>{person.email}</small>}
                  </>,
                  word(person.role),
                  <span data-danger={person.status === "suspended" || undefined}>
                    {word(person.status)}
                  </span>,
                  <span class={css.flow}>
                    {person.workspaces.map((w) => (
                      <span key={w.id} class={css.tag}>
                        {w.name}
                      </span>
                    ))}
                  </span>,
                ]}
              />
            ))}
          </div>
          {!list.length && <EmptyState />}
        </div>
      </Surface>
      {m && (
        <Drawer title={word("identity")} close={() => select("")}>
          <strong>{m.name || m.email}</strong>
          {m.name && <small>{m.email}</small>}
          <div class={css.pair}>
            {word("role")}
            {allowed && m.sub ? (
              <SegmentedFilter
                label="role"
                choices={options}
                value={m.role}
                set={(role) => write(path, "PATCH", { role })}
              />
            ) : (
              word(m.role)
            )}
          </div>
          <h2>{word("workspaces")}</h2>
          {m.workspaces.map((w) => (
            <div key={w.id} class={css.pair}>
              {w.name}
              {p.edit && m.sub ? (
                <div class={css.flow}>
                  <SegmentedFilter
                    label="role"
                    value={w.role}
                    choices={roles}
                    set={(role) =>
                      write("/workspaces/" + w.id + "/members", "PUT", {
                        members: [{ email: m.email, role }],
                      })
                    }
                  />
                  <button
                    onClick={() =>
                      write("/workspaces/" + w.id + "/members/" + encodeURIComponent(id), "DELETE")
                    }
                  >
                    {word("remove")}
                  </button>
                </div>
              ) : (
                word(w.role)
              )}
            </div>
          ))}
          {error && <div role="alert">{error}</div>}
          {allowed &&
            (m.sub ? (
              <>
                {m.status === "suspended" && (
                  <button onClick={() => write(path, "PATCH", { status: "active" })}>
                    {word("restore")}
                  </button>
                )}
                <button data-danger onClick={() => open("offboard")}>
                  {word("offboard")}
                </button>
              </>
            ) : (
              <button onClick={() => write("/added/" + encodeURIComponent(m.email), "DELETE")}>
                {word("withdraw")}
              </button>
            ))}
        </Drawer>
      )}
      {modal === "batch" && p.edit && (
        <ConfirmDialog title="batch" close={() => open("")} submit={submit} action="add">
          <label>
            {word("emails")}
            <textarea name="emails" required />
          </label>
          <div class={css.pair}>
            {word("role")}
            <Role options={options} />
          </div>
          <small>{word("assign")}</small>
          {p.workspaces.map((w) => (
            <div key={w.id} class={css.pair}>
              <label class={css.flow}>
                <input name="ws" type="checkbox" value={w.id} />
                {w.name}
              </label>
              <Role name={w.id} />
            </div>
          ))}
        </ConfirmDialog>
      )}
      {modal === "offboard" && allowed && (
        <Offboard
          key={JSON.stringify([m.sub, m.workspaces])}
          person={m}
          close={() => open("")}
          submit={submit}
        />
      )}
    </>
  );
}
function Offboard({
  person,
  submit,
  close,
}: {
  person: OrgMemberView;
  submit: (d: FormData) => Promise<void>;
  close: () => void;
}) {
  const [checked, confirm] = useState(false);
  return (
    <ConfirmDialog
      disabled={!checked}
      title="offboard"
      danger
      action="confirmOff"
      close={close}
      submit={submit}
    >
      <InlineNotice>
        <strong>{person.name || person.email}</strong>
        {person.name && person.email}
      </InlineNotice>
      <span>
        {word("lose")} ({person.workspaces.length})
      </span>
      {person.workspaces.map((w) => (
        <div key={w.id} class={css.pair}>
          {w.name}
          <small>{word(w.role)}</small>
        </div>
      ))}
      <small>{word("retain")}</small>
      <select name="mode" aria-label={word("mode")}>
        <option value="suspend">{word("suspend")}</option>
        <option value="remove">{word("purge")}</option>
      </select>
      <label class={css.check}>
        <input
          type="checkbox"
          required
          checked={checked}
          onChange={(e) => confirm(e.currentTarget.checked)}
        />
        {word("verify")}
      </label>
    </ConfirmDialog>
  );
}
