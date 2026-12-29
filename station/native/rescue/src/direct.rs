//! Security-hardened direct-dial candidate validation for `stillfail/rescue/1`.
//!
//! Direct `ip:port` candidates are strictly untrusted routing hints, never trust anchors:
//! - Every candidate is validated fail-closed against SSRF, bogon, cloud-metadata, loopback
//!   (unless explicitly enabled for local tests), NAT64, 6to4, Teredo, site-local,
//!   IPv4-mapped/compatible/translated IPv6, benchmarking/fake-IP, and privileged-port rules.
//! - Applies deterministic **filter -> dedupe -> truncate to `MAX_DIRECT_CANDIDATES` (4)** so
//!   multi-homed hosts with >4 NICs or one link-local address never poison valid candidates.
//!
//! 1:1 parity with Node `station/src/rescue/client.ts` and Pion
//! `pion/station-main/packages/station_cloud/src/rescue_trust.pion`.

use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::str::FromStr;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

pub const MAX_DIRECT_CANDIDATES: usize = 4;
pub const MAX_RAW_CANDIDATES_SCAN: usize = 64;
pub const MIN_DIRECT_PORT: u16 = 1024;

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
        || raw
            .bytes()
            .any(|b| b.is_ascii_whitespace() || b.is_ascii_control())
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
        // Reject embedded dotted-IPv4 syntax in IPv6 literals (1:1 with Node & Pion).
        if host.contains('.') {
            return Err("embedded ipv4 in ipv6 literal rejected");
        }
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
            if octets[0] == 198 && (octets[1] == 18 || octets[1] == 19) {
                return Err("benchmarking/fake-ip address rejected");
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
            // IPv4-mapped (::ffff:0:0/96), IPv4-compatible (::/96), IPv4-translated (::ffff:0:0:0/96)
            if v6.to_ipv4_mapped().is_some()
                || (segs[0..6] == [0, 0, 0, 0, 0, 0])
                || (segs[0..6] == [0, 0, 0, 0, 0xffff, 0])
            {
                return Err("ipv4-mapped/compatible/translated ipv6 address rejected");
            }
            // NAT64 well-known (64:ff9b::/96) and local-use (64:ff9b:1::/48)
            if segs[0] == 0x0064
                && segs[1] == 0xff9b
                && (segs[2] == 0x0001 || segs[2..6] == [0, 0, 0, 0])
            {
                return Err("nat64 address rejected");
            }
            // 6to4 (2002::/16)
            if segs[0] == 0x2002 {
                return Err("6to4 address rejected");
            }
            // Teredo (2001::/32)
            if segs[0] == 0x2001 && segs[1] == 0x0000 {
                return Err("teredo address rejected");
            }
            // Link-local (fe80::/10)
            if (segs[0] & 0xffc0) == 0xfe80 {
                return Err("link-local/metadata address rejected");
            }
            // Deprecated site-local (fec0::/10)
            if (segs[0] & 0xffc0) == 0xfec0 {
                return Err("site-local address rejected");
            }
            // AWS IPv6 IMDS (fd00:ec2::254/128)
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

/// Validates direct-dial candidate addresses fail-closed using **filter -> dedupe -> truncate to 4**.
/// Scans at most `MAX_RAW_CANDIDATES_SCAN` (64) raw entries to bound CPU on pathological inputs.
pub fn validate_direct_candidates(
    raw: &[String],
    policy: DirectDialPolicy,
) -> ValidatedCandidates {
    let mut accepted = Vec::new();
    let mut rejected = Vec::new();
    let mut seen = HashSet::new();
    let scan_len = raw.len().min(MAX_RAW_CANDIDATES_SCAN);
    for item in &raw[..scan_len] {
        match parse_strict_socket_addr(item) {
            Ok(sa) => match check_ip_allowed(sa.ip(), policy) {
                Ok(()) => {
                    if !seen.insert(sa) {
                        continue;
                    }
                    if accepted.len() >= MAX_DIRECT_CANDIDATES {
                        rejected.push(RejectedCandidate {
                            raw: item.clone(),
                            reason: "direct candidate limit reached",
                        });
                    } else {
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
    if raw.len() > MAX_RAW_CANDIDATES_SCAN {
        rejected.push(RejectedCandidate {
            raw: format!("({} extra candidates)", raw.len() - MAX_RAW_CANDIDATES_SCAN),
            reason: "direct candidate limit reached",
        });
    }
    ValidatedCandidates { accepted, rejected }
}

/// Snapshot of local network interfaces (DOWN interfaces retained with `unusable = true`) and
/// the OS default-route interface name, decoupled from `netwatch` so candidate filtering and
/// ordering stay pure and deterministic.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LocalInterfaceSnapshot {
    pub default_route_interface: Option<String>,
    pub interfaces: Vec<LocalInterfaceInfo>,
}

/// A single IP address on a local interface with DOWN and IPv6 usability/privacy flags.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LocalInterfaceAddr {
    pub ip: IpAddr,
    pub unusable: bool,
    pub temporary: bool,
}

/// A single local network interface and its assigned IP addresses.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LocalInterfaceInfo {
    pub name: String,
    pub addrs: Vec<LocalInterfaceAddr>,
}

impl LocalInterfaceSnapshot {
    /// Captures all interfaces (marking DOWN interfaces as `unusable`), IPv6 address flags, and
    /// `default_route_interface` from a `netwatch::interfaces::State`.
    ///
    /// Keeping DOWN interfaces prevents a recently-downed virtual bridge or NIC address from
    /// momentarily appearing as an external STUN candidate.
    pub fn from_netwatch(state: &netwatch::interfaces::State) -> Self {
        let interfaces: Vec<LocalInterfaceInfo> = state
            .interfaces
            .values()
            .map(|iface| {
                let down = !iface.is_up();
                LocalInterfaceInfo {
                    name: iface.name().to_string(),
                    addrs: iface
                        .addrs()
                        .map(|net| match net {
                            netwatch::interfaces::IpNet::V4(v4) => LocalInterfaceAddr {
                                ip: IpAddr::V4(v4.addr()),
                                unusable: down,
                                temporary: false,
                            },
                            netwatch::interfaces::IpNet::V6 { net, flags, .. } => {
                                LocalInterfaceAddr {
                                    ip: IpAddr::V6(net.addr()),
                                    unusable: down
                                        || flags.deprecated
                                        || flags.tentative
                                        || flags.duplicated,
                                    temporary: flags.temporary,
                                }
                            }
                        })
                        .collect(),
                }
            })
            .collect();
        Self {
            default_route_interface: state.default_route_interface.clone(),
            interfaces,
        }
    }
}

#[derive(Clone, Copy, Default)]
struct IpOwnership {
    has_usable_non_virtual: bool,
    has_stable_non_virtual: bool,
    has_non_overlay_non_virtual: bool,
    has_usable_generic_bridge: bool,
    has_stable_generic_bridge: bool,
    on_default_route: bool,
    on_default_non_overlay: bool,
    on_overlay: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u8)]
enum CandidateBucket {
    PublicV4,
    LanV4,
    CgnatV4,
    StablePublicV6,
    OverlayOtherV4,
    OverlayOrDefaultUlaV6,
    OtherLocal,
    TemporaryV6,
    Loopback,
}

impl CandidateBucket {
    fn is_primary(self) -> bool {
        self <= Self::OverlayOrDefaultUlaV6
    }
}

fn is_rfc1918_v4(v4: Ipv4Addr) -> bool {
    let o = v4.octets();
    o[0] == 10 || (o[0] == 172 && (16..=31).contains(&o[1])) || (o[0] == 192 && o[1] == 168)
}

fn is_cgnat_v4(v4: Ipv4Addr) -> bool {
    let o = v4.octets();
    o[0] == 100 && (64..=127).contains(&o[1])
}

/// Non-global special IPv4 ranges that must not outrank LAN (`192.0.0.0/24` CLAT46/DS-Lite,
/// `192.88.99.0/24` deprecated 6to4 anycast).
fn is_special_non_global_v4(v4: Ipv4Addr) -> bool {
    let o = v4.octets();
    (o[0] == 192 && o[1] == 0 && o[2] == 0) || (o[0] == 192 && o[1] == 88 && o[2] == 99)
}

fn is_global_unicast_v6(v6: Ipv6Addr) -> bool {
    (v6.segments()[0] & 0xe000) == 0x2000
}

fn is_ula_v6(v6: Ipv6Addr) -> bool {
    (v6.segments()[0] & 0xfe00) == 0xfc00
}

fn is_tailscale_ula_v6(v6: Ipv6Addr) -> bool {
    let segs = v6.segments();
    segs[0] == 0xfd7a && segs[1] == 0x115c && segs[2] == 0xa1e0
}

fn is_overlay_iface_lower(lower: &str) -> bool {
    const OVERLAY_PREFIXES: &[&str] = &["utun", "tun", "wg", "tailscale", "zt"];
    OVERLAY_PREFIXES.iter().any(|p| lower.starts_with(p))
}

fn is_generic_bridge_iface_lower(lower: &str) -> bool {
    lower.starts_with("bridge") || lower.starts_with("br-")
}

fn is_strictly_virtual_local_iface_lower(lower: &str) -> bool {
    const PREFIXES: &[&str] = &[
        "vmnet", "vmenet", "vboxnet", "docker", "virbr", "veth", "cni", "flannel", "podman",
        "cilium", "lxcbr", "lxdbr", "incusbr", "awdl", "llw", "anpi", "gif", "stf",
    ];
    if PREFIXES.iter().any(|p| lower.starts_with(p)) {
        return true;
    }
    // Apple Wi-Fi/P2P helper interfaces (`ap1`, `ap2`, ...), without matching `ap` or `apple0`.
    if let Some(rest) = lower.strip_prefix("ap")
        && rest.bytes().next().is_some_and(|b| b.is_ascii_digit())
    {
        return true;
    }
    false
}

/// Reports whether `name` is a host-local virtual/container/VM/Apple P2P interface whose
/// addresses should not be published as primary direct-dial candidates (unless it is the default
/// route, or a generic `bridge*`/`br-*` bridge used in the lower-priority fallback tier to fill
/// remaining slots below `MAX_DIRECT_CANDIDATES`, or one sole `LanV4` slot ahead of
/// `TemporaryV6` when no primary `LanV4` exists).
///
/// On Windows, `netwatch` (`netdev_impl::to_interface` / `windows::name_of`) keys interfaces by
/// adapter GUID (`{...}`), not friendly name or description; Windows therefore relies on
/// `default_route_interface` GUID matching plus non-default `192.168/16 > 10/8 > 172.16/12` with
/// `.1` gateway addresses ranked after non-`.1` host addresses. Limitation: if a VPN takes over
/// the default route on Windows and a virtual adapter is not `.1` or the real LAN is `.1`, GUIDs
/// alone may still not distinguish them.
#[cfg(test)]
pub fn is_virtual_local_iface(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    is_strictly_virtual_local_iface_lower(&lower) || is_generic_bridge_iface_lower(&lower)
}

fn candidate_rank(
    ip: IpAddr,
    owner: Option<IpOwnership>,
    use_bridge_fallback: bool,
) -> (CandidateBucket, u8) {
    let on_default = owner.is_some_and(|o| o.on_default_route);
    let on_default_lan = owner.is_some_and(|o| o.on_default_non_overlay);
    let on_overlay = owner.is_some_and(|o| o.on_overlay);
    let overlay_only = on_overlay && !owner.is_some_and(|o| o.has_non_overlay_non_virtual);
    let ext_or_default = u8::from(!(owner.is_none() || on_default));
    let non_default = u8::from(!on_default);

    if ip.is_loopback() {
        return (CandidateBucket::Loopback, ext_or_default);
    }
    match ip {
        IpAddr::V4(v4) => {
            if is_special_non_global_v4(v4) {
                (CandidateBucket::OtherLocal, ext_or_default)
            } else if is_cgnat_v4(v4) {
                (CandidateBucket::CgnatV4, non_default)
            } else if is_rfc1918_v4(v4) {
                if overlay_only {
                    (CandidateBucket::OverlayOtherV4, non_default)
                } else {
                    let o = v4.octets();
                    let sub_rank = if on_default_lan {
                        0
                    } else if o[0] == 192 && o[1] == 168 {
                        1
                    } else if o[0] == 10 {
                        2
                    } else {
                        3
                    };
                    let sub_rank = if !on_default_lan && o[3] == 1 {
                        sub_rank + 3
                    } else {
                        sub_rank
                    };
                    (CandidateBucket::LanV4, sub_rank)
                }
            } else if overlay_only {
                (CandidateBucket::OverlayOtherV4, non_default)
            } else {
                (CandidateBucket::PublicV4, ext_or_default)
            }
        }
        IpAddr::V6(v6) => {
            let is_stable = match (owner, use_bridge_fallback) {
                (None, _) => true,
                (Some(o), false) => o.has_stable_non_virtual,
                (Some(o), true) => o.has_stable_generic_bridge,
            };
            if !is_stable {
                return (CandidateBucket::TemporaryV6, ext_or_default);
            }
            if is_global_unicast_v6(v6) {
                (CandidateBucket::StablePublicV6, ext_or_default)
            } else if is_ula_v6(v6) {
                if on_default || is_tailscale_ula_v6(v6) || on_overlay {
                    (CandidateBucket::OverlayOrDefaultUlaV6, non_default)
                } else {
                    (CandidateBucket::OtherLocal, ext_or_default)
                }
            } else {
                (CandidateBucket::OtherLocal, ext_or_default)
            }
        }
    }
}

/// Filters strictly-virtual/DOWN/unusable-IPv6/invalid addresses, ranks primary non-virtual
/// candidates with one representative per primary bucket before filling remaining non-temporary
/// slots, promotes at most one fallback generic-bridge `LanV4` ahead of `TemporaryV6`/`Loopback`
/// when no primary `LanV4` exists, then backfills any remaining slots (< `MAX_DIRECT_CANDIDATES`)
/// from the generic-bridge (`br-*`/`bridge*`) fallback tier before delegating final fail-closed
/// validation/dedupe/truncation to `validate_direct_candidates`.
pub fn select_published_direct_addrs(
    addrs: &[SocketAddr],
    snapshot: &LocalInterfaceSnapshot,
    policy: DirectDialPolicy,
) -> Vec<SocketAddr> {
    fn rank_entries(
        pool: Vec<(SocketAddr, Option<IpOwnership>)>,
        use_bridge_fallback: bool,
    ) -> Vec<(CandidateBucket, u8, SocketAddr)> {
        let mut ranked: Vec<(CandidateBucket, u8, SocketAddr)> = pool
            .into_iter()
            .map(|(sa, owner)| {
                let (bucket, sub_rank) = candidate_rank(sa.ip(), owner, use_bridge_fallback);
                (bucket, sub_rank, sa)
            })
            .collect();
        ranked.sort_unstable();
        ranked.dedup();
        ranked
    }

    fn take_ranked_with_reps(
        ranked: Vec<(CandidateBucket, u8, SocketAddr)>,
        limit: usize,
    ) -> Vec<SocketAddr> {
        if limit == 0 || ranked.is_empty() {
            return Vec::new();
        }
        let mut selected: Vec<SocketAddr> = Vec::with_capacity(limit);
        let mut deferred: Vec<SocketAddr> = Vec::new();
        let mut seen_bucket: u8 = 0;
        for (bucket, _sub_rank, sa) in ranked {
            if bucket.is_primary() {
                let bit = 1u8 << (bucket as u8);
                if (seen_bucket & bit) == 0 && selected.len() < limit {
                    seen_bucket |= bit;
                    selected.push(sa);
                    continue;
                }
            }
            deferred.push(sa);
        }
        for sa in deferred {
            if selected.len() >= limit {
                break;
            }
            selected.push(sa);
        }
        selected
    }

    let mut ownership: HashMap<IpAddr, IpOwnership> = HashMap::new();
    for iface in &snapshot.interfaces {
        let is_default = snapshot.default_route_interface.as_deref() == Some(iface.name.as_str());
        let lower = iface.name.to_ascii_lowercase();
        let is_generic_bridge = is_generic_bridge_iface_lower(&lower);
        let is_strictly_virtual = is_strictly_virtual_local_iface_lower(&lower);
        let is_overlay = is_overlay_iface_lower(&lower);
        for &addr in &iface.addrs {
            let entry = ownership.entry(addr.ip).or_default();
            if addr.unusable {
                continue;
            }
            if is_default || (!is_strictly_virtual && !is_generic_bridge) {
                entry.has_usable_non_virtual = true;
                if !addr.temporary {
                    entry.has_stable_non_virtual = true;
                }
                if !is_overlay {
                    entry.has_non_overlay_non_virtual = true;
                }
                if is_default {
                    entry.on_default_route = true;
                    if !is_overlay {
                        entry.on_default_non_overlay = true;
                    }
                }
                if is_overlay {
                    entry.on_overlay = true;
                }
            } else if is_generic_bridge {
                entry.has_usable_generic_bridge = true;
                if !addr.temporary {
                    entry.has_stable_generic_bridge = true;
                }
            }
        }
    }

    let mut primary_pool: Vec<(SocketAddr, Option<IpOwnership>)> = Vec::with_capacity(addrs.len());
    let mut bridge_fallback_pool: Vec<(SocketAddr, Option<IpOwnership>)> = Vec::new();
    for &sa in addrs {
        if sa.port() < MIN_DIRECT_PORT || check_ip_allowed(sa.ip(), policy).is_err() {
            continue;
        }
        let owner = ownership.get(&sa.ip()).copied();
        match owner {
            None => primary_pool.push((sa, None)),
            Some(info) if info.has_usable_non_virtual => primary_pool.push((sa, Some(info))),
            Some(info) if info.has_usable_generic_bridge => {
                bridge_fallback_pool.push((sa, Some(info)));
            }
            Some(_) => {}
        }
    }

    let primary_ranked = rank_entries(primary_pool, false);
    let mut bridge_ranked = rank_entries(bridge_fallback_pool, true);

    // Pass 1: one representative per primary bucket (up to MAX_DIRECT_CANDIDATES).
    let mut selected: Vec<SocketAddr> = Vec::with_capacity(MAX_DIRECT_CANDIDATES);
    let mut primary_non_temp: Vec<SocketAddr> = Vec::new();
    let mut primary_low: Vec<SocketAddr> = Vec::new();
    let mut seen_bucket: u8 = 0;
    for (bucket, _sub_rank, sa) in primary_ranked {
        if bucket.is_primary() {
            let bit = 1u8 << (bucket as u8);
            if (seen_bucket & bit) == 0 && selected.len() < MAX_DIRECT_CANDIDATES {
                seen_bucket |= bit;
                selected.push(sa);
                continue;
            }
        }
        if bucket < CandidateBucket::TemporaryV6 {
            primary_non_temp.push(sa);
        } else {
            primary_low.push(sa);
        }
    }

    // Pass 2: remaining primary non-temporary candidates (`PublicV4`..`OtherLocal`).
    for sa in primary_non_temp {
        if selected.len() >= MAX_DIRECT_CANDIDATES {
            break;
        }
        selected.push(sa);
    }

    // Pass 2.5: if no primary `LanV4` exists, promote at most one fallback generic-bridge `LanV4`
    // ahead of `TemporaryV6`/`Loopback` so an IPv6-only primary NIC + `br-lan` host keeps its
    // sole LAN IPv4 without admitting VM bridges on dual-stack hosts.
    let has_primary_lan_v4 = (seen_bucket & (1u8 << (CandidateBucket::LanV4 as u8))) != 0;
    if selected.len() < MAX_DIRECT_CANDIDATES
        && !has_primary_lan_v4
        && let Some(idx) = bridge_ranked
            .iter()
            .position(|(bucket, _, _)| *bucket == CandidateBucket::LanV4)
    {
        let (_, _, sa) = bridge_ranked.remove(idx);
        selected.push(sa);
    }

    // Pass 3: primary low-priority candidates (`TemporaryV6`, `Loopback`).
    for sa in primary_low {
        if selected.len() >= MAX_DIRECT_CANDIDATES {
            break;
        }
        selected.push(sa);
    }

    // Pass 4: remaining generic-bridge fallback tier fills any remaining slots (< 4).
    if selected.len() < MAX_DIRECT_CANDIDATES && !bridge_ranked.is_empty() {
        let remaining = MAX_DIRECT_CANDIDATES - selected.len();
        selected.extend(take_ranked_with_reps(bridge_ranked, remaining));
    }

    let ordered_raw: Vec<String> = selected.into_iter().map(|sa| sa.to_string()).collect();
    validate_direct_candidates(&ordered_raw, policy).accepted
}

/// Hard upper bound for steady-state OS interface/route-table snapshot refreshes.
pub(crate) const INTERFACE_CAPTURE_TIMEOUT: Duration = Duration::from_secs(2);
/// Tighter upper bound during daemon startup so a slow or wedged OS interface/netlink query
/// cannot delay entering `mesh::serve` and accepting emergency recovery connections.
pub(crate) const STARTUP_INTERFACE_CAPTURE_TIMEOUT: Duration = Duration::from_millis(500);

/// Process-wide single-flight gate ensuring at most one OS interface/route-table blocking read is
/// active at a time even if repeated startup/refresh timeouts fire while an OS syscall is wedged.
static INTERFACE_CAPTURE_GATE: OnceLock<Arc<tokio::sync::Semaphore>> = OnceLock::new();

fn interface_capture_gate() -> Arc<tokio::sync::Semaphore> {
    INTERFACE_CAPTURE_GATE
        .get_or_init(|| Arc::new(tokio::sync::Semaphore::new(1)))
        .clone()
}

#[cfg(not(target_os = "windows"))]
struct CancelOnDrop(Option<tokio::sync::oneshot::Sender<()>>);

#[cfg(not(target_os = "windows"))]
impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        if let Some(tx) = self.0.take() {
            let _ = tx.send(());
        }
    }
}

