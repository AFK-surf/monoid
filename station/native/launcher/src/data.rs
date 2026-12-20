//! The data directory and what the launcher keeps in it, as the Rust station did (mesh/app/src/former.rs,
//! mesh/station/src/main.rs): where it is, its lock, run/station.json, and what config.json says the launcher needs (the
//! MCP endpoint's port, the station's language).

use std::fs::{File, OpenOptions};
#[cfg(unix)]
use std::io::Error;
use std::io::{ErrorKind, Result};
#[cfg(unix)]
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;

/// The data directory under the home.
const DATA_DIR: &str = ".stillfail";

/// `name` (without its prefix, as "DATA") from the environment: STILLFAIL_<name>. Empty is unset.
pub fn var(name: &str) -> Option<String> {
    std::env::var(format!("STILLFAIL_{name}")).ok().filter(|v| !v.is_empty())
}

pub fn home() -> PathBuf {
    let home = std::env::var_os("HOME");
    // Windows names it USERPROFILE.
    #[cfg(windows)]
    let home = home.or_else(|| std::env::var_os("USERPROFILE"));
    home.map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."))
}

/// The data directory: `given` (--data, or the variable), else ~/.stillfail.
pub fn data_dir(home: &Path, given: Option<PathBuf>) -> PathBuf {
    given.unwrap_or_else(|| home.join(DATA_DIR))
}

/// Whether `data` is the machine's own data directory (~/.stillfail). Only its station
/// takes the usual ports: one on another directory (a test's, a development station's) takes free ones, so it never
/// keeps the machine's station off them.
pub fn is_default(home: &Path, data: &Path) -> bool {
    // Windows' paths are the same whatever their case (a drive letter given as c: or C:).
    #[cfg(windows)]
    let same = |a: &Path, b: &Path| a.to_string_lossy().trim_end_matches(['\\', '/']).eq_ignore_ascii_case(b.to_string_lossy().trim_end_matches(['\\', '/']));
    #[cfg(not(windows))]
    let same = |a: &Path, b: &Path| a.components().eq(b.components());
    same(&home.join(DATA_DIR), data)
}

/// Holds `path` locked for as long as the file lives; None when another process holds it. The descriptor is
/// close-on-exec: the lock is the launcher's alone, not Node's.
pub fn lock(path: &Path) -> Result<Option<File>> {
    let file = OpenOptions::new().create(true).truncate(false).write(true).open(path)?;
    // Windows: the file's own lock (LockFileEx); handles are not inherited unless asked, so it stays the launcher's.
    #[cfg(windows)]
    return match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(std::fs::TryLockError::WouldBlock) => Ok(None),
        Err(std::fs::TryLockError::Error(error)) => Err(error),
    };
    #[cfg(unix)]
    {
        // SAFETY: flock on a descriptor this function owns.
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            let error = Error::last_os_error();
            return if error.kind() == ErrorKind::WouldBlock { Ok(None) } else { Err(error) };
        }
        Ok(Some(file))
    }
}

/// Writes `text` to `path` whole (a reader never sees half of it). Cleans up the temporary file on error.
pub fn write_whole(path: &Path, text: &str) -> Result<()> {
    write_whole_bytes(path, text.as_bytes())
}

/// `write_whole` of bytes.
pub fn write_whole_bytes(path: &Path, bytes: &[u8]) -> Result<()> {
    let tmp = path.with_extension(format!("tmp-{}", std::process::id()));
    if let Err(err) = std::fs::write(&tmp, bytes) {
        let _ = std::fs::remove_file(&tmp);
        return Err(err);
    }
    if let Err(err) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(err);
    }
    Ok(())
}

/// run/station.json's line, its fields in the Rust station's order (the installer reads it with sed). `handoff` stays 1:
/// the installer takes any for "SIGUSR2 hands over".
/// `renewed_from`: the launcher whose place this one took (Windows' renew), the pid the installer handed over through.
pub fn station_json(pid: u32, started_at: u64, version: &str, renewed_from: Option<u32>) -> String {
    let from = renewed_from.map(|p| format!(",\"renewedFrom\":{p}")).unwrap_or_default();
    format!("{{\"pid\":{pid},\"startedAt\":{started_at},\"version\":{},{FLAGS}{from}}}\n", Value::from(version))
}

/// What the launcher takes: a handover, a drain, the channel asked again. On Unix as signals (SIGUSR2, SIGUSR1, SIGHUP);
/// on Windows, which has none, as lines on its own pipe (run_windows.rs `control_pipe`).
#[cfg(windows)]
const FLAGS: &str = "\"handoff\":1,\"drain\":1,\"channel\":1";
/// Unix's also says it becomes the release's launcher at a handover (`renew`, run.rs): an installer hands over to a new
/// release only through one that does, else what is changed in the launcher never comes (cloud/src/install.ts).
#[cfg(unix)]
const FLAGS: &str = "\"handoff\":1,\"drain\":1,\"channel\":1,\"renew\":1";

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// What the launcher reads of config.json ($STILLFAIL_CONFIG, else <data>/config.json).
#[derive(Debug, PartialEq)]
pub struct Config {
    /// The MCP endpoint's port; `named` when the config sets the port (then taken is an error). It is on 127.0.0.1
    /// whatever the config says (an `http.host` of before is not read): a station has no way in from outside but the
    /// mesh (AGENTS.md).
    pub port: u16,
    pub named: bool,
    pub english: bool,
}

impl Config {
    /// None for a config that is not there; an error for one that does not read.
    pub fn read(data: &Path) -> std::result::Result<Config, String> {
        let path = var("CONFIG").map(PathBuf::from).unwrap_or_else(|| data.join("config.json"));
        let raw: Value = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| format!("{}: {e}", path.display()))?,
            Err(e) if e.kind() == ErrorKind::NotFound => Value::Null,
            Err(e) => return Err(format!("{}: {e}", path.display())),
        };
        Config::of(&raw).map_err(|e| format!("{}: {e}", path.display()))
    }

    fn of(raw: &Value) -> std::result::Result<Config, String> {
        let http = &raw["http"];
        let port = match &http["port"] {
            Value::Null => None,
            v => Some(v.as_u64().and_then(|p| u16::try_from(p).ok()).ok_or_else(|| format!("http.port: not a port: {v}"))?),
        };
        // As client/i18n's Lang::from_locale: none, empty or zh… is Chinese, anything else English.
        let english = raw["language"].as_str().map(|l| l.trim().to_ascii_lowercase()).is_some_and(|l| !l.is_empty() && !l.starts_with("zh"));
        Ok(Config { port: port.unwrap_or(4750), named: port.is_some(), english })
    }
}

