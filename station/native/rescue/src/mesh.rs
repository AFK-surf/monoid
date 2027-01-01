//! Outbound-only iroh mesh server for `stillfail/rescue/1`.
//! Zero listening TCP ports; authenticates every incoming connection offline via `TrustStore`.

use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use iroh::endpoint::QuicTransportConfig;
#[cfg(test)]
use iroh::endpoint::presets::Minimal;
use iroh::{Endpoint, RelayConfig, RelayMap, RelayMode, RelayUrl, SecretKey, Watcher};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, watch};

use crate::audit::{AuditEntry, AuditLog, now_ms};
use crate::lifecycle::{STABILITY_WINDOW_SECS, mark_stable};
use crate::ops::{OpsContext, dispatch};
use crate::proto::{RESCUE_ALPN, read_request, write_response};
use crate::trust::{Admission, TrustStore};

/// Cross-border loss-tolerant QUIC transport parameters, kept 1:1 with `station/native/mesh/src/lib.rs`
/// (verified by `transport_constants_match_station_mesh_lib_rs` without pulling `mesh` crate deps).
const BBR3_INITIAL_WINDOW: u64 = 256 * 1024;
const BBR3_LOSS_THRESH: f64 = 0.30;
const BBR3_GATE_LOWER_BOUNDS: bool = true;
const STREAM_RECEIVE_WINDOW_BYTES: u32 = 4 * 1024 * 1024;
const DATAGRAM_BUFFER_BYTES: usize = 4 * 1024 * 1024;
const PATH_KEEP_ALIVE: Duration = Duration::from_secs(2);
const PATH_IDLE: Duration = Duration::from_secs(6);
const CONNECTION_IDLE_MS: u32 = 10 * 60_000;

const MAX_INCOMING_HANDSHAKES: usize = 32;
const MAX_ACTIVE_CONNS: usize = 32;
const MAX_CONCURRENT_STREAMS_PER_CONN: usize = 8;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
const STREAM_IO_TIMEOUT: Duration = Duration::from_secs(620);
const TRIM_INTERVAL: Duration = Duration::from_secs(60);
const RELAY_SYNC_INTERVAL: Duration = Duration::from_secs(15);
const REBIND_CLOSE_TIMEOUT: Duration = Duration::from_secs(5);
const REJECT_AUDIT_WINDOW: Duration = Duration::from_secs(60);
const REJECT_AUDIT_MAX_PEERS: usize = 256;
/// Refresh interval for `<data>/rescue/direct_addrs.json` (`binding v2` TTL is 24h;
/// refreshing every 6h proves daemon liveness without churning disk on every 60s tick).
const DIRECT_ADDRS_REFRESH_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);

pub(crate) struct DirectAddrsSyncState {
    last_addrs: Vec<SocketAddr>,
    last_written: Option<Instant>,
}

impl DirectAddrsSyncState {
    pub(crate) fn new() -> Self {
        Self {
            last_addrs: Vec::new(),
            last_written: None,
        }
    }

    /// Writes `next_addrs` when not yet persisted, when the candidate set changed, or when
    /// `DIRECT_ADDRS_REFRESH_INTERVAL` has elapsed since the last successful write.
    /// In-memory state advances only on `Ok(())` so transient write errors retry on the next tick.
    pub(crate) fn maybe_sync<E, F>(&mut self, next_addrs: Vec<SocketAddr>, now: Instant, write_fn: F) -> bool
    where
        E: std::fmt::Display,
        F: FnOnce(&[SocketAddr]) -> Result<(), E>,
    {
        let needs_write = match self.last_written {
            None => true,
            Some(last_written) => {
                next_addrs != self.last_addrs
                    || now.saturating_duration_since(last_written) >= DIRECT_ADDRS_REFRESH_INTERVAL
            }
        };
        if !needs_write {
            return false;
        }
        match write_fn(&next_addrs) {
            Ok(()) => {
                self.last_addrs = next_addrs;
                self.last_written = Some(now);
                true
            }
            Err(e) => {
                eprintln!("stillfail-rescue: failed to write direct_addrs.json: {e}");
                false
            }
        }
    }
}

/// Per-peer rate limiter for rejected connection/stream audit entries so a flood
/// from unauthorized iroh nodes cannot drown out legitimate audit history or grow RAM.
struct RejectAuditLimiter {
    inner: Mutex<HashMap<String, (Instant, u64)>>,
}

impl RejectAuditLimiter {
    fn new() -> Self {
        Self {
            inner: Mutex::new(HashMap::new()),
        }
    }

    /// Returns `Some(suppressed)` when an audit record should be emitted now (carrying how
    /// many prior rejections for this peer were suppressed since the previous log), or `None`
    /// when within the rate-limit window.
    fn should_log(&self, remote_id: &str, now: Instant) -> Option<u64> {
        let mut map = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((last, suppressed)) = map.get_mut(remote_id) {
            if now.duration_since(*last) < REJECT_AUDIT_WINDOW {
                *suppressed = suppressed.saturating_add(1);
                return None;
            }
            let prev = *suppressed;
            *last = now;
            *suppressed = 0;
            return Some(prev);
        }
        if map.len() >= REJECT_AUDIT_MAX_PEERS {
            map.retain(|_, (last, _)| now.duration_since(*last) < REJECT_AUDIT_WINDOW);
            if map.len() >= REJECT_AUDIT_MAX_PEERS {
                if let Some(oldest) = map
                    .iter()
                    .min_by_key(|(_, (last, _))| *last)
                    .map(|(k, _)| k.clone())
                {
                    map.remove(&oldest);
                }
            }
        }
        map.insert(remote_id.to_string(), (now, 0));
        Some(0)
    }
}

#[derive(Clone)]
pub struct MeshConfig {
    pub secret_key: SecretKey,
    pub bind_addr: Option<SocketAddr>,
    pub disable_relays: bool,
    /// The station's relay token handed on to this daemon (`identity::read_relay_token`), on its custom relays.
    pub relay_token: Option<String>,
    /// Optional DSCP (1..=63) from `STILLFAIL_MESH_DSCP` to mark all iroh UDP and relay TCP packets.
    pub dscp: Option<u32>,
}

/// Validates a DSCP value (1 to 63) and checks platform support without mutating process-global state.
pub fn validate_dscp(dscp: u32) -> Result<u8, String> {
    let dscp = u8::try_from(dscp)
        .ok()
        .filter(|d| (1..=63).contains(d))
        .ok_or_else(|| format!("the DSCP to mark the mesh's packets with must be 1 to 63, not {dscp}"))?;
    if !cfg!(any(target_os = "linux", target_os = "android", target_os = "macos")) {
        return Err(format!(
            "the mesh's packets cannot be marked with a DSCP ({dscp}) on this system"
        ));
    }
    Ok(dscp)
}

/// Parses `STILLFAIL_MESH_DSCP` (1 to 63). Returns `Ok(None)` when unset and fails closed on non-UTF-8 or
/// out-of-range values so `stillfail-rescue` never silently sends unmarked traffic when marking was requested.
pub fn parse_dscp_env(raw: Option<&std::ffi::OsStr>) -> Result<Option<u32>, String> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let Some(raw) = raw.to_str() else {
        return Err("STILLFAIL_MESH_DSCP must be valid UTF-8, 1 to 63".into());
    };
    if raw.is_empty() || raw.len() > 3 || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return Err(format!("STILLFAIL_MESH_DSCP must be a DSCP, 1 to 63, not {raw:?}"));
    }
    let value: u32 = raw
        .parse()
        .map_err(|_| format!("STILLFAIL_MESH_DSCP must be a DSCP, 1 to 63, not {raw:?}"))?;
    validate_dscp(value)?;
    Ok(Some(value))
}

fn apply_dscp(dscp: Option<u32>) -> Result<(), String> {
    let Some(dscp) = dscp else {
        return Ok(());
    };
    let dscp = validate_dscp(dscp)?;
    noq_udp::set_dscp(dscp);
    iroh::set_relay_dscp(dscp);
    Ok(())
}

pub fn linux_malloc_trim() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    unsafe {
        unsafe extern "C" {
            fn malloc_trim(pad: usize) -> libc::c_int;
        }
        let _ = malloc_trim(0);
    }
}

pub fn linux_disable_thp() {
    #[cfg(target_os = "linux")]
    unsafe {
        const PR_SET_THP_DISABLE: libc::c_int = 41;
        let _ = libc::prctl(PR_SET_THP_DISABLE, 1, 0, 0, 0);
    }
}

/// Lifecycle shutdown signal for `mesh::serve`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ShutdownMode {
    Running,
    Exit,
    ExecUpgrade,
}

/// Tracks custom relays currently registered on the live iroh endpoint and which relays have
/// dedicated `home_on_every_relay()` transports allocated at `Endpoint::bind()` time.
#[derive(Default)]
pub struct RelayState {
    pub disabled: bool,
    pub active: HashSet<RelayUrl>,
    /// Relays bound at `Endpoint::bind()` time (each owns a dedicated `home_on_every_relay()`
    /// transport in iroh). Any newly desired relay outside this set requires rebinding the endpoint.
    pub bound_homes: HashSet<RelayUrl>,
    /// The relay token the active relays carry: still.fail's relays admit this daemon only with the one its station
    /// handed on to it (`identity::read_relay_token`).
    pub token: Option<String>,
}

/// A custom relay's config, with QAD disabled and the relay token when there is one.
fn relay_config(url: &RelayUrl, token: Option<&str>) -> RelayConfig {
    let config = RelayConfig::new(url.clone(), None);
    match token {
        Some(token) => config.with_auth_token(token),
        None => config,
    }
}

/// True when the endpoint either has at least one connected home relay OR relays are
/// intentionally disabled (`disable_relays` in tests, or `oursOff=true` with no custom relays).
pub fn endpoint_relay_healthy(
    endpoint: &Endpoint,
    relay_state: &RelayState,
    trust: &TrustStore,
) -> bool {
    if relay_state.disabled {
        return true;
    }
    if let Some(snap) = trust.snapshot() {
        if snap.ours_off && snap.effective_relays().is_empty() {
            return true;
        }
    }
    endpoint
        .home_relay_status()
        .get()
        .iter()
        .any(|s| s.is_connected())
}

fn desired_relays(trust: &TrustStore) -> (HashSet<RelayUrl>, bool) {
    if let Some(snap) = trust.snapshot() {
        let urls: HashSet<RelayUrl> = snap
            .effective_relays()
            .into_iter()
            .filter_map(|u| u.parse::<RelayUrl>().ok())
            .collect();
        (urls, snap.ours_off)
    } else {
        (HashSet::new(), false)
    }
}

