// Where Comma for Teams sends a team admin to connect a workspace station without copying a command
// (`/connect/comma?return=<cft-origin>&name=<team>`). The page verifies `window.opener` via a `hello`/`ready`
// postMessage handshake, lets the admin confirm workspace, machine, and account (never pre-selecting when >=2 accounts
// are eligible and never silently switching when an explicit selection becomes unavailable), generates a 32-byte random
// token locally in the browser, sends only its SHA-256 hash + `request_id` to CFT, creates the connect on the station
// via `comma.createConnect`, and closes itself once the station reports `connected`.
import { render } from "preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { addWords, I18nRoot, t, type Words } from "@stillfail/ui/i18n.ts";
import zhPages from "../../../client/i18n/catalog/zh/web-pages.json" with { type: "json" };
import zhTwPages from "../../../client/i18n/catalog/zh-TW/web-pages.json" with { type: "json" };
import enPages from "../../../client/i18n/catalog/en/web-pages.json" with { type: "json" };
import jaPages from "../../../client/i18n/catalog/ja/web-pages.json" with { type: "json" };
import koPages from "../../../client/i18n/catalog/ko/web-pages.json" with { type: "json" };
import { core } from "../core/react.ts";
import { NAME } from "../channel.ts";
import { takeSignedIn } from "./core.ts";
import { Button, ButtonLink } from "@stillfail/ui/button.tsx";
import { Chosen, ErrorLine, RadioChoices } from "@stillfail/ui/fields.tsx";
import { Field } from "@stillfail/ui/parts.tsx";
import { StandActions, StandPage } from "@stillfail/ui/standPage.tsx";
import { WaitLine } from "@stillfail/ui/waiting.tsx";
import * as own from "./connect-comma.css.ts";
import {
  AUTO_CLOSE_MS,
  buildCommaBind,
  classifyAccounts,
  classifyStations,
  CONNECT_COMMA_CHANNEL,
  CONNECT_TIMEOUT_MS,
  generateConnectToken,
  generateRequestId,
  HELLO_TIMEOUT_MS,
  type IncomingMessage,
  isConnectNotFoundError,
  type ListedWorkspaces,
  managedWorkspacesOf,
  OFFER_TIMEOUT_MS,
  type OutgoingMessage,
  overviewSubscriptionTargets,
  parseConnectCommaQuery,
  parseIncomingMessage,
  parseOverview,
  parseStations,
  resolveAutoSelection,
  SLOW_WAIT_MS,
  type StationItem,
  type StationOverviewData,
} from "./connect-comma-logic.ts";

addWords({ zh: zhPages as Words, "zh-TW": zhTwPages as Words, en: enPages as Words, ja: jaPages as Words, ko: koPages as Words });

const SIGN_IN_TAB_URL = `/login?return_to=${encodeURIComponent("/connect/comma?signed=1")}`;
const HANDED_STORAGE_KEY = "stillfail.signedIn";

function metaPartsNode(parts: (string | undefined | null | false)[]) {
  const clean = parts.filter((p): p is string => typeof p === "string" && p.length > 0);
  if (clean.length === 0) return undefined;
  if (clean.length === 1) return clean[0];
  return <span className={own.metaParts}>{clean.map((part, i) => <span key={i}>{part}</span>)}</span>;
}

