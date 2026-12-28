// stillfail: the default route and the home router come from the routing table (`GetBestRoute2`),
// a lookup in the local stack that sends nothing, and interfaces from netdev built without its
// `gateway` feature. That feature resolves every gateway's MAC with `SendARP` on each enumeration,
// which makes tcpip.sys reset the gateway's neighbor entry (Reachable -> Unreachable/Incomplete,
// ETW TCPIP 1592 "Reset and resolve API") and ARP for it again: the machine drops its outbound
// packets to the gateway meanwhile, and every endpoint's netmon enumerates on each change. Nothing
// here reads a gateway's MAC, so `SendARP` is not linked at all. (WMI/COM `Win32_IP4RouteTable`,
// upstream's way, hangs for minutes under WMI pressure.)

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use tracing::warn;
use windows::Win32::{
    Foundation::NO_ERROR,
    NetworkManagement::IpHelper::{GetBestRoute2, MIB_IPFORWARD_ROW2},
    Networking::WinSock::{AF_INET, AF_INET6, SOCKADDR_INET},
};

use super::{DefaultRouteDetails, HomeRouter};
pub(super) use super::netdev_impl::get_state;

/// Where the default route's lookups go: public addresses, so the route chosen is the one to the
/// Internet. `GetBestRoute2` only consults the routing table; nothing is sent to them.
const PROBE_V4: Ipv4Addr = Ipv4Addr::new(8, 8, 8, 8);
const PROBE_V6: Ipv6Addr = Ipv6Addr::new(0x2001, 0x4860, 0x4860, 0, 0, 0, 0, 0x8888);

/// The route the stack would take to the Internet over IPv4, else IPv6.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct BestRoute {
    /// The interface's index (`IP_ADAPTER_ADDRESSES::IfIndex`, netdev's `Interface::index`).
    pub(super) index: u32,
    /// The next hop; none for an on-link route (a VPN's or point-to-point adapter's).
    pub(super) gateway: Option<IpAddr>,
    /// The source address the stack would pick on it.
    pub(super) source: Option<IpAddr>,
}

fn sockaddr(ip: IpAddr) -> SOCKADDR_INET {
    let mut addr = SOCKADDR_INET::default();
    match ip {
        IpAddr::V4(v4) => {
            addr.Ipv4.sin_family = AF_INET;
            addr.Ipv4.sin_addr.S_un.S_addr = u32::from_ne_bytes(v4.octets());
        }
        IpAddr::V6(v6) => {
            addr.Ipv6.sin6_family = AF_INET6;
            addr.Ipv6.sin6_addr.u.Byte = v6.octets();
        }
    }
    addr
}

fn ip_of(addr: &SOCKADDR_INET) -> Option<IpAddr> {
    // SAFETY: every member of the union starts with the family, which says which one is set.
    unsafe {
        if addr.si_family == AF_INET {
            Some(IpAddr::V4(Ipv4Addr::from(
                addr.Ipv4.sin_addr.S_un.S_addr.to_ne_bytes(),
            )))
        } else if addr.si_family == AF_INET6 {
            Some(IpAddr::V6(Ipv6Addr::from(addr.Ipv6.sin6_addr.u.Byte)))
        } else {
            None
        }
    }
}

fn best_route_to(dest: IpAddr) -> Option<BestRoute> {
    let dest = sockaddr(dest);
    let mut row = MIB_IPFORWARD_ROW2::default();
    let mut source = SOCKADDR_INET::default();
    // SAFETY: every pointer is to a live local of the type the call takes.
    let result = unsafe { GetBestRoute2(None, 0, None, &dest, 0, &mut row, &mut source) };
    if result != NO_ERROR {
        return None;
    }
    Some(BestRoute {
        index: row.InterfaceIndex,
        gateway: ip_of(&row.NextHop).filter(|ip| !ip.is_unspecified()),
        source: ip_of(&source).filter(|ip| !ip.is_unspecified()),
    })
}

/// The route to the Internet, IPv4's where there is one.
pub(super) fn best_route() -> Option<BestRoute> {
    best_route_to(IpAddr::V4(PROBE_V4)).or_else(|| best_route_to(IpAddr::V6(PROBE_V6)))
}

/// The name (adapter GUID, as `State.interfaces` keys it) of the interface at `index`.
pub(super) fn name_of(ifaces: &[netdev::Interface], index: u32) -> Option<String> {
    ifaces
        .iter()
        .find(|iface| iface.index == index)
        .map(|iface| iface.name.clone())
}

fn get_default_route() -> Option<DefaultRouteDetails> {
    let route = best_route()?;
    let interface_name = name_of(&netdev::interface::get_interfaces(), route.index)?;
    Some(DefaultRouteDetails { interface_name })
}

pub async fn default_route() -> Option<DefaultRouteDetails> {
    match tokio::task::spawn_blocking(get_default_route).await {
        Ok(route) => route,
        Err(err) => {
            warn!("default route task panicked: {:#?}", err);
            None
        }
    }
}

pub(super) fn home_router() -> Option<HomeRouter> {
    // A route with a next hop, IPv4's first: an on-link default (a VPN's) has no router to ask.
    let v4 = best_route_to(IpAddr::V4(PROBE_V4));
    let v6 = best_route_to(IpAddr::V6(PROBE_V6));
    let route = v4.filter(|r| r.gateway.is_some()).or(v6.filter(|r| r.gateway.is_some()))?;
    Some(HomeRouter {
        gateway: route.gateway?,
        my_ip: route.source,
    })
}