fn json_type_name(v: &Value) -> &'static str {
    match v {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

/// Reads the optional `"engine"` string (`"node"`, `"pion"`, or a retired one, ...) from `$STILLFAIL_CONFIG` or
/// `<data>/config.json`, trimmed and lowercased.
/// Returns `Ok(None)` ONLY when the file does not exist or the top-level JSON object omits the `"engine"` key.
/// Returns `Err(...)` (naming only path, field, and JSON type — never echoing config contents) on I/O errors,
/// malformed JSON, non-object top-level JSON (e.g. `[]`, `123`), or explicit `"engine": null`/empty/non-string values.
pub fn read_engine(data: &Path) -> std::result::Result<Option<String>, String> {
    let path = var("CONFIG").map(PathBuf::from).unwrap_or_else(|| data.join("config.json"));
    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("{}: {e}", path.display())),
    };
    let raw: Value = serde_json::from_slice(&bytes).map_err(|e| format!("{}: {e}", path.display()))?;
    let Some(obj) = raw.as_object() else {
        return Err(format!("{}: config must be a JSON object, got {}", path.display(), json_type_name(&raw)));
    };
    match obj.get("engine") {
        None => Ok(None),
        Some(Value::String(s)) => {
            let trimmed = s.trim().to_ascii_lowercase();
            if trimmed.is_empty() {
                Err(format!("{}: engine must be a non-empty string", path.display()))
            } else {
                Ok(Some(trimmed))
            }
        }
        Some(other) => Err(format!("{}: engine must be a string, got {}", path.display(), json_type_name(other))),
    }
}

fn is_hex32(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Validates a `RigSelf` object 1:1 with `station/src/cloud/state.ts` `rigSelfOf`:
/// non-empty string `owner` and 64-char lowercase hex `person`.
fn rig_self_valid(raw: Option<&Value>) -> bool {
    let Some(Value::Object(obj)) = raw else { return false };
    let owner_ok = obj.get("owner").and_then(Value::as_str).is_some_and(|s| !s.is_empty());
    let person_ok = obj.get("person").and_then(Value::as_str).is_some_and(is_hex32);
    owner_ok && person_ok
}

/// Whether this machine is in a workspace (cloud.json names one, not removed from it): a station's mesh runs only
/// then (station/src/mesh/mesh.ts waits for `cloud.state.state`), so off it before is no fault (lifecycle.rs
/// `watch_mesh`).
pub fn is_enrolled(data: &Path) -> bool {
    let Ok(bytes) = std::fs::read(data.join("mesh").join("cloud.json")) else { return false };
    let Ok(Value::Object(obj)) = serde_json::from_slice::<Value>(&bytes) else { return false };
    obj.get("workspace").and_then(Value::as_str).is_some_and(|s| !s.is_empty()) && !obj.contains_key("removed_at")
}

/// Whether this machine is rig-only now (enrolled in at least one workspace, `removed_at` key absent,
/// home workspace has a valid `RigSelf`, and every valid entry in `joined` has a valid `RigSelf`).
/// Matches `station/src/cloud/state.ts` (`readState`/`rigSelfOf`/`joinedOf`) + `station/src/cli.ts` `isRig` 1:1.
pub fn is_rig(data: &Path) -> bool {
    let path = data.join("mesh").join("cloud.json");
    let Ok(bytes) = std::fs::read(&path) else { return false };
    let Ok(Value::Object(obj)) = serde_json::from_slice::<Value>(&bytes) else { return false };
    let enrolled = obj.get("workspace").and_then(Value::as_str).is_some_and(|s| !s.is_empty());
    // In JS, `state.removed_at === undefined` is false when `"removed_at": null` is present.
    let not_removed = !obj.contains_key("removed_at");
    let home_rig = rig_self_valid(obj.get("rig"));
    let joined_rig = match obj.get("joined") {
        Some(Value::Array(items)) => items
            .iter()
            .filter(|j| j.as_object().and_then(|o| o.get("workspace")).and_then(Value::as_str).is_some_and(|s| !s.is_empty()))
            .all(|j| rig_self_valid(j.get("rig"))),
        _ => true,
    };
    enrolled && not_removed && home_rig && joined_rig
}

/// Persisted G6 station engine circuit breaker record under `<data>/run/`.
pub const ENGINE_BREAKER_FILE: &str = "engine-circuit-breaker.json";

/// Identity of the installed `stillfail-station-pion` binary (`--version` token + file metadata stamp).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PionIdentity {
    pub version: String,
    pub stamp: Option<String>,
}

impl PionIdentity {
    /// Whether `other` is the same binary as far as the breaker can tell: the same version and, where both have one,
    /// the same stamp (as `EngineCircuitBreakerRecord::matches_pion`).
    pub fn same_as(&self, other: &PionIdentity) -> bool {
        self.version == other.version && !matches!((&self.stamp, &other.stamp), (Some(a), Some(b)) if a != b)
    }
}

/// Three-state status of `stillfail-station-pion` for G6 circuit breaker reconciliation.
/// Distinguishes an explicit non-Pion configuration from a transient config read or binary probe failure
/// so transient errors never clear a persisted circuit breaker.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PionStatus {
    /// Configured engine is `"pion"` and the binary was probed successfully.
    Pion(PionIdentity),
    /// Configured engine is non-`"pion"` (`"node"`, a retired one, or `"engine"` omitted where the default is `"node"`).
    ConfiguredNonPion,
    /// Config could not be read cleanly or the Pion binary could not be probed right now; never clears breaker.
    Unavailable,
}

/// One abnormal Pion crash recorded in the circuit breaker's sliding window.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BreakerCrash {
    pub at_ms: u64,
    pub how: String,
    pub pid: u32,
}

