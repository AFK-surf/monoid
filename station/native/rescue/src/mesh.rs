//! Outbound-only iroh mesh server for `stillfail/rescue/1`.
//! Zero listening TCP ports; authenticates every incoming connection offline via `TrustStore`.

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use iroh::endpoint::presets::Minimal;
use iroh::{Endpoint, RelayMap, RelayMode, RelayUrl, SecretKey};
use tokio::sync::watch;

use crate::audit::{AuditEntry, AuditLog};
use crate::ops::{OpsContext, dispatch};
use crate::proto::{RESCUE_ALPN, read_request, write_response};
use crate::trust::{Admission, TrustStore};

const MAX_CONCURRENT_STREAMS_PER_CONN: usize = 8;
const STREAM_IO_TIMEOUT: Duration = Duration::from_secs(620);
const TRIM_INTERVAL: Duration = Duration::from_secs(60);

pub struct MeshConfig {
    pub secret_key: SecretKey,
    pub bind_addr: Option<SocketAddr>,
    pub disable_relays: bool,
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

fn build_relay_mode(trust: &TrustStore, disable_relays: bool) -> RelayMode {
    if disable_relays {
        return RelayMode::Disabled;
    }
    if let Some(snap) = trust.snapshot() {
        let urls: Vec<RelayUrl> = snap
            .effective_relays()
            .into_iter()
            .filter_map(|u| u.parse::<RelayUrl>().ok())
            .collect();
        if !urls.is_empty() {
            return RelayMode::Custom(RelayMap::from_iter(urls));
        }
        if snap.ours_off {
            return RelayMode::Disabled;
        }
    }
    RelayMode::Default
}

pub async fn bind_endpoint(cfg: MeshConfig, trust: &TrustStore) -> Result<Endpoint, String> {
    let relay_mode = build_relay_mode(trust, cfg.disable_relays);
    let mut builder = Endpoint::builder(Minimal)
        .secret_key(cfg.secret_key)
        .alpns(vec![RESCUE_ALPN.to_vec()])
        .relay_mode(relay_mode);
    if let Some(addr) = cfg.bind_addr {
        builder = builder.bind_addr(addr).map_err(|e| e.to_string())?;
    }
    builder.bind().await.map_err(|e| e.to_string())
}

pub async fn serve(
    endpoint: Endpoint,
    trust: Arc<TrustStore>,
    audit: Arc<AuditLog>,
    ops: Arc<OpsContext>,
    mut shutdown: watch::Receiver<bool>,
) {
    let mut trim_tick = tokio::time::interval(TRIM_INTERVAL);
    trim_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // Skip immediate first tick.
    trim_tick.tick().await;

    loop {
        tokio::select! {
            _ = shutdown.changed() => {
                if *shutdown.borrow() {
                    break;
                }
            }
            _ = trim_tick.tick() => {
                linux_malloc_trim();
            }
            incoming = endpoint.accept() => {
                let Some(incoming) = incoming else {
                    break;
                };
                let trust = trust.clone();
                let audit = audit.clone();
                let ops = ops.clone();
                tokio::spawn(async move {
                    handle_incoming(incoming, trust, audit, ops).await;
                });
            }
        }
    }
    endpoint.close().await;
}

async fn handle_incoming(
    incoming: iroh::endpoint::Incoming,
    trust: Arc<TrustStore>,
    audit: Arc<AuditLog>,
    ops: Arc<OpsContext>,
) {
    let conn = match incoming.await {
        Ok(c) => c,
        Err(_) => return,
    };
    let remote_id = hex::encode(conn.remote_id().as_bytes());
    let workspace = match trust.admit(&remote_id) {
        Admission::Allowed { workspace } => workspace,
        Admission::Denied(reason) => {
            audit.record(AuditEntry {
                ts_ms: 0,
                remote_id: &remote_id,
                workspace: None,
                admitted: false,
                op: "connect",
                summary: None,
                ok: false,
                exit_code: None,
                ms: 0,
                error: Some(reason),
            });
            conn.close(403u32.into(), reason.as_bytes());
            return;
        }
    };

    audit.record(AuditEntry {
        ts_ms: 0,
        remote_id: &remote_id,
        workspace: Some(&workspace),
        admitted: true,
        op: "connect",
        summary: None,
        ok: true,
        exit_code: None,
        ms: 0,
        error: None,
    });

    let stream_slots = Arc::new(tokio::sync::Semaphore::new(MAX_CONCURRENT_STREAMS_PER_CONN));
    loop {
        let (mut send, mut recv) = match conn.accept_bi().await {
            Ok(pair) => pair,
            Err(_) => break,
        };
        let Ok(permit) = stream_slots.clone().acquire_owned().await else {
            break;
        };
        let remote_id = remote_id.clone();
        let workspace = workspace.clone();
        let audit = audit.clone();
        let ops = ops.clone();
        tokio::spawn(async move {
            let _permit = permit;
            let t0 = Instant::now();
            let req_res = tokio::time::timeout(STREAM_IO_TIMEOUT, read_request(&mut recv)).await;
            match req_res {
                Ok(Ok((head, body))) => {
                    let op_name = head.op.clone();
                    let outcome = dispatch(&ops, head, body).await;
                    let ms = t0.elapsed().as_millis() as u64;
                    audit.record(AuditEntry {
                        ts_ms: 0,
                        remote_id: &remote_id,
                        workspace: Some(&workspace),
                        admitted: true,
                        op: &op_name,
                        summary: outcome.summary.as_deref(),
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
                        admitted: true,
                        op: "decode",
                        summary: None,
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
        let srv_ep = bind_endpoint(
            MeshConfig {
                secret_key: srv_key,
                bind_addr: Some("127.0.0.1:0".parse().unwrap()),
                disable_relays: true,
            },
            &trust,
        )
        .await
        .unwrap();
        let srv_addr = srv_ep.addr();
        let (tx, rx) = watch::channel(false);
        let srv_task = tokio::spawn(serve(srv_ep, trust.clone(), audit.clone(), ops.clone(), rx));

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
            json!({ "cmd": "printf 'rescued-ok'" }),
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

        // 3. Switching workspace to rig=true hot-reloads trust.json and refuses the previously allowed peer.
        let mut rig_snap = snap.clone();
        rig_snap.workspaces[0].rig = true;
        fs::write(data.join("rescue/trust.json"), serde_json::to_string(&rig_snap).unwrap()).unwrap();
        let rig_res = call_rescue(&cli_ok, srv_addr.clone(), "ping", json!({}), &[]).await;
        assert!(rig_res.is_err(), "rig workspace must refuse peer");

        cli_ok.close().await;
        cli_bad.close().await;
        let _ = tx.send(true);
        let _ = srv_task.await;

        let audit_text = fs::read_to_string(data.join("rescue/audit.log")).unwrap();
        assert!(audit_text.contains("\"op\":\"exec\""));
        assert!(audit_text.contains("\"admitted\":false"));
        assert!(audit_text.contains("rig workspace refused"));

        let _ = fs::remove_dir_all(&data);
    }
}