#[cfg(not(target_os = "windows"))]
async fn run_blocking_capture_with_timeout<F, Fut>(
    gate: Arc<tokio::sync::Semaphore>,
    timeout: Duration,
    make_fut: F,
) -> Option<LocalInterfaceSnapshot>
where
    F: FnOnce() -> Fut + Send + 'static,
    Fut: std::future::Future<Output = LocalInterfaceSnapshot> + 'static,
{
    let deadline = tokio::time::Instant::now() + timeout;
    let Ok(Ok(permit)) = tokio::time::timeout_at(deadline, gate.acquire_owned()).await else {
        return None;
    };
    let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
    if remaining.is_zero() {
        drop(permit);
        return None;
    }
    let handle = tokio::runtime::Handle::current();
    let (cancel_tx, cancel_rx) = tokio::sync::oneshot::channel::<()>();
    let join = tokio::task::spawn_blocking(move || {
        // Hold the single-flight permit until the OS capture closure actually exits.
        let _permit = permit;
        handle.block_on(async move {
            tokio::select! {
                biased;
                _ = cancel_rx => None,
                res = tokio::time::timeout(remaining, make_fut()) => res.ok(),
            }
        })
    });
    let _cancel = CancelOnDrop(Some(cancel_tx));
    match tokio::time::timeout_at(deadline, join).await {
        Ok(Ok(snap)) => snap,
        _ => None,
    }
}