/// Structured state written to `<data>/run/engine-circuit-breaker.json` when G6 trips.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EngineCircuitBreakerRecord {
    pub tripped_at_ms: u64,
    pub reason: String,
    pub crashes: Vec<BreakerCrash>,
    /// `FALLBACK_PION_PREV` (the Pion kept in `<run>/pion-last-good/`) or `FALLBACK_NODE`.
    pub fallback_engine: String,
    pub pion_version: String,
    pub pion_stamp: Option<String>,
    /// The Pion fallen back to (`FALLBACK_PION_PREV`), or the one that crash-looped too before Node was.
    pub fallback_pion_version: Option<String>,
    pub fallback_pion_stamp: Option<String>,
}

/// `fallbackEngine` of a breaker that runs the last known good Pion (`<run>/pion-last-good/`).
pub const FALLBACK_PION_PREV: &str = "pion-prev";
/// `fallbackEngine` of a breaker that runs Node.
pub const FALLBACK_NODE: &str = "node";

impl EngineCircuitBreakerRecord {
    /// Whether it runs the last known good Pion rather than Node.
    pub fn falls_back_to_pion_prev(&self) -> bool {
        self.fallback_engine == FALLBACK_PION_PREV
    }

    /// The Pion it falls back to, where it falls back to one.
    pub fn fallback_pion(&self) -> Option<PionIdentity> {
        self.falls_back_to_pion_prev()
            .then(|| self.fallback_pion_version.clone().map(|version| PionIdentity { version, stamp: self.fallback_pion_stamp.clone() }))
            .flatten()
    }

    /// Whether this tripped record still applies to `current` (`stillfail-station-pion` has not upgraded).
    pub fn matches_pion(&self, current: &PionIdentity) -> bool {
        if self.fallback_engine != FALLBACK_NODE && self.fallback_engine != FALLBACK_PION_PREV {
            return false;
        }
        if self.pion_version != current.version {
            return false;
        }
        if let (Some(recorded), Some(now)) = (&self.pion_stamp, &current.stamp)
            && recorded != now
        {
            return false;
        }
        true
    }

    pub fn to_json_value(&self) -> Value {
        let crashes: Vec<Value> = self
            .crashes
            .iter()
            .map(|c| serde_json::json!({ "atMs": c.at_ms, "how": c.how, "pid": c.pid }))
            .collect();
        let mut obj = serde_json::json!({
            "trippedAtMs": self.tripped_at_ms,
            "reason": self.reason,
            "crashes": crashes,
            "fallbackEngine": self.fallback_engine,
            "pionVersion": self.pion_version,
        });
        if let Some(map) = obj.as_object_mut() {
            for (key, value) in [("pionStamp", &self.pion_stamp), ("fallbackPionVersion", &self.fallback_pion_version), ("fallbackPionStamp", &self.fallback_pion_stamp)] {
                if let Some(value) = value {
                    map.insert(key.to_string(), Value::String(value.clone()));
                }
            }
        }
        obj
    }

