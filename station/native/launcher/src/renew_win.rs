//! Windows `renew` lock-ownership transfer and engine-label protocol (built and tested everywhere;
//! driven by `run_windows.rs` on Windows).

use std::io;
use serde_json::Value;

#[derive(Debug, PartialEq, Eq)]
pub enum ResumeLockError {
    NotUnlocked,
    LockHeld,
    LockIo(String),
}

/// Parses the running child's engine label from Windows renew state JSON (`node.engine`).
/// Compatible with older launchers that omit `engine` (defaults to `"Node"`).
pub fn parse_renew_engine(node: &Value) -> &'static str {
    match node.get("engine").and_then(Value::as_str) {
        Some("Pion") => "Pion",
        _ => "Node",
    }
}

/// Receiver side (`resume`) of Windows `renew` lock handoff.
/// Never returns without an acquired lock: if the predecessor did not confirm unlock, or acquiring
/// `station.lock` fails (held or I/O error), notifies the predecessor with `{"locked":false}` and
/// returns `Err(...)` so the new launcher refuses to adopt/start_next/serve.
pub fn complete_resume_lock_transfer<L, FRead, FLock, FWrite>(
    mut read_unlocked: FRead,
    mut acquire_lock: FLock,
    mut write_confirm: FWrite,
) -> Result<L, ResumeLockError>
where
    FRead: FnMut() -> io::Result<Value>,
    FLock: FnMut() -> io::Result<Option<L>>,
    FWrite: FnMut(&[u8]) -> io::Result<()>,
{
    let unlocked = read_unlocked()
        .ok()
        .and_then(|v| v.get("unlocked").and_then(Value::as_bool))
        == Some(true);
    if !unlocked {
        let _ = write_confirm(b"{\"locked\":false,\"error\":\"not-unlocked\"}\n");
        return Err(ResumeLockError::NotUnlocked);
    }
    match acquire_lock() {
        Ok(Some(lock)) => {
            let _ = write_confirm(b"{\"locked\":true}\n");
            Ok(lock)
        }
        Ok(None) => {
            let _ = write_confirm(b"{\"locked\":false,\"error\":\"held\"}\n");
            Err(ResumeLockError::LockHeld)
        }
        Err(error) => {
            let _ = write_confirm(b"{\"locked\":false,\"error\":\"io\"}\n");
            Err(ResumeLockError::LockIo(error.to_string()))
        }
    }
}

/// Sender side (`hand_on`) of Windows `renew` lock handoff.
/// Releases `lock`, sends `{"unlocked":true}`, and when `confirm_lock` is advertised by the child,
/// waits for `{"locked":true}`. On any failure, attempts to re-acquire `lock` so the old launcher
/// can safely recover and continue serving.
pub fn complete_sender_lock_transfer<L, FWrite, FRead, FReacquire>(
    confirm_lock: bool,
    lock: &mut Option<L>,
    mut write_unlocked: FWrite,
    mut read_locked: FRead,
    mut reacquire_lock: FReacquire,
) -> Result<(), String>
where
    FWrite: FnMut(&[u8]) -> io::Result<()>,
    FRead: FnMut() -> io::Result<Value>,
    FReacquire: FnMut() -> io::Result<Option<L>>,
{
    *lock = None;
    if let Err(error) = write_unlocked(b"{\"unlocked\":true}\n") {
        *lock = reacquire_lock().ok().flatten();
        return Err(format!("could not tell new launcher lock was released: {error}"));
    }
    if !confirm_lock {
        return Ok(());
    }
    match read_locked() {
        Ok(reply) if reply.get("locked") == Some(&Value::Bool(true)) => Ok(()),
        Ok(reply) => {
            *lock = reacquire_lock().ok().flatten();
            let reason = reply.get("error").and_then(Value::as_str).unwrap_or("lock not acquired");
            Err(format!("new launcher did not acquire data directory lock ({reason})"))
        }
        Err(error) => {
            *lock = reacquire_lock().ok().flatten();
            Err(format!("new launcher did not confirm data directory lock: {error}"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn wave_a4_p0_2_resume_refuses_takeover_when_lock_held() {
        let mut sent: Vec<String> = vec![];
        let res: Result<(), ResumeLockError> = complete_resume_lock_transfer(
            || Ok(json!({"unlocked": true})),
            || Ok(None),
            |b| {
                sent.push(String::from_utf8_lossy(b).into_owned());
                Ok(())
            },
        );
        assert_eq!(res, Err(ResumeLockError::LockHeld));
        assert!(sent.iter().any(|s| s.contains("\"locked\":false")));
    }

    #[test]
    fn wave_a4_p0_2_resume_refuses_takeover_when_not_unlocked() {
        let mut sent: Vec<String> = vec![];
        let res: Result<(), ResumeLockError> = complete_resume_lock_transfer(
            || Ok(json!({"unlocked": false})),
            || Ok(Some(())),
            |b| {
                sent.push(String::from_utf8_lossy(b).into_owned());
                Ok(())
            },
        );
        assert_eq!(res, Err(ResumeLockError::NotUnlocked));
        assert!(sent.iter().any(|s| s.contains("\"locked\":false")));
    }

    #[test]
    fn wave_a4_p0_2_resume_succeeds_only_with_acquired_lock() {
        let mut sent: Vec<String> = vec![];
        let res: Result<u32, ResumeLockError> = complete_resume_lock_transfer(
            || Ok(json!({"unlocked": true})),
            || Ok(Some(42)),
            |b| {
                sent.push(String::from_utf8_lossy(b).into_owned());
                Ok(())
            },
        );
        assert_eq!(res, Ok(42));
        assert!(sent.iter().any(|s| s.contains("\"locked\":true")));
    }

    #[test]
    fn wave_a4_p0_2_sender_recovers_lock_when_child_lock_fails() {
        let mut lock = Some(7u32);
        let mut reacquired = false;
        let res = complete_sender_lock_transfer(
            true,
            &mut lock,
            |_| Ok(()),
            || Ok(json!({"locked": false, "error": "held"})),
            || {
                reacquired = true;
                Ok(Some(99u32))
            },
        );
        assert!(res.is_err(), "sender must fail renew when child did not acquire lock");
        assert!(reacquired, "sender must re-acquire lock on child lock failure");
        assert_eq!(lock, Some(99u32));
    }

    #[test]
    fn wave_a4_p0_2_sender_succeeds_on_child_lock_confirm_and_legacy_compat() {
        let mut lock = Some(7u32);
        let res = complete_sender_lock_transfer(
            true,
            &mut lock,
            |_| Ok(()),
            || Ok(json!({"locked": true})),
            || unreachable!("should not reacquire when child confirmed lock"),
        );
        assert!(res.is_ok());
        assert_eq!(lock, None);

        // Legacy child without confirmLock still succeeds after unlocked write.
        let mut legacy_lock = Some(8u32);
        let res_legacy = complete_sender_lock_transfer(
            false,
            &mut legacy_lock,
            |_| Ok(()),
            || unreachable!("legacy child does not send locked confirm"),
            || Ok(Some(8u32)),
        );
        assert!(res_legacy.is_ok());
        assert_eq!(legacy_lock, None);
    }

    #[test]
    fn wave_a4_p0_2_engine_label_propagated_and_backward_compatible() {
        assert_eq!(parse_renew_engine(&json!({"pid": 1, "engine": "Pion"})), "Pion");
        assert_eq!(parse_renew_engine(&json!({"pid": 1, "engine": "Node"})), "Node");
        assert_eq!(parse_renew_engine(&json!({"pid": 1})), "Node");
    }
}