function ConnectComma() {
  const parsed = useMemo(() => parseConnectCommaQuery(location.search), []);
  const closable = useMemo(() => window.opener != null || history.length <= 1, []);
  const titleRef = useRef<HTMLHeadingElement | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);
  const userActedRef = useRef(false);
  const prevPageKeyRef = useRef<string>("");
  const formFocusedRef = useRef(false);

  // M0 sign-in landing tab status
  const [signedError, setSignedError] = useState<string | null>(null);
  const [signedBusy, setSignedBusy] = useState(false);

  // Handshake state with CFT opener
  const [handshake, setHandshake] = useState<"checking" | "ready" | "lost">(() =>
    parsed.kind === "valid" ? (window.opener == null || window.opener.closed ? "lost" : "checking") : "ready",
  );
  const [readyTeam, setReadyTeam] = useState("");
  const activeOfferRef = useRef<{
    requestId: string;
    resolve: (msg: Extract<IncomingMessage, { type: "registered" | "refused" }>) => void;
    reject: (err: Error) => void;
  } | null>(null);
  const staleOfferIdsRef = useRef<Set<string>>(new Set());

  // Auth, workspaces, stations, overviews
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const [waitingSignIn, setWaitingSignIn] = useState(false);
  const [listed, setListed] = useState<ListedWorkspaces>(null);
  const [wsSelection, setWsSelection] = useState("");
  const [wsAutoBlocked, setWsAutoBlocked] = useState(false);
  const [stations, setStations] = useState<StationItem[] | null>(null);
  const [stationSelection, setStationSelection] = useState("");
  const [stationAutoBlocked, setStationAutoBlocked] = useState(false);
  const [overviews, setOverviews] = useState<Record<string, StationOverviewData | undefined>>({});
  const [overviewErrors, setOverviewErrors] = useState<Record<string, string | undefined>>({});
  const [overviewRetryGen, setOverviewRetryGen] = useState(0);
  const [accountSelection, setAccountSelection] = useState("");
  const [accountAutoBlocked, setAccountAutoBlocked] = useState(false);

  // Submission / connection lifecycle (explicit "cleaning" state prevents connected/failed race on M10 retry)
  const [phase, setPhase] = useState<"form" | "connecting" | "stuck" | "cleaning" | "done" | "cancelled">("form");
  const [slow, setSlow] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cleanError, setCleanError] = useState<string | null>(null);
  const [pendingConnect, setPendingConnect] = useState<{
    station: string;
    stationName: string;
    connectId: string;
    deviceId: string;
  } | null>(null);

  const postToOpener = useCallback((msg: OutgoingMessage): boolean => {
    if (parsed.kind !== "valid") return false;
    const opener = window.opener as Window | null;
    if (!opener || opener.closed) return false;
    opener.postMessage(msg, parsed.returnOrigin);
    return true;
  }, [parsed]);

  // M0: sign-in landing tab (?signed=1) — only close when takeSignedIn() succeeds; show retry on failure
  const runSignedTake = useCallback(() => {
    setSignedBusy(true);
    setSignedError(null);
    void takeSignedIn().then(
      () => {
        setSignedBusy(false);
        try { window.close(); } catch { /* ignore */ }
      },
      (err) => {
        setSignedBusy(false);
        setSignedError(err instanceof Error ? err.message : String(err));
      },
    );
  }, []);

  useEffect(() => {
    if (parsed.kind !== "signed") return;
    runSignedTake();
  }, [parsed, runSignedTake]);

  // Handshake listener + initial hello (strict request_id correlation for offer replies)
  useEffect(() => {
    if (parsed.kind !== "valid") return;
    const opener = window.opener as Window | null;
    if (!opener || opener.closed) {
      setHandshake("lost");
      return;
    }
    const onMessage = (event: MessageEvent) => {
      const msg = parseIncomingMessage(event, parsed.returnOrigin, window.opener);
      if (!msg) return;
      if (msg.type === "ready") {
        if (msg.team) setReadyTeam(msg.team);
        setHandshake("ready");
        return;
      }
      if (msg.type === "registered") {
        const active = activeOfferRef.current;
        const matchesActive = active !== null && (
          msg.request_id === active.requestId ||
          (msg.request_id === undefined && staleOfferIdsRef.current.size === 0)
        );
        if (matchesActive) {
          activeOfferRef.current = null;
          active.resolve(msg);
        } else {
          // Late or mismatched registered reply for a timed-out/aborted offer: clean up orphan registration in CFT.
          postToOpener({ channel: CONNECT_COMMA_CHANNEL, type: "failed", device_id: msg.device_id, reason: "stale_offer" });
        }
        return;
      }
      if (msg.type === "refused") {
        const active = activeOfferRef.current;
        if (active && (msg.request_id === active.requestId || (msg.request_id === undefined && staleOfferIdsRef.current.size === 0))) {
          activeOfferRef.current = null;
          active.resolve(msg);
        }
      }
    };
    window.addEventListener("message", onMessage);
    postToOpener({ channel: CONNECT_COMMA_CHANNEL, type: "hello" });
    // timer: 3s handshake deadline waiting for CFT opener ready
    const timer = window.setTimeout(() => {
      setHandshake((cur) => (cur === "checking" ? "lost" : cur));
    }, HELLO_TIMEOUT_MS);
    return () => {
      window.removeEventListener("message", onMessage);
      window.clearTimeout(timer);
    };
  }, [parsed, postToOpener]);

  // Permanent accounts subscription + storage/visibility sign-in pickup (zero polling)
  useEffect(() => {
    if (parsed.kind !== "valid" || handshake === "lost") return;
    let active = true;
    void takeSignedIn();
    const stop = core().subscribe(
      { topic: "accounts" },
      (value) => {
        if (!active) return;
        const list = Array.isArray(value) ? value : [];
        setSignedIn(list.length > 0);
        if (list.length > 0) setWaitingSignIn(false);
      },
      () => { if (active) setSignedIn(false); },
    );
    const onStorage = (e: StorageEvent) => {
      if (e.key === HANDED_STORAGE_KEY) void takeSignedIn();
    };
    const onVisibility = () => {
      if (!document.hidden) void takeSignedIn();
    };
    window.addEventListener("storage", onStorage);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      active = false;
      stop();
      window.removeEventListener("storage", onStorage);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [parsed, handshake]);

  // Workspaces subscription
  useEffect(() => {
    if (!signedIn || parsed.kind !== "valid" || handshake === "lost") return;
    return core().subscribe(
      { topic: "workspaces" },
      (value) => { setListed(managedWorkspacesOf(value)); },
      () => { setListed({ managed: [] }); },
      () => { setListed(null); setWsSelection(""); setWsAutoBlocked(false); },
    );
  }, [signedIn, parsed, handshake]);

  const managed = listed?.managed ?? [];
  const eligibleWorkspaces = useMemo(() => managed.filter((w) => !w.orgManaged && !w.locked), [managed]);
  const selectedWsId = useMemo(
    () => resolveAutoSelection(eligibleWorkspaces.map((w) => w.id), wsSelection, !wsAutoBlocked),
    [eligibleWorkspaces, wsSelection, wsAutoBlocked],
  );
  const chosenWorkspace = useMemo(
    () => eligibleWorkspaces.find((w) => w.id === selectedWsId) ?? null,
    [eligibleWorkspaces, selectedWsId],
  );

  // Invalidation guard: if an explicitly selected workspace disappears, clear it and block silent auto-switch
  useEffect(() => {
    if (wsSelection && !eligibleWorkspaces.some((w) => w.id === wsSelection)) {
      setWsSelection("");
      setWsAutoBlocked(true);
    }
  }, [wsSelection, eligibleWorkspaces]);

  // Stations subscription for selected workspace
  useEffect(() => {
    if (!chosenWorkspace) {
      setStations(null);
      setStationSelection("");
      setStationAutoBlocked(false);
      setOverviews({});
      setOverviewErrors({});
      setAccountSelection("");
      setAccountAutoBlocked(false);
      return;
    }
    setStations(null);
    setStationSelection("");
    setStationAutoBlocked(false);
    setOverviews({});
    setOverviewErrors({});
    setAccountSelection("");
    setAccountAutoBlocked(false);
    return core().subscribe(
      { topic: "stations", scope: chosenWorkspace.id },
      (value) => { setStations(parseStations(value)); },
      () => { setStations([]); },
      () => { setStations(null); },
    );
  }, [chosenWorkspace?.id]);

  const outdatedText = t("web-pages.cloud.connectComma.machineOutdated", { name: NAME });
  const stationGroups = useMemo(
    () => classifyStations(stations ?? [], overviews, outdatedText),
    [stations, overviews, outdatedText],
  );
  const selectedStationAddr = useMemo(
    () => resolveAutoSelection(stationGroups.selectable.map((c) => c.station.station), stationSelection, !stationAutoBlocked),
    [stationGroups.selectable, stationSelection, stationAutoBlocked],
  );
  const chosenStation = useMemo(
    () => stationGroups.selectable.find((c) => c.station.station === selectedStationAddr)?.station ?? null,
    [stationGroups.selectable, selectedStationAddr],
  );

  // Overview subscriptions: first 8 online non-blocked stations + active selected station (including 9th+ or auto-selected)
  const overviewTargets = useMemo(
    () => overviewSubscriptionTargets(stations, [stationSelection, selectedStationAddr, pendingConnect?.station]),
    [stations, stationSelection, selectedStationAddr, pendingConnect?.station],
  );
  const overviewTargetsKey = `${overviewTargets.join("\n")}#${overviewRetryGen}`;

  useEffect(() => {
    if (!overviewTargets.length) return;
    const stops = overviewTargets.map((station) =>
      core().subscribe(
        { topic: "overview", station },
        (value) => {
          const parsedOv = parseOverview(value);
          if (parsedOv) {
            setOverviews((prev) => ({ ...prev, [station]: parsedOv }));
            setOverviewErrors((prev) => (prev[station] ? { ...prev, [station]: undefined } : prev));
          }
        },
        (err) => {
          const msg = (err as { message?: unknown })?.message;
          setOverviews((prev) => {
            if (!(station in prev)) return prev;
            const next = { ...prev };
            delete next[station];
            return next;
          });
          setOverviewErrors((prev) => ({ ...prev, [station]: typeof msg === "string" && msg ? msg : String(err) }));
        },
        () => {
          setOverviews((prev) => {
            if (!(station in prev)) return prev;
            const next = { ...prev };
            delete next[station];
            return next;
          });
          setOverviewErrors((prev) => (prev[station] ? { ...prev, [station]: undefined } : prev));
        },
      ),
    );
    return () => { for (const stop of stops) stop(); };
  }, [overviewTargetsKey]);

  // Invalidation guard: if an explicitly selected station goes offline/outdated/blocked, clear without silently switching
  useEffect(() => {
    if (stationSelection && !stationGroups.selectable.some((c) => c.station.station === stationSelection)) {
      setStationSelection("");
      setStationAutoBlocked(true);
      setAccountSelection("");
      setAccountAutoBlocked(false);
    }
  }, [stationSelection, stationGroups.selectable]);

  // Reset account selection whenever active station changes (prevents cross-station profile carry-over)
  useEffect(() => {
    setAccountSelection("");
    setAccountAutoBlocked(false);
  }, [chosenStation?.station]);

  const selectedOverview = chosenStation ? overviews[chosenStation.station] : undefined;
  const selectedOverviewError = chosenStation ? overviewErrors[chosenStation.station] : undefined;
  const accountGroups = useMemo(
    () => (selectedOverview && chosenWorkspace && chosenStation
      ? classifyAccounts(selectedOverview, chosenWorkspace.id, chosenStation.station)
      : null),
    [selectedOverview, chosenWorkspace?.id, chosenStation?.station],
  );
  const selectedAccountKey = useMemo(
    () => resolveAutoSelection(accountGroups?.selectable.map((a) => a.key) ?? [], accountSelection, !accountAutoBlocked),
    [accountGroups, accountSelection, accountAutoBlocked],
  );
  const chosenAccount = useMemo(
    () => accountGroups?.selectable.find((a) => a.key === selectedAccountKey) ?? null,
    [accountGroups, selectedAccountKey],
  );

  // Invalidation guard: if an explicitly selected account becomes ineligible, clear without silently switching
  useEffect(() => {
    if (accountSelection && !accountGroups?.selectable.some((a) => a.key === accountSelection)) {
      setAccountSelection("");
      setAccountAutoBlocked(true);
    }
  }, [accountSelection, accountGroups]);

  // Monitor pending connect connection.state via overview subscription (ignored during "cleaning" to avoid connected+failed race)
  const pendingOverview = pendingConnect ? overviews[pendingConnect.station] : undefined;
  const pendingStatus = useMemo(
    () => pendingConnect && pendingOverview
      ? pendingOverview.connects.find((c) => c.id === pendingConnect.connectId) ?? null
      : null,
    [pendingConnect, pendingOverview],
  );

  useEffect(() => {
    if (!pendingConnect || (phase !== "connecting" && phase !== "stuck")) return;
    if (pendingStatus?.state === "connected") {
      userActedRef.current = true;
      postToOpener({ channel: CONNECT_COMMA_CHANNEL, type: "connected", device_id: pendingConnect.deviceId });
      setPhase("done");
      setSlow(false);
    }
  }, [pendingConnect, pendingStatus?.state, phase, postToOpener]);

  // 4s slow indicator & 45s stuck deadline while connecting
  useEffect(() => {
    if (phase !== "connecting") {
      setSlow(false);
      return;
    }
    // timer: 4s delay before showing slow connection wait line
    const slowTimer = window.setTimeout(() => setSlow(true), SLOW_WAIT_MS);
    // timer: 45s deadline waiting for station connect state to reach connected
    const stuckTimer = window.setTimeout(() => {
      if (pendingConnect) {
        userActedRef.current = true;
        setPhase("stuck");
      }
    }, CONNECT_TIMEOUT_MS);
    return () => {
      window.clearTimeout(slowTimer);
      window.clearTimeout(stuckTimer);
    };
  }, [phase, pendingConnect]);

  // M11: auto-close ~1.2s after connected confirmation
  useEffect(() => {
    if (phase !== "done") return;
    // timer: 1.2s delay before auto-closing popup after connected confirmation
    const timer = window.setTimeout(() => {
      try { window.close(); } catch { /* ignore */ }
    }, AUTO_CLOSE_MS);
    return () => window.clearTimeout(timer);
  }, [phase]);

  const host = parsed.kind === "valid" ? parsed.host : "";
  const team = (parsed.kind === "valid" ? (readyTeam || parsed.team) : "") || t("web-pages.cloud.connectComma.teamFallback");

  // Determine current whole-page state for document.title and user-triggered h1 focus (§1.6)
  const pageState = (() => {
    if (parsed.kind === "signed") return "M0";
    if (parsed.kind === "refused") return "M1";
    if (handshake === "lost") return "M2";
    if (phase === "cancelled") return "M12";
    if (phase === "done") return "M11";
    if (phase === "stuck" || phase === "cleaning") return "M10";
    if (signedIn === false) return waitingSignIn ? "M3b" : "M3";
    if (signedIn === null || listed === null || handshake === "checking") return "M4";
    if (managed.length === 0) return "M5";
    if (managed.length === 1 && managed[0]!.orgManaged) return "M6a";
    return "M6";
  })();

  const pageTitle = (() => {
    switch (pageState) {
      case "M0": return t("web-pages.cloud.connectComma.signedTitle");
      case "M1": return t("web-pages.cloud.connect.refused");
      case "M2": return t("web-pages.cloud.connectComma.lostTitle");
      case "M3":
      case "M3b": return t("web-pages.cloud.slackInstalled.signIn", { name: NAME });
      case "M4": return t("web-pages.cloud.connect.reading");
      case "M5": return t("web-pages.cloud.connectComma.noWorkspaceTitle");
      case "M6a": return t("web-pages.cloud.connectComma.orgManagedTitle");
      case "M11": return t("web-pages.cloud.connectComma.doneTitle");
      case "M12": return t("web-pages.cloud.connectComma.cancelledTitle");
      default: return t("web-pages.cloud.connectComma.title");
    }
  })();

  useEffect(() => {
    document.title = `${pageTitle} · ${NAME}`;
    if (prevPageKeyRef.current && prevPageKeyRef.current !== pageState && userActedRef.current) {
      if (["M2", "M5", "M10", "M11", "M12"].includes(pageState)) {
        titleRef.current?.focus();
      }
    }
    prevPageKeyRef.current = pageState;
  }, [pageState, pageTitle]);

  // §1.6: wait until an undecided radio group is actually rendered (or all 3 fields are settled) before marking done.
  useEffect(() => {
    if (pageState !== "M6" || formFocusedRef.current) return;
    const form = formRef.current;
    if (!form) return;
    const radios = Array.from(form.querySelectorAll<HTMLInputElement>('fieldset input[type="radio"]:not(:disabled)'));
    const seenNames = new Set<string>();
    for (const radio of radios) {
      if (seenNames.has(radio.name)) continue;
      seenNames.add(radio.name);
      const checked = form.querySelector<HTMLInputElement>(`input[type="radio"][name="${radio.name}"]:checked`);
      if (!checked) {
        radio.focus();
        formFocusedRef.current = true;
        return;
      }
    }
    const stationsSettled = !chosenWorkspace || stations !== null;
    const accountsSettled = !chosenStation || Boolean(accountGroups) || Boolean(selectedOverviewError);
    if (stationsSettled && accountsSettled) {
      formFocusedRef.current = true;
    }
  }, [pageState, chosenWorkspace, stations, chosenStation, accountGroups, selectedOverviewError]);

  const openSignInTab = () => {
    userActedRef.current = true;
    window.open(SIGN_IN_TAB_URL, "_blank");
    if (signedIn === false) setWaitingSignIn(true);
  };

  const handleCancel = () => {
    userActedRef.current = true;
    postToOpener({ channel: CONNECT_COMMA_CHANNEL, type: "cancelled" });
    try { window.close(); } catch { /* ignore */ }
    setPhase("cancelled");
  };

  const handleRetryFromStuck = async () => {
    if (!pendingConnect || phase === "cleaning") return;
    userActedRef.current = true;
    setPhase("cleaning");
    setCleanError(null);
    try {
      await core().call("connect.delete", { station: pendingConnect.station, id: pendingConnect.connectId });
    } catch (err) {
      if (!isConnectNotFoundError(err, pendingConnect.connectId)) {
        const msg = err instanceof Error ? err.message : String(err);
        setCleanError(t("web-pages.cloud.connectComma.errStation", { error: msg }));
        setPhase("stuck");
        return;
      }
    }
    postToOpener({ channel: CONNECT_COMMA_CHANNEL, type: "failed", device_id: pendingConnect.deviceId, reason: "timeout" });
    setPendingConnect(null);
    setCleanError(null);
    setError(null);
    setPhase("form");
  };

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    if (!chosenWorkspace || !chosenStation || !chosenAccount || phase !== "form") return;
    userActedRef.current = true;
    const opener = window.opener as Window | null;
    if (!opener || opener.closed) {
      setHandshake("lost");
      return;
    }
    setPhase("connecting");
    setError(null);

    let rawToken: string | null = null;
    try {
      const generated = await generateConnectToken();
      rawToken = generated.raw;
      const requestId = generateRequestId();
      const reply = await new Promise<Extract<IncomingMessage, { type: "registered" | "refused" }>>((resolve, reject) => {
        // timer: 15s deadline waiting for CFT registered/refused reply
        const timer = window.setTimeout(() => {
          if (activeOfferRef.current?.requestId === requestId) {
            activeOfferRef.current = null;
            staleOfferIdsRef.current.add(requestId);
          }
          reject(new Error("NO_ANSWER"));
        }, OFFER_TIMEOUT_MS);
        activeOfferRef.current = {
          requestId,
          resolve: (msg) => { window.clearTimeout(timer); resolve(msg); },
          reject: (err) => { window.clearTimeout(timer); reject(err); },
        };
        const sent = postToOpener({
          channel: CONNECT_COMMA_CHANNEL,
          type: "offer",
          request_id: requestId,
          token_hash: generated.tokenHash,
          workspace: { id: chosenWorkspace.id, name: chosenWorkspace.name },
          station: { id: chosenStation.id, name: chosenStation.name },
        });
        if (!sent) {
          window.clearTimeout(timer);
          activeOfferRef.current = null;
          reject(new Error("OPENER_LOST"));
        }
      });

      if (reply.type === "refused") {
        rawToken = null;
        setPhase("form");
        if (reply.code === "already_connected") {
          setError(t("web-pages.cloud.connectComma.errAlready", { team, host, name: NAME }));
        } else if (reply.code === "forbidden") {
          setError(t("web-pages.cloud.connectComma.errForbidden", { host, name: NAME }));
        } else {
          setError(t("web-pages.cloud.connectComma.errRefused", { host, code: reply.code }));
        }
        return;
      }

      const line = `comma ${reply.server} ${rawToken}`;
      rawToken = null;
      try {
        const created = await core().call("comma.createConnect", {
          station: chosenStation.station,
          line,
          bind: buildCommaBind(chosenAccount),
        }) as { id?: unknown };
        const connectId = typeof created?.id === "string" ? created.id : "";
        if (!connectId) throw new Error("missing connect id");
        setPendingConnect({
          station: chosenStation.station,
          stationName: chosenStation.name,
          connectId,
          deviceId: reply.device_id,
        });
      } catch (stationErr) {
        const msg = stationErr instanceof Error ? stationErr.message : String(stationErr);
        postToOpener({ channel: CONNECT_COMMA_CHANNEL, type: "failed", device_id: reply.device_id, reason: msg });
        setPhase("form");
        setError(t("web-pages.cloud.connectComma.errStation", { error: msg }));
      }
    } catch (err) {
      rawToken = null;
      const code = err instanceof Error ? err.message : String(err);
      if (code === "OPENER_LOST") {
        setHandshake("lost");
        setPhase("form");
        return;
      }
      setPhase("form");
      setError(t("web-pages.cloud.connectComma.errNoAnswer", { host }));
    }
  };

  // Whole-page states M0–M5, M6a (sole org-managed), M10–M12
  if (pageState === "M0") {
    return (
      <StandPage
        titleRef={titleRef}
        title={pageTitle}
        lead={signedError ? undefined : t("web-pages.cloud.connectComma.signedBody")}
        actions={signedError ? (
          <Button variant="primary" busy={signedBusy} disabled={signedBusy} onClick={runSignedTake}>
            {t("web-pages.cloud.connectComma.retry")}
          </Button>
        ) : undefined}
      >
        {signedError && <ErrorLine>{signedError}</ErrorLine>}
      </StandPage>
    );
  }
  if (pageState === "M1") {
    return (
      <StandPage
        titleRef={titleRef}
        title={pageTitle}
        lead={t("web-pages.cloud.connectComma.refusedBody", { name: NAME })}
        actions={closable
          ? <Button variant="primary" onClick={() => window.close()}>{t("web-pages.cloud.connectComma.close")}</Button>
          : <ButtonLink href="/">{t("web-pages.cloud.backTo", { name: NAME })}</ButtonLink>}
      />
    );
  }
  if (pageState === "M2" && parsed.kind === "valid") {
    return (
      <StandPage
        titleRef={titleRef}
        title={pageTitle}
        lead={t("web-pages.cloud.connectComma.lostBody", { host })}
        actions={<ButtonLink variant="primary" href={`${parsed.returnOrigin}/`}>{t("web-pages.cloud.connectComma.goTo", { host })}</ButtonLink>}
      />
    );
  }
  if (pageState === "M12") {
    return <StandPage titleRef={titleRef} title={pageTitle} lead={t("web-pages.cloud.connectComma.cancelledBody")} />;
  }
  if (pageState === "M11") {
    return (
      <StandPage
        titleRef={titleRef}
        title={pageTitle}
        lead={t("web-pages.cloud.connectComma.doneBody", { station: pendingConnect?.stationName ?? chosenStation?.name ?? "", team, host })}
        actions={<Button variant="primary" onClick={() => window.close()}>{t("web-pages.cloud.connectComma.close")}</Button>}
      />
    );
  }
  if (pageState === "M10" && pendingConnect) {
    const detail = pendingStatus?.error ?? pendingStatus?.lastError ?? "";
    const cleaning = phase === "cleaning";
    return (
      <StandPage
        titleRef={titleRef}
        title={pageTitle}
        lead={t("web-pages.cloud.connectComma.lead", { host, team })}
        actions={
          <>
            <Button disabled={cleaning} onClick={() => window.close()}>{t("web-pages.cloud.connectComma.close")}</Button>
            <Button variant="primary" busy={cleaning} disabled={cleaning} onClick={() => void handleRetryFromStuck()}>
              {t("web-pages.cloud.connectComma.retry")}
            </Button>
          </>
        }
      >
        <div className={own.bodyBlock}>
          <p className={own.bodyText}>{t("web-pages.cloud.connectComma.stuck", { station: pendingConnect.stationName, host })}</p>
          {detail && <p className={own.note}>{detail}</p>}
          {cleanError && <ErrorLine>{cleanError}</ErrorLine>}
        </div>
      </StandPage>
    );
  }
  if (pageState === "M3" || pageState === "M3b") {
    return (
      <StandPage
        titleRef={titleRef}
        title={pageTitle}
        lead={t("web-pages.cloud.connectComma.signInBody", { host })}
        actions={
          <>
            <Button onClick={handleCancel}>{t("web-pages.cloud.connect.cancel")}</Button>
            {pageState === "M3b"
              ? <Button onClick={openSignInTab}>{t("web-pages.cloud.connectComma.signInAgain")}</Button>
              : <Button variant="primary" onClick={openSignInTab}>{t("web-pages.cloud.connectComma.signIn")}</Button>}
          </>
        }
      >
        {pageState === "M3b" && <WaitLine text={t("web-pages.cloud.connectComma.signInWaiting")} />}
      </StandPage>
    );
  }
  if (pageState === "M4") {
    return <StandPage titleRef={titleRef} title={pageTitle} />;
  }
  if (pageState === "M5") {
    return (
      <StandPage
        titleRef={titleRef}
        title={pageTitle}
        lead={t("web-pages.cloud.connectComma.noWorkspaceBody", { name: NAME, host })}
        actions={
          <>
            <Button onClick={handleCancel}>{t("web-pages.cloud.connect.cancel")}</Button>
            <Button onClick={openSignInTab}>{t("web-pages.cloud.connectComma.otherAccount")}</Button>
            <ButtonLink variant="primary" href="/" target="_blank" rel="noopener">{t("web-pages.cloud.connectComma.openApp", { name: NAME })}</ButtonLink>
          </>
        }
      />
    );
  }
  if (pageState === "M6a") {
    const sole = managed[0]!;
    return (
      <StandPage
        titleRef={titleRef}
        title={pageTitle}
        lead={t("web-pages.cloud.connectComma.orgManagedBody", { workspace: sole.name, org: sole.org?.name || sole.name })}
        actions={
          <>
            <Button onClick={openSignInTab}>{t("web-pages.cloud.connectComma.otherAccount")}</Button>
            {closable
              ? <Button variant="primary" onClick={() => window.close()}>{t("web-pages.cloud.connectComma.close")}</Button>
              : <ButtonLink variant="primary" href="/">{t("web-pages.cloud.backTo", { name: NAME })}</ButtonLink>}
          </>
        }
      />
    );
  }

  // M6 / M7: Consent form
  const busy = phase === "connecting";
  const multiEmail = new Set(managed.map((w) => w.email).filter(Boolean)).size > 1;
  const hasLockedWs = managed.some((w) => w.locked);
  const canSubmit = Boolean(chosenWorkspace && chosenStation && chosenAccount) && !busy;
  const allOffline = stations !== null && stations.length > 0 && stations.every((s) => !s.online);

  const renderWorkspaceField = () => {
    const wsLabel = t("web-pages.cloud.connectComma.workspace");
    if (managed.length === 1 && eligibleWorkspaces.length === 1 && !wsAutoBlocked) {
      const w = managed[0]!;
      return (
        <Field label={wsLabel}>
          <Chosen label={w.name} meta={metaPartsNode([w.org?.name, multiEmail ? w.email : undefined])} disabled={busy} />
        </Field>
      );
    }
    return (
      <Field label={wsLabel}>
        <RadioChoices
          name="workspace"
          label={wsLabel}
          value={selectedWsId}
          onChange={(v) => { setWsAutoBlocked(false); setWsSelection(v); }}
          disabled={busy}
          options={managed.map((w) => {
            if (w.orgManaged) {
              return {
                value: w.id,
                label: w.name,
                disabled: true,
                meta: t("web-pages.cloud.connectComma.orgManagedMeta", { org: w.org?.name || w.name }),
              };
            }
            if (w.locked) {
              return {
                value: w.id,
                label: w.name,
                disabled: true,
                meta: t("web-pages.cloud.connectComma.ssoMeta", { label: w.ssoLabel }),
              };
            }
            return {
              value: w.id,
              label: w.name,
              meta: metaPartsNode([w.org?.name, multiEmail ? w.email : undefined]),
            };
          })}
        />
      </Field>
    );
  };

  const renderMachineField = () => {
    if (!chosenWorkspace) return null;
    const machineLabel = t("web-pages.cloud.connectComma.machine");
    if (stations === null) {
      return <Field label={machineLabel}><WaitLine /></Field>;
    }
    if (stations.length === 0) {
      return (
        <Field label={machineLabel}>
          <p className={own.fieldNote}>{t("web-pages.cloud.connectComma.noMachines", { workspace: chosenWorkspace.name, name: NAME })}</p>
          <a className={own.inlineLink} href="/" target="_blank" rel="noopener">{t("web-pages.cloud.connectComma.openApp", { name: NAME })}</a>
        </Field>
      );
    }
    const { main, unavailable, selectable } = stationGroups;
    return (
      <Field label={machineLabel}>
        {allOffline ? (
          <p className={own.fieldNote}>{t("web-pages.cloud.connectComma.noneOnline", { workspace: chosenWorkspace.name })}</p>
        ) : main.length === 1 && selectable.length === 1 && !stationAutoBlocked ? (
          <Chosen label={main[0]!.station.name} meta={main[0]!.station.hostIdentity || undefined} disabled={busy} />
        ) : main.length > 0 ? (
          <RadioChoices
            name="station"
            label={machineLabel}
            value={selectedStationAddr}
            onChange={(v) => { setStationAutoBlocked(false); setStationSelection(v); }}
            disabled={busy}
            options={main.map((c) => ({
              value: c.station.station,
              label: c.station.name,
              disabled: c.status === "reconnecting",
              meta: c.status === "reconnecting" ? c.reason : (c.station.hostIdentity || undefined),
            }))}
          />
        ) : unavailable.length === 1 ? (
          <Chosen label={unavailable[0]!.station.name} meta={unavailable[0]!.reason} disabled />
        ) : null}
        {unavailable.length > 0 && !(main.length === 0 && !allOffline && unavailable.length === 1) && (
          <details className={own.details} open={allOffline || main.length === 0}>
            <summary className={own.summary}>{t("web-pages.cloud.connectComma.unavailable", { n: unavailable.length })}</summary>
            <div className={own.unavailableList}>
              {unavailable.map((c) => (
                <Chosen key={c.station.station} label={c.station.name} meta={c.reason} disabled />
              ))}
            </div>
          </details>
        )}
      </Field>
    );
  };

  const renderAccountField = () => {
    if (!chosenStation) return null;
    const accountLabel = t("web-pages.cloud.connectComma.account");
    if (!accountGroups) {
      if (selectedOverviewError) {
        return (
          <Field label={accountLabel}>
            <ErrorLine>{selectedOverviewError}</ErrorLine>
            <div>
              <Button disabled={busy} onClick={() => {
                setOverviewErrors((prev) => ({ ...prev, [chosenStation.station]: undefined }));
                setOverviewRetryGen((g) => g + 1);
              }}>{t("web-pages.cloud.connectComma.retry")}</Button>
            </div>
          </Field>
        );
      }
      return (
        <Field label={accountLabel}>
          <WaitLine text={t("web-pages.cloud.connectComma.readingMachine", { station: chosenStation.name })} />
        </Field>
      );
    }
    const { selectable, unavailable } = accountGroups;
    if (selectable.length === 0) {
      return (
        <Field label={accountLabel}>
          <p className={own.fieldNote}>{t("web-pages.cloud.connectComma.noAccount", { station: chosenStation.name, name: NAME })}</p>
          <a className={own.inlineLink} href="/" target="_blank" rel="noopener">{t("web-pages.cloud.connectComma.openApp", { name: NAME })}</a>
          {unavailable.length > 0 && (
            <details className={own.details} open>
              <summary className={own.summary}>{t("web-pages.cloud.connectComma.unavailable", { n: unavailable.length })}</summary>
              <div className={own.unavailableList}>
                {unavailable.map((u) => <Chosen key={u.profileId} label={u.name} meta={u.reason} disabled />)}
              </div>
            </details>
          )}
        </Field>
      );
    }
    return (
      <Field label={accountLabel}>
        {selectable.length === 1 && !accountAutoBlocked ? (
          <Chosen
            label={selectable[0]!.name}
            meta={metaPartsNode([selectable[0]!.runtimeName, selectable[0]!.planText, selectable[0]!.email])}
            disabled={busy}
          />
        ) : (
          <RadioChoices
            name="account"
            label={accountLabel}
            value={selectedAccountKey}
            onChange={(v) => { setAccountAutoBlocked(false); setAccountSelection(v); }}
            disabled={busy}
            options={selectable.map((a) => ({
              value: a.key,
              label: a.name,
              meta: metaPartsNode([a.runtimeName, a.planText, a.email]),
            }))}
          />
        )}
        {unavailable.length > 0 && (
          <details className={own.details}>
            <summary className={own.summary}>{t("web-pages.cloud.connectComma.unavailable", { n: unavailable.length })}</summary>
            <div className={own.unavailableList}>
              {unavailable.map((u) => <Chosen key={u.profileId} label={u.name} meta={u.reason} disabled />)}
            </div>
          </details>
        )}
      </Field>
    );
  };

  return (
    <StandPage titleRef={titleRef} title={pageTitle} lead={t("web-pages.cloud.connectComma.lead", { host, team })}>
      <form ref={formRef} className={own.form} onSubmit={(e) => void handleSubmit(e)}>
        {renderWorkspaceField()}
        {renderMachineField()}
        {renderAccountField()}
        <p className={own.note}>{t("web-pages.cloud.connectComma.note", { name: NAME })}</p>
        {busy && slow && chosenStation && (
          <WaitLine text={t("web-pages.cloud.connectComma.slow", { station: chosenStation.name, host })} />
        )}
        {error && <ErrorLine>{error}</ErrorLine>}
        <StandActions>
          <Button disabled={busy} onClick={handleCancel}>{t("web-pages.cloud.connect.cancel")}</Button>
          {hasLockedWs && (
            <Button disabled={busy} onClick={openSignInTab}>{t("web-pages.cloud.connectComma.otherAccount")}</Button>
          )}
          <Button type="submit" variant="primary" busy={busy} disabled={!canSubmit}>
            {busy ? t("web-pages.cloud.connectComma.connecting") : t("web-pages.cloud.connectComma.connect")}
          </Button>
        </StandActions>
      </form>
    </StandPage>
  );
}

export function show(root: HTMLElement): void {
  root.replaceChildren();
  render(<I18nRoot><ConnectComma /></I18nRoot>, root);
}
