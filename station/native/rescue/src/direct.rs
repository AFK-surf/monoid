//! Security-hardened Initiator Direct-Dial Fallback for `stillfail/rescue/1`.
//!
//! Direct `ip:port` candidates are strictly untrusted routing hints, never trust anchors:
//! - Every candidate is validated fail-closed against SSRF, bogon, cloud-metadata, loopback
//!   (unless explicitly enabled for local tests), IPv4-mapped IPv6, privileged-port, and
//!   amplification caps before any socket/endpoint call.
//! - Direct dialing always binds `iroh::EndpointAddr` to the cryptographically verified
//!   Ed25519 `rescue_id` (`PublicKey`) over QUIC/TLS 1.3 with `RESCUE_ALPN` and performs
//!   a defense-in-depth post-connect `conn.remote_id() == expected_rescue_id` check.
//! - Follows `W1-C1`'s bounded connect budget: relay primary first, at most one direct
//!   fallback attempt within the remaining connect budget.
//!
//! 1:1 parity with Node `station/src/rescue/client.ts` and Pion
//! `pion/station-main/packages/station_main/src/daemon_rescue_dial.pion`.

use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::str::FromStr;
use std::time::{Duration, Instant};

use iroh::endpoint::Connection;
use iroh::{Endpoint, EndpointAddr, PublicKey, RelayUrl, TransportAddr};

use crate::proto::RESCUE_ALPN;