#[cfg(target_os = "windows")]
async fn run_windows_capture_with_timeout(
    gate: Arc<tokio::sync::Semaphore>,
    timeout: Duration,
) -> Option<LocalInterfaceSnapshot> {
    let deadline = tokio::time::Instant::now() + timeout;
    let Ok(Ok(permit)) = tokio::time::timeout_at(deadline, gate.acquire_owned()).await else {
        return None;
    };
    let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
    if remaining.is_zero() {
        drop(permit);
        return None;
    }
    // `vendor/netwatch` offloads Windows enumeration onto `spawn_blocking`; keep the single-flight
    // permit alive inside a detached task until `State::new()` returns so wedged calls never stack.
    let join = tokio::spawn(async move {
        let _permit = permit;
        LocalInterfaceSnapshot::from_netwatch(&netwatch::interfaces::State::new().await)
    });
    match tokio::time::timeout_at(deadline, join).await {
        Ok(Ok(snap)) => Some(snap),
        _ => None,
    }
}

/// Captures local OS interfaces without blocking Tokio worker threads, returning `None` if
/// enumeration exceeds `timeout` (or a previous wedged capture is still in flight) so callers can
/// fall back to raw validated addresses without accumulating blocking threads.
pub(crate) async fn capture_interface_snapshot_with_timeout(
    timeout: Duration,
) -> Option<LocalInterfaceSnapshot> {
    let gate = interface_capture_gate();
    #[cfg(target_os = "windows")]
    {
        run_windows_capture_with_timeout(gate, timeout).await
    }
    #[cfg(not(target_os = "windows"))]
    {
        run_blocking_capture_with_timeout(gate, timeout, || async {
            LocalInterfaceSnapshot::from_netwatch(&netwatch::interfaces::State::new().await)
        })
        .await
    }
}