    pub fn from_json_value(v: &Value) -> Option<Self> {
        let obj = v.as_object()?;
        let tripped_at_ms = obj.get("trippedAtMs")?.as_u64()?;
        let reason = obj.get("reason")?.as_str()?.to_string();
        let fallback_engine = obj.get("fallbackEngine")?.as_str()?.to_string();
        let pion_version = obj.get("pionVersion")?.as_str()?.to_string();
        let pion_stamp = obj.get("pionStamp").and_then(Value::as_str).map(str::to_string);
        let fallback_pion_version = obj.get("fallbackPionVersion").and_then(Value::as_str).map(str::to_string);
        let fallback_pion_stamp = obj.get("fallbackPionStamp").and_then(Value::as_str).map(str::to_string);
        let crashes = obj
            .get("crashes")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| {
                        Some(BreakerCrash {
                            at_ms: item.get("atMs")?.as_u64()?,
                            how: item.get("how")?.as_str()?.to_string(),
                            pid: item.get("pid")?.as_u64().and_then(|p| u32::try_from(p).ok())?,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        Some(EngineCircuitBreakerRecord {
            tripped_at_ms,
            reason,
            crashes,
            fallback_engine,
            pion_version,
            pion_stamp,
            fallback_pion_version,
            fallback_pion_stamp,
        })
    }
}

pub fn read_engine_circuit_breaker(run: &Path) -> Option<EngineCircuitBreakerRecord> {
    let text = std::fs::read_to_string(run.join(ENGINE_BREAKER_FILE)).ok()?;
    let value: Value = serde_json::from_str(&text).ok()?;
    EngineCircuitBreakerRecord::from_json_value(&value)
}

pub fn write_engine_circuit_breaker(run: &Path, record: &EngineCircuitBreakerRecord) -> Result<()> {
    let text = serde_json::to_string_pretty(&record.to_json_value())
        .map_err(std::io::Error::other)?;
    write_whole(&run.join(ENGINE_BREAKER_FILE), &format!("{text}\n"))
}

pub fn clear_engine_circuit_breaker(run: &Path) -> bool {
    std::fs::remove_file(run.join(ENGINE_BREAKER_FILE)).is_ok()
}

/// Where the last Pion that served `Times::stable` is kept (`<run>/pion-last-good/`): what G6 falls back to before Node,
/// so a station does not need Node to come back from a release whose Pion crash-loops. The Pion station is one binary
/// that needs nothing of the release but what it is told (`--app`), so the file alone runs it; but its `--version`
/// reads the BUILD two directories above itself (station-host version.pion), so it is kept as a release holds it
/// (`station/<binary>`, the release's BUILD beside `station/`): kept alone it said `0.1.0`, never what it was kept as.
pub const PION_LAST_GOOD_DIR: &str = "pion-last-good";
pub const PION_LAST_GOOD_PREV_DIR: &str = "pion-last-good-prev";
const PION_LAST_GOOD_META: &str = "meta.json";
const PION_LAST_GOOD_BUILD: &str = "BUILD";
const PION_LAST_GOOD_STATION: &str = "station";
#[cfg(not(windows))]
pub const PION_LAST_GOOD_BINARY: &str = "stillfail-station-pion";
#[cfg(windows)]
pub const PION_LAST_GOOD_BINARY: &str = "stillfail-station-pion.exe";

/// What `<run>/pion-last-good/meta.json` says of the binary beside it: the identity it had where it ran (its
/// `--version` token and the stamp of the release's file), and when it was kept.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PionLastGoodRecord {
    pub version: String,
    pub stamp: Option<String>,
    pub saved_at_ms: u64,
}

impl PionLastGoodRecord {
    pub fn identity(&self) -> PionIdentity {
        PionIdentity { version: self.version.clone(), stamp: self.stamp.clone() }
    }
}

/// The kept binary's path (whether there or not).
pub fn pion_last_good_binary(run: &Path) -> PathBuf {
    kept_binary(&run.join(PION_LAST_GOOD_DIR))
}

pub fn kept_binary(dir: &Path) -> PathBuf {
    dir.join(PION_LAST_GOOD_STATION).join(PION_LAST_GOOD_BINARY)
}

/// The BUILD of the release holding `program` (`<app>/station/<binary>`), where there is one.
/// None where `program` names no such directory (`station/<binary>` alone), as `release_of` in the Pion launcher.
fn release_build(program: &Path) -> Option<Vec<u8>> {
    let release = program.parent()?.parent().filter(|p| !p.as_os_str().is_empty())?;
    std::fs::read(release.join(PION_LAST_GOOD_BUILD)).ok()
}

/// The version of the release holding `program` (`<app>/BUILD` -> `"0.1.<n>"`), where BUILD holds ASCII digits.
pub fn release_version(program: &Path) -> Option<String> {
    let raw = release_build(program)?;
    let text = std::str::from_utf8(&raw).ok()?.trim();
    if text.is_empty() || text.len() > 9 || !text.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some(format!("0.1.{text}"))
}

/// The kept Pion: none where its meta.json does not read or its binary is not a file.
pub fn read_pion_last_good(run: &Path) -> Option<PionLastGoodRecord> {
    read_kept(&run.join(PION_LAST_GOOD_DIR))
}

pub fn read_kept(dir: &Path) -> Option<PionLastGoodRecord> {
    let value: Value = serde_json::from_str(&std::fs::read_to_string(dir.join(PION_LAST_GOOD_META)).ok()?).ok()?;
    let version = value.get("version")?.as_str().filter(|v| !v.is_empty())?.to_string();
    let stamp = value.get("stamp").and_then(Value::as_str).map(str::to_string);
    let saved_at_ms = value.get("savedAtMs").and_then(Value::as_u64).unwrap_or(0);
    std::fs::metadata(kept_binary(dir)).ok().filter(|m| m.is_file())?;
    Some(PionLastGoodRecord { version, stamp, saved_at_ms })
}

/// Takes what is kept out of use (its meta.json), where it turned out not to be what it was kept as.
pub fn forget_pion_last_good(run: &Path) {
    let _ = std::fs::remove_file(run.join(PION_LAST_GOOD_DIR).join(PION_LAST_GOOD_META));
}

/// How `save_pion_last_good` went.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PionLastGoodSaved {
    /// The same identity is kept already, or `src` is the kept file itself: nothing done.
    Unchanged,
    /// Kept as a hard link to `src` (no space taken, the signature kept).
    Linked,
    /// Kept as a copy (another file system, or links refused).
    Copied,
}

/// Keeps `src` (the release's `stillfail-station-pion`, of identity `id`) as the last known good Pion, with its
/// release's BUILD. The binary goes in under a temporary name and is renamed into place, then BUILD, meta.json written
/// after both (and removed before): a launcher ended half way leaves no meta.json, so nothing half kept is ever run.
/// The flat file an older launcher kept goes once this is kept. Errors are the caller's to log; nothing here touches a
/// running station.
pub fn save_pion_last_good(run: &Path, src: &Path, id: &PionIdentity) -> Result<PionLastGoodSaved> {
    let dir = run.join(PION_LAST_GOOD_DIR);
    let prev = run.join(PION_LAST_GOOD_PREV_DIR);
    let source = std::fs::canonicalize(src)?;
    for slot in [&dir, &prev] {
        if std::fs::canonicalize(slot).is_ok_and(|path| source.starts_with(path)) {
            return Ok(PionLastGoodSaved::Unchanged);
        }
    }
    let build = release_build(src);
    let old = read_pion_last_good(run);
    if old.as_ref().is_some_and(|kept| kept.version == id.version && kept.stamp == id.stamp)
        && std::fs::read(dir.join(PION_LAST_GOOD_BUILD)).ok() == build
    {
        return Ok(PionLastGoodSaved::Unchanged);
    }

    // Stage first so a missing source leaves both slots intact. Keep the current slot until rotation succeeds.
    let (tmp, how) = stage_binary(&dir, src)?;
    if let Some(old) = old
        && let (Some(a), Some(b)) = (&old.stamp, &id.stamp)
        && !a.is_empty() && !b.is_empty() && a != b
    {
        let target = pion_last_good_binary(run);
        let prior_build = match std::fs::read(dir.join(PION_LAST_GOOD_BUILD)) {
            Ok(b) => Some(b),
            Err(e) if e.kind() == ErrorKind::NotFound => None,
            Err(e) => {
                let _ = std::fs::remove_file(&tmp);
                return Err(e);
            }
        };
        if let Err(error) = stage_binary(&prev, &target)
            .and_then(|(prior, _)| commit_slot(&prev, prior, prior_build, &old.identity(), old.saved_at_ms))
        {
            let _ = std::fs::remove_file(&tmp);
            return Err(error);
        }
    }
    commit_slot(&dir, tmp, build, id, now_ms())?;
    Ok(how)
}

fn stage_binary(dir: &Path, src: &Path) -> Result<(PathBuf, PionLastGoodSaved)> {
    std::fs::create_dir_all(dir.join(PION_LAST_GOOD_STATION))?;
    let tmp = dir.join(PION_LAST_GOOD_STATION).join(format!("{PION_LAST_GOOD_BINARY}.tmp-{}", std::process::id()));
    let _ = std::fs::remove_file(&tmp);
    let how = match std::fs::hard_link(src, &tmp) {
        Ok(()) => PionLastGoodSaved::Linked,
        Err(_) => {
            if let Err(error) = std::fs::copy(src, &tmp) {
                let _ = std::fs::remove_file(&tmp);
                return Err(error);
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if let Err(error) = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755)) {
                    let _ = std::fs::remove_file(&tmp);
                    return Err(error);
                }
            }
            PionLastGoodSaved::Copied
        }
    };
    Ok((tmp, how))
}