fn build_relay_mode(trust: &TrustStore, disable_relays: bool, token: Option<String>) -> (RelayMode, RelayState) {
    if disable_relays {
        return (
            RelayMode::Disabled,
            RelayState {
                disabled: true,
                active: HashSet::new(),
                bound_homes: HashSet::new(),
                token: None,
            },
        );
    }
    let (urls, _ours_off) = desired_relays(trust);
    if !urls.is_empty() {
        let mode = RelayMode::Custom(RelayMap::from_iter(urls.iter().map(|url| relay_config(url, token.as_deref()))));
        return (
            mode,
            RelayState {
                disabled: false,
                active: urls.clone(),
                bound_homes: urls,
                token,
            },
        );
    }
    // Never bind `RelayMode::Default` when `trust.json` is absent or has no workspace relays:
    // matching `client/shell/src/iroh_ops.rs`, stay `RelayMode::Disabled` until workspace relays
    // arrive, then rebind onto all workspace relays so `home_on_every_relay()` gives each one its
    // own dedicated transport without leaking public n0 relays onto transport 0.
    (
        RelayMode::Disabled,
        RelayState {
            disabled: false,
            active: HashSet::new(),
            bound_homes: HashSet::new(),
            token,
        },
    )
}

/// True when `trust.json` now asks for at least one relay that does not have a dedicated
/// `home_on_every_relay()` transport on the current `Endpoint` (e.g. initial bootstrap from
/// `RelayMode::Disabled` with 0 relays to populated workspace relays, or a newly added workspace
/// relay after boot). Removals, re-additions of already-bound relays, and token rotations stay
/// in place without rebinding.
pub fn needs_relay_rebind(state: &RelayState, trust: &TrustStore) -> bool {
    if state.disabled {
        return false;
    }
    let (desired, _ours_off) = desired_relays(trust);
    !desired.is_subset(&state.bound_homes)
}

/// Applies `trust.json` relay additions/removals to the live `Endpoint` without restarting, and a relay token the
/// station handed on since (`token`) to every relay kept (each presents it from its next dial).
/// Returns `(inserted_count, removed_count)`.
pub async fn sync_endpoint_relays(
    endpoint: &Endpoint,
    trust: &TrustStore,
    state: &mut RelayState,
    token: Option<String>,
) -> (usize, usize) {
    if state.disabled {
        return (0, 0);
    }
    let (desired, _ours_off) = desired_relays(trust);
    if token.is_some() && token != state.token {
        state.token = token;
        for url in desired.intersection(&state.active) {
            let _ = endpoint.insert_relay(url.clone(), Arc::new(relay_config(url, state.token.as_deref()))).await;
        }
    }
    let to_add: Vec<RelayUrl> = desired.difference(&state.active).cloned().collect();
    let to_remove: Vec<RelayUrl> = state.active.difference(&desired).cloned().collect();
    let mut inserted = 0usize;
    let mut removed = 0usize;
    for url in to_add {
        let _ = endpoint
            .insert_relay(url.clone(), Arc::new(relay_config(&url, state.token.as_deref())))
            .await;
        state.active.insert(url);
        inserted += 1;
    }
    for url in to_remove {
        let _ = endpoint.remove_relay(&url).await;
        state.active.remove(&url);
        removed += 1;
    }
    (inserted, removed)
}

pub fn rescue_transport_config() -> QuicTransportConfig {
    let mut bbr = noq::congestion::Bbr3Config::default();
    bbr.initial_window(BBR3_INITIAL_WINDOW)
        .loss_thresh(BBR3_LOSS_THRESH)
        .gate_lower_bounds_on_loss_thresh(BBR3_GATE_LOWER_BOUNDS);
    let controller: Arc<dyn noq::congestion::ControllerFactory + Send + Sync> = Arc::new(bbr);
    QuicTransportConfig::builder()
        .congestion_controller_factory(controller)
        .stream_receive_window(iroh::endpoint::VarInt::from_u32(STREAM_RECEIVE_WINDOW_BYTES))
        .datagram_send_buffer_size(DATAGRAM_BUFFER_BYTES)
        .datagram_receive_buffer_size(Some(DATAGRAM_BUFFER_BYTES))
        .default_path_keep_alive_interval(PATH_KEEP_ALIVE)
        .default_path_max_idle_timeout(PATH_IDLE)
        .max_idle_timeout(Some(
            iroh::endpoint::VarInt::from_u32(CONNECTION_IDLE_MS).into(),
        ))
        .build()
}

pub async fn bind_endpoint(
    cfg: MeshConfig,
    trust: &TrustStore,
) -> Result<(Endpoint, RelayState), String> {
    apply_dscp(cfg.dscp)?;
    let (relay_mode, relay_state) = build_relay_mode(trust, cfg.disable_relays, cfg.relay_token);
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    let mut builder = Endpoint::builder(iroh::endpoint::presets::Empty)
        .crypto_provider(Arc::new(rustls::crypto::aws_lc_rs::default_provider()))
        .secret_key(cfg.secret_key)
        .alpns(vec![RESCUE_ALPN.to_vec()])
        .relay_mode(relay_mode)
        .home_on_every_relay()
        .net_report_config(iroh::NetReportConfig::minimal())
        .transport_config(rescue_transport_config());
    if let Some(addr) = cfg.bind_addr {
        if addr.ip().is_loopback() {
            // A loopback socket cannot receive WAN-mapped traffic; disable portmapper so tests
            // do not probe the router over UPnP/PCP or pollute loopback addresses.
            builder = builder.portmapper_config(iroh::endpoint::PortmapperConfig::Disabled);
        }
        builder = builder
            .clear_ip_transports()
            .bind_addr(addr)
            .map_err(|e| e.to_string())?;
    }
    let ep = builder.bind().await.map_err(|e| e.to_string())?;
    Ok((ep, relay_state))
}