/// Captures local OS interfaces with `INTERFACE_CAPTURE_TIMEOUT`, falling back to an empty
/// snapshot on timeout so raw validated addresses still publish.
pub(crate) async fn capture_interface_snapshot() -> LocalInterfaceSnapshot {
    capture_interface_snapshot_with_timeout(INTERFACE_CAPTURE_TIMEOUT)
        .await
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audit::AuditLog;
    use crate::identity::load_or_create_identity;
    use crate::mesh::{MeshConfig, ShutdownMode, bind_endpoint, serve};
    use crate::ops::OpsContext;
    use crate::proto::{RESCUE_ALPN, RequestHead, read_response, write_request};
    use crate::trust::{TRUST_VERSION, TrustSnapshot, TrustStore, WorkspaceTrust};
    use iroh::endpoint::presets::Minimal;
    use iroh::{Endpoint, EndpointAddr, RelayMode, RelayUrl, SecretKey, TransportAddr};
    use serde_json::json;
    use std::fs;
    use std::net::UdpSocket;
    use std::path::PathBuf;
    use tokio::sync::watch;

    fn temp_data(tag: &str) -> PathBuf {
        let mut r = [0u8; 6];
        let _ = getrandom::fill(&mut r);
        let dir = std::env::temp_dir().join(format!("sf-rescue-direct-{tag}-{}", hex::encode(r)));
        fs::create_dir_all(dir.join("rescue")).unwrap();
        dir
    }

    #[test]
    fn validates_direct_candidates_filter_dedupe_truncate_and_blocks_ssrf() {
        let prod = DirectDialPolicy::default();
        assert!(!prod.allow_loopback);

        // Legitimate WAN, RFC 1918 LAN, Tailscale CGNAT (100.64.0.0/10), and IPv6 unicast pass.
        let ok = validate_direct_candidates(
            &[
                "192.168.1.25:4433".into(),
                "100.64.10.5:55123".into(),
                "198.51.100.10:4433".into(),
                "[2001:db8::10]:4433".into(),
            ],
            prod,
        );
        assert_eq!(ok.accepted.len(), 4);
        assert!(ok.rejected.is_empty());

        // Filter -> dedupe -> truncate to 4: dirty entries never poison valid candidates.
        let mixed = validate_direct_candidates(
            &[
                "169.254.169.254:4433".into(),
                "198.51.100.1:4433".into(),
                "198.51.100.1:4433".into(),
                "198.51.100.2:4433".into(),
                "0.0.0.0:4433".into(),
                "198.51.100.3:4433".into(),
                "198.51.100.4:4433".into(),
                "198.51.100.5:4433".into(),
            ],
            prod,
        );
        assert_eq!(mixed.accepted.len(), 4);
        assert_eq!(mixed.accepted[0].to_string(), "198.51.100.1:4433");
        assert_eq!(mixed.accepted[3].to_string(), "198.51.100.4:4433");
        assert!(mixed
            .rejected
            .iter()
            .any(|r| r.reason == "direct candidate limit reached"));

        // All SSRF / bogon / metadata / loopback / NAT64 / 6to4 / Teredo / site-local / fake-IP /
        // embedded-IPv4-in-IPv6 / privileged-port / malformed inputs are rejected.
        let malicious = [
            "169.254.169.254:4433",
            "169.254.0.1:4433",
            "100.100.100.200:4433",
            "198.18.0.1:4433",
            "198.19.255.254:4433",
            "0.0.0.0:4433",
            "0.1.2.3:4433",
            "127.0.0.1:4433",
            "127.0.0.2:4433",
            "[::]:4433",
            "[::1]:4433",
            "[fe80::1]:4433",
            "[fec0::1]:4433",
            "[fd00:ec2::254]:4433",
            "[ff02::1]:4433",
            "[::ffff:169.254.169.254]:4433",
            "[::ffff:127.0.0.1]:4433",
            "[::ffff:a9fe:a9fe]:4433",
            "[::ffff:0:a9fe:a9fe]:4433",
            "[2001:db8::192.0.2.1]:4433",
            "[64:ff9b::1]:4433",
            "[64:ff9b:1::1]:4433",
            "[2002:c000:201::1]:4433",
            "[2001:0::1]:4433",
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
        let lo =
            validate_direct_candidates(&["127.0.0.1:4433".into(), "[::1]:4433".into()], test_pol);
        assert_eq!(lo.accepted.len(), 2);
        assert!(lo.rejected.is_empty());
    }

    #[tokio::test]
    async fn single_connect_concurrent_race_succeeds_over_direct_when_relay_unreachable() {
        let data = temp_data("race-ok");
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
        fs::write(
            data.join("rescue/trust.json"),
            serde_json::to_string(&snap).unwrap(),
        )
        .unwrap();

        let trust = Arc::new(TrustStore::new(&data));
        let audit = Arc::new(AuditLog::new(&data));
        let ops = Arc::new(OpsContext::new(
            data.clone(),
            srv_rescue_id.clone(),
            "0.1.0-test",
        ));
        let (srv_ep, srv_relays) = bind_endpoint(
            MeshConfig {
                secret_key: srv_key.clone(),
                bind_addr: Some("127.0.0.1:0".parse().unwrap()),
                disable_relays: true,
                relay_token: None,
                dscp: None,
            },
            &trust,
        )
        .await
        .unwrap();
        let srv_udp = srv_ep.addr().ip_addrs().next().copied().unwrap();
        let (tx, rx) = watch::channel(ShutdownMode::Running);
        let srv_task = tokio::spawn(serve(
            srv_ep,
            srv_relays,
            trust,
            audit,
            ops,
            rx,
            crate::mesh::DirectAddrsSyncState::new(),
        ));

        let cli = Endpoint::builder(Minimal)
            .secret_key(peer_key)
            .relay_mode(RelayMode::Disabled)
            .bind_addr("127.0.0.1:0".parse::<SocketAddr>().unwrap())
            .unwrap()
            .bind()
            .await
            .unwrap();

        // Single connect() passes BOTH an unreachable relay and validated direct IP concurrently.
        let validated = validate_direct_candidates(
            &[srv_udp.to_string(), "169.254.169.254:4433".into()],
            DirectDialPolicy {
                allow_loopback: true,
            },
        );
        assert_eq!(validated.accepted, vec![srv_udp]);
        let bad_relay: RelayUrl = "https://127.0.0.1:1/".parse().unwrap();
        let mut addrs = vec![TransportAddr::Relay(bad_relay)];
        addrs.extend(validated.accepted.into_iter().map(TransportAddr::Ip));
        let target = EndpointAddr::from_parts(srv_key.public(), addrs);

        let conn = tokio::time::timeout(Duration::from_secs(3), cli.connect(target, RESCUE_ALPN))
            .await
            .expect("single connect timed out")
            .expect("single connect with direct candidate should succeed");
        assert_eq!(conn.remote_id(), srv_key.public());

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
        fs::write(
            data.join("rescue/trust.json"),
            serde_json::to_string(&snap).unwrap(),
        )
        .unwrap();

        let trust = Arc::new(TrustStore::new(&data));
        let audit = Arc::new(AuditLog::new(&data));
        let ops = Arc::new(OpsContext::new(data.clone(), rogue_id, "0.1.0-test"));
        let (rogue_ep, rogue_relays) = bind_endpoint(
            MeshConfig {
                secret_key: rogue_key,
                bind_addr: Some("127.0.0.1:0".parse().unwrap()),
                disable_relays: true,
                relay_token: None,
                dscp: None,
            },
            &trust,
        )
        .await
        .unwrap();
        let rogue_udp = rogue_ep.addr().ip_addrs().next().copied().unwrap();
        let (tx, rx) = watch::channel(ShutdownMode::Running);
        let srv_task = tokio::spawn(serve(
            rogue_ep,
            rogue_relays,
            trust,
            audit,
            ops,
            rx,
            crate::mesh::DirectAddrsSyncState::new(),
        ));

        let cli = Endpoint::builder(Minimal)
            .secret_key(peer_key)
            .relay_mode(RelayMode::Disabled)
            .bind_addr("127.0.0.1:0".parse::<SocketAddr>().unwrap())
            .unwrap()
            .bind()
            .await
            .unwrap();

        let mitm_addr = EndpointAddr::from_parts(victim_key.public(), [TransportAddr::Ip(rogue_udp)]);
        let res = tokio::time::timeout(
            Duration::from_millis(1200),
            cli.connect(mitm_addr, RESCUE_ALPN),
        )
        .await;
        let rejected = match res {
            Err(_) => true,
            Ok(Err(_)) => true,
            Ok(Ok(_)) => false,
        };
        assert!(
            rejected,
            "MITM server with mismatched EndpointId must be rejected"
        );

        cli.close().await;
        let _ = tx.send(ShutdownMode::Exit);
        let _ = srv_task.await;
        let _ = fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn rejected_ssrf_candidates_emit_zero_outbound_udp_packets() {
        let canary = UdpSocket::bind("127.0.0.1:0").unwrap();
        canary.set_nonblocking(true).unwrap();
        let canary_addr = canary.local_addr().unwrap();

        let validated = validate_direct_candidates(
            &[
                canary_addr.to_string(),
                "169.254.169.254:4433".into(),
                "100.100.100.200:4433".into(),
                "198.18.0.1:4433".into(),
                "0.0.0.0:4433".into(),
                "198.51.100.10:80".into(),
                "[64:ff9b::1]:4433".into(),
            ],
            DirectDialPolicy::default(),
        );
        assert!(validated.accepted.is_empty());

        // When no direct candidates survive validation and no relays exist, caller never dials.
        tokio::time::sleep(Duration::from_millis(30)).await;
        let mut buf = [0u8; 64];
        match canary.recv_from(&mut buf) {
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
            other => panic!("expected zero outbound UDP packets to rejected candidate, got {other:?}"),
        }
    }

    fn addr_v4(ip: &str, unusable: bool) -> LocalInterfaceAddr {
        LocalInterfaceAddr {
            ip: ip.parse().unwrap(),
            unusable,
            temporary: false,
        }
    }

    fn addr_ok(ip: &str) -> LocalInterfaceAddr {
        addr_v4(ip, false)
    }

    fn addr_v6(ip: &str, unusable: bool, temporary: bool) -> LocalInterfaceAddr {
        LocalInterfaceAddr {
            ip: ip.parse().unwrap(),
            unusable,
            temporary,
        }
    }

    fn iface(name: &str, ips: &[&str]) -> LocalInterfaceInfo {
        LocalInterfaceInfo {
            name: name.to_string(),
            addrs: ips.iter().map(|s| addr_ok(s)).collect(),
        }
    }

    fn snap(default: Option<&str>, interfaces: Vec<LocalInterfaceInfo>) -> LocalInterfaceSnapshot {
        LocalInterfaceSnapshot {
            default_route_interface: default.map(str::to_string),
            interfaces,
        }
    }

    fn sa(s: &str) -> SocketAddr {
        s.parse().unwrap()
    }

    fn pick(addrs: &[&str], s: &LocalInterfaceSnapshot, policy: DirectDialPolicy) -> Vec<String> {
        let parsed: Vec<SocketAddr> = addrs.iter().map(|x| sa(x)).collect();
        select_published_direct_addrs(&parsed, s, policy)
            .into_iter()
            .map(|x| x.to_string())
            .collect()
    }

    #[test]
    fn mac1_home_dual_stack_with_and_without_public_v4() {
        let en0_secured = "2a01:e11:5403:7b30:c4d:ee20:5704:a68";
        let en0_temp = "2a01:e11:5403:7b30:9c6b:d5c0:dcb5:8e74";
        let en0_dep = [
            "2a01:e11:5403:7b30:1111:1111:1111:1111",
            "2a01:e11:5403:7b30:2222:2222:2222:2222",
            "2a01:e11:5403:7b30:3333:3333:3333:3333",
            "2a01:e11:5403:7b30:4444:4444:4444:4444",
        ];
        let bridges = vec![
            iface("bridge100", &["192.168.64.1"]),
            iface("bridge101", &["192.168.139.1"]),
            iface("bridge102", &["10.0.2.0"]),
            iface("bridge103", &["192.168.215.1"]),
            iface("bridge104", &["10.37.129.2"]),
            iface("bridge105", &["10.37.132.2"]),
            iface("bridge106", &["10.211.55.2"]),
            iface("bridge107", &["192.168.97.1"]),
        ];
        let mut en0_addrs = vec![
            addr_ok("192.168.1.126"),
            addr_ok(en0_secured),
            addr_v6(en0_temp, false, true),
        ];
        en0_addrs.extend(en0_dep.iter().map(|ip| addr_v6(ip, true, true)));

        let mut no_ula_ifaces = bridges;
        no_ula_ifaces.push(LocalInterfaceInfo {
            name: "en0".into(),
            addrs: en0_addrs,
        });
        no_ula_ifaces.push(iface("utun4", &["100.73.237.73"]));
        let no_ula = snap(Some("en0"), no_ula_ifaces);
        let prod = DirectDialPolicy::default();

        // Mimic iroh EndpointAddr::ip_addrs() BTreeSet lexicographic order.
        let mut base = vec![
            "10.0.2.0:64580",
            "10.37.129.2:64580",
            "10.37.132.2:64580",
            "10.211.55.2:64580",
            "100.73.237.73:64580",
            "192.168.1.126:64580",
            "192.168.64.1:64580",
            "192.168.97.1:64580",
            "192.168.139.1:64580",
            "192.168.215.1:64580",
            "[2a01:e11:5403:7b30:1111:1111:1111:1111]:64580",
            "[2a01:e11:5403:7b30:2222:2222:2222:2222]:64580",
            "[2a01:e11:5403:7b30:3333:3333:3333:3333]:64580",
            "[2a01:e11:5403:7b30:4444:4444:4444:4444]:64580",
            "[2a01:e11:5403:7b30:9c6b:d5c0:dcb5:8e74]:64580",
            "[2a01:e11:5403:7b30:c4d:ee20:5704:a68]:64580",
        ];
        // No ULA & no UPnP: temp IPv6 fills slot 4 after LAN, Tailscale, secured IPv6.
        assert_eq!(
            pick(&base, &no_ula, prod),
            vec![
                "192.168.1.126:64580",
                "100.73.237.73:64580",
                "[2a01:e11:5403:7b30:c4d:ee20:5704:a68]:64580",
                "[2a01:e11:5403:7b30:9c6b:d5c0:dcb5:8e74]:64580",
            ]
        );
        // With UPnP public v4: public v4 takes slot 1 and temp IPv6 drops out.
        base.push("81.57.16.17:46184");
        assert_eq!(
            pick(&base, &no_ula, prod),
            vec![
                "81.57.16.17:46184",
                "192.168.1.126:64580",
                "100.73.237.73:64580",
                "[2a01:e11:5403:7b30:c4d:ee20:5704:a68]:64580",
            ]
        );
        // With Tailscale ULA & no UPnP: stable overlay ULA beats temporary IPv6.
        let mut with_ula = no_ula.clone();
        with_ula
            .interfaces
            .push(iface("utun4", &["fd7a:115c:a1e0::dc32:ed49"]));
        let mut base_ula: Vec<&str> = base[..base.len() - 1].to_vec();
        base_ula.push("[fd7a:115c:a1e0::dc32:ed49]:64580");
        assert_eq!(
            pick(&base_ula, &with_ula, prod),
            vec![
                "192.168.1.126:64580",
                "100.73.237.73:64580",
                "[2a01:e11:5403:7b30:c4d:ee20:5704:a68]:64580",
                "[fd7a:115c:a1e0::dc32:ed49]:64580",
            ]
        );
    }

    #[test]
    fn representative_buckets_protect_lan_and_tailscale_across_os_matrix() {
        let prod = DirectDialPolicy::default();

        // W1/W2: Windows TUN fake-IP default route + Tailscale + v6 + WSL/Hyper-V + LAN 192.168.
        let win = snap(
            Some("{99999999-9999-9999-9999-999999999999}"),
            vec![
                iface("{99999999-9999-9999-9999-999999999999}", &["198.18.0.1"]),
                iface(
                    "{11111111-1111-1111-1111-111111111111}",
                    &["192.168.1.10", "2001:db8:1::10"],
                ),
                iface("{22222222-2222-2222-2222-222222222222}", &["172.25.0.1"]),
                iface("{33333333-3333-3333-3333-333333333333}", &["172.17.0.1"]),
                iface("{44444444-4444-4444-4444-444444444444}", &["100.73.237.73"]),
            ],
        );
        let win_in = [
            "172.17.0.1:64580",
            "172.25.0.1:64580",
            "192.168.1.10:64580",
            "198.18.0.1:64580",
            "100.73.237.73:64580",
            "[2001:db8:1::10]:64580",
        ];
        assert_eq!(
            pick(&win_in, &win, prod),
            vec![
                "192.168.1.10:64580",
                "100.73.237.73:64580",
                "[2001:db8:1::10]:64580",
                "172.17.0.1:64580",
            ]
        );
        let mut win_stun = win_in.to_vec();
        win_stun.push("198.51.100.42:64580");
        assert_eq!(
            pick(&win_stun, &win, prod),
            vec![
                "198.51.100.42:64580",
                "192.168.1.10:64580",
                "100.73.237.73:64580",
                "[2001:db8:1::10]:64580",
            ]
        );

        // M3: macOS default = None + TS + 3 stable v6 + LAN.
        let mac_no_def = snap(
            None,
            vec![
                iface(
                    "en0",
                    &["192.168.1.126", "2001:db8::1", "2001:db8::2", "2001:db8::3"],
                ),
                iface("utun4", &["100.73.237.73"]),
            ],
        );
        assert_eq!(
            pick(
                &[
                    "100.73.237.73:64580",
                    "192.168.1.126:64580",
                    "[2001:db8::1]:64580",
                    "[2001:db8::2]:64580",
                    "[2001:db8::3]:64580",
                ],
                &mac_no_def,
                prod
            ),
            vec![
                "192.168.1.126:64580",
                "100.73.237.73:64580",
                "[2001:db8::1]:64580",
                "[2001:db8::2]:64580",
            ]
        );

        // L2/L3: Linux tun0 default (10.8.0.2) + TS + v6 + LAN -> all 4 survive.
        let linux_tun = snap(
            Some("tun0"),
            vec![
                iface("tun0", &["10.8.0.2"]),
                iface("eth0", &["192.168.1.10", "2001:db8::10"]),
                iface("tailscale0", &["100.73.237.73"]),
            ],
        );
        assert_eq!(
            pick(
                &[
                    "10.8.0.2:64580",
                    "100.73.237.73:64580",
                    "192.168.1.10:64580",
                    "[2001:db8::10]:64580",
                ],
                &linux_tun,
                prod
            ),
            vec![
                "192.168.1.10:64580",
                "100.73.237.73:64580",
                "[2001:db8::10]:64580",
                "10.8.0.2:64580",
            ]
        );

        // Astra: en1 with 4 stable v6 never starves en0 LAN; wg0 with 3x 10.x never starves TS.
        let multi_v6 = snap(
            Some("en0"),
            vec![
                iface("en0", &["192.168.1.10"]),
                iface(
                    "en1",
                    &["2001:db8::1", "2001:db8::2", "2001:db8::3", "2001:db8::4"],
                ),
            ],
        );
        assert_eq!(
            pick(
                &[
                    "[2001:db8::4]:64580",
                    "[2001:db8::1]:64580",
                    "[2001:db8::3]:64580",
                    "192.168.1.10:64580",
                    "[2001:db8::2]:64580",
                ],
                &multi_v6,
                prod
            ),
            vec![
                "192.168.1.10:64580",
                "[2001:db8::1]:64580",
                "[2001:db8::2]:64580",
                "[2001:db8::3]:64580",
            ]
        );
        let multi_wg = snap(
            Some("eth0"),
            vec![
                iface("wg0", &["10.200.0.1", "10.200.0.2", "10.200.0.3"]),
                iface("tailscale0", &["100.73.237.73"]),
            ],
        );
        assert_eq!(
            pick(
                &[
                    "10.200.0.3:64580",
                    "10.200.0.1:64580",
                    "10.200.0.2:64580",
                    "100.73.237.73:64580",
                ],
                &multi_wg,
                prod
            ),
            vec![
                "100.73.237.73:64580",
                "10.200.0.1:64580",
                "10.200.0.2:64580",
                "10.200.0.3:64580",
            ]
        );
    }

    #[test]
    fn generic_bridge_fallback_tier_fills_remaining_slots_after_primary() {
        let prod = DirectDialPolicy::default();

        // Sole br-lan (default = None or default = fake-IP utun0) falls back and stays alive.
        let br_none = snap(None, vec![iface("br-lan", &["192.168.1.1"])]);
        assert_eq!(
            pick(&["192.168.1.1:64580"], &br_none, prod),
            vec!["192.168.1.1:64580"]
        );

        let br_fake = snap(
            Some("utun0"),
            vec![
                iface("utun0", &["198.18.0.1"]),
                iface("br-lan", &["192.168.1.1"]),
            ],
        );
        assert_eq!(
            pick(&["198.18.0.1:64580", "192.168.1.1:64580"], &br_fake, prod),
            vec!["192.168.1.1:64580"]
        );

        // Sole bridge0 IPv6 keeps working.
        let br_v6 = snap(None, vec![iface("bridge0", &["fd00:1::1"])]);
        assert_eq!(
            pick(&["[fd00:1::1]:64580"], &br_v6, prod),
            vec!["[fd00:1::1]:64580"]
        );

        // Strictly virtual docker0 never falls back.
        let docker_only = snap(None, vec![iface("docker0", &["172.17.0.1"])]);
        assert!(pick(&["172.17.0.1:64580"], &docker_only, prod).is_empty());

        // Deprecated / SSRF / privileged port on br-lan never fall back.
        let br_bad = snap(
            None,
            vec![LocalInterfaceInfo {
                name: "br-lan".into(),
                addrs: vec![
                    addr_v6("2001:db8::d", true, false),
                    addr_ok("169.254.169.254"),
                    addr_ok("192.168.1.1"),
                ],
            }],
        );
        assert!(
            pick(
                &[
                    "[2001:db8::d]:64580",
                    "169.254.169.254:64580",
                    "192.168.1.1:443",
                ],
                &br_bad,
                prod
            )
            .is_empty()
        );

        // Genuine bridged LAN with fewer than 4 primary candidates fills remaining slots after primary.
        let br_and_ts = snap(
            Some("tailscale0"),
            vec![
                iface("tailscale0", &["100.80.1.2"]),
                iface("br-lan", &["192.168.5.10"]),
            ],
        );
        assert_eq!(
            pick(
                &["192.168.5.10:64580", "100.80.1.2:64580"],
                &br_and_ts,
                prod
            ),
            vec!["100.80.1.2:64580", "192.168.5.10:64580"]
        );

        // Real 10/8 default-route corporate LAN beats 192.168.64.1 macOS Virtualization bridge.
        let corp_10_vs_vm = snap(
            Some("en0"),
            vec![
                iface("en0", &["10.20.30.40"]),
                iface("bridge100", &["192.168.64.1"]),
            ],
        );
        assert_eq!(
            pick(
                &["10.20.30.40:64580", "192.168.64.1:64580"],
                &corp_10_vs_vm,
                prod
            ),
            vec!["10.20.30.40:64580", "192.168.64.1:64580"]
        );
        // With 4 primary candidates, 192.168.64.1 bridge is excluded completely.
        let corp_10_full = snap(
            Some("en0"),
            vec![
                iface("en0", &["10.20.30.40", "2001:db8:1::40"]),
                iface("utun4", &["100.73.237.73"]),
                iface("bridge100", &["192.168.64.1"]),
            ],
        );
        assert_eq!(
            pick(
                &[
                    "10.20.30.40:64580",
                    "100.73.237.73:64580",
                    "192.168.64.1:64580",
                    "81.57.16.17:46184",
                    "[2001:db8:1::40]:64580",
                ],
                &corp_10_full,
                prod
            ),
            vec![
                "81.57.16.17:46184",
                "10.20.30.40:64580",
                "100.73.237.73:64580",
                "[2001:db8:1::40]:64580",
            ]
        );

        // Default route named bridge0 or br-1234abcd is primary and ranks first.
        for default_name in ["bridge0", "br-1234abcd"] {
            assert!(is_virtual_local_iface(default_name));
            let s = snap(
                Some(default_name),
                vec![
                    iface(default_name, &["172.16.10.2"]),
                    iface("eth1", &["192.168.10.5"]),
                    iface("tailscale0", &["100.80.1.2"]),
                ],
            );
            assert_eq!(
                pick(
                    &[
                        "192.168.10.5:64580",
                        "100.80.1.2:64580",
                        "172.16.10.2:64580"
                    ],
                    &s,
                    prod
                ),
                vec![
                    "172.16.10.2:64580",
                    "100.80.1.2:64580",
                    "192.168.10.5:64580",
                ]
            );
        }
    }

    #[test]
    fn linux_and_apple_virtual_ifaces_and_shared_ip_exemption() {
        let excluded = [
            "docker0",
            "br-1234abcd",
            "virbr0",
            "veth99aa",
            "cni0",
            "flannel.1",
            "podman0",
            "cilium_host",
            "lxcbr0",
            "lxdbr0",
            "incusbr0",
            "vmnet8",
            "vmenet0",
            "vboxnet0",
            "awdl0",
            "AWDL0",
            "llw0",
            "anpi0",
            "ap1",
            "AP2",
            "gif0",
            "stf0",
        ];
        for name in excluded {
            assert!(is_virtual_local_iface(name), "expected '{name}' virtual");
        }
        let kept = [
            "eth0",
            "wlan0",
            "wg0",
            "tailscale0",
            "tun0",
            "zt0",
            "utun4",
            "lo",
            "lo0",
            "ap",
            "apple0",
            "en0",
        ];
        for name in kept {
            assert!(
                !is_virtual_local_iface(name),
                "expected '{name}' non-virtual"
            );
        }
        let s = snap(
            Some("en0"),
            vec![
                iface("bridge100", &["192.168.50.10", "192.168.60.10"]),
                iface("en0", &["192.168.50.10"]),
                iface("en1", &["192.168.60.10"]),
                iface("docker0", &["172.17.0.1"]),
            ],
        );
        assert_eq!(
            pick(
                &[
                    "172.17.0.1:64580",
                    "192.168.50.10:64580",
                    "192.168.60.10:64580"
                ],
                &s,
                DirectDialPolicy::default()
            ),
            vec!["192.168.50.10:64580", "192.168.60.10:64580"]
        );
    }

    #[test]
    fn ipv6_flags_down_ifaces_and_special_non_global_ranges() {
        let prod = DirectDialPolicy::default();

        // Deprecated/tentative/duplicated dropped; temporary-only host still publishes in pass 2.
        let flags_snap = snap(
            Some("en0"),
            vec![LocalInterfaceInfo {
                name: "en0".into(),
                addrs: vec![
                    addr_v6("2001:db8::d", true, false),
                    addr_v6("2001:db8::e", true, false),
                    addr_v6("2001:db8::f", true, false),
                    addr_v6("2001:db8::7", false, true),
                ],
            }],
        );
        assert_eq!(
            pick(
                &[
                    "[2001:db8::d]:64580",
                    "[2001:db8::e]:64580",
                    "[2001:db8::f]:64580",
                    "[2001:db8::7]:64580",
                ],
                &flags_snap,
                prod
            ),
            vec!["[2001:db8::7]:64580"]
        );

        // Dual-NIC: default stable v6 beats secondary; deprecated-on-default + stable-on-en1 kept.
        let dual = snap(
            Some("en0"),
            vec![
                LocalInterfaceInfo {
                    name: "en0".into(),
                    addrs: vec![
                        addr_ok("192.168.1.126"),
                        addr_ok("2001:db8:2::1"),
                        addr_v6("2001:db8:1::9", true, false),
                        addr_v6("2001:db8:0::1", false, true),
                    ],
                },
                iface("en1", &["2001:db8:1::1", "2001:db8:1::9"]),
                iface("utun4", &["100.73.237.73"]),
            ],
        );
        assert_eq!(
            pick(
                &[
                    "[2001:db8:0::1]:64580",
                    "[2001:db8:1::1]:64580",
                    "[2001:db8:1::9]:64580",
                    "[2001:db8:2::1]:64580",
                    "100.73.237.73:64580",
                    "192.168.1.126:64580",
                ],
                &dual,
                prod
            ),
            vec![
                "192.168.1.126:64580",
                "100.73.237.73:64580",
                "[2001:db8:2::1]:64580",
                "[2001:db8:1::1]:64580",
            ]
        );

        // DOWN interface (unusable = true) is rejected instead of falling through as STUN.
        let down_snap = snap(
            Some("en0"),
            vec![
                iface("en0", &["192.168.1.10"]),
                LocalInterfaceInfo {
                    name: "en1".into(),
                    addrs: vec![
                        addr_v4("198.51.100.5", true),
                        addr_v6("2001:db8::5", true, false),
                    ],
                },
            ],
        );
        assert_eq!(
            pick(
                &[
                    "198.51.100.5:64580",
                    "[2001:db8::5]:64580",
                    "192.168.1.10:64580"
                ],
                &down_snap,
                prod
            ),
            vec!["192.168.1.10:64580"]
        );

        // Special non-global ranges (CLAT46 192.0.0.0/24, 6to4 192.88.99.0/24, non-2000::/3 100::/64)
        // fall into OtherLocal and never outrank LAN.
        let special = snap(Some("en0"), vec![iface("en0", &["192.168.1.10"])]);
        assert_eq!(
            pick(
                &[
                    "192.0.0.2:64580",
                    "192.88.99.1:64580",
                    "[100::1]:64580",
                    "192.168.1.10:64580"
                ],
                &special,
                prod
            ),
            vec![
                "192.168.1.10:64580",
                "192.0.0.2:64580",
                "192.88.99.1:64580",
                "[100::1]:64580",
            ]
        );
    }

    #[test]
    fn empty_snapshot_scan_budget_ssrf_and_loopback() {
        let prod = DirectDialPolicy::default();

        // Empty snapshot still prioritizes PublicV4 -> LanV4 -> CgnatV4 -> StablePublicV6.
        assert_eq!(
            pick(
                &[
                    "10.1.2.3:64580",
                    "100.73.237.73:64580",
                    "[fd7a:115c:a1e0::1]:64580",
                    "[2001:db8::99]:64580",
                    "198.51.100.10:64580",
                ],
                &LocalInterfaceSnapshot::default(),
                prod
            ),
            vec![
                "198.51.100.10:64580",
                "10.1.2.3:64580",
                "100.73.237.73:64580",
                "[2001:db8::99]:64580",
            ]
        );

        // >64 strictly virtual interfaces and >64 generic bridges never exhaust the scan budget.
        let mut vmnet_ifaces: Vec<LocalInterfaceInfo> = (0..70u8)
            .map(|i| iface(&format!("vmnet{i}"), &[&format!("10.50.{i}.1")]))
            .collect();
        vmnet_ifaces.push(iface("en0", &["192.168.1.126"]));
        vmnet_ifaces.push(iface("utun4", &["100.73.237.73"]));
        let vmnet_snap = snap(Some("en0"), vmnet_ifaces);
        let mut budget_in: Vec<SocketAddr> = (0..70u8)
            .map(|i| sa(&format!("10.50.{i}.1:64580")))
            .collect();
        budget_in.extend([sa("192.168.1.126:64580"), sa("100.73.237.73:64580")]);
        assert_eq!(
            select_published_direct_addrs(&budget_in, &vmnet_snap, prod),
            vec![sa("192.168.1.126:64580"), sa("100.73.237.73:64580")]
        );
        let mut bridge_ifaces: Vec<LocalInterfaceInfo> = (0..70u8)
            .map(|i| iface(&format!("bridge{}", 100 + i), &[&format!("10.50.{i}.1")]))
            .collect();
        bridge_ifaces.push(iface("en0", &["192.168.1.126"]));
        bridge_ifaces.push(iface("utun4", &["100.73.237.73"]));
        let bridge_snap = snap(Some("en0"), bridge_ifaces);
        assert_eq!(
            select_published_direct_addrs(&budget_in, &bridge_snap, prod),
            vec![
                sa("192.168.1.126:64580"),
                sa("100.73.237.73:64580"),
                sa("10.50.0.1:64580"),
                sa("10.50.1.1:64580"),
            ]
        );
        let mut dup_in = vec![sa("198.51.100.1:64580"); 70];
        dup_in.push(sa("192.168.1.126:64580"));
        assert_eq!(
            select_published_direct_addrs(&dup_in, &bridge_snap, prod),
            vec![sa("198.51.100.1:64580"), sa("192.168.1.126:64580")]
        );

        // SSRF / bogon / fake-IP / metadata / privileged port rejected even past 64 bad entries.
        let mut ssrf_in = vec![
            "198.18.0.1:64580",
            "169.254.169.254:64580",
            "100.100.100.200:64580",
            "[fe80::1]:64580",
            "192.168.1.126:443",
        ];
        ssrf_in.extend(std::iter::repeat_n("198.18.0.1:64580", 64));
        ssrf_in.push("192.168.1.126:64580");
        assert_eq!(
            pick(
                &ssrf_in,
                &snap(Some("en0"), vec![iface("en0", &["192.168.1.126"])]),
                prod
            ),
            vec!["192.168.1.126:64580"]
        );

        // Loopback strictly gated by policy and ranked last.
        let lo_snap = snap(
            Some("en0"),
            vec![
                iface("lo0", &["127.0.0.1"]),
                iface("lo", &["::1"]),
                iface("en0", &["192.168.1.126"]),
                iface("utun4", &["100.73.237.73"]),
            ],
        );
        let lo_in = [
            "127.0.0.1:64580",
            "[::1]:64580",
            "100.73.237.73:64580",
            "192.168.1.126:64580",
        ];
        assert_eq!(
            pick(&lo_in, &lo_snap, prod),
            vec!["192.168.1.126:64580", "100.73.237.73:64580"]
        );
        assert_eq!(
            pick(
                &lo_in,
                &lo_snap,
                DirectDialPolicy {
                    allow_loopback: true
                }
            ),
            vec![
                "192.168.1.126:64580",
                "100.73.237.73:64580",
                "127.0.0.1:64580",
                "[::1]:64580",
            ]
        );
    }

    #[test]
    fn from_netwatch_captures_up_interfaces_and_default_route() {
        let state = netwatch::interfaces::State::fake();
        let snap = LocalInterfaceSnapshot::from_netwatch(&state);
        assert_eq!(snap.default_route_interface.as_deref(), Some("wifi0"));
        assert_eq!(snap.interfaces.len(), 1);
        assert_eq!(snap.interfaces[0].name, "wifi0");
        assert!(snap.interfaces[0].addrs.contains(&addr_ok("192.168.0.189")));
    }

    #[tokio::test]
    async fn capture_interface_snapshot_works_on_current_thread() {
        let snap = capture_interface_snapshot_with_timeout(INTERFACE_CAPTURE_TIMEOUT)
            .await
            .expect("live OS interface snapshot must complete within timeout");
        assert!(!snap.interfaces.is_empty());
        assert!(snap.interfaces.iter().all(|i| !i.name.is_empty()));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn capture_interface_snapshot_works_on_multi_thread() {
        let snap = capture_interface_snapshot_with_timeout(INTERFACE_CAPTURE_TIMEOUT)
            .await
            .expect("live OS interface snapshot must complete within timeout");
        assert!(!snap.interfaces.is_empty());
        assert!(snap.interfaces.iter().all(|i| !i.name.is_empty()));
    }

    #[cfg(not(target_os = "windows"))]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn slow_or_wedged_interface_capture_times_out_and_falls_back_to_raw_addrs() {
        use std::sync::{Condvar, Mutex};

        let gate = Arc::new(tokio::sync::Semaphore::new(1));

        // 1. Hung async netlink stream is bounded and cancels cleanly inside `handle.block_on`.
        let t0 = std::time::Instant::now();
        let timed_out = run_blocking_capture_with_timeout(
            gate.clone(),
            Duration::from_millis(40),
            std::future::pending::<LocalInterfaceSnapshot>,
        )
        .await;
        assert_eq!(timed_out, None);
        assert!(
            t0.elapsed() < Duration::from_millis(400),
            "hung async capture exceeded timeout bound: {:?}",
            t0.elapsed()
        );

        // Fallback to empty snapshot still publishes validated raw addresses.
        let prod = DirectDialPolicy::default();
        assert_eq!(
            pick(
                &["192.168.1.20:64580", "100.73.237.73:64580"],
                &timed_out.unwrap_or_default(),
                prod
            ),
            vec!["192.168.1.20:64580", "100.73.237.73:64580"]
        );

        // 2. Wedged synchronous syscall inside `spawn_blocking` still bounds the caller.
        let stall = Arc::new((Mutex::new(false), Condvar::new()));
        let stall_worker = stall.clone();
        let t1 = std::time::Instant::now();
        let wedged = run_blocking_capture_with_timeout(
            Arc::new(tokio::sync::Semaphore::new(1)),
            Duration::from_millis(40),
            move || {
                let (lock, cvar) = &*stall_worker;
                let mut released = lock.lock().unwrap();
                while !*released {
                    let (guard, timeout_res) =
                        cvar.wait_timeout(released, Duration::from_secs(2)).unwrap();
                    released = guard;
                    if timeout_res.timed_out() {
                        break;
                    }
                }
                async { LocalInterfaceSnapshot::default() }
            },
        )
        .await;
        let elapsed = t1.elapsed();
        {
            let (lock, cvar) = &*stall;
            *lock.lock().unwrap() = true;
            cvar.notify_all();
        }
        assert_eq!(wedged, None);
        assert!(
            elapsed < Duration::from_millis(400),
            "wedged blocking capture exceeded timeout bound: {elapsed:?}"
        );

        // 3. Aborting an in-flight capture immediately cancels the inner future inside
        //    `handle.block_on` via `CancelOnDrop` so the blocking thread exits cleanly.
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel::<()>();
        let (dropped_tx, dropped_rx) = tokio::sync::oneshot::channel::<()>();
        struct DropSignal(Option<tokio::sync::oneshot::Sender<()>>);
        impl Drop for DropSignal {
            fn drop(&mut self) {
                if let Some(tx) = self.0.take() {
                    let _ = tx.send(());
                }
            }
        }
        let task = tokio::spawn(run_blocking_capture_with_timeout(
            Arc::new(tokio::sync::Semaphore::new(1)),
            Duration::from_secs(30),
            move || async move {
                let _sig = DropSignal(Some(dropped_tx));
                let _ = entered_tx.send(());
                std::future::pending::<LocalInterfaceSnapshot>().await
            },
        ));
        tokio::time::timeout(Duration::from_secs(1), entered_rx)
            .await
            .expect("capture future should start")
            .unwrap();
        let t2 = std::time::Instant::now();
        task.abort();
        tokio::time::timeout(Duration::from_millis(500), dropped_rx)
            .await
            .expect("aborting capture task must cancel inner netwatch future promptly")
            .unwrap();
        assert!(
            t2.elapsed() < Duration::from_millis(500),
            "abort cancellation took too long: {:?}",
            t2.elapsed()
        );
    }

    #[cfg(not(target_os = "windows"))]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn single_flight_capture_gate_prevents_blocking_thread_accumulation_and_resumes() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::{Condvar, Mutex};

        let gate = Arc::new(tokio::sync::Semaphore::new(1));
        let stall = Arc::new((Mutex::new(false), Condvar::new()));
        let active = Arc::new(AtomicUsize::new(0));
        let max_active = Arc::new(AtomicUsize::new(0));
        let started = Arc::new(AtomicUsize::new(0));

        let record_entry = |active: &AtomicUsize, max_active: &AtomicUsize, started: &AtomicUsize| {
            started.fetch_add(1, Ordering::SeqCst);
            let now = active.fetch_add(1, Ordering::SeqCst) + 1;
            max_active.fetch_max(now, Ordering::SeqCst);
        };

        // 1. First capture wedges synchronously past timeout while holding the single-flight permit.
        let stall1 = stall.clone();
        let active1 = active.clone();
        let max1 = max_active.clone();
        let started1 = started.clone();
        let res1 = run_blocking_capture_with_timeout(
            gate.clone(),
            Duration::from_millis(30),
            move || {
                record_entry(&active1, &max1, &started1);
                let (lock, cvar) = &*stall1;
                let mut released = lock.lock().unwrap();
                while !*released {
                    let (guard, timeout_res) =
                        cvar.wait_timeout(released, Duration::from_secs(5)).unwrap();
                    released = guard;
                    if timeout_res.timed_out() {
                        break;
                    }
                }
                active1.fetch_sub(1, Ordering::SeqCst);
                async { LocalInterfaceSnapshot::default() }
            },
        )
        .await;
        assert_eq!(res1, None);
        assert_eq!(started.load(Ordering::SeqCst), 1);
        assert_eq!(active.load(Ordering::SeqCst), 1);
        assert_eq!(max_active.load(Ordering::SeqCst), 1);

        // 2. Repeated sequential and concurrent timed-out retries must NOT spawn extra OS reads.
        for _ in 0..3 {
            let active_i = active.clone();
            let max_i = max_active.clone();
            let started_i = started.clone();
            let res = run_blocking_capture_with_timeout(
                gate.clone(),
                Duration::from_millis(20),
                move || {
                    record_entry(&active_i, &max_i, &started_i);
                    active_i.fetch_sub(1, Ordering::SeqCst);
                    async { LocalInterfaceSnapshot::default() }
                },
            )
            .await;
            assert_eq!(res, None);
        }
        let (c1, c2) = tokio::join!(
            run_blocking_capture_with_timeout(gate.clone(), Duration::from_millis(20), {
                let active_i = active.clone();
                let max_i = max_active.clone();
                let started_i = started.clone();
                move || {
                    record_entry(&active_i, &max_i, &started_i);
                    active_i.fetch_sub(1, Ordering::SeqCst);
                    async { LocalInterfaceSnapshot::default() }
                }
            }),
            run_blocking_capture_with_timeout(gate.clone(), Duration::from_millis(20), {
                let active_i = active.clone();
                let max_i = max_active.clone();
                let started_i = started.clone();
                move || {
                    record_entry(&active_i, &max_i, &started_i);
                    active_i.fetch_sub(1, Ordering::SeqCst);
                    async { LocalInterfaceSnapshot::default() }
                }
            })
        );
        assert_eq!(c1, None);
        assert_eq!(c2, None);
        assert_eq!(
            started.load(Ordering::SeqCst),
            1,
            "retries while wedged must not spawn additional blocking OS reads"
        );
        assert_eq!(max_active.load(Ordering::SeqCst), 1);

        // 3. Once the stall clears, the permit releases and subsequent refreshes succeed.
        {
            let (lock, cvar) = &*stall;
            *lock.lock().unwrap() = true;
            cvar.notify_all();
        }
        let active_ok = active.clone();
        let max_ok = max_active.clone();
        let started_ok = started.clone();
        let resumed =
            run_blocking_capture_with_timeout(gate.clone(), Duration::from_secs(1), move || {
                record_entry(&active_ok, &max_ok, &started_ok);
                active_ok.fetch_sub(1, Ordering::SeqCst);
                async { snap(Some("en0"), vec![iface("en0", &["192.168.1.126"])]) }
            })
            .await;
        let resumed = resumed.expect("refresh must resume once the OS stall clears");
        assert_eq!(resumed.default_route_interface.as_deref(), Some("en0"));
        assert_eq!(started.load(Ordering::SeqCst), 2);
        assert_eq!(active.load(Ordering::SeqCst), 0);
        assert_eq!(max_active.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn sole_bridge_lan_v4_beats_duplicate_temporary_v6_without_displacing_primary_lan() {
        let prod = DirectDialPolicy::default();

        // 1. IPv6-only en0 (1 stable + 3 temporary) + br-lan sole LAN IPv4 -> keeps br-lan ahead of temp v6.
        let v6_plus_br = snap(
            Some("en0"),
            vec![
                LocalInterfaceInfo {
                    name: "en0".into(),
                    addrs: vec![
                        addr_ok("2001:db8:1::10"),
                        addr_v6("2001:db8:1::a1", false, true),
                        addr_v6("2001:db8:1::a2", false, true),
                        addr_v6("2001:db8:1::a3", false, true),
                    ],
                },
                iface("br-lan", &["192.168.1.20"]),
            ],
        );
        assert_eq!(
            pick(
                &[
                    "[2001:db8:1::10]:64580",
                    "[2001:db8:1::a1]:64580",
                    "[2001:db8:1::a2]:64580",
                    "[2001:db8:1::a3]:64580",
                    "192.168.1.20:64580",
                ],
                &v6_plus_br,
                prod
            ),
            vec![
                "[2001:db8:1::10]:64580",
                "192.168.1.20:64580",
                "[2001:db8:1::a1]:64580",
                "[2001:db8:1::a2]:64580",
            ]
        );

        // 2. IPv6-only en0 (4 temporary, 0 stable) + br-lan -> keeps br-lan ahead of temp v6.
        let only_temp_v6 = snap(
            Some("en0"),
            vec![
                LocalInterfaceInfo {
                    name: "en0".into(),
                    addrs: vec![
                        addr_v6("2001:db8:1::a1", false, true),
                        addr_v6("2001:db8:1::a2", false, true),
                        addr_v6("2001:db8:1::a3", false, true),
                        addr_v6("2001:db8:1::a4", false, true),
                    ],
                },
                iface("br-lan", &["192.168.1.20"]),
            ],
        );
        assert_eq!(
            pick(
                &[
                    "[2001:db8:1::a1]:64580",
                    "[2001:db8:1::a2]:64580",
                    "[2001:db8:1::a3]:64580",
                    "[2001:db8:1::a4]:64580",
                    "192.168.1.20:64580",
                ],
                &only_temp_v6,
                prod
            ),
            vec![
                "192.168.1.20:64580",
                "[2001:db8:1::a1]:64580",
                "[2001:db8:1::a2]:64580",
                "[2001:db8:1::a3]:64580",
            ]
        );

        // 3. When both br-lan (host IP) and VM bridge100 (.1) exist, only br-lan gets the single slot.
        let mut with_vm_bridge = v6_plus_br.clone();
        with_vm_bridge
            .interfaces
            .push(iface("bridge100", &["192.168.64.1"]));
        assert_eq!(
            pick(
                &[
                    "[2001:db8:1::10]:64580",
                    "[2001:db8:1::a1]:64580",
                    "[2001:db8:1::a2]:64580",
                    "[2001:db8:1::a3]:64580",
                    "192.168.1.20:64580",
                    "192.168.64.1:64580",
                ],
                &with_vm_bridge,
                prod
            ),
            vec![
                "[2001:db8:1::10]:64580",
                "192.168.1.20:64580",
                "[2001:db8:1::a1]:64580",
                "[2001:db8:1::a2]:64580",
            ]
        );

        // 4. Dual-stack en0 WITH primary LAN IPv4 never promotes bridge100 ahead of temp v6.
        let dual_stack_en0 = snap(
            Some("en0"),
            vec![
                LocalInterfaceInfo {
                    name: "en0".into(),
                    addrs: vec![
                        addr_ok("192.168.1.126"),
                        addr_v6("2001:db8:1::a1", false, true),
                        addr_v6("2001:db8:1::a2", false, true),
                        addr_v6("2001:db8:1::a3", false, true),
                    ],
                },
                iface("bridge100", &["192.168.64.1"]),
            ],
        );
        assert_eq!(
            pick(
                &[
                    "192.168.1.126:64580",
                    "192.168.64.1:64580",
                    "[2001:db8:1::a1]:64580",
                    "[2001:db8:1::a2]:64580",
                    "[2001:db8:1::a3]:64580",
                ],
                &dual_stack_en0,
                prod
            ),
            vec![
                "192.168.1.126:64580",
                "[2001:db8:1::a1]:64580",
                "[2001:db8:1::a2]:64580",
                "[2001:db8:1::a3]:64580",
            ]
        );

        // 5. Fallback bridge never displaces 4 stable public IPv6s or promotes strictly-virtual docker0.
        let four_stable_v6 = snap(
            Some("en0"),
            vec![
                iface(
                    "en0",
                    &[
                        "2001:db8:1::1",
                        "2001:db8:1::2",
                        "2001:db8:1::3",
                        "2001:db8:1::4",
                    ],
                ),
                iface("br-lan", &["192.168.1.20"]),
            ],
        );
        assert_eq!(
            pick(
                &[
                    "[2001:db8:1::1]:64580",
                    "[2001:db8:1::2]:64580",
                    "[2001:db8:1::3]:64580",
                    "[2001:db8:1::4]:64580",
                    "192.168.1.20:64580",
                ],
                &four_stable_v6,
                prod
            ),
            vec![
                "[2001:db8:1::1]:64580",
                "[2001:db8:1::2]:64580",
                "[2001:db8:1::3]:64580",
                "[2001:db8:1::4]:64580",
            ]
        );

        let docker_vs_temp_v6 = snap(
            Some("en0"),
            vec![
                LocalInterfaceInfo {
                    name: "en0".into(),
                    addrs: vec![
                        addr_ok("2001:db8:1::10"),
                        addr_v6("2001:db8:1::a1", false, true),
                        addr_v6("2001:db8:1::a2", false, true),
                        addr_v6("2001:db8:1::a3", false, true),
                    ],
                },
                iface("docker0", &["172.17.0.1"]),
            ],
        );
        assert_eq!(
            pick(
                &[
                    "[2001:db8:1::10]:64580",
                    "[2001:db8:1::a1]:64580",
                    "[2001:db8:1::a2]:64580",
                    "[2001:db8:1::a3]:64580",
                    "172.17.0.1:64580",
                ],
                &docker_vs_temp_v6,
                prod
            ),
            vec![
                "[2001:db8:1::10]:64580",
                "[2001:db8:1::a1]:64580",
                "[2001:db8:1::a2]:64580",
                "[2001:db8:1::a3]:64580",
            ]
        );
    }

    #[test]
    fn windows_non_default_dot_one_gateways_rank_after_real_lan_hosts() {
        let prod = DirectDialPolicy::default();
        for real_lan in ["192.168.178.20", "10.0.0.5", "172.16.5.20"] {
            let s = snap(
                Some("{99999999-9999-9999-9999-999999999999}"),
                vec![
                    iface("{99999999-9999-9999-9999-999999999999}", &["198.18.0.1"]),
                    iface(
                        "{11111111-1111-1111-1111-111111111111}",
                        &[real_lan, "2001:db8::2"],
                    ),
                    iface("{22222222-2222-2222-2222-222222222222}", &["192.168.56.1"]),
                    iface("{33333333-3333-3333-3333-333333333333}", &["192.168.80.1"]),
                    iface("{44444444-4444-4444-4444-444444444444}", &["100.73.237.73"]),
                ],
            );
            let lan_sock = format!("{real_lan}:64580");
            assert_eq!(
                pick(
                    &[
                        "192.168.56.1:64580",
                        "192.168.80.1:64580",
                        &lan_sock,
                        "100.73.237.73:64580",
                        "[2001:db8::2]:64580",
                        "198.18.0.1:64580",
                    ],
                    &s,
                    prod
                ),
                vec![
                    lan_sock,
                    "100.73.237.73:64580".to_string(),
                    "[2001:db8::2]:64580".to_string(),
                    "192.168.56.1:64580".to_string(),
                ]
            );
        }

        // VirtualBox 192.168.56.1 + port-mapped public IPv4 still keeps real LAN ahead of `.1`.
        let vbox_snap = snap(
            Some("{99999999-9999-9999-9999-999999999999}"),
            vec![
                iface("{99999999-9999-9999-9999-999999999999}", &["198.18.0.1"]),
                iface(
                    "{11111111-1111-1111-1111-111111111111}",
                    &["172.16.5.20", "2001:db8::2"],
                ),
                iface("{22222222-2222-2222-2222-222222222222}", &["192.168.56.1"]),
                iface("{44444444-4444-4444-4444-444444444444}", &["100.73.237.73"]),
            ],
        );
        assert_eq!(
            pick(
                &[
                    "192.168.56.1:64580",
                    "172.16.5.20:64580",
                    "100.73.237.73:64580",
                    "[2001:db8::2]:64580",
                    "81.57.16.17:46184",
                ],
                &vbox_snap,
                prod
            ),
            vec![
                "81.57.16.17:46184",
                "172.16.5.20:64580",
                "100.73.237.73:64580",
                "[2001:db8::2]:64580",
            ]
        );

        // If this host itself is a `.1` router with no other LAN address, it stays in LanV4.
        let router_snap = snap(None, vec![iface("eth0", &["192.168.1.1"])]);
        assert_eq!(
            pick(&["192.168.1.1:64580"], &router_snap, prod),
            vec!["192.168.1.1:64580"]
        );
    }

    #[test]
    fn shared_ip_between_en0_and_wg0_stays_in_primary_bucket_regardless_of_order() {
        let prod = DirectDialPolicy::default();
        let expected = vec![
            "81.57.16.17:46184",
            "192.168.1.2:64580",
            "100.80.1.2:64580",
            "[2a01:1234::2]:64580",
        ];
        let input = [
            "10.5.0.2:64580",
            "100.80.1.2:64580",
            "192.168.1.2:64580",
            "81.57.16.17:46184",
            "[2a01:1234::2]:64580",
        ];
        let without_wg = snap(
            Some("en0"),
            vec![
                iface("en0", &["192.168.1.2", "2a01:1234::2"]),
                iface("en1", &["10.5.0.2"]),
                iface("tailscale0", &["100.80.1.2"]),
            ],
        );
        let en0_then_wg = snap(
            Some("en0"),
            vec![
                iface("en0", &["192.168.1.2", "2a01:1234::2"]),
                iface("wg0", &["192.168.1.2"]),
                iface("en1", &["10.5.0.2"]),
                iface("tailscale0", &["100.80.1.2"]),
            ],
        );
        let wg_then_en0 = snap(
            Some("en0"),
            vec![
                iface("wg0", &["192.168.1.2"]),
                iface("en0", &["192.168.1.2", "2a01:1234::2"]),
                iface("en1", &["10.5.0.2"]),
                iface("tailscale0", &["100.80.1.2"]),
            ],
        );
        for s in [&without_wg, &en0_then_wg, &wg_then_en0] {
            assert_eq!(pick(&input, s, prod), expected);
        }

        // Shared public IPv4 stays in PublicV4 (not demoted to OverlayOtherV4).
        let shared_pub = snap(
            Some("en0"),
            vec![
                iface("wg0", &["198.51.100.7"]),
                iface("en0", &["198.51.100.7", "192.168.1.2"]),
                iface("tailscale0", &["100.80.1.2"]),
                iface("en1", &["2a01:1234::2"]),
            ],
        );
        assert_eq!(
            pick(
                &[
                    "198.51.100.7:64580",
                    "192.168.1.2:64580",
                    "100.80.1.2:64580",
                    "[2a01:1234::2]:64580",
                ],
                &shared_pub,
                prod
            ),
            vec![
                "198.51.100.7:64580",
                "192.168.1.2:64580",
                "100.80.1.2:64580",
                "[2a01:1234::2]:64580",
            ]
        );
    }
}