fn commit_slot(dir: &Path, tmp: PathBuf, build: Option<Vec<u8>>, id: &PionIdentity, saved_at_ms: u64) -> Result<()> {
    let target = kept_binary(dir);
    let build_path = dir.join(PION_LAST_GOOD_BUILD);
    let meta = dir.join(PION_LAST_GOOD_META);
    match std::fs::remove_file(&meta) {
        Ok(()) => {}
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => {
            let _ = std::fs::remove_file(&tmp);
            return Err(error);
        }
    }
    let renamed = std::fs::rename(&tmp, &target);
    // Windows' rename replaces a file but not one held open; it is not running (only a station fallen back runs it,
    // and none is kept then), so taking it away first is safe.
    #[cfg(windows)]
    let renamed = renamed.or_else(|_| {
        let _ = std::fs::remove_file(&target);
        std::fs::rename(&tmp, &target)
    });
    if let Err(error) = renamed {
        let _ = std::fs::remove_file(&tmp);
        return Err(error);
    }
    // rename can leave the temporary link when both names refer to the same inode.
    let _ = std::fs::remove_file(&tmp);
    match &build {
        Some(build) => write_whole_bytes(&build_path, build)?,
        None => match std::fs::remove_file(&build_path) {
            Ok(()) => {}
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        },
    }
    let mut record = serde_json::json!({ "version": id.version, "savedAtMs": saved_at_ms });
    if let (Some(map), Some(stamp)) = (record.as_object_mut(), &id.stamp) {
        map.insert("stamp".to_string(), Value::String(stamp.clone()));
    }
    write_whole(&meta, &format!("{record}\n"))?;
    let _ = std::fs::remove_file(dir.join(PION_LAST_GOOD_BINARY));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("launcher-data-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn the_data_directory_is_the_one_given_else_stillfail() {
        let home = temp("home");
        assert_eq!(data_dir(&home, Some("/elsewhere".into())), PathBuf::from("/elsewhere"));
        assert_eq!(data_dir(&home, None), home.join(".stillfail"));
        std::fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn only_the_home_data_directory_is_the_default() {
        let home = PathBuf::from("/home/u");
        assert!(is_default(&home, &home.join(".stillfail")));
        assert!(!is_default(&home, &PathBuf::from("/tmp/scratchpad/inst")));
        assert!(!is_default(&home, &home.join(".stillfail-dev")));
    }

    #[test]
    fn the_config_names_the_mcp_port_or_leaves_the_usual_one() {
        let of = |s: &str| Config::of(&serde_json::from_str(s).unwrap());
        assert_eq!(of("null").unwrap(), Config { port: 4750, named: false, english: false });
        assert_eq!(
            of(r#"{"http":{"host":"0.0.0.0","port":5000},"language":"en-US"}"#).unwrap(),
            Config { port: 5000, named: true, english: true }
        );
        assert!(!of(r#"{"language":"zh-CN"}"#).unwrap().english);
        assert!(of(r#"{"http":{"port":70000}}"#).is_err());

        let dir = temp("read-engine");
        assert_eq!(read_engine(&dir), Ok(None));
        std::fs::write(dir.join("config.json"), r#"{}"#).unwrap();
        assert_eq!(read_engine(&dir), Ok(None));
        std::fs::write(dir.join("config.json"), r#"{"engine":" PION "}"#).unwrap();
        assert_eq!(read_engine(&dir), Ok(Some("pion".to_string())));
        std::fs::write(dir.join("config.json"), r#"{"engine":""}"#).unwrap();
        assert!(read_engine(&dir).is_err());
        std::fs::write(dir.join("config.json"), r#"{"engine":"   "}"#).unwrap();
        assert!(read_engine(&dir).is_err());
        std::fs::write(dir.join("config.json"), r#"{"engine":null}"#).unwrap();
        assert!(read_engine(&dir).is_err());
        std::fs::write(dir.join("config.json"), r#"{"engine":["sentinel-engine-val"]}"#).unwrap();
        let err = read_engine(&dir).unwrap_err();
        assert!(err.contains("got array"), "unexpected err: {err}");
        assert!(!err.contains("sentinel-engine-val"), "error must not echo config contents: {err}");
        std::fs::write(dir.join("config.json"), r#"["sentinel-root-val"]"#).unwrap();
        let err = read_engine(&dir).unwrap_err();
        assert!(err.contains("got array"), "unexpected err: {err}");
        assert!(!err.contains("sentinel-root-val"), "error must not echo config contents: {err}");
        std::fs::write(dir.join("config.json"), "{broken json").unwrap();
        assert!(read_engine(&dir).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn is_rig_matches_station_cli_semantics() {
        let dir = temp("is-rig");
        assert!(!is_rig(&dir));
        let mesh = dir.join("mesh");
        std::fs::create_dir_all(&mesh).unwrap();
        let write = |s: &str| std::fs::write(mesh.join("cloud.json"), s).unwrap();
        let hex = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        // Whole station (no rig)
        write(r#"{"workspace":"ws-1"}"#);
        assert!(!is_rig(&dir));
        // Invalid rig missing person (HEX32) is NOT a valid rig
        write(r#"{"workspace":"ws-1","rig":{"owner":"u1"}}"#);
        assert!(!is_rig(&dir));
        // Invalid rig with uppercase hex person is NOT a valid rig
        write(&format!(r#"{{"workspace":"ws-1","rig":{{"owner":"u1","person":"{}"}}}}"#, hex.to_uppercase()));
        assert!(!is_rig(&dir));
        // Pure rig (home workspace has valid RigSelf, no joined)
        write(&format!(r#"{{"workspace":"ws-1","rig":{{"owner":"u1","person":"{hex}"}}}}"#));
        assert!(is_rig(&dir));
        // Rig with all joined workspaces also valid rig
        write(&format!(
            r#"{{"workspace":"ws-1","rig":{{"owner":"u1","person":"{hex}"}},"joined":[{{"workspace":"ws-2","rig":{{"owner":"u2","person":"{hex}"}}}}]}}"#
        ));
        assert!(is_rig(&dir));
        // Rig with malformed joined entry `{}` (filtered out by joinedOf) is still rig
        write(&format!(r#"{{"workspace":"ws-1","rig":{{"owner":"u1","person":"{hex}"}},"joined":[{{}}]}}"#));
        assert!(is_rig(&dir));
        // Mixed: home is rig, joined workspace is full (no rig)
        write(&format!(
            r#"{{"workspace":"ws-1","rig":{{"owner":"u1","person":"{hex}"}},"joined":[{{"workspace":"ws-2"}}]}}"#
        ));
        assert!(!is_rig(&dir));
        // Removed rig (numeric or null) is not active rig
        write(&format!(r#"{{"workspace":"ws-1","rig":{{"owner":"u1","person":"{hex}"}},"removed_at":123}}"#));
        assert!(!is_rig(&dir));
        write(&format!(r#"{{"workspace":"ws-1","rig":{{"owner":"u1","person":"{hex}"}},"removed_at":null}}"#));
        assert!(!is_rig(&dir));
        // Empty workspace is not enrolled
        write(&format!(r#"{{"workspace":"","rig":{{"owner":"u1","person":"{hex}"}}}}"#));
        assert!(!is_rig(&dir));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn station_json_is_one_line_in_the_rust_stations_order() {
        let renew = if cfg!(unix) { ",\"renew\":1" } else { "" };
        assert_eq!(station_json(7, 12, "0.1.\"x", None), format!("{{\"pid\":7,\"startedAt\":12,\"version\":\"0.1.\\\"x\",\"handoff\":1,\"drain\":1,\"channel\":1{renew}}}\n"));
    }

    #[test]
    fn engine_circuit_breaker_round_trips_and_matches_pion_identity() {
        let dir = temp("engine-breaker");
        let record = EngineCircuitBreakerRecord {
            tripped_at_ms: 1_795_977_600_000,
            reason: "stillfail-station-pion crashed 3 times within 900s (last: exited with 70)".into(),
            crashes: vec![
                BreakerCrash { at_ms: 1_795_977_500_000, how: "exited with 1".into(), pid: 101 },
                BreakerCrash { at_ms: 1_795_977_540_000, how: "exited with 70".into(), pid: 102 },
                BreakerCrash { at_ms: 1_795_977_600_000, how: "was ended by signal 9".into(), pid: 103 },
            ],
            fallback_engine: "node".into(),
            pion_version: "0.1.0".into(),
            pion_stamp: Some("100:1000.0:42".into()),
            fallback_pion_version: None,
            fallback_pion_stamp: None,
        };
        assert_eq!(read_engine_circuit_breaker(&dir), None);
        write_engine_circuit_breaker(&dir, &record).unwrap();
        let loaded = read_engine_circuit_breaker(&dir).expect("breaker file should read back");
        assert_eq!(loaded, record);

        // Same version and stamp -> matches (hysteresis holds).
        assert!(loaded.matches_pion(&PionIdentity { version: "0.1.0".into(), stamp: Some("100:1000.0:42".into()) }));
        // Same version without stamp -> matches.
        assert!(loaded.matches_pion(&PionIdentity { version: "0.1.0".into(), stamp: None }));
        // Upgraded version -> does not match (auto-reset).
        assert!(!loaded.matches_pion(&PionIdentity { version: "0.2.0".into(), stamp: Some("100:1000.0:42".into()) }));
        // Same version with replaced binary stamp -> does not match (auto-reset).
        assert!(!loaded.matches_pion(&PionIdentity { version: "0.1.0".into(), stamp: Some("101:1001.0:43".into()) }));

        assert!(clear_engine_circuit_breaker(&dir));
        assert!(!clear_engine_circuit_breaker(&dir));
        assert_eq!(read_engine_circuit_breaker(&dir), None);

        // Corrupt or incomplete JSON is ignored gracefully (returns None).
        std::fs::write(dir.join(ENGINE_BREAKER_FILE), "{not valid json").unwrap();
        assert_eq!(read_engine_circuit_breaker(&dir), None);
        std::fs::write(dir.join(ENGINE_BREAKER_FILE), r#"{"trippedAtMs":1}"#).unwrap();
        assert_eq!(read_engine_circuit_breaker(&dir), None);
        let _ = clear_engine_circuit_breaker(&dir);

        // write_whole failure cleans up its tmp-<pid> file.
        let blocked = dir.join(ENGINE_BREAKER_FILE);
        std::fs::create_dir_all(&blocked).unwrap();
        assert!(write_engine_circuit_breaker(&dir, &record).is_err());
        let tmp = blocked.with_extension(format!("tmp-{}", std::process::id()));
        assert!(!tmp.exists(), "write_whole must clean up tmp file on failure");

        std::fs::remove_dir_all(&dir).unwrap();
    }
    #[test]
    fn a_pion_prev_breaker_round_trips_and_an_old_record_reads_as_before() {
        let dir = temp("engine-breaker-prev");
        let record = EngineCircuitBreakerRecord {
            tripped_at_ms: 7,
            reason: "r".into(),
            crashes: vec![],
            fallback_engine: FALLBACK_PION_PREV.into(),
            pion_version: "0.2.0".into(),
            pion_stamp: Some("s2".into()),
            fallback_pion_version: Some("0.1.0".into()),
            fallback_pion_stamp: Some("s1".into()),
        };
        write_engine_circuit_breaker(&dir, &record).unwrap();
        let text = std::fs::read_to_string(dir.join(ENGINE_BREAKER_FILE)).unwrap();
        assert!(text.contains("\"fallbackEngine\": \"pion-prev\"") && text.contains("\"fallbackPionVersion\": \"0.1.0\""), "{text}");
        let loaded = read_engine_circuit_breaker(&dir).unwrap();
        assert_eq!(loaded, record);
        assert!(loaded.matches_pion(&PionIdentity { version: "0.2.0".into(), stamp: Some("s2".into()) }));
        assert!(!loaded.matches_pion(&PionIdentity { version: "0.3.0".into(), stamp: Some("s3".into()) }));
        assert_eq!(loaded.fallback_pion(), Some(PionIdentity { version: "0.1.0".into(), stamp: Some("s1".into()) }));

        // A record written before pion-prev existed has neither field and still applies (and writes back the same).
        std::fs::write(dir.join(ENGINE_BREAKER_FILE), r#"{"trippedAtMs":1,"reason":"r","crashes":[],"fallbackEngine":"node","pionVersion":"0.2.0"}"#).unwrap();
        let old = read_engine_circuit_breaker(&dir).unwrap();
        assert_eq!((old.fallback_pion_version.clone(), old.fallback_pion(), old.falls_back_to_pion_prev()), (None, None, false));
        assert!(old.matches_pion(&PionIdentity { version: "0.2.0".into(), stamp: None }));
        let back = old.to_json_value();
        assert!(back.get("fallbackPionVersion").is_none() && back.get("fallbackPionStamp").is_none() && back.get("pionStamp").is_none());
        // An engine it does not know never applies.
        std::fs::write(dir.join(ENGINE_BREAKER_FILE), r#"{"trippedAtMs":1,"reason":"r","crashes":[],"fallbackEngine":"other","pionVersion":"0.2.0"}"#).unwrap();
        assert!(!read_engine_circuit_breaker(&dir).unwrap().matches_pion(&PionIdentity { version: "0.2.0".into(), stamp: None }));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_last_good_pion_is_kept_by_link_once_per_identity_and_never_half() {
        let dir = temp("pion-last-good");
        let run = dir.join("run");
        std::fs::create_dir_all(&run).unwrap();
        let src = dir.join("stillfail-station-pion");
        std::fs::write(&src, b"v1").unwrap();
        let v1 = PionIdentity { version: "0.1.0".into(), stamp: Some("s1".into()) };
        assert_eq!(read_pion_last_good(&run), None);
        assert_eq!(save_pion_last_good(&run, &src, &v1).unwrap(), PionLastGoodSaved::Linked);
        let kept = read_pion_last_good(&run).unwrap();
        assert_eq!(kept.identity(), v1);
        assert!(kept.saved_at_ms > 0);
        assert_eq!(std::fs::read(pion_last_good_binary(&run)).unwrap(), b"v1");
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            assert_eq!(std::fs::metadata(&src).unwrap().ino(), std::fs::metadata(pion_last_good_binary(&run)).unwrap().ino(), "a hard link");
        }
        // The same identity again: nothing done.
        assert_eq!(save_pion_last_good(&run, &src, &v1).unwrap(), PionLastGoodSaved::Unchanged);
        // The kept file itself given as the source: nothing done.
        let v9 = PionIdentity { version: "0.9.0".into(), stamp: None };
        assert_eq!(save_pion_last_good(&run, &pion_last_good_binary(&run), &v9).unwrap(), PionLastGoodSaved::Unchanged);
        assert_eq!(read_pion_last_good(&run).unwrap().identity(), v1);

        // An update puts a new file in the release's place (rename): the kept one stays v1 until v2 is kept.
        let new = dir.join("new");
        std::fs::write(&new, b"v2").unwrap();
        std::fs::rename(&new, &src).unwrap();
        assert_eq!(std::fs::read(pion_last_good_binary(&run)).unwrap(), b"v1");
        let v2 = PionIdentity { version: "0.2.0".into(), stamp: None };
        save_pion_last_good(&run, &src, &v2).unwrap();
        assert_eq!(read_pion_last_good(&run).unwrap().identity(), v2);
        assert_eq!(std::fs::read(pion_last_good_binary(&run)).unwrap(), b"v2");
        let mut leftovers: Vec<_> = std::fs::read_dir(run.join(PION_LAST_GOOD_DIR)).unwrap().map(|e| e.unwrap().file_name()).collect();
        leftovers.sort();
        assert_eq!(leftovers, ["meta.json", "station"], "only station/ and meta.json");
        assert_eq!(std::fs::read_dir(run.join(PION_LAST_GOOD_DIR).join("station")).unwrap().count(), 1, "only the binary");

        // A missing source fails and leaves what is kept.
        assert!(save_pion_last_good(&run, &dir.join("gone"), &v1).is_err());
        assert_eq!(read_pion_last_good(&run).unwrap().identity(), v2);

        // No meta.json (a launcher ended half way), a meta.json that does not read, or no binary: nothing is kept.
        std::fs::remove_file(run.join(PION_LAST_GOOD_DIR).join(PION_LAST_GOOD_META)).unwrap();
        assert_eq!(read_pion_last_good(&run), None);
        std::fs::write(run.join(PION_LAST_GOOD_DIR).join(PION_LAST_GOOD_META), "{no").unwrap();
        assert_eq!(read_pion_last_good(&run), None);
        std::fs::write(run.join(PION_LAST_GOOD_DIR).join(PION_LAST_GOOD_META), r#"{"version":"0.2.0"}"#).unwrap();
        assert!(read_pion_last_good(&run).is_some());
        std::fs::remove_file(pion_last_good_binary(&run)).unwrap();
        assert_eq!(read_pion_last_good(&run), None);

        assert!(v1.same_as(&PionIdentity { version: "0.1.0".into(), stamp: None }));
        assert!(!v1.same_as(&PionIdentity { version: "0.1.0".into(), stamp: Some("s2".into()) }));
        assert!(!v1.same_as(&v2));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn pion_last_good_survives_a_blocked_previous_slot() {
        check_failed_rotation("blocked-slot", |prev| std::fs::write(prev, b"blocked").unwrap());
    }

    #[test]
    fn pion_last_good_survives_blocked_previous_metadata() {
        check_failed_rotation("blocked-meta", |prev| std::fs::create_dir_all(prev.join(PION_LAST_GOOD_META)).unwrap());
    }

    fn check_failed_rotation(name: &str, block: impl FnOnce(&Path)) {
        let dir = temp(name);
        let run = dir.join("run");
        let main = run.join(PION_LAST_GOOD_DIR);
        let prev = run.join(PION_LAST_GOOD_PREV_DIR);
        let src = dir.join("station").join(PION_LAST_GOOD_BINARY);
        std::fs::create_dir_all(src.parent().unwrap()).unwrap();
        std::fs::write(dir.join("BUILD"), b"16351\n").unwrap();
        std::fs::write(&src, b"v1").unwrap();
        let v1 = PionIdentity { version: "0.1.16351".into(), stamp: Some("s1".into()) };
        save_pion_last_good(&run, &src, &v1).unwrap();
        let original = read_pion_last_good(&run).unwrap();
        assert_eq!(original.identity(), v1);

        block(&prev);
        std::fs::remove_file(&src).unwrap();
        std::fs::write(dir.join("BUILD"), b"16354\n").unwrap();
        std::fs::write(&src, b"v2").unwrap();
        let v2 = PionIdentity { version: "0.1.16354".into(), stamp: Some("s2".into()) };
        assert!(save_pion_last_good(&run, &src, &v2).is_err());
        assert_eq!(read_pion_last_good(&run), Some(original));
        assert_eq!(std::fs::read(main.join(PION_LAST_GOOD_BUILD)).unwrap(), b"16351\n");
        assert_eq!(std::fs::read(kept_binary(&main)).unwrap(), b"v1");
        for slot in [main, prev].iter().filter(|slot| slot.is_dir()) {
            for entry in std::fs::read_dir(slot.join(PION_LAST_GOOD_STATION)).unwrap() {
                assert!(!entry.unwrap().file_name().to_string_lossy().contains(".tmp-"));
            }
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn pion_last_good_rotates_only_on_a_new_stamp_after_staging() {
        let dir = temp("pion-rotation");
        let run = dir.join("run");
        let prev = run.join(PION_LAST_GOOD_PREV_DIR);
        let src = dir.join("station").join(PION_LAST_GOOD_BINARY);
        std::fs::create_dir_all(src.parent().unwrap()).unwrap();
        let install = |build: &str| {
            std::fs::write(dir.join("BUILD"), build).unwrap();
            std::fs::write(dir.join("new"), build).unwrap();
            std::fs::rename(dir.join("new"), &src).unwrap();
            let id = PionIdentity { version: format!("0.1.{build}"), stamp: Some(format!("s{build}")) };
            save_pion_last_good(&run, &src, &id).unwrap();
            let record = read_pion_last_good(&run).unwrap();
            assert_eq!(record.identity(), id);
            assert_eq!(save_pion_last_good(&run, &src, &id).unwrap(), PionLastGoodSaved::Unchanged);
            record
        };
        let v1 = install("16351");
        assert!(!prev.exists());
        let v2 = install("16354");
        let check = |slot: &Path, record: &PionLastGoodRecord, build: &str| {
            assert_eq!(read_kept(slot).as_ref(), Some(record));
            assert_eq!(std::fs::read_to_string(kept_binary(slot)).unwrap(), build);
            assert_eq!(std::fs::read_to_string(slot.join("BUILD")).unwrap(), build);
        };
        check(&prev, &v1, "16351");
        assert_eq!(save_pion_last_good(&run, &kept_binary(&prev), &v1.identity()).unwrap(), PionLastGoodSaved::Unchanged);
        assert!(save_pion_last_good(&run, &dir.join("missing"), &v1.identity()).is_err());
        check(&run.join(PION_LAST_GOOD_DIR), &v2, "16354");
        check(&prev, &v1, "16351");
        std::fs::remove_file(run.join(PION_LAST_GOOD_DIR).join("BUILD")).unwrap();
        save_pion_last_good(&run, &src, &v2.identity()).unwrap();
        check(&prev, &v1, "16351");
        let repaired = read_pion_last_good(&run).unwrap();
        let v3 = install("16399");
        check(&run.join(PION_LAST_GOOD_DIR), &v3, "16399");
        forget_pion_last_good(&run);
        check(&prev, &repaired, "16354");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn the_last_good_pion_is_kept_with_its_releases_build_as_a_release_holds_it() {
        let dir = temp("pion-last-good-build");
        let run = dir.join("run");
        let app = dir.join("app");
        std::fs::create_dir_all(app.join("station")).unwrap();
        let src = app.join("station").join(PION_LAST_GOOD_BINARY);
        std::fs::write(&src, b"v1").unwrap();
        std::fs::write(app.join("BUILD"), "16351\n").unwrap();
        // What an older launcher kept: the flat file beside meta.json.
        let kept_dir = run.join(PION_LAST_GOOD_DIR);
        std::fs::create_dir_all(&kept_dir).unwrap();
        std::fs::write(kept_dir.join(PION_LAST_GOOD_BINARY), b"old").unwrap();
        std::fs::write(kept_dir.join(PION_LAST_GOOD_META), r#"{"version":"0.1.16351","stamp":"s1"}"#).unwrap();
        assert_eq!(read_pion_last_good(&run), None, "the flat file is not run");
        // A program named without its release (relative, under two directories) reads no BUILD where it is run.
        assert_eq!(release_build(Path::new(PION_LAST_GOOD_BINARY)), None);
        assert_eq!(release_build(&Path::new("station").join(PION_LAST_GOOD_BINARY)), None);

        let v1 = PionIdentity { version: "0.1.16351".into(), stamp: Some("s1".into()) };
        assert_eq!(save_pion_last_good(&run, &src, &v1).unwrap(), PionLastGoodSaved::Linked);
        assert_eq!(pion_last_good_binary(&run), kept_dir.join("station").join(PION_LAST_GOOD_BINARY));
        assert_eq!(std::fs::read(pion_last_good_binary(&run)).unwrap(), b"v1");
        assert_eq!(std::fs::read_to_string(kept_dir.join("BUILD")).unwrap(), "16351\n");
        assert!(!kept_dir.join(PION_LAST_GOOD_BINARY).exists(), "the flat file goes");
        assert_eq!(read_pion_last_good(&run).unwrap().identity(), v1);
        assert_eq!(save_pion_last_good(&run, &src, &v1).unwrap(), PionLastGoodSaved::Unchanged);

        // Its BUILD lost or changed: kept again.
        std::fs::remove_file(kept_dir.join("BUILD")).unwrap();
        assert_eq!(save_pion_last_good(&run, &src, &v1).unwrap(), PionLastGoodSaved::Linked);
        assert_eq!(std::fs::read_to_string(kept_dir.join("BUILD")).unwrap(), "16351\n");
        // A release without BUILD: none is left from before.
        std::fs::remove_file(app.join("BUILD")).unwrap();
        let v2 = PionIdentity { version: "0.1.0".into(), stamp: Some("s2".into()) };
        assert_eq!(save_pion_last_good(&run, &src, &v2).unwrap(), PionLastGoodSaved::Linked);
        assert!(!kept_dir.join("BUILD").exists());
        assert_eq!(read_pion_last_good(&run).unwrap().identity(), v2);
        let mut left: Vec<_> = std::fs::read_dir(&kept_dir).unwrap().map(|e| e.unwrap().file_name()).collect();
        left.sort();
        assert_eq!(left, ["meta.json", "station"]);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
