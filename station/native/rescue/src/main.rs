//! `stillfail-rescue`: minimal failure-domain-isolated remote-execution rescue daemon.
//!
//! Commands:
//! - `stillfail-rescue run [--data DIR]`
//! - `stillfail-rescue id [--data DIR]`
//! - `stillfail-rescue --version`
//! - `stillfail-rescue --self-check`

mod audit;
mod identity;
mod lifecycle;
mod mesh;
mod ops;
mod proto;
mod trust;

use std::path::PathBuf;
use std::sync::Arc;

use tokio::sync::watch;

const VERSION: &str = env!("CARGO_PKG_VERSION");

fn default_data_dir() -> PathBuf {
    if let Ok(v) = std::env::var("STILLFAIL_DATA") {
        if !v.is_empty() {
            return PathBuf::from(v);
        }
    }
    let home = std::env::var_os("HOME");
    #[cfg(windows)]
    let home = home.or_else(|| std::env::var_os("USERPROFILE"));
    home.map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".stillfail")
}

fn parse_cli(args: &[String]) -> (Option<&str>, PathBuf) {
    let mut cmd: Option<&str> = None;
    let mut data: Option<PathBuf> = None;
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "--data" {
            if let Some(v) = args.get(i + 1) {
                data = Some(PathBuf::from(v));
                i += 2;
                continue;
            }
        } else if let Some(rest) = a.strip_prefix("--data=") {
            data = Some(PathBuf::from(rest));
            i += 1;
            continue;
        } else if cmd.is_none() {
            cmd = Some(a);
        }
        i += 1;
    }
    (cmd, data.unwrap_or_else(default_data_dir))
}

fn print_usage() {
    eprintln!(
        "usage:\n  stillfail-rescue run [--data DIR]\n  stillfail-rescue id [--data DIR]\n  stillfail-rescue --version\n  stillfail-rescue --self-check"
    );
}

fn main() {
    // Disable THP for this leaf daemon on Linux (never spawns long-lived user workloads
    // other than bounded rescue execs; keeps RSS minimal on THP=[always] hosts).
    mesh::linux_disable_thp();

    let args: Vec<String> = std::env::args().skip(1).collect();
    let (cmd_opt, data) = parse_cli(&args);
    let Some(cmd) = cmd_opt else {
        print_usage();
        std::process::exit(2);
    };

    match cmd {
        "--version" | "-V" => {
            println!("stillfail-rescue {VERSION} (alpn=stillfail/rescue/1)");
            return;
        }
        "--self-check" => {
            let rt = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build();
            match rt {
                Ok(_) => {
                    println!("ok");
                    return;
                }
                Err(e) => {
                    eprintln!("self-check failed: {e}");
                    std::process::exit(1);
                }
            }
        }
        "id" => {
            match identity::load_or_create_identity(&data) {
                Ok((_, id)) => {
                    println!("{id}");
                    return;
                }
                Err(e) => {
                    eprintln!("stillfail-rescue id failed: {e}");
                    std::process::exit(1);
                }
            }
        }
        "run" => {
            let lock_file = match identity::acquire_lock(&data) {
                Ok(Some(f)) => f,
                Ok(None) => {
                    eprintln!("stillfail-rescue: another instance holds {}", identity::lock_path(&data).display());
                    std::process::exit(3);
                }
                Err(e) => {
                    eprintln!("stillfail-rescue: lock failed: {e}");
                    std::process::exit(1);
                }
            };
            let installed_version = lifecycle::read_installed_version(&data, VERSION);
            if let lifecycle::BootDecision::RolledBack {
                restored_bin,
                from_version,
                to_version,
            } = lifecycle::record_boot_and_maybe_rollback(&data, &installed_version, audit::now_ms())
            {
                let audit_log = audit::AuditLog::new(&data);
                let summary = format!("auto-rollback {from_version} -> {to_version:?} after repeated short boots");
                audit_log.record(audit::AuditEntry {
                    ts_ms: 0,
                    remote_id: "self",
                    workspace: None,
                    admitted: true,
                    op: "lifecycle.auto_rollback",
                    summary: Some(&summary),
                    reason: Some("stability-window-exceeded"),
                    ok: true,
                    exit_code: None,
                    ms: 0,
                    error: None,
                });
                eprintln!("stillfail-rescue: {summary}; exec {}", restored_bin.display());
                // Release single-instance lock before replacing/restarting into restored binary.
                drop(lock_file);
                exec_restored(&restored_bin, &args);
            }
            let _lock = lock_file;
            let (secret_key, rescue_id) = match identity::load_or_create_identity(&data) {
                Ok(pair) => pair,
                Err(e) => {
                    eprintln!("stillfail-rescue: identity failed: {e}");
                    std::process::exit(1);
                }
            };
            let rt = match tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
            {
                Ok(rt) => rt,
                Err(e) => {
                    eprintln!("stillfail-rescue: runtime build failed: {e}");
                    std::process::exit(1);
                }
            };
            rt.block_on(async move {
                let trust = Arc::new(trust::TrustStore::new(&data));
                let audit = Arc::new(audit::AuditLog::new(&data));
                let (tx, rx) = watch::channel(false);
                let ops = Arc::new(ops::OpsContext::with_shutdown(
                    data.clone(),
                    rescue_id.clone(),
                    VERSION,
                    Some(tx.clone()),
                ));
                let (endpoint, relay_state) = match mesh::bind_endpoint(
                    mesh::MeshConfig {
                        secret_key,
                        bind_addr: None,
                        disable_relays: false,
                    },
                    &trust,
                )
                .await
                {
                    Ok(pair) => pair,
                    Err(e) => {
                        eprintln!("stillfail-rescue: iroh bind failed: {e}");
                        std::process::exit(1);
                    }
                };
                eprintln!("stillfail-rescue {installed_version} listening on mesh id={rescue_id}");
                tokio::spawn(async move {
                    let _ = wait_shutdown().await;
                    let _ = tx.send(true);
                });
                mesh::serve(endpoint, relay_state, trust, audit, ops, rx).await;
            });
        }
        _ => {
            print_usage();
            std::process::exit(2);
        }
    }
}

fn exec_restored(bin: &std::path::Path, args: &[String]) -> ! {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let err = std::process::Command::new(bin).args(args).exec();
        eprintln!("stillfail-rescue: exec {} failed: {err}", bin.display());
        std::process::exit(1);
    }
    #[cfg(not(unix))]
    {
        match std::process::Command::new(bin).args(args).status() {
            Ok(st) => std::process::exit(st.code().unwrap_or(0)),
            Err(err) => {
                eprintln!("stillfail-rescue: spawn {} failed: {err}", bin.display());
                std::process::exit(1);
            }
        }
    }
}

async fn wait_shutdown() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut sigterm = signal(SignalKind::terminate()).ok();
        let ctrl_c = tokio::signal::ctrl_c();
        match sigterm.as_mut() {
            Some(s) => {
                tokio::select! {
                    _ = ctrl_c => {}
                    _ = s.recv() => {}
                }
            }
            None => {
                let _ = ctrl_c.await;
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}