pub const MAX_DIRECT_CANDIDATES: usize = 4;
pub const MIN_DIRECT_PORT: u16 = 1024;
pub const MIN_PHASE_CONNECT_MS: u64 = 250;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct DirectDialPolicy {
    /// Loopback (`127.0.0.0/8`, `::1`) is rejected by default in production and allowed
    /// only when explicitly enabled for local loopback tests.
    pub allow_loopback: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RejectedCandidate {
    pub raw: String,
    pub reason: &'static str,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ValidatedCandidates {
    pub accepted: Vec<SocketAddr>,
    pub rejected: Vec<RejectedCandidate>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DialPath {
    Relay,
    Direct,
}

impl DialPath {
    #[allow(dead_code)]
    pub fn as_str(self) -> &'static str {
        match self {
            DialPath::Relay => "relay",
            DialPath::Direct => "direct",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ConnectBudgetPlan {
    pub relay_connect_ms: u64,
    pub direct_connect_ms: u64,
}

/// Splits the connect budget between Phase 1 (relay) and Phase 2 (direct fallback).
/// When no validated direct candidates exist, relay receives 100% of `connect_ms`
/// (exact `W1-C1` backward-compatible behavior).
pub fn plan_connect_budgets(connect_ms: u64, has_direct_candidates: bool) -> ConnectBudgetPlan {
    if !has_direct_candidates || connect_ms == 0 {
        return ConnectBudgetPlan {
            relay_connect_ms: connect_ms,
            direct_connect_ms: 0,
        };
    }
    let relay_ms = ((connect_ms.saturating_mul(6)) / 10)
        .max(MIN_PHASE_CONNECT_MS)
        .min(connect_ms);
    let direct_ms = connect_ms.saturating_sub(relay_ms);
    ConnectBudgetPlan {
        relay_connect_ms: relay_ms,
        direct_connect_ms: direct_ms,
    }
}

fn parse_strict_port(port_str: &str) -> Result<u16, &'static str> {
    if port_str.is_empty() || port_str.len() > 5 {
        return Err("invalid port");
    }
    if !port_str.bytes().all(|b| b.is_ascii_digit()) {
        return Err("invalid port");
    }
    if port_str.len() > 1 && port_str.starts_with('0') {
        return Err("non-canonical port rejected");
    }
    let port: u16 = port_str.parse().map_err(|_| "invalid port")?;
    if port == 0 {
        return Err("port 0 rejected");
    }
    if port < MIN_DIRECT_PORT {
        return Err("privileged port rejected");
    }
    Ok(port)
}

fn parse_strict_ipv4(host: &str) -> Result<Ipv4Addr, &'static str> {
    let mut parts = host.split('.');
    let mut octets = [0u8; 4];
    for slot in &mut octets {
        let Some(part) = parts.next() else {
            return Err("invalid literal ip:port");
        };
        if part.is_empty() || part.len() > 3 || !part.bytes().all(|b| b.is_ascii_digit()) {
            return Err("invalid literal ip:port");
        }
        if part.len() > 1 && part.starts_with('0') {
            return Err("non-canonical ipv4 encoding rejected");
        }
        *slot = part.parse::<u8>().map_err(|_| "invalid literal ip:port")?;
    }
    if parts.next().is_some() {
        return Err("invalid literal ip:port");
    }
    Ok(Ipv4Addr::from(octets))
}

fn parse_strict_socket_addr(raw: &str) -> Result<SocketAddr, &'static str> {
    if raw.is_empty()
        || raw.len() > 64
        || raw.bytes().any(|b| b.is_ascii_whitespace() || b.is_ascii_control())
        || raw.contains("://")
        || raw.contains('/')
        || raw.contains('%')
    {
        return Err("malformed candidate syntax");
    }
    if let Some(rest) = raw.strip_prefix('[') {
        let Some((host, port_part)) = rest.split_once("]:") else {
            return Err("invalid literal ip:port");
        };
        let ip = Ipv6Addr::from_str(host).map_err(|_| "invalid literal ip:port")?;
        let port = parse_strict_port(port_part)?;
        Ok(SocketAddr::new(IpAddr::V6(ip), port))
    } else {
        let Some((host, port_part)) = raw.rsplit_once(':') else {
            return Err("invalid literal ip:port");
        };
        if host.contains(':') {
            return Err("unbracketed ipv6 rejected");
        }
        let ip = parse_strict_ipv4(host)?;
        let port = parse_strict_port(port_part)?;
        Ok(SocketAddr::new(IpAddr::V4(ip), port))
    }
}

fn check_ip_allowed(ip: IpAddr, policy: DirectDialPolicy) -> Result<(), &'static str> {
    match ip {
        IpAddr::V4(v4) => {
            let octets = v4.octets();
            if v4.is_unspecified() || octets[0] == 0 {
                return Err("unspecified address rejected");
            }
            if v4.is_loopback() {
                if policy.allow_loopback {
                    return Ok(());
                }
                return Err("loopback address rejected");
            }
            if v4.is_link_local() {
                return Err("link-local/metadata address rejected");
            }
            if octets == [100, 100, 100, 200] {
                return Err("cloud metadata address rejected");
            }
            if v4.is_multicast() {
                return Err("multicast address rejected");
            }
            if v4.is_broadcast() || octets[0] >= 240 {
                return Err("reserved/broadcast address rejected");
            }
            Ok(())
        }
        IpAddr::V6(v6) => {
            if v6.is_unspecified() {
                return Err("unspecified address rejected");
            }
            if v6.is_loopback() {
                if policy.allow_loopback {
                    return Ok(());
                }
                return Err("loopback address rejected");
            }
            let segs = v6.segments();
            if v6.to_ipv4_mapped().is_some()
                || (segs[0] == 0
                    && segs[1] == 0
                    && segs[2] == 0
                    && segs[3] == 0
                    && segs[4] == 0
                    && segs[5] == 0)
            {
                return Err("ipv4-mapped/compatible ipv6 address rejected");
            }
            if (segs[0] & 0xffc0) == 0xfe80 {
                return Err("link-local/metadata address rejected");
            }
            if v6 == Ipv6Addr::new(0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254) {
                return Err("cloud metadata address rejected");
            }
            if v6.is_multicast() {
                return Err("multicast address rejected");
            }
            Ok(())
        }
    }
}