fn sorted_direct_addrs(addr: &iroh::EndpointAddr) -> Vec<SocketAddr> {
    let mut addrs: Vec<SocketAddr> = addr.ip_addrs().copied().collect();
    addrs.sort_unstable();
    addrs.dedup();
    addrs
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct DirectRefreshCoalescer {
    last_direct_addrs: Vec<SocketAddr>,
    in_flight: bool,
    pending: bool,
    addr_changed_while_in_flight: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RefreshCompletion {
    PublishAndIdle,
    PublishAndRestart,
    SkipStaleAndRestart,
}

impl DirectRefreshCoalescer {
    fn new(initial_direct_addrs: Vec<SocketAddr>) -> Self {
        Self {
            last_direct_addrs: initial_direct_addrs,
            in_flight: false,
            pending: false,
            addr_changed_while_in_flight: false,
        }
    }

    fn last_direct_addrs(&self) -> &[SocketAddr] {
        &self.last_direct_addrs
    }

    /// Observes a sorted, deduplicated direct-address set from `addr_watcher`.
    /// Ignores relay-only `EndpointAddr` updates whose direct IP/port candidates did not change.
    /// When direct candidates change while a capture is in flight, marks that snapshot stale so a
    /// newly added virtual bridge is never published against an older interface table.
    fn on_observed_addrs(&mut self, next_direct_addrs: Vec<SocketAddr>) -> bool {
        if next_direct_addrs == self.last_direct_addrs {
            return false;
        }
        self.last_direct_addrs = next_direct_addrs;
        if self.in_flight {
            self.pending = true;
            self.addr_changed_while_in_flight = true;
            false
        } else {
            self.in_flight = true;
            self.pending = false;
            self.addr_changed_while_in_flight = false;
            true
        }
    }

    /// Schedules a periodic (`trim_tick`) or startup-retry refresh without invalidating
    /// an in-flight snapshot whose direct address set has not changed.
    fn on_periodic_tick(&mut self) -> bool {
        if self.in_flight {
            self.pending = true;
            false
        } else {
            self.in_flight = true;
            self.pending = false;
            self.addr_changed_while_in_flight = false;
            true
        }
    }

    fn on_complete(&mut self) -> RefreshCompletion {
        debug_assert!(self.in_flight);
        let stale = self.addr_changed_while_in_flight;
        let restart = self.pending || stale;
        self.addr_changed_while_in_flight = false;
        self.pending = false;
        self.in_flight = restart;
        if stale {
            RefreshCompletion::SkipStaleAndRestart
        } else if restart {
            RefreshCompletion::PublishAndRestart
        } else {
            RefreshCompletion::PublishAndIdle
        }
    }
}

#[cfg(test)]
pub(crate) async fn serve(
    endpoint: Endpoint,
    relay_state: RelayState,
    trust: Arc<TrustStore>,
    audit: Arc<AuditLog>,
    ops: Arc<OpsContext>,
    shutdown: watch::Receiver<ShutdownMode>,
    direct_addrs_sync: DirectAddrsSyncState,
) -> ShutdownMode {
    let mut addr_watcher = endpoint.watch_addr();
    let _ = addr_watcher.get();
    serve_with_watcher(
        endpoint,
        relay_state,
        trust,
        audit,
        ops,
        shutdown,
        direct_addrs_sync,
        addr_watcher,
        false,
        None,
    )
    .await
}

struct ServeLoopState {
    direct_addrs_sync: DirectAddrsSyncState,
    stability_deadline: Instant,
    elapsed_60s: bool,
    saw_connected_relay: bool,
    marked_stable: bool,
}

enum ServeOnceOutcome {
    Shutdown(ShutdownMode),
    RebindRelays,
}

#[cfg(test)]
struct ServeTestHooks {
    relay_trigger: Arc<tokio::sync::Notify>,
    on_rebind: watch::Sender<Option<Endpoint>>,
    on_reconcile: watch::Sender<u64>,
    reconciles: u64,
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn serve_with_watcher(
    endpoint: Endpoint,
    relay_state: RelayState,
    trust: Arc<TrustStore>,
    audit: Arc<AuditLog>,
    ops: Arc<OpsContext>,
    shutdown: watch::Receiver<ShutdownMode>,
    direct_addrs_sync: DirectAddrsSyncState,
    addr_watcher: impl Watcher<Value = iroh::EndpointAddr>,
    initial_refresh_needed: bool,
    rebind_cfg: Option<MeshConfig>,
) -> ShutdownMode {
    serve_with_watcher_inner(
        endpoint,
        relay_state,
        trust,
        audit,
        ops,
        shutdown,
        direct_addrs_sync,
        addr_watcher,
        initial_refresh_needed,
        rebind_cfg,
        #[cfg(test)]
        None,
    )
    .await
}

async fn race_or_shutdown<T, Fut: std::future::Future<Output = T>>(
    fut: Fut,
    shutdown: &mut watch::Receiver<ShutdownMode>,
) -> Result<T, ShutdownMode> {
    tokio::pin!(fut);
    loop {
        if *shutdown.borrow() != ShutdownMode::Running {
            return Err(*shutdown.borrow());
        }
        tokio::select! {
            biased;
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() != ShutdownMode::Running {
                    return Err(*shutdown.borrow());
                }
            }
            out = &mut fut => return Ok(out),
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn serve_with_watcher_inner(
    endpoint: Endpoint,
    mut relay_state: RelayState,
    trust: Arc<TrustStore>,
    audit: Arc<AuditLog>,
    ops: Arc<OpsContext>,
    mut shutdown: watch::Receiver<ShutdownMode>,
    direct_addrs_sync: DirectAddrsSyncState,
    addr_watcher: impl Watcher<Value = iroh::EndpointAddr>,
    initial_refresh_needed: bool,
    rebind_cfg: Option<MeshConfig>,
    #[cfg(test)] mut test_hooks: Option<ServeTestHooks>,
) -> ShutdownMode {
    if *shutdown.borrow() != ShutdownMode::Running {
        let mode = *shutdown.borrow();
        endpoint.close().await;
        return mode;
    }

    let mut loop_state = ServeLoopState {
        direct_addrs_sync,
        stability_deadline: Instant::now() + Duration::from_secs(STABILITY_WINDOW_SECS),
        elapsed_60s: false,
        saw_connected_relay: endpoint_relay_healthy(&endpoint, &relay_state, &trust),
        marked_stable: false,
    };

    let mut outcome = serve_once(
        endpoint,
        &mut relay_state,
        &trust,
        &audit,
        &ops,
        &mut shutdown,
        &mut loop_state,
        addr_watcher,
        initial_refresh_needed,
        rebind_cfg.is_some(),
        #[cfg(test)]
        test_hooks.as_mut(),
    )
    .await;

    while matches!(outcome, ServeOnceOutcome::RebindRelays) {
        let Some(base_cfg) = rebind_cfg.as_ref() else {
            return ShutdownMode::Running;
        };
        let prev_active = relay_state.active.clone();
        let mut next_cfg = base_cfg.clone();
        next_cfg.relay_token = crate::identity::read_relay_token(&ops.data_dir);
        let bind_res = match race_or_shutdown(bind_endpoint(next_cfg, &trust), &mut shutdown).await {
            Ok(res) => res,
            Err(mode) => return mode,
        };
        let (new_ep, new_relay_state) = match bind_res {
            Ok(pair) => pair,
            Err(e) => {
                eprintln!("stillfail-rescue: relay rebind failed: {e}");
                return ShutdownMode::Running;
            }
        };
        if *shutdown.borrow() != ShutdownMode::Running {
            let mode = *shutdown.borrow();
            let _ = tokio::time::timeout(REBIND_CLOSE_TIMEOUT, new_ep.close()).await;
            return mode;
        }
        let added = new_relay_state.active.difference(&prev_active).count();
        let removed = prev_active.difference(&new_relay_state.active).count();
        eprintln!(
            "stillfail-rescue: rebound endpoint for relay set change (+{added}/-{removed}, active={})",
            new_relay_state.active.len()
        );
        relay_state = new_relay_state;
        if !loop_state.saw_connected_relay && endpoint_relay_healthy(&new_ep, &relay_state, &trust) {
            loop_state.saw_connected_relay = true;
        }
        if loop_state.elapsed_60s && loop_state.saw_connected_relay && !loop_state.marked_stable {
            loop_state.marked_stable = true;
            mark_stable(&ops.data_dir, &ops.installed_version(), now_ms());
        }
        #[cfg(test)]
        if let Some(hooks) = test_hooks.as_mut() {
            let _ = hooks.on_rebind.send(Some(new_ep.clone()));
        }
        let mut next_watcher = new_ep.watch_addr();
        let _ = next_watcher.get();
        outcome = serve_once(
            new_ep,
            &mut relay_state,
            &trust,
            &audit,
            &ops,
            &mut shutdown,
            &mut loop_state,
            next_watcher,
            true,
            true,
            #[cfg(test)]
            test_hooks.as_mut(),
        )
        .await;
    }

    match outcome {
        ServeOnceOutcome::Shutdown(mode) => mode,
        ServeOnceOutcome::RebindRelays => ShutdownMode::Running,
    }
}

#[allow(clippy::too_many_arguments)]
async fn serve_once(
    endpoint: Endpoint,
    relay_state: &mut RelayState,
    trust: &Arc<TrustStore>,
    audit: &Arc<AuditLog>,
    ops: &Arc<OpsContext>,
    shutdown: &mut watch::Receiver<ShutdownMode>,
    loop_state: &mut ServeLoopState,
    mut addr_watcher: impl Watcher<Value = iroh::EndpointAddr>,
    initial_refresh_needed: bool,
    can_rebind: bool,
    #[cfg(test)] mut test_hooks: Option<&mut ServeTestHooks>,
) -> ServeOnceOutcome {
    let mut trim_tick = tokio::time::interval(TRIM_INTERVAL);
    trim_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    trim_tick.tick().await;

    let mut relay_tick = tokio::time::interval(RELAY_SYNC_INTERVAL);
    relay_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    relay_tick.tick().await;

    let stability_remaining = loop_state
        .stability_deadline
        .saturating_duration_since(Instant::now());
    let stability_sleep = tokio::time::sleep(stability_remaining);
    tokio::pin!(stability_sleep);

    let handshake_slots = Arc::new(Semaphore::new(MAX_INCOMING_HANDSHAKES));
    let active_conn_slots = Arc::new(Semaphore::new(MAX_ACTIVE_CONNS));
    let reject_limiter = Arc::new(RejectAuditLimiter::new());

    let direct_policy = crate::direct::DirectDialPolicy {
        allow_loopback: relay_state.disabled,
    };
    let mut addr_watcher_open = true;
    let mut refresh_coalescer =
        DirectRefreshCoalescer::new(sorted_direct_addrs(addr_watcher.peek()));
    let mut direct_refresh: Option<tokio::task::JoinHandle<crate::direct::LocalInterfaceSnapshot>> =
        if initial_refresh_needed && refresh_coalescer.on_periodic_tick() {
            Some(tokio::spawn(crate::direct::capture_interface_snapshot()))
        } else {
            None
        };

    #[cfg(test)]
    let relay_trigger = test_hooks.as_ref().map(|h| h.relay_trigger.clone());
    #[cfg(not(test))]
    let relay_trigger: Option<Arc<tokio::sync::Notify>> = None;

    let mut rebind_requested = false;

    loop {
        let do_reconcile = tokio::select! {
            _ = shutdown.changed() => {
                if *shutdown.borrow() != ShutdownMode::Running {
                    break;
                }
                false
            }
            addr_res = addr_watcher.updated(), if addr_watcher_open => {
                match addr_res {
                    Ok(next_addr) => {
                        if refresh_coalescer.on_observed_addrs(sorted_direct_addrs(&next_addr)) {
                            direct_refresh =
                                Some(tokio::spawn(crate::direct::capture_interface_snapshot()));
                        }
                    }
                    Err(_) => {
                        addr_watcher_open = false;
                    }
                }
                false
            }
            refresh_res = async {
                match direct_refresh.as_mut() {
                    Some(h) => h.await,
                    None => std::future::pending().await,
                }
            }, if direct_refresh.is_some() => {
                direct_refresh = None;
                let snapshot = refresh_res.unwrap_or_default();
                if addr_watcher_open && addr_watcher.update() {
                    let _ = refresh_coalescer
                        .on_observed_addrs(sorted_direct_addrs(addr_watcher.peek()));
                }
                match refresh_coalescer.on_complete() {
                    RefreshCompletion::SkipStaleAndRestart => {
                        direct_refresh =
                            Some(tokio::spawn(crate::direct::capture_interface_snapshot()));
                    }
                    completion => {
                        let fallback_raw;
                        let raw: &[SocketAddr] = if addr_watcher_open {
                            refresh_coalescer.last_direct_addrs()
                        } else {
                            fallback_raw = endpoint.addr().ip_addrs().copied().collect::<Vec<_>>();
                            &fallback_raw
                        };
                        let next_direct = crate::direct::select_published_direct_addrs(
                            raw,
                            &snapshot,
                            direct_policy,
                        );
                        loop_state.direct_addrs_sync.maybe_sync(next_direct, Instant::now(), |addrs| {
                            crate::identity::write_direct_addrs(
                                &ops.data_dir,
                                &ops.rescue_id,
                                addrs,
                                now_ms(),
                            )
                        });
                        if completion == RefreshCompletion::PublishAndRestart {
                            direct_refresh =
                                Some(tokio::spawn(crate::direct::capture_interface_snapshot()));
                        }
                    }
                }
                false
            }
            _ = &mut stability_sleep, if !loop_state.elapsed_60s => {
                loop_state.elapsed_60s = true;
                if endpoint_relay_healthy(&endpoint, relay_state, trust) {
                    loop_state.saw_connected_relay = true;
                }
                if loop_state.saw_connected_relay && !loop_state.marked_stable {
                    loop_state.marked_stable = true;
                    mark_stable(&ops.data_dir, &ops.installed_version(), now_ms());
                }
                false
            }
            _ = trim_tick.tick() => {
                linux_malloc_trim();
                if refresh_coalescer.on_periodic_tick() {
                    direct_refresh =
                        Some(tokio::spawn(crate::direct::capture_interface_snapshot()));
                }
                false
            }
            _ = relay_tick.tick() => true,
            _ = async {
                match relay_trigger.as_ref() {
                    Some(n) => n.notified().await,
                    None => std::future::pending().await,
                }
            }, if relay_trigger.is_some() => true,
            incoming = endpoint.accept() => {
                let Some(incoming) = incoming else {
                    break;
                };
                let Ok(hs_permit) = handshake_slots.clone().try_acquire_owned() else {
                    // Handshake concurrency cap reached: drop without spawning to resist handshake floods.
                    drop(incoming);
                    continue;
                };
                let trust = trust.clone();
                let audit = audit.clone();
                let ops = ops.clone();
                let conn_slots = active_conn_slots.clone();
                let limiter = reject_limiter.clone();
                tokio::spawn(async move {
                    handle_incoming(incoming, hs_permit, conn_slots, trust, audit, limiter, ops).await;
                });
                false
            }
        };

        if do_reconcile {
            let token = crate::identity::read_relay_token(&ops.data_dir);
            if can_rebind && needs_relay_rebind(relay_state, trust) {
                let idle = active_conn_slots.available_permits() == MAX_ACTIVE_CONNS
                    && handshake_slots.available_permits() == MAX_INCOMING_HANDSHAKES;
                if idle {
                    rebind_requested = true;
                    #[cfg(test)]
                    if let Some(hooks) = test_hooks.as_mut() {
                        hooks.reconciles += 1;
                        let _ = hooks.on_reconcile.send(hooks.reconciles);
                    }
                    break;
                }
                // Active rescue connection/handshake in flight: defer rebind until idle on a later tick.
            } else {
                let (ins, rem) = sync_endpoint_relays(&endpoint, trust, relay_state, token).await;
                if ins > 0 || rem > 0 {
                    eprintln!(
                        "stillfail-rescue: hot-reloaded relays (+{ins}/-{rem}, active={})",
                        relay_state.active.len()
                    );
                }
            }
            if !loop_state.saw_connected_relay && endpoint_relay_healthy(&endpoint, relay_state, trust) {
                loop_state.saw_connected_relay = true;
            }
            if loop_state.elapsed_60s && loop_state.saw_connected_relay && !loop_state.marked_stable {
                loop_state.marked_stable = true;
                mark_stable(&ops.data_dir, &ops.installed_version(), now_ms());
            }
            #[cfg(test)]
            if let Some(hooks) = test_hooks.as_mut() {
                hooks.reconciles += 1;
                let _ = hooks.on_reconcile.send(hooks.reconciles);
            }
        }
    }

    if let Some(h) = direct_refresh.take() {
        h.abort();
    }
    drop(addr_watcher);
    if rebind_requested && *shutdown.borrow() == ShutdownMode::Running {
        match race_or_shutdown(
            tokio::time::timeout(REBIND_CLOSE_TIMEOUT, endpoint.close()),
            shutdown,
        )
        .await
        {
            Ok(_) => return ServeOnceOutcome::RebindRelays,
            Err(mode) => return ServeOnceOutcome::Shutdown(mode),
        }
    }
    let mode = *shutdown.borrow();
    endpoint.close().await;
    ServeOnceOutcome::Shutdown(mode)
}

fn chosen_way(ways: &[(bool, bool, u64)]) -> Option<usize> {
    if let Some(i) = ways.iter().position(|w| w.0) {
        return Some(i);
    }
    let busiest = ways
        .iter()
        .enumerate()
        .filter(|(_, w)| w.2 > 0)
        .max_by_key(|(i, w)| (!w.1, w.2, std::cmp::Reverse(*i)));
    if let Some((i, _)) = busiest {
        return Some(i);
    }
    (ways.len() == 1 || (!ways.is_empty() && ways.iter().all(|w| !w.1))).then_some(0)
}

/// Classifies the active transport path of an iroh connection (`"direct"`, `"relay"`, or `"unknown"`),
/// matching `station/native/mesh/src/lib.rs`'s `chosen_way` semantics 1:1.
pub fn connection_path_kind(conn: &iroh::endpoint::Connection) -> &'static str {
    let paths = conn.paths();
    let ways: Vec<_> = paths.iter().collect();
    let summary: Vec<(bool, bool, u64)> = ways
        .iter()
        .map(|p| (p.is_selected(), p.is_relay(), p.stats().udp_tx.datagrams))
        .collect();
    match chosen_way(&summary) {
        Some(i) if ways[i].is_relay() => "relay",
        Some(_) => "direct",
        None => "unknown",
    }
}

fn record_rejected_audit(
    audit: &AuditLog,
    limiter: &RejectAuditLimiter,
    remote_id: &str,
    path: Option<&str>,
    op: &str,
    reason: &str,
) {
    if let Some(suppressed) = limiter.should_log(remote_id, Instant::now()) {
        let summary = if suppressed > 0 {
            Some(format!("suppressed={suppressed}"))
        } else {
            None
        };
        audit.record(AuditEntry {
            ts_ms: 0,
            remote_id,
            workspace: None,
            path,
            admitted: false,
            op,
            summary: summary.as_deref(),
            reason: None,
            ok: false,
            exit_code: None,
            ms: 0,
            error: Some(reason),
        });
    }
}

async fn handle_incoming(
    incoming: iroh::endpoint::Incoming,
    hs_permit: OwnedSemaphorePermit,
    conn_slots: Arc<Semaphore>,
    trust: Arc<TrustStore>,
    audit: Arc<AuditLog>,
    reject_limiter: Arc<RejectAuditLimiter>,
    ops: Arc<OpsContext>,
) {
    let conn = match tokio::time::timeout(HANDSHAKE_TIMEOUT, incoming).await {
        Ok(Ok(c)) => c,
        _ => {
            drop(hs_permit);
            return;
        }
    };
    let remote_id = hex::encode(conn.remote_id().as_bytes());
    let conn_path = connection_path_kind(&conn);
    let workspace = match trust.admit(&remote_id) {
        Admission::Allowed { workspace } => workspace,
        Admission::Denied(reason) => {
            drop(hs_permit);
            record_rejected_audit(&audit, &reject_limiter, &remote_id, Some(conn_path), "connect", reason);
            conn.close(403u32.into(), reason.as_bytes());
            return;
        }
    };
    let Ok(_conn_permit) = conn_slots.try_acquire_owned() else {
        drop(hs_permit);
        conn.close(503u32.into(), b"too many active connections");
        return;
    };
    drop(hs_permit);

    audit.record(AuditEntry {
        ts_ms: 0,
        remote_id: &remote_id,
        workspace: Some(&workspace),
        path: Some(conn_path),
        admitted: true,
        op: "connect",
        summary: None,
        reason: None,
        ok: true,
        exit_code: None,
        ms: 0,
        error: None,
    });

    let stream_slots = Arc::new(Semaphore::new(MAX_CONCURRENT_STREAMS_PER_CONN));
    loop {
        let (mut send, mut recv) = match conn.accept_bi().await {
            Ok(pair) => pair,
            Err(_) => break,
        };
        let stream_path = connection_path_kind(&conn);
        // Re-check admission on every stream so mid-connection revocation or rig downgrade takes effect immediately.
        let workspace = match trust.admit(&remote_id) {
            Admission::Allowed { workspace } => workspace,
            Admission::Denied(reason) => {
                record_rejected_audit(&audit, &reject_limiter, &remote_id, Some(stream_path), "stream", reason);
                let _ = write_response(&mut send, &crate::proto::ResponseHead::err(reason), &[]).await;
                let _ = send.finish();
                conn.close(403u32.into(), reason.as_bytes());
                break;
            }
        };
        let Ok(permit) = stream_slots.clone().acquire_owned().await else {
            break;
        };
        let remote_id = remote_id.clone();
        let audit = audit.clone();
        let ops = ops.clone();
        tokio::spawn(async move {
            let _permit = permit;
            let t0 = Instant::now();
            let req_res = tokio::time::timeout(STREAM_IO_TIMEOUT, read_request(&mut recv)).await;
            match req_res {
                Ok(Ok((head, body))) => {
                    let op_name = head.op.clone();
                    let req_reason: Option<String> = head
                        .args
                        .get("reason")
                        .and_then(serde_json::Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(|s| s.chars().take(512).collect());
                    let outcome = dispatch(&ops, head, body).await;
                    let ms = t0.elapsed().as_millis() as u64;
                    audit.record(AuditEntry {
                        ts_ms: 0,
                        remote_id: &remote_id,
                        workspace: Some(&workspace),
                        path: Some(stream_path),
                        admitted: true,
                        op: &op_name,
                        summary: outcome.summary.as_deref(),
                        reason: req_reason.as_deref(),
                        ok: outcome.head.ok,
                        exit_code: outcome.exit_code,
                        ms,
                        error: outcome.head.error.as_deref(),
                    });
                    let _ = write_response(&mut send, &outcome.head, &outcome.body).await;
                    let _ = send.finish();
                }
                Ok(Err(e)) => {
                    let msg = e.to_string();
                    audit.record(AuditEntry {
                        ts_ms: 0,
                        remote_id: &remote_id,
                        workspace: Some(&workspace),
                        path: Some(stream_path),
                        admitted: true,
                        op: "decode",
                        summary: None,
                        reason: None,
                        ok: false,
                        exit_code: None,
                        ms: t0.elapsed().as_millis() as u64,
                        error: Some(&msg),
                    });
                    let _ = write_response(&mut send, &crate::proto::ResponseHead::err(msg), &[]).await;
                    let _ = send.finish();
                }
                Err(_) => {
                    let _ = send.reset(1u32.into());
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::load_or_create_identity;
    use crate::proto::{RequestHead, read_response, write_request};
    use crate::trust::{TRUST_VERSION, TrustSnapshot, WorkspaceTrust};
    use iroh::EndpointAddr;
    use serde_json::json;
    use std::fs;
    use std::path::PathBuf;

    fn temp_data(tag: &str) -> PathBuf {
        let mut r = [0u8; 6];
        let _ = getrandom::fill(&mut r);
        let dir = std::env::temp_dir().join(format!("sf-rescue-mesh-{tag}-{}", hex::encode(r)));
        fs::create_dir_all(dir.join("rescue")).unwrap();
        dir
    }

    async fn call_rescue(
        cli: &Endpoint,
        addr: EndpointAddr,
        op: &str,
        args: serde_json::Value,
        body: &[u8],
    ) -> Result<(crate::proto::ResponseHead, Vec<u8>), String> {
        let conn = cli.connect(addr, RESCUE_ALPN).await.map_err(|e| e.to_string())?;
        let (mut send, mut recv) = conn.open_bi().await.map_err(|e| e.to_string())?;
        write_request(
            &mut send,
            &RequestHead {
                op: op.to_string(),
                args,
                body_len: body.len(),
            },
            body,
        )
        .await
        .map_err(|e| e.to_string())?;
        send.finish().map_err(|e| e.to_string())?;
        let resp = read_response(&mut recv).await.map_err(|e| e.to_string())?;
        conn.close(0u32.into(), b"done");
        Ok(resp)
    }

    #[tokio::test]
    async fn e2e_admits_authorized_peer_and_refuses_stranger_and_rig() {
        let data = temp_data("e2e");
        let (srv_key, srv_rescue_id) = load_or_create_identity(&data).unwrap();
        let peer_key = SecretKey::from_bytes(&[0x22u8; 32]);
        let peer_id = hex::encode(peer_key.public().as_bytes());
        let stranger_key = SecretKey::from_bytes(&[0x33u8; 32]);
        let station_self_id = hex::encode([0x11u8; 32]);

        let snap = TrustSnapshot {
            v: TRUST_VERSION,
            updated_at: 1_795_898_000_000,
            station_id: station_self_id.clone(),
            workspaces: vec![WorkspaceTrust {
                id: "ws-e2e".into(),
                rig: false,
                safe_mode: true,
                allowed_peers: vec![peer_id.clone()],
                relays: vec![],
                disabled_relays: vec![],
            }],
            ours_off: true,
        };
        fs::write(data.join("rescue/trust.json"), serde_json::to_string(&snap).unwrap()).unwrap();

        let trust = Arc::new(TrustStore::new(&data));
        let audit = Arc::new(AuditLog::new(&data));
        let ops = Arc::new(OpsContext::new(data.clone(), srv_rescue_id.clone(), "0.1.0-test"));
        let (srv_ep, srv_relays) = bind_endpoint(
            MeshConfig {
                secret_key: srv_key,
                bind_addr: Some("127.0.0.1:0".parse().unwrap()),
                disable_relays: true,
                relay_token: None,
                dscp: None,
            },
            &trust,
        )
        .await
        .unwrap();
        let srv_addr = srv_ep.addr();
        let (tx, rx) = watch::channel(ShutdownMode::Running);
        let srv_task = tokio::spawn(serve(
            srv_ep,
            srv_relays,
            trust.clone(),
            audit.clone(),
            ops.clone(),
            rx,
            DirectAddrsSyncState::new(),
        ));

        // 1. Authorized peer dials and executes ping + diag + exec.
        let cli_ok = Endpoint::builder(Minimal)
            .secret_key(peer_key)
            .relay_mode(RelayMode::Disabled)
            .bind_addr("127.0.0.1:0".parse::<SocketAddr>().unwrap())
            .unwrap()
            .bind()
            .await
            .unwrap();
        let (ping_h, _) = call_rescue(&cli_ok, srv_addr.clone(), "ping", json!({}), &[]).await.unwrap();
        assert!(ping_h.ok);
        assert_eq!(ping_h.result.unwrap()["rescueId"], srv_rescue_id);

        let (exec_h, _) = call_rescue(
            &cli_ok,
            srv_addr.clone(),
            "exec",
            json!({ "command": "printf 'rescued-ok'", "timeoutMs": 5000, "reason": "primary db wedged" }),
            &[],
        )
        .await
        .unwrap();
        assert!(exec_h.ok);
        assert_eq!(exec_h.result.unwrap()["stdout"], "rescued-ok");

        // 2. Unauthorized stranger is refused and audited.
        let cli_bad = Endpoint::builder(Minimal)
            .secret_key(stranger_key)
            .relay_mode(RelayMode::Disabled)
            .bind_addr("127.0.0.1:0".parse::<SocketAddr>().unwrap())
            .unwrap()
            .bind()
            .await
            .unwrap();
        let bad_res = call_rescue(&cli_bad, srv_addr.clone(), "ping", json!({}), &[]).await;
        assert!(bad_res.is_err(), "stranger must be refused");

        // 3. Keep an already-open connection across trust revocation (rig=true):
        //    the next stream on the SAME existing connection must be refused immediately.
        let persistent_conn = cli_ok.connect(srv_addr.clone(), RESCUE_ALPN).await.unwrap();
        {
            let (mut s, mut r) = persistent_conn.open_bi().await.unwrap();
            write_request(&mut s, &RequestHead { op: "ping".into(), args: json!({}), body_len: 0 }, &[]).await.unwrap();
            s.finish().unwrap();
            let (h, _) = read_response(&mut r).await.unwrap();
            assert!(h.ok);
        }

        let mut rig_snap = snap.clone();
        rig_snap.workspaces[0].rig = true;
        fs::write(data.join("rescue/trust.json"), serde_json::to_string(&rig_snap).unwrap()).unwrap();

        // Next stream on the already-open connection must be denied (either error response or closed conn).
        let mid_conn_refused = match persistent_conn.open_bi().await {
            Err(_) => true,
            Ok((mut s, mut r)) => {
                let _ = write_request(&mut s, &RequestHead { op: "ping".into(), args: json!({}), body_len: 0 }, &[]).await;
                let _ = s.finish();
                match read_response(&mut r).await {
                    Ok((h, _)) => !h.ok,
                    Err(_) => true,
                }
            }
        };
        assert!(mid_conn_refused, "existing connection must be refused once trust.json revokes peer");
        persistent_conn.close(0u32.into(), b"done");

        // Fresh connection is also refused.
        let rig_res = call_rescue(&cli_ok, srv_addr.clone(), "ping", json!({}), &[]).await;
        assert!(rig_res.is_err(), "rig workspace must refuse peer");

        cli_ok.close().await;
        cli_bad.close().await;
        let _ = tx.send(ShutdownMode::Exit);
        let _ = srv_task.await;

        let audit_text = fs::read_to_string(data.join("rescue/audit.log")).unwrap();
        assert!(audit_text.contains("\"op\":\"exec\""));
        assert!(audit_text.contains("\"reason\":\"primary db wedged\""));
        assert!(audit_text.contains("\"admitted\":false"));
        assert!(audit_text.contains("rig workspace refused"));

        let _ = fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn hot_reloads_endpoint_relays_when_trust_json_changes() {
        let data = temp_data("relay-reload");
        let (srv_key, _) = load_or_create_identity(&data).unwrap();
        let peer_id = hex::encode([0x22u8; 32]);
        let self_id = hex::encode([0x11u8; 32]);

        let snap1 = TrustSnapshot {
            v: TRUST_VERSION,
            updated_at: 1,
            station_id: self_id.clone(),
            workspaces: vec![WorkspaceTrust {
                id: "ws-r".into(),
                rig: false,
                safe_mode: false,
                allowed_peers: vec![peer_id.clone()],
                relays: vec!["https://relay-one.example.invalid/".into()],
                disabled_relays: vec![],
            }],
            ours_off: true,
        };
        fs::write(data.join("rescue/trust.json"), serde_json::to_string(&snap1).unwrap()).unwrap();
        let trust = Arc::new(TrustStore::new(&data));
        let (ep, mut relay_state) = bind_endpoint(
            MeshConfig {
                secret_key: srv_key,
                bind_addr: Some("127.0.0.1:0".parse().unwrap()),
                disable_relays: false,
                relay_token: None,
                dscp: None,
            },
            &trust,
        )
        .await
        .unwrap();
        assert_eq!(relay_state.active.len(), 1);

        // Update trust.json: swap relay-one -> relay-two + relay-three.
        let snap2 = TrustSnapshot {
            v: TRUST_VERSION,
            updated_at: 2,
            station_id: self_id,
            workspaces: vec![WorkspaceTrust {
                id: "ws-r".into(),
                rig: false,
                safe_mode: false,
                allowed_peers: vec![peer_id],
                relays: vec![
                    "https://relay-two.example.invalid/".into(),
                    "https://relay-three.example.invalid/".into(),
                ],
                disabled_relays: vec![],
            }],
            ours_off: true,
        };
        fs::write(data.join("rescue/trust.json"), serde_json::to_string(&snap2).unwrap()).unwrap();
        let (ins, rem) = sync_endpoint_relays(&ep, &trust, &mut relay_state, None).await;
        assert_eq!(ins, 2);
        assert_eq!(rem, 1);
        assert_eq!(relay_state.active.len(), 2);

        // Second sync with unchanged trust.json is a no-op.
        let (ins2, rem2) = sync_endpoint_relays(&ep, &trust, &mut relay_state, None).await;
        assert_eq!((ins2, rem2), (0, 0));

        // Unreachable custom relays must not report relay-healthy (prevents premature stability mark).
        assert!(!endpoint_relay_healthy(&ep, &relay_state, &trust));

        // A relay token the station handed on (`identity::read_relay_token`) goes to every relay kept, those added
        // after too; none read (the file gone) leaves the one held.
        let two: RelayUrl = "https://relay-two.example.invalid/".parse().unwrap();
        let token_on = |url: RelayUrl| {
            let ep = ep.clone();
            async move {
                let config = ep.remove_relay(&url).await.unwrap();
                ep.insert_relay(url, config.clone()).await;
                config.auth_token.clone()
            }
        };
        assert_eq!(token_on(two.clone()).await, None);
        let (ins3, rem3) = sync_endpoint_relays(&ep, &trust, &mut relay_state, Some("h.p.s~sig".into())).await;
        assert_eq!((ins3, rem3), (0, 0));
        assert_eq!(token_on(two.clone()).await.as_deref(), Some("h.p.s~sig"));
        let _ = sync_endpoint_relays(&ep, &trust, &mut relay_state, None).await;
        assert_eq!(relay_state.token.as_deref(), Some("h.p.s~sig"));
        let snap3 = TrustSnapshot { updated_at: 3, workspaces: vec![WorkspaceTrust { relays: vec!["https://relay-two.example.invalid/".into(), "https://relay-four.example.invalid/".into()], ..snap1.workspaces[0].clone() }], ..snap1.clone() };
        fs::write(data.join("rescue/trust.json"), serde_json::to_string(&snap3).unwrap()).unwrap();
        let _ = sync_endpoint_relays(&ep, &trust, &mut relay_state, None).await;
        assert_eq!(token_on("https://relay-four.example.invalid/".parse().unwrap()).await.as_deref(), Some("h.p.s~sig"));

        ep.close().await;
        let _ = fs::remove_dir_all(&data);
    }

    #[test]
    fn reject_audit_limiter_throttles_per_peer_and_caps_map() {
        let limiter = RejectAuditLimiter::new();
        let t0 = Instant::now();
        assert_eq!(limiter.should_log("peer-a", t0), Some(0));
        assert_eq!(limiter.should_log("peer-a", t0 + Duration::from_secs(1)), None);
        assert_eq!(limiter.should_log("peer-a", t0 + Duration::from_secs(59)), None);
        assert_eq!(limiter.should_log("peer-a", t0 + Duration::from_secs(61)), Some(2));
        // Flooding distinct peer IDs stays bounded by REJECT_AUDIT_MAX_PEERS.
        for i in 0..(REJECT_AUDIT_MAX_PEERS + 50) {
            let _ = limiter.should_log(&format!("flood-{i}"), t0 + Duration::from_secs(62));
        }
        assert!(limiter.inner.lock().unwrap().len() <= REJECT_AUDIT_MAX_PEERS);
    }

    #[test]
    fn transport_constants_match_station_mesh_lib_rs() {
        fn eval_mul_expr(expr: &str) -> u64 {
            expr.split('*')
                .map(|part| {
                    part.trim()
                        .replace('_', "")
                        .parse::<u64>()
                        .unwrap_or_else(|e| panic!("failed to parse u64 factor '{part}' in '{expr}': {e}"))
                })
                .product()
        }

        fn extract_between<'a>(haystack: &'a str, start: &str, end: &str) -> &'a str {
            let after = haystack
                .split_once(start)
                .unwrap_or_else(|| panic!("missing '{start}' in station/native/mesh/src/lib.rs"))
                .1;
            after
                .split_once(end)
                .unwrap_or_else(|| panic!("missing closing '{end}' after '{start}'"))
                .0
                .trim()
        }

        let mesh_src_path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../mesh/src/lib.rs");
        let mesh_src = fs::read_to_string(&mesh_src_path)
            .unwrap_or_else(|e| panic!("failed to read {}: {e}", mesh_src_path.display()));

        // Parse top-level transport constants directly from `station/native/mesh/src/lib.rs`
        // and assert exact equality with rescue's compiled constants (no duplicate hardcoded literals).
        let mesh_path_keep_alive_secs = eval_mul_expr(extract_between(
            &mesh_src,
            "const PATH_KEEP_ALIVE: Duration = Duration::from_secs(",
            ");",
        ));
        let mesh_path_idle_secs = eval_mul_expr(extract_between(
            &mesh_src,
            "const PATH_IDLE: Duration = Duration::from_secs(",
            ");",
        ));
        let mesh_conn_idle_ms = eval_mul_expr(extract_between(
            &mesh_src,
            "const CONNECTION_IDLE_MS: u32 = ",
            ";",
        ));
        assert_eq!(PATH_KEEP_ALIVE, Duration::from_secs(mesh_path_keep_alive_secs));
        assert_eq!(PATH_IDLE, Duration::from_secs(mesh_path_idle_secs));
        assert_eq!(CONNECTION_IDLE_MS as u64, mesh_conn_idle_ms);

        // Parse the `"bbr"` branch + `QuicTransportConfig::builder()` chain from `fn transport`.
        let bbr_block = extract_between(&mesh_src, "\"bbr\" => {", "Arc::new(config)");
        assert!(
            bbr_block.contains("Bbr3Config::default()"),
            "mesh/src/lib.rs bbr branch must use Bbr3Config::default()"
        );
        let mesh_bbr_init_win = eval_mul_expr(extract_between(bbr_block, ".initial_window(", ")"));
        let mesh_bbr_loss_thresh: f64 = extract_between(bbr_block, ".loss_thresh(", ")")
            .parse()
            .expect("parse mesh loss_thresh f64");
        let mesh_bbr_gate: bool = extract_between(bbr_block, ".gate_lower_bounds_on_loss_thresh(", ")")
            .parse()
            .expect("parse mesh gate_lower_bounds_on_loss_thresh bool");
        assert_eq!(BBR3_INITIAL_WINDOW, mesh_bbr_init_win);
        assert!((BBR3_LOSS_THRESH - mesh_bbr_loss_thresh).abs() < f64::EPSILON);
        assert_eq!(BBR3_GATE_LOWER_BOUNDS, mesh_bbr_gate);

        let builder_block = extract_between(&mesh_src, "Ok(QuicTransportConfig::builder()", ".build())");
        let mesh_stream_win = eval_mul_expr(extract_between(
            builder_block,
            ".stream_receive_window(iroh::endpoint::VarInt::from_u32(",
            "))",
        ));
        let mesh_dgram_send = eval_mul_expr(extract_between(
            builder_block,
            ".datagram_send_buffer_size(",
            ")",
        ));
        let mesh_dgram_recv = eval_mul_expr(extract_between(
            builder_block,
            ".datagram_receive_buffer_size(Some(",
            "))",
        ));
        assert_eq!(STREAM_RECEIVE_WINDOW_BYTES as u64, mesh_stream_win);
        assert_eq!(DATAGRAM_BUFFER_BYTES as u64, mesh_dgram_send);
        assert_eq!(DATAGRAM_BUFFER_BYTES as u64, mesh_dgram_recv);
        assert!(builder_block.contains(".default_path_keep_alive_interval(PATH_KEEP_ALIVE)"));
        assert!(builder_block.contains(".default_path_max_idle_timeout(PATH_IDLE)"));
        assert!(builder_block.contains(".max_idle_timeout(Some(iroh::endpoint::VarInt::from_u32(CONNECTION_IDLE_MS).into()))"));

        // Smoke-build the QuicTransportConfig to confirm all builder settings are valid.
        let _cfg = rescue_transport_config();
    }

    #[test]
    fn direct_addrs_sync_refreshes_written_at_after_6h_without_churn() {
        let data = temp_data("direct-refresh");
        let rescue_id = hex::encode([0x44u8; 32]);
        let addrs: Vec<SocketAddr> = vec!["198.51.100.10:4242".parse().unwrap()];
        let t0 = Instant::now();
        let wall0: u64 = 1_795_900_000_000;

        let mut state = DirectAddrsSyncState::new();
        let mut writes = 0usize;
        assert!(state.maybe_sync(addrs.clone(), t0, |a| {
            writes += 1;
            crate::identity::write_direct_addrs(&data, &rescue_id, a, wall0)
        }));
        assert_eq!(writes, 1);

        // Before 6h with unchanged addresses: no disk write.
        let before_6h = t0 + DIRECT_ADDRS_REFRESH_INTERVAL - Duration::from_secs(1);
        let wrote = state.maybe_sync(addrs.clone(), before_6h, |a| {
            writes += 1;
            crate::identity::write_direct_addrs(&data, &rescue_id, a, wall0 + 1000)
        });
        assert!(!wrote);
        assert_eq!(writes, 1);

        // At >= 6h with unchanged addresses: refreshes writtenAtMs to prove daemon liveness.
        let at_6h = t0 + DIRECT_ADDRS_REFRESH_INTERVAL;
        let wall_6h = wall0 + DIRECT_ADDRS_REFRESH_INTERVAL.as_millis() as u64;
        let wrote = state.maybe_sync(addrs.clone(), at_6h, |a| {
            writes += 1;
            crate::identity::write_direct_addrs(&data, &rescue_id, a, wall_6h)
        });
        assert!(wrote);
        assert_eq!(writes, 2);
        let parsed: serde_json::Value = serde_json::from_str(
            &fs::read_to_string(crate::identity::direct_addrs_path(&data)).unwrap(),
        )
        .unwrap();
        assert_eq!(parsed["writtenAtMs"].as_u64(), Some(wall_6h));

        // Immediately after refresh (e.g. next 60s trim_tick): no churn.
        let wrote = state.maybe_sync(addrs.clone(), at_6h + TRIM_INTERVAL, |a| {
            writes += 1;
            crate::identity::write_direct_addrs(&data, &rescue_id, a, wall_6h + 60_000)
        });
        assert!(!wrote);
        assert_eq!(writes, 2);

        let _ = fs::remove_dir_all(&data);
    }

    #[test]
    fn direct_addrs_sync_does_not_advance_state_on_write_error_and_retries() {
        let addrs_v1: Vec<SocketAddr> = vec!["198.51.100.10:4242".parse().unwrap()];
        let addrs_v2: Vec<SocketAddr> = vec!["198.51.100.20:4242".parse().unwrap()];
        let t0 = Instant::now();
        let mut state = DirectAddrsSyncState::new();
        assert!(state.maybe_sync(addrs_v1.clone(), t0, |_| Ok::<(), &str>(())));

        // Address change fails to write: memory state must stay at addrs_v1 / Some(t0).
        let t1 = t0 + TRIM_INTERVAL;
        let wrote = state.maybe_sync(addrs_v2.clone(), t1, |_| Err::<(), &str>("disk full"));
        assert!(!wrote);
        assert_eq!(state.last_addrs, addrs_v1);
        assert_eq!(state.last_written, Some(t0));

        // Next tick retries with addrs_v2 and succeeds: memory state advances.
        let t2 = t1 + TRIM_INTERVAL;
        let mut seen = Vec::new();
        let wrote = state.maybe_sync(addrs_v2.clone(), t2, |a| {
            seen.extend_from_slice(a);
            Ok::<(), &str>(())
        });
        assert!(wrote);
        assert_eq!(seen, addrs_v2);
        assert_eq!(state.last_addrs, addrs_v2);
        assert_eq!(state.last_written, Some(t2));

        // Periodic 6h refresh fails to write: last_written must stay at Some(t2) so next tick retries.
        let t3 = t2 + DIRECT_ADDRS_REFRESH_INTERVAL;
        let wrote = state.maybe_sync(addrs_v2.clone(), t3, |_| Err::<(), &str>("io timeout"));
        assert!(!wrote);
        assert_eq!(state.last_written, Some(t2));

        let t4 = t3 + TRIM_INTERVAL;
        let wrote = state.maybe_sync(addrs_v2.clone(), t4, |_| Ok::<(), &str>(()));
        assert!(wrote);
        assert_eq!(state.last_written, Some(t4));
    }

    #[test]
    fn direct_addrs_sync_initial_write_failure_retries_on_next_tick_with_unchanged_addrs() {
        let data = temp_data("direct-init-retry");
        let rescue_id = hex::encode([0x55u8; 32]);
        let addrs: Vec<SocketAddr> = vec!["198.51.100.30:4242".parse().unwrap()];
        let t0 = Instant::now();
        let wall1: u64 = 1_795_900_060_000;
        let mut state = DirectAddrsSyncState::new();

        // Initial startup write fails: last_written remains None.
        let wrote = state.maybe_sync(addrs.clone(), t0, |_| Err::<(), &str>("disk temporarily ro"));
        assert!(!wrote);
        assert_eq!(state.last_written, None);
        assert!(!crate::identity::direct_addrs_path(&data).exists());

        // One minute later (well before 6h) with unchanged addresses and disk recovered: retries immediately.
        let t1 = t0 + TRIM_INTERVAL;
        let wrote = state.maybe_sync(addrs.clone(), t1, |a| {
            crate::identity::write_direct_addrs(&data, &rescue_id, a, wall1)
        });
        assert!(wrote);
        assert_eq!(state.last_addrs, addrs);
        assert_eq!(state.last_written, Some(t1));
        let parsed: serde_json::Value = serde_json::from_str(
            &fs::read_to_string(crate::identity::direct_addrs_path(&data)).unwrap(),
        )
        .unwrap();
        assert_eq!(parsed["writtenAtMs"].as_u64(), Some(wall1));

        // Subsequent tick with unchanged addresses does not churn.
        let wrote = state.maybe_sync(addrs.clone(), t1 + TRIM_INTERVAL, |_| Ok::<(), &str>(()));
        assert!(!wrote);

        let _ = fs::remove_dir_all(&data);
    }

    #[test]
    fn parse_dscp_env_accepts_valid_range_and_rejects_invalid() {
        use std::ffi::OsStr;

        assert_eq!(parse_dscp_env(None), Ok(None));
        for (raw, expected) in [("1", 1), ("43", 43), ("63", 63)] {
            let res = parse_dscp_env(Some(OsStr::new(raw)));
            if cfg!(any(target_os = "linux", target_os = "android", target_os = "macos")) {
                assert_eq!(res, Ok(Some(expected)));
            } else {
                assert!(res.is_err(), "expected unsupported-platform error for {raw:?}");
            }
        }
        for bad in ["", "0", "64", "999", "43a", "-1", " 43", "0043"] {
            assert!(parse_dscp_env(Some(OsStr::new(bad))).is_err(), "expected error for {bad:?}");
        }
        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStrExt;
            let non_utf8 = OsStr::from_bytes(&[0xff, 0xfe]);
            assert!(parse_dscp_env(Some(non_utf8)).is_err());
        }
    }

    #[test]
    fn validate_dscp_checks_range_and_platform() {
        assert!(validate_dscp(0).is_err());
        assert!(validate_dscp(64).is_err());
        assert!(validate_dscp(u32::MAX).is_err());
        if cfg!(any(target_os = "linux", target_os = "android", target_os = "macos")) {
            assert_eq!(validate_dscp(1), Ok(1));
            assert_eq!(validate_dscp(43), Ok(43));
            assert_eq!(validate_dscp(63), Ok(63));
        } else {
            assert!(validate_dscp(43).is_err());
        }
    }

    #[test]
    fn relay_config_disables_qad_and_preserves_auth_token() {
        let url: RelayUrl = "https://relay.example.test/".parse().unwrap();
        let bare = relay_config(&url, None);
        assert!(bare.quic.is_none());
        assert_eq!(bare.auth_token, None);

        let authed = relay_config(&url, Some("h.p.s~sig"));
        assert!(authed.quic.is_none());
        assert_eq!(authed.auth_token.as_deref(), Some("h.p.s~sig"));
    }

    #[test]
    fn direct_refresh_coalescer_skips_stale_snapshot_on_addr_update_but_ignores_relay_churn() {
        use crate::direct::{
            DirectDialPolicy, LocalInterfaceAddr, LocalInterfaceInfo, LocalInterfaceSnapshot,
            select_published_direct_addrs,
        };
        use iroh::{EndpointAddr, TransportAddr};

        let en0: SocketAddr = "192.168.1.126:64580".parse().unwrap();
        let docker2: SocketAddr = "172.18.0.1:64580".parse().unwrap();
        let id = SecretKey::from_bytes(&[0x42u8; 32]).public();
        let mut c = DirectRefreshCoalescer::new(vec![en0]);

        // 1. Pure periodic tick while idle publishes and returns to idle.
        assert!(c.on_periodic_tick());
        assert_eq!(c.on_complete(), RefreshCompletion::PublishAndIdle);

        // 2. Concurrent periodic tick does not mark the in-flight snapshot stale.
        assert!(c.on_periodic_tick());
        assert!(!c.on_periodic_tick());
        assert_eq!(c.on_complete(), RefreshCompletion::PublishAndRestart);
        assert_eq!(c.on_complete(), RefreshCompletion::PublishAndIdle);

        // 3. Relay-only EndpointAddr updates (home_relay churn) neither spawn refreshes nor
        //    invalidate an in-flight capture.
        let relay_a: RelayUrl = "https://relay-a.example.test/".parse().unwrap();
        let relay_b: RelayUrl = "https://relay-b.example.test/".parse().unwrap();
        for i in 0..128 {
            let relay = if i % 2 == 0 {
                relay_a.clone()
            } else {
                relay_b.clone()
            };
            let ep_addr =
                EndpointAddr::from_parts(id, [TransportAddr::Relay(relay), TransportAddr::Ip(en0)]);
            assert!(
                !c.on_observed_addrs(sorted_direct_addrs(&ep_addr)),
                "relay-only update must not trigger a capture when idle"
            );
        }
        assert!(c.on_periodic_tick());
        for i in 0..128 {
            let relay = if i % 2 == 0 {
                relay_a.clone()
            } else {
                relay_b.clone()
            };
            let ep_addr =
                EndpointAddr::from_parts(id, [TransportAddr::Relay(relay), TransportAddr::Ip(en0)]);
            assert!(!c.on_observed_addrs(sorted_direct_addrs(&ep_addr)));
        }
        assert_eq!(c.on_complete(), RefreshCompletion::PublishAndIdle);

        // 4. Concurrent direct-IP change (e.g. new docker2 bridge during trim_tick) suppresses
        //    publishing against the stale snapshot and restarts once for a fresh capture.
        let prod = DirectDialPolicy::default();
        let stale_snap = LocalInterfaceSnapshot {
            default_route_interface: Some("en0".into()),
            interfaces: vec![LocalInterfaceInfo {
                name: "en0".into(),
                addrs: vec![LocalInterfaceAddr {
                    ip: en0.ip(),
                    unusable: false,
                    temporary: false,
                }],
            }],
        };
        let mut fresh_snap = stale_snap.clone();
        fresh_snap.interfaces.push(LocalInterfaceInfo {
            name: "docker2".into(),
            addrs: vec![LocalInterfaceAddr {
                ip: docker2.ip(),
                unusable: false,
                temporary: false,
            }],
        });

        let mut sync = DirectAddrsSyncState::new();
        let mut published_history: Vec<Vec<SocketAddr>> = Vec::new();
        let t0 = Instant::now();
        sync.maybe_sync(
            select_published_direct_addrs(&[en0], &stale_snap, prod),
            t0,
            |addrs| {
                published_history.push(addrs.to_vec());
                Ok::<(), &str>(())
            },
        );
        assert_eq!(published_history, vec![vec![en0]]);

        // trim_tick begins capturing stale_snap; docker2 appears mid-capture via addr_watcher.
        let ep_with_docker = EndpointAddr::from_parts(
            id,
            [
                TransportAddr::Relay(relay_a),
                TransportAddr::Ip(en0),
                TransportAddr::Ip(docker2),
            ],
        );
        let ep_with_docker_relay_b = EndpointAddr::from_parts(
            id,
            [
                TransportAddr::Relay(relay_b),
                TransportAddr::Ip(en0),
                TransportAddr::Ip(docker2),
            ],
        );
        assert!(c.on_periodic_tick());
        assert!(!c.on_observed_addrs(sorted_direct_addrs(&ep_with_docker)));
        assert!(!c.on_observed_addrs(sorted_direct_addrs(&ep_with_docker_relay_b)));
        assert!(!c.on_periodic_tick());
        assert_eq!(c.on_complete(), RefreshCompletion::SkipStaleAndRestart);
        // Skipping stale_snap prevents docker2 from briefly leaking as an unowned IP.
        assert_eq!(published_history.len(), 1);

        // Fresh capture finishes with docker2 known -> docker2 filtered, no spurious write.
        assert_eq!(c.on_complete(), RefreshCompletion::PublishAndIdle);
        let next = select_published_direct_addrs(c.last_direct_addrs(), &fresh_snap, prod);
        assert_eq!(next, vec![en0]);
        let wrote = sync.maybe_sync(next, t0 + Duration::from_secs(1), |addrs| {
            published_history.push(addrs.to_vec());
            Ok::<(), &str>(())
        });
        assert!(!wrote);
        assert_eq!(published_history, vec![vec![en0]]);
    }

    #[test]
    fn rescue_tls_provider_prefers_x25519mlkem768_with_x25519_fallback() {
        let provider = rustls::crypto::aws_lc_rs::default_provider();
        let names: Vec<rustls::NamedGroup> =
            provider.kx_groups.iter().map(|g| g.name()).collect();
        assert_eq!(names.first().copied(), Some(rustls::NamedGroup::X25519MLKEM768));
        assert_eq!(names.get(1).copied(), Some(rustls::NamedGroup::X25519));
    }

    #[tokio::test]
    async fn boot_without_trust_json_uses_disabled_relays_not_public_n0_defaults() {
        let data = temp_data("no-trust-no-default");
        let (srv_key, _) = load_or_create_identity(&data).unwrap();
        let trust = Arc::new(TrustStore::new(&data));

        // No trust.json on disk at boot: must NOT bind RelayMode::Default (public n0 relays).
        let (ep, relay_state) = bind_endpoint(
            MeshConfig {
                secret_key: srv_key.clone(),
                bind_addr: Some("127.0.0.1:0".parse().unwrap()),
                disable_relays: false,
                relay_token: None,
                dscp: None,
            },
            &trust,
        )
        .await
        .unwrap();
        assert!(!relay_state.disabled);
        assert!(relay_state.active.is_empty());
        assert!(relay_state.bound_homes.is_empty());
        assert!(
            ep.home_relay_status().get().is_empty(),
            "boot without trust.json must not bind public n0 relays"
        );
        assert!(
            !endpoint_relay_healthy(&ep, &relay_state, &trust),
            "empty relay boot without oursOff=true must not prematurely report relay-healthy"
        );
        assert!(!needs_relay_rebind(&relay_state, &trust));
        ep.close().await;

        // trust.json present with oursOff=false but empty relays: still RelayMode::Disabled.
        let snap_empty = TrustSnapshot {
            v: TRUST_VERSION,
            updated_at: 1,
            station_id: hex::encode([0x11u8; 32]),
            workspaces: vec![WorkspaceTrust {
                id: "ws-empty".into(),
                rig: false,
                safe_mode: false,
                allowed_peers: vec![hex::encode([0x22u8; 32])],
                relays: vec![],
                disabled_relays: vec![],
            }],
            ours_off: false,
        };
        fs::write(
            data.join("rescue/trust.json"),
            serde_json::to_string(&snap_empty).unwrap(),
        )
        .unwrap();
        let (ep2, relay_state2) = bind_endpoint(
            MeshConfig {
                secret_key: srv_key,
                bind_addr: Some("127.0.0.1:0".parse().unwrap()),
                disable_relays: false,
                relay_token: None,
                dscp: None,
            },
            &trust,
        )
        .await
        .unwrap();
        assert!(ep2.home_relay_status().get().is_empty());
        assert!(!needs_relay_rebind(&relay_state2, &trust));
        ep2.close().await;

        let _ = fs::remove_dir_all(&data);
    }

    #[test]
    fn needs_relay_rebind_distinguishes_new_relays_from_removals_and_readditions() {
        let data = temp_data("rebind-pred");
        let self_id = hex::encode([0x11u8; 32]);
        let peer_id = hex::encode([0x22u8; 32]);
        let write_relays = |relays: &[&str]| {
            let snap = TrustSnapshot {
                v: TRUST_VERSION,
                updated_at: 1,
                station_id: self_id.clone(),
                workspaces: vec![WorkspaceTrust {
                    id: "ws-p".into(),
                    rig: false,
                    safe_mode: false,
                    allowed_peers: vec![peer_id.clone()],
                    relays: relays.iter().map(|s| (*s).to_string()).collect(),
                    disabled_relays: vec![],
                }],
                ours_off: false,
            };
            fs::write(data.join("rescue/trust.json"), serde_json::to_string(&snap).unwrap()).unwrap();
        };

        let r1: RelayUrl = "https://r1.example.invalid/".parse().unwrap();
        let r2: RelayUrl = "https://r2.example.invalid/".parse().unwrap();
        let trust = TrustStore::new(&data);

        // Disabled relay state never rebinds.
        write_relays(&["https://r1.example.invalid/"]);
        let disabled = RelayState {
            disabled: true,
            ..RelayState::default()
        };
        assert!(!needs_relay_rebind(&disabled, &trust));

        // Empty bound_homes -> populated workspace relays requires rebind.
        let mut state = RelayState::default();
        assert!(needs_relay_rebind(&state, &trust));

        // Bound with {r1, r2}: subset removal and re-addition of r2 stay in place.
        state.bound_homes = [r1.clone(), r2.clone()].into_iter().collect();
        state.active = [r1.clone()].into_iter().collect();
        write_relays(&["https://r1.example.invalid/"]);
        assert!(!needs_relay_rebind(&state, &trust));
        write_relays(&["https://r1.example.invalid/", "https://r2.example.invalid/"]);
        assert!(!needs_relay_rebind(&state, &trust));

        // Adding brand-new r3 outside bound_homes requires rebind.
        write_relays(&[
            "https://r1.example.invalid/",
            "https://r2.example.invalid/",
            "https://r3.example.invalid/",
        ]);
        assert!(needs_relay_rebind(&state, &trust));

        let _ = fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn rebinds_endpoint_when_workspace_relays_arrive_and_defers_while_busy() {
        let data = temp_data("relay-rebind-live");
        let (srv_key, srv_rescue_id) = load_or_create_identity(&data).unwrap();
        let peer_key = SecretKey::from_bytes(&[0x44u8; 32]);
        let peer_id = hex::encode(peer_key.public().as_bytes());
        let self_id = hex::encode([0x11u8; 32]);

        let write_trust = |relays: &[&str], updated_at: u64| {
            let snap = TrustSnapshot {
                v: TRUST_VERSION,
                updated_at,
                station_id: self_id.clone(),
                workspaces: vec![WorkspaceTrust {
                    id: "ws-live".into(),
                    rig: false,
                    safe_mode: false,
                    allowed_peers: vec![peer_id.clone()],
                    relays: relays.iter().map(|s| (*s).to_string()).collect(),
                    disabled_relays: vec![],
                }],
                ours_off: false,
            };
            fs::write(data.join("rescue/trust.json"), serde_json::to_string(&snap).unwrap()).unwrap();
        };

        let trust = Arc::new(TrustStore::new(&data));
        let audit = Arc::new(AuditLog::new(&data));
        let ops = Arc::new(OpsContext::new(data.clone(), srv_rescue_id.clone(), "0.1.0-test"));
        let mesh_cfg = MeshConfig {
            secret_key: srv_key,
            bind_addr: Some("127.0.0.1:0".parse().unwrap()),
            disable_relays: false,
            relay_token: None,
            dscp: None,
        };

        // 1. Boot before trust.json exists: 0 home relay transports (no public n0 relays).
        let (ep0, relay_state0) = bind_endpoint(mesh_cfg.clone(), &trust).await.unwrap();
        assert!(ep0.home_relay_status().get().is_empty());
        let mut w0 = ep0.watch_addr();
        let _ = w0.get();

        let (shutdown_tx, shutdown_rx) = watch::channel(ShutdownMode::Running);
        let relay_trigger = Arc::new(tokio::sync::Notify::new());
        let (rebind_tx, mut rebind_rx) = watch::channel::<Option<Endpoint>>(None);
        let (reconcile_tx, mut reconcile_rx) = watch::channel::<u64>(0);
        let hooks = ServeTestHooks {
            relay_trigger: relay_trigger.clone(),
            on_rebind: rebind_tx,
            on_reconcile: reconcile_tx,
            reconciles: 0,
        };
        let srv_task = tokio::spawn(serve_with_watcher_inner(
            ep0,
            relay_state0,
            trust.clone(),
            audit.clone(),
            ops.clone(),
            shutdown_rx,
            DirectAddrsSyncState::new(),
            w0,
            false,
            Some(mesh_cfg),
            Some(hooks),
        ));

        // 2. trust.json arrives with 3 workspace relays -> rebind allocates 3 dedicated home transports.
        let r1 = "https://ws-relay-1.example.invalid/";
        let r2 = "https://ws-relay-2.example.invalid/";
        let r3 = "https://ws-relay-3.example.invalid/";
        write_trust(&[r1, r2, r3], 1);
        relay_trigger.notify_one();
        tokio::time::timeout(Duration::from_secs(10), rebind_rx.changed())
            .await
            .expect("initial relay rebind timed out")
            .unwrap();
        let ep1 = rebind_rx.borrow().clone().expect("rebound endpoint missing");
        let homes1: HashSet<String> = ep1
            .home_relay_status()
            .get()
            .into_iter()
            .map(|s| s.url().to_string())
            .collect();
        assert_eq!(homes1.len(), 3, "every workspace relay must have its own dedicated transport");
        assert!(homes1.contains(r1) && homes1.contains(r2) && homes1.contains(r3));
        assert!(
            homes1.iter().all(|u| !u.contains("iroh.link")),
            "no public n0 relays may remain: {homes1:?}"
        );

        // 3. Rebound endpoint serves authorized peer RPCs and defers rebind while a connection is open.
        let cli = Endpoint::builder(Minimal)
            .secret_key(peer_key)
            .relay_mode(RelayMode::Disabled)
            .bind_addr("127.0.0.1:0".parse::<SocketAddr>().unwrap())
            .unwrap()
            .bind()
            .await
            .unwrap();
        let ep1_direct = EndpointAddr::from_parts(
            ep1.id(),
            ep1.addr().ip_addrs().copied().map(iroh::TransportAddr::Ip),
        );
        let conn = cli.connect(ep1_direct, RESCUE_ALPN).await.unwrap();
        {
            let (mut s, mut r) = conn.open_bi().await.unwrap();
            write_request(&mut s, &RequestHead { op: "ping".into(), args: json!({}), body_len: 0 }, &[]).await.unwrap();
            s.finish().unwrap();
            let (h, _) = read_response(&mut r).await.unwrap();
            assert!(h.ok);
        }

        // Add a 4th workspace relay while `conn` is active: reconcile must defer rebind.
        let r4 = "https://ws-relay-4.example.invalid/";
        write_trust(&[r1, r2, r3, r4], 2);
        let seen_before_busy = *reconcile_rx.borrow();
        relay_trigger.notify_one();
        tokio::time::timeout(Duration::from_secs(5), async {
            while *reconcile_rx.borrow() <= seen_before_busy {
                reconcile_rx.changed().await.unwrap();
            }
        })
        .await
        .expect("busy reconcile did not run");
        assert!(
            !rebind_rx.has_changed().unwrap(),
            "rebind must be deferred while an active rescue connection is open"
        );
        // Active connection must still work uninterrupted.
        {
            let (mut s, mut r) = conn.open_bi().await.unwrap();
            write_request(&mut s, &RequestHead { op: "ping".into(), args: json!({}), body_len: 0 }, &[]).await.unwrap();
            s.finish().unwrap();
            let (h, _) = read_response(&mut r).await.unwrap();
            assert!(h.ok);
        }

        // 4. Closing the active connection lets the next reconcile rebind onto all 4 relays.
        conn.close(0u32.into(), b"done");
        cli.close().await;
        // Wait for server-side connection task to exit and release active_conn_slots, then rebind.
        // Because `conn.close` is processed asynchronously by the server task, re-trigger on each
        // reconcile until `rebind_rx` delivers the 4-relay endpoint (bounded by timeout, no sleep).
        let ep2 = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let before = *reconcile_rx.borrow();
                relay_trigger.notify_one();
                tokio::select! {
                    res = rebind_rx.changed() => {
                        res.unwrap();
                        break rebind_rx.borrow().clone().unwrap();
                    }
                    res = reconcile_rx.changed() => {
                        res.unwrap();
                        if *reconcile_rx.borrow() > before {
                            tokio::task::yield_now().await;
                        }
                    }
                }
            }
        })
        .await
        .expect("post-idle relay rebind timed out");
        let homes2: HashSet<String> = ep2
            .home_relay_status()
            .get()
            .into_iter()
            .map(|s| s.url().to_string())
            .collect();
        assert_eq!(homes2.len(), 4);
        assert!(homes2.contains(r1) && homes2.contains(r2) && homes2.contains(r3) && homes2.contains(r4));

        // Drop test clones before shutdown so the endpoint closes cleanly.
        drop(ep1);
        drop(ep2);
        let _ = shutdown_tx.send(ShutdownMode::Exit);
        let mode = tokio::time::timeout(Duration::from_secs(10), srv_task)
            .await
            .expect("serve task shutdown timed out")
            .unwrap();
        assert_eq!(mode, ShutdownMode::Exit);
        let _ = fs::remove_dir_all(&data);
    }
}