/// Validates direct-dial candidate addresses fail-closed against SSRF, bogon, metadata,
/// loopback, privileged-port, and candidate-count amplification rules.
///
/// If `raw.len() > MAX_DIRECT_CANDIDATES`, the entire batch is rejected fail-closed so an
/// oversized/flooding candidate list never emits any outbound UDP packet.
pub fn validate_direct_candidates(
    raw: &[String],
    policy: DirectDialPolicy,
) -> ValidatedCandidates {
    if raw.len() > MAX_DIRECT_CANDIDATES {
        return ValidatedCandidates {
            accepted: Vec::new(),
            rejected: vec![RejectedCandidate {
                raw: format!("({} candidates)", raw.len()),
                reason: "too many direct candidates",
            }],
        };
    }
    let mut accepted = Vec::new();
    let mut rejected = Vec::new();
    let mut seen = HashSet::new();
    for item in raw {
        match parse_strict_socket_addr(item) {
            Ok(sa) => match check_ip_allowed(sa.ip(), policy) {
                Ok(()) => {
                    if seen.insert(sa) {
                        accepted.push(sa);
                    }
                }
                Err(reason) => {
                    rejected.push(RejectedCandidate {
                        raw: item.clone(),
                        reason,
                    });
                }
            },
            Err(reason) => {
                rejected.push(RejectedCandidate {
                    raw: item.clone(),
                    reason,
                });
            }
        }
    }
    ValidatedCandidates { accepted, rejected }
}

async fn connect_verified(
    endpoint: &Endpoint,
    addr: EndpointAddr,
    expected_rescue_id: PublicKey,
    timeout: Duration,
) -> Result<Connection, String> {
    let conn = tokio::time::timeout(timeout, endpoint.connect(addr, RESCUE_ALPN))
        .await
        .map_err(|_| format!("rescue dial timed out after {} ms", timeout.as_millis()))?
        .map_err(|e| format!("rescue dial failed: {e}"))?;
    if conn.remote_id() != expected_rescue_id {
        conn.close(403u32.into(), b"rescue-id-mismatch");
        return Err("rescue peer EndpointId mismatch".to_string());
    }
    Ok(conn)
}

/// Executes controlled two-phase rescue dialing:
/// 1. Phase 1 (Relay): dials `expected_rescue_id` over `relays` (zero direct hints).
/// 2. Phase 2 (Direct Fallback): if Phase 1 fails (or no relays are configured) AND validated
///    direct candidates exist AND connect budget remains, makes at most ONE direct QUIC
///    `connect()` authenticated against `expected_rescue_id` with `relays = []`.
///
/// Guarantees zero outbound packets when all direct candidates are rejected and no relays exist.
#[allow(dead_code)]
pub async fn dial_with_direct_fallback(
    endpoint: &Endpoint,
    expected_rescue_id: PublicKey,
    relays: &[RelayUrl],
    raw_direct_candidates: &[String],
    policy: DirectDialPolicy,
    connect_budget: Duration,
) -> Result<(Connection, DialPath), String> {
    let validated = validate_direct_candidates(raw_direct_candidates, policy);
    let has_direct = !validated.accepted.is_empty();
    let total_ms = connect_budget.as_millis() as u64;
    let plan = plan_connect_budgets(total_ms, has_direct);
    let deadline = Instant::now() + connect_budget;

    let mut relay_err: Option<String> = None;
    if !relays.is_empty() {
        let relay_addr = EndpointAddr::from_parts(
            expected_rescue_id,
            relays.iter().cloned().map(TransportAddr::Relay),
        );
        let phase1_timeout = Duration::from_millis(plan.relay_connect_ms.max(1));
        match connect_verified(endpoint, relay_addr, expected_rescue_id, phase1_timeout).await {
            Ok(conn) => return Ok((conn, DialPath::Relay)),
            Err(e) => {
                relay_err = Some(e);
            }
        }
    }

    if !has_direct {
        if let Some(err) = relay_err {
            return Err(err);
        }
        if !validated.rejected.is_empty() {
            let reasons: Vec<&str> = validated.rejected.iter().map(|r| r.reason).collect();
            return Err(format!(
                "all direct dial candidates rejected: {}",
                reasons.join(", ")
            ));
        }
        return Err("no rescue relay or direct candidates available".to_string());
    }

    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err(relay_err.unwrap_or_else(|| "rescue connect budget exhausted before direct fallback".to_string()));
    }

    let direct_addr = EndpointAddr::from_parts(
        expected_rescue_id,
        validated.accepted.into_iter().map(TransportAddr::Ip),
    );
    match connect_verified(endpoint, direct_addr, expected_rescue_id, remaining).await {
        Ok(conn) => Ok((conn, DialPath::Direct)),
        Err(direct_err) => match relay_err {
            Some(r_err) => Err(format!("relay failed ({r_err}); direct fallback failed ({direct_err})")),
            None => Err(direct_err),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audit::AuditLog;
    use crate::identity::load_or_create_identity;
    use crate::mesh::{MeshConfig, ShutdownMode, bind_endpoint, serve};
    use crate::ops::OpsContext;
    use crate::proto::{RequestHead, read_response, write_request};
    use crate::trust::{TRUST_VERSION, TrustSnapshot, TrustStore, WorkspaceTrust};
    use iroh::endpoint::presets::Minimal;
    use iroh::{RelayMode, SecretKey};
    use serde_json::json;
    use std::fs;
    use std::net::UdpSocket;
    use std::path::PathBuf;
    use std::sync::Arc;
    use tokio::sync::watch;

    fn temp_data(tag: &str) -> PathBuf {
        let mut r = [0u8; 6];
        let _ = getrandom::fill(&mut r);
        let dir = std::env::temp_dir().join(format!("sf-rescue-direct-{tag}-{}", hex::encode(r)));
        fs::create_dir_all(dir.join("rescue")).unwrap();
        dir
    }

    #[test]
    fn validates_direct_candidates_and_blocks_ssrf_and_amplification() {
        let prod = DirectDialPolicy::default();
        assert!(!prod.allow_loopback);

        // Legitimate WAN, RFC 1918 LAN, and IPv6 unicast candidates on unprivileged ports pass.
        let ok = validate_direct_candidates(
            &[
                "192.168.1.25:4433".into(),
                "10.0.0.8:55123".into(),
                "198.51.100.10:4433".into(),
                "[2001:db8::10]:4433".into(),
            ],
            prod,
        );
        assert_eq!(ok.accepted.len(), 4);
        assert!(ok.rejected.is_empty());

        // Deduplicates canonicalized entries.
        let dedup = validate_direct_candidates(
            &["10.0.0.8:4433".into(), "10.0.0.8:4433".into()],
            prod,
        );
        assert_eq!(dedup.accepted.len(), 1);

        // Oversized candidate list (> 4) fails closed with zero accepted entries.
        let flood = validate_direct_candidates(
            &[
                "198.51.100.1:4433".into(),
                "198.51.100.2:4433".into(),
                "198.51.100.3:4433".into(),
                "198.51.100.4:4433".into(),
                "198.51.100.5:4433".into(),
            ],
            prod,
        );
        assert!(flood.accepted.is_empty());
        assert_eq!(flood.rejected[0].reason, "too many direct candidates");

        // All SSRF / bogon / metadata / loopback / privileged-port / malformed inputs are rejected.
        let malicious = [
            "169.254.169.254:4433",
            "169.254.0.1:4433",
            "100.100.100.200:4433",
            "0.0.0.0:4433",
            "0.1.2.3:4433",
            "127.0.0.1:4433",
            "127.0.0.2:4433",
            "[::]:4433",
            "[::1]:4433",
            "[fe80::1]:4433",
            "[fd00:ec2::254]:4433",
            "[ff02::1]:4433",
            "[::ffff:169.254.169.254]:4433",
            "[::ffff:127.0.0.1]:4433",
            "224.0.0.1:4433",
            "255.255.255.255:4433",
            "240.0.0.1:4433",
            "198.51.100.10:0",
            "198.51.100.10:53",
            "198.51.100.10:80",
            "198.51.100.10:1023",
            "0177.0.0.1:4433",
            "0x7f000001:4433",
            "metadata.google.internal:4433",
            "http://198.51.100.10:4433",
            "[fe80::1%eth0]:4433",
            " 198.51.100.10:4433",
        ];
        for bad in malicious {
            let res = validate_direct_candidates(&[bad.to_string()], prod);
            assert!(
                res.accepted.is_empty() && res.rejected.len() == 1,
                "expected '{bad}' to be rejected, got {res:?}"
            );
        }

        // Loopback is allowed ONLY when explicitly opted in via test policy.
        let test_pol = DirectDialPolicy {
            allow_loopback: true,
        };
        let lo = validate_direct_candidates(&["127.0.0.1:4433".into(), "[::1]:4433".into()], test_pol);
        assert_eq!(lo.accepted.len(), 2);
        assert!(lo.rejected.is_empty());
    }

    #[test]
    fn plans_connect_budgets_conservatively() {
        assert_eq!(
            plan_connect_budgets(10_000, false),
            ConnectBudgetPlan {
                relay_connect_ms: 10_000,
                direct_connect_ms: 0
            }
        );
        assert_eq!(
            plan_connect_budgets(10_000, true),
            ConnectBudgetPlan {
                relay_connect_ms: 6_000,
                direct_connect_ms: 4_000
            }
        );
        assert_eq!(
            plan_connect_budgets(2_000, true),
            ConnectBudgetPlan {
                relay_connect_ms: 1_200,
                direct_connect_ms: 800
            }
        );
        assert_eq!(
            plan_connect_budgets(500, true),
            ConnectBudgetPlan {
                relay_connect_ms: 300,
                direct_connect_ms: 200
            }
        );
    }

    #[tokio::test]
    async fn direct_fallback_succeeds_when_relay_unreachable_and_audits_direct_path() {
        let data = temp_data("fallback-ok");
        let (srv_key, srv_rescue_id) = load_or_create_identity(&data).unwrap();
        let peer_key = SecretKey::from_bytes(&[0x44u8; 32]);
        let peer_id = hex::encode(peer_key.public().as_bytes());
        let self_id = hex::encode([0x11u8; 32]);

        let snap = TrustSnapshot {
            v: TRUST_VERSION,
            updated_at: 1_795_900_000_000,
            station_id: self_id,
            workspaces: vec![WorkspaceTrust {
                id: "ws-direct".into(),
                rig: false,
                safe_mode: true,
                allowed_peers: vec![peer_id],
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
                secret_key: srv_key.clone(),
                bind_addr: Some("127.0.0.1:0".parse().unwrap()),
                disable_relays: true,
            },
            &trust,
        )
        .await
        .unwrap();
        let srv_udp = srv_ep.addr().ip_addrs().next().copied().unwrap();
        let (tx, rx) = watch::channel(ShutdownMode::Running);
        let srv_task = tokio::spawn(serve(srv_ep, srv_relays, trust, audit, ops, rx));

        let cli = Endpoint::builder(Minimal)
            .secret_key(peer_key)
            .relay_mode(RelayMode::Disabled)
            .bind_addr("127.0.0.1:0".parse::<SocketAddr>().unwrap())
            .unwrap()
            .bind()
            .await
            .unwrap();

        // Relay is blackholed / unreachable; client falls back to validated direct candidate.
        let bad_relay: RelayUrl = "https://127.0.0.1:1/".parse().unwrap();
        let (conn, path) = dial_with_direct_fallback(
            &cli,
            srv_key.public(),
            &[bad_relay],
            &[srv_udp.to_string()],
            DirectDialPolicy { allow_loopback: true },
            Duration::from_secs(3),
        )
        .await
        .expect("direct fallback should succeed");
        assert_eq!(path, DialPath::Direct);

        let (mut send, mut recv) = conn.open_bi().await.unwrap();
        write_request(
            &mut send,
            &RequestHead {
                op: "ping".into(),
                args: json!({}),
                body_len: 0,
            },
            &[],
        )
        .await
        .unwrap();
        send.finish().unwrap();
        let (resp, _) = read_response(&mut recv).await.unwrap();
        assert!(resp.ok);
        assert_eq!(resp.result.unwrap()["rescueId"], srv_rescue_id);
        conn.close(0u32.into(), b"done");

        cli.close().await;
        let _ = tx.send(ShutdownMode::Exit);
        let _ = srv_task.await;

        let audit_text = fs::read_to_string(data.join("rescue/audit.log")).unwrap();
        assert!(
            audit_text.contains("\"path\":\"direct\""),
            "audit log must record direct path, got: {audit_text}"
        );
        assert!(audit_text.contains("\"op\":\"ping\""));
        let _ = fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn mitm_wrong_endpoint_id_on_same_ip_port_is_hard_rejected() {
        let data = temp_data("mitm");
        let (rogue_key, rogue_id) = load_or_create_identity(&data).unwrap();
        let victim_key = SecretKey::from_bytes(&[0x55u8; 32]);
        let peer_key = SecretKey::from_bytes(&[0x66u8; 32]);
        let peer_id = hex::encode(peer_key.public().as_bytes());

        let snap = TrustSnapshot {
            v: TRUST_VERSION,
            updated_at: 1_795_900_000_000,
            station_id: hex::encode([0x11u8; 32]),
            workspaces: vec![WorkspaceTrust {
                id: "ws-mitm".into(),
                rig: false,
                safe_mode: true,
                allowed_peers: vec![peer_id],
                relays: vec![],
                disabled_relays: vec![],
            }],
            ours_off: true,
        };
        fs::write(data.join("rescue/trust.json"), serde_json::to_string(&snap).unwrap()).unwrap();

        // Rogue server binds IP:port with rogue_key (NOT victim_key).
        let trust = Arc::new(TrustStore::new(&data));
        let audit = Arc::new(AuditLog::new(&data));
        let ops = Arc::new(OpsContext::new(data.clone(), rogue_id, "0.1.0-test"));
        let (rogue_ep, rogue_relays) = bind_endpoint(
            MeshConfig {
                secret_key: rogue_key,
                bind_addr: Some("127.0.0.1:0".parse().unwrap()),
                disable_relays: true,
            },
            &trust,
        )
        .await
        .unwrap();
        let rogue_udp = rogue_ep.addr().ip_addrs().next().copied().unwrap();
        let (tx, rx) = watch::channel(ShutdownMode::Running);
        let srv_task = tokio::spawn(serve(rogue_ep, rogue_relays, trust, audit, ops, rx));

        let cli = Endpoint::builder(Minimal)
            .secret_key(peer_key)
            .relay_mode(RelayMode::Disabled)
            .bind_addr("127.0.0.1:0".parse::<SocketAddr>().unwrap())
            .unwrap()
            .bind()
            .await
            .unwrap();

        // Initiator dials rogue's IP:port expecting victim_key.public(): TLS 1.3 MUST reject.
        let res = dial_with_direct_fallback(
            &cli,
            victim_key.public(),
            &[],
            &[rogue_udp.to_string()],
            DirectDialPolicy { allow_loopback: true },
            Duration::from_millis(1200),
        )
        .await;
        assert!(res.is_err(), "MITM server with mismatched EndpointId must be rejected");

        cli.close().await;
        let _ = tx.send(ShutdownMode::Exit);
        let _ = srv_task.await;
        let _ = fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn ssrf_and_oversized_candidates_emit_zero_outbound_udp_packets() {
        let canary = UdpSocket::bind("127.0.0.1:0").unwrap();
        canary.set_nonblocking(true).unwrap();
        let canary_addr = canary.local_addr().unwrap();

        let cli = Endpoint::builder(Minimal)
            .secret_key(SecretKey::from_bytes(&[0x77u8; 32]))
            .relay_mode(RelayMode::Disabled)
            .bind_addr("127.0.0.1:0".parse::<SocketAddr>().unwrap())
            .unwrap()
            .bind()
            .await
            .unwrap();
        let target_pk = SecretKey::from_bytes(&[0x88u8; 32]).public();

        // 1. Default policy rejects loopback canary + metadata + unspecified + privileged port.
        let res1 = dial_with_direct_fallback(
            &cli,
            target_pk,
            &[],
            &[
                canary_addr.to_string(),
                "169.254.169.254:4433".into(),
                "0.0.0.0:4433".into(),
                "198.51.100.10:80".into(),
            ],
            DirectDialPolicy::default(),
            Duration::from_millis(500),
        )
        .await;
        assert!(res1.is_err());

        // 2. Oversized list (> 4) containing loopback canary EVEN with allow_loopback=true
        //    must fail closed with ZERO outbound packets.
        let res2 = dial_with_direct_fallback(
            &cli,
            target_pk,
            &[],
            &[
                canary_addr.to_string(),
                "198.51.100.1:4433".into(),
                "198.51.100.2:4433".into(),
                "198.51.100.3:4433".into(),
                "198.51.100.4:4433".into(),
            ],
            DirectDialPolicy { allow_loopback: true },
            Duration::from_millis(500),
        )
        .await;
        assert!(res2.is_err());

        tokio::time::sleep(Duration::from_millis(50)).await;
        let mut buf = [0u8; 64];
        match canary.recv_from(&mut buf) {
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
            other => panic!("expected zero outbound UDP packets to rejected candidate, got {other:?}"),
        }

        cli.close().await;
    }
}
