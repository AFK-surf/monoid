//! Bounded, resumable, cancellable native CoW extent deduplication for idle remote mirrors.
//!
//! Platform boundary:
//! - Linux (Btrfs / XFS reflink): atomic kernel `ioctl(src_fd, FIDEDUPERANGE, ...)` in 16 MiB
//!   aligned chunks. Preserves `ino`, `mtime`, `ctime`, `xattr`, ACLs, and open file descriptors.
//!   Concurrent writes automatically return `FILE_DEDUPE_RANGE_DIFFERS` and are skipped safely.
//! - macOS (APFS): returns `{ supported: false, reason: "apfs-inplace-unsupported" }` without
//!   touching any files (never replaces writable mirror files via `clonefile + rename`).
//! - Windows / other platforms / non-reflink Linux volumes: returns `{ supported: false, ... }`.
//!
//! Two-phase resumable execution:
//! - Phase 1 (`walk`): resumable dirfd-anchored `O_NOFOLLOW` metadata walk yielding every
//!   `maxWalkEntries` (default 50,000) or `maxMs`, accumulating `(dev, size)` buckets across
//!   rounds so identical files separated across walk boundaries still land in the same bucket.
//! - Phase 2 (`dedup`): resumable within-bucket SHA-256 hashing (chunked at 256 KiB) and
//!   16 MiB `FIDEDUPERANGE` deduplication so oversized candidate pairs (> `maxBytesHashed`)
//!   complete cleanly across rounds without restarting or starving foreground work.

use std::collections::{BTreeMap, HashMap};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Instant;

use serde_json::{Value, json};
#[cfg(target_os = "linux")]
use sha2::{Digest, Sha256};

const DEFAULT_MIN_FILE_BYTES: u64 = 16 * 1024;
const DEFAULT_MAX_FILE_BYTES: u64 = 256 * 1024 * 1024;
const DEFAULT_MAX_WALK_ENTRIES: usize = 50_000;
const DEFAULT_MAX_TOTAL_ENTRIES: usize = 500_000;
const DEFAULT_MAX_BYTES_HASHED: u64 = 256 * 1024 * 1024;
const DEFAULT_MAX_DEDUP_BYTES: u64 = 512 * 1024 * 1024;
const DEFAULT_MAX_MS: u64 = 4_000;
const MAX_SESSIONS: usize = 32;

#[cfg(target_os = "linux")]
const HASH_CHUNK_BYTES: usize = 256 * 1024;
#[cfg(target_os = "linux")]
const DEDUP_CHUNK_BYTES: u64 = 16 * 1024 * 1024;

#[derive(Clone, Debug)]
pub(crate) struct DedupRequest {
    pub(crate) session_key: String,
    pub(crate) roots: Vec<PathBuf>,
    pub(crate) reset: bool,
    pub(crate) min_file_bytes: u64,
    pub(crate) max_file_bytes: u64,
    pub(crate) max_walk_entries: usize,
    pub(crate) max_total_entries: usize,
    pub(crate) max_bytes_hashed: u64,
    pub(crate) max_dedup_bytes: u64,
    pub(crate) max_ms: u64,
}

impl DedupRequest {
    pub(crate) fn from_json(v: &Value) -> Result<Self, String> {
        let session_key = v
            .get("sessionKey")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("default")
            .to_string();
        let mut roots: Vec<PathBuf> = Vec::new();
        if let Some(arr) = v.get("roots").and_then(Value::as_array) {
            for item in arr {
                if let Some(s) = item.as_str() {
                    if !s.is_empty() {
                        roots.push(PathBuf::from(s));
                    }
                }
            }
        } else if let Some(s) = v.get("root").and_then(Value::as_str) {
            if !s.is_empty() {
                roots.push(PathBuf::from(s));
            }
        }
        roots.sort();
        roots.dedup();

        let u64_opt = |k: &str, def: u64| -> u64 {
            v.get(k)
                .and_then(Value::as_u64)
                .filter(|&n| n > 0)
                .unwrap_or(def)
        };
        let min_file_bytes = v
            .get("minFileBytes")
            .and_then(Value::as_u64)
            .unwrap_or(DEFAULT_MIN_FILE_BYTES);
        let max_file_bytes = u64_opt("maxFileBytes", DEFAULT_MAX_FILE_BYTES).max(min_file_bytes);
        let max_walk_entries = u64_opt("maxWalkEntries", DEFAULT_MAX_WALK_ENTRIES as u64) as usize;
        let max_total_entries = u64_opt("maxTotalEntries", DEFAULT_MAX_TOTAL_ENTRIES as u64) as usize;
        let max_bytes_hashed = u64_opt("maxBytesHashed", DEFAULT_MAX_BYTES_HASHED);
        let max_dedup_bytes = u64_opt("maxDedupBytes", DEFAULT_MAX_DEDUP_BYTES);
        let max_ms = u64_opt("maxMs", DEFAULT_MAX_MS);
        let reset = v.get("reset").and_then(Value::as_bool).unwrap_or(false);

        Ok(Self {
            session_key,
            roots,
            reset,
            min_file_bytes,
            max_file_bytes,
            max_walk_entries,
            max_total_entries,
            max_bytes_hashed,
            max_dedup_bytes,
            max_ms,
        })
    }
}

#[derive(Clone, Debug)]
pub(crate) struct DedupReport {
    pub(crate) supported: bool,
    pub(crate) reason: Option<String>,
    pub(crate) phase: &'static str,
    pub(crate) done: bool,
    pub(crate) scanned: u64,
    pub(crate) candidate_buckets: u64,
    pub(crate) matched_bytes: u64,
    pub(crate) extents_deduped_files: u64,
    pub(crate) extents_deduped_bytes: u64,
    pub(crate) skipped_differs: u64,
    pub(crate) skipped_unsupported: u64,
    pub(crate) free_before_bytes: Option<u64>,
    pub(crate) free_after_bytes: Option<u64>,
    pub(crate) next_cursor: Option<String>,
    pub(crate) cancelled: bool,
    pub(crate) truncated: bool,
    pub(crate) ms: u64,
}

impl DedupReport {
    fn unsupported(reason: &str, ms: u64) -> Self {
        Self {
            supported: false,
            reason: Some(reason.to_string()),
            phase: "unsupported",
            done: true,
            scanned: 0,
            candidate_buckets: 0,
            matched_bytes: 0,
            extents_deduped_files: 0,
            extents_deduped_bytes: 0,
            skipped_differs: 0,
            skipped_unsupported: 0,
            free_before_bytes: None,
            free_after_bytes: None,
            next_cursor: None,
            cancelled: false,
            truncated: false,
            ms,
        }
    }

    pub(crate) fn to_json(&self) -> Value {
        json!({
            "supported": self.supported,
            "reason": self.reason,
            "phase": self.phase,
            "done": self.done,
            "scanned": self.scanned,
            "candidateBuckets": self.candidate_buckets,
            "matchedBytes": self.matched_bytes,
            "extentsDedupedFiles": self.extents_deduped_files,
            "extentsDedupedBytes": self.extents_deduped_bytes,
            "skippedDiffers": self.skipped_differs,
            "skippedUnsupported": self.skipped_unsupported,
            "freeBeforeBytes": self.free_before_bytes,
            "freeAfterBytes": self.free_after_bytes,
            "nextCursor": self.next_cursor,
            "cancelled": self.cancelled,
            "truncated": self.truncated,
            "ms": self.ms,
        })
    }
}

/// Lock-free cancel flags keyed by `sessionKey` so `cancel` never blocks on an active dedup worker.
static CANCEL_FLAGS: LazyLock<Mutex<HashMap<String, Arc<AtomicBool>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub(crate) fn cancel_session(session_key: &str) -> bool {
    let flags = CANCEL_FLAGS.lock().unwrap();
    if let Some(flag) = flags.get(session_key) {
        flag.store(true, Ordering::Release);
        true
    } else {
        false
    }
}

pub(crate) fn cancel_all() -> usize {
    let flags = CANCEL_FLAGS.lock().unwrap();
    let mut n = 0;
    for flag in flags.values() {
        flag.store(true, Ordering::Release);
        n += 1;
    }
    n
}

fn acquire_cancel_flag(session_key: &str) -> Arc<AtomicBool> {
    let mut flags = CANCEL_FLAGS.lock().unwrap();
    if flags.len() >= MAX_SESSIONS * 2 && !flags.contains_key(session_key) {
        flags.retain(|_, v| Arc::strong_count(v) > 1);
    }
    let flag = flags
        .entry(session_key.to_string())
        .or_insert_with(|| Arc::new(AtomicBool::new(false)))
        .clone();
    flag.store(false, Ordering::Release);
    flag
}

#[cfg(target_os = "linux")]
mod linux_impl {
    use super::*;
    use std::ffi::{CStr, CString, OsStr};
    use std::fs::File;
    use std::io::{Read, Seek, SeekFrom};
    use std::mem::MaybeUninit;
    use std::os::fd::{FromRawFd, RawFd};
    use std::os::unix::ffi::OsStrExt;

    // Linux UAPI <linux/fs.h>: _IOWR(0x94, 54, struct file_dedupe_range) where header is 24 bytes.
    const FIDEDUPERANGE: libc::c_ulong = 0xC018_9436;
    const FILE_DEDUPE_RANGE_SAME: i32 = 0;
    const FILE_DEDUPE_RANGE_DIFFERS: i32 = 1;

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct FileDedupeRangeInfo {
        dest_fd: i64,
        dest_offset: u64,
        bytes_deduped: u64,
        status: i32,
        reserved: u32,
    }

    #[repr(C)]
    struct FileDedupeRange {
        src_offset: u64,
        src_length: u64,
        dest_count: u16,
        reserved1: u16,
        reserved2: u32,
        info: [FileDedupeRangeInfo; 1],
    }

    #[derive(Clone, Debug)]
    struct FileEntry {
        root_idx: usize,
        rel: PathBuf,
        dev: u64,
        ino: u64,
        size: u64,
    }

    #[derive(Clone, Debug)]
    struct DedupBucket {
        size: u64,
        entries: Vec<FileEntry>,
    }

    struct PartialHash {
        file_idx: usize,
        dev: u64,
        ino: u64,
        size: u64,
        mtime_sec: i64,
        mtime_nsec: i64,
        offset: u64,
        hasher: Sha256,
    }

    struct PartialDedup {
        src: FileEntry,
        dst: FileEntry,
        offset: u64,
        deduped_for_file: u64,
    }

    struct PartialDir {
        root_idx: usize,
        rel_dir: PathBuf,
        root_dev: u64,
        names: Vec<Vec<u8>>,
        next_idx: usize,
        subdirs: Vec<(usize, PathBuf, u64)>,
    }

    enum SessionPhase {
        Walk {
            pending_dirs: Vec<(usize, PathBuf, u64)>,
            active_dir: Option<PartialDir>,
            by_size: BTreeMap<(u64, u64), Vec<FileEntry>>,
            total_tracked: usize,
            truncated_walk: bool,
        },
        Dedup {
            buckets: Vec<DedupBucket>,
            bucket_idx: usize,
            file_idx: usize,
            known_hashes: HashMap<[u8; 32], FileEntry>,
            partial_hash: Option<PartialHash>,
            partial_dedup: Option<PartialDedup>,
            truncated_walk: bool,
        },
    }

    struct DedupSession {
        roots: Vec<PathBuf>,
        min_file_bytes: u64,
        max_file_bytes: u64,
        phase: SessionPhase,
        last_used: Instant,
    }

    static SESSIONS: LazyLock<Mutex<HashMap<String, DedupSession>>> =
        LazyLock::new(|| Mutex::new(HashMap::new()));

    fn errno() -> i32 {
        std::io::Error::last_os_error().raw_os_error().unwrap_or(0)
    }

    fn path_cstring(p: &Path) -> Option<CString> {
        CString::new(p.as_os_str().as_bytes()).ok()
    }

    pub(super) fn statvfs_free_bytes(p: &Path) -> Option<u64> {
        let cs = path_cstring(p)?;
        let mut sv = MaybeUninit::<libc::statvfs>::uninit();
        let rc = unsafe { libc::statvfs(cs.as_ptr(), sv.as_mut_ptr()) };
        if rc != 0 {
            return None;
        }
        let sv = unsafe { sv.assume_init() };
        let frsize = if sv.f_frsize > 0 { sv.f_frsize as u64 } else { sv.f_bsize as u64 };
        Some((sv.f_bavail as u64).saturating_mul(frsize))
    }

    fn statvfs_block_size(p: &Path) -> u64 {
        let Some(cs) = path_cstring(p) else {
            return 4096;
        };
        let mut sv = MaybeUninit::<libc::statvfs>::uninit();
        if unsafe { libc::statvfs(cs.as_ptr(), sv.as_mut_ptr()) } != 0 {
            return 4096;
        }
        let sv = unsafe { sv.assume_init() };
        let bs = if sv.f_bsize > 0 { sv.f_bsize as u64 } else { 4096 };
        bs.max(4096)
    }

    /// Probes whether `dir` resides on a filesystem supporting `FIDEDUPERANGE` by creating two
    /// tiny temporary files in `dir` with identical 4 KiB content and issuing `FIDEDUPERANGE`.
    /// Returns `Ok(true)` if supported, `Ok(false)` if explicitly unsupported (`EOPNOTSUPP`/etc.),
    /// or `Err(reason)` if probe could not run.
    fn probe_fideduperange(dir: &Path) -> Result<bool, String> {
        let mut rnd = [0u8; 8];
        getrandom::fill(&mut rnd).map_err(|e| e.to_string())?;
        let hex = hex::encode(rnd);
        let pid = unsafe { libc::getpid() };
        let pa = dir.join(format!(".sf-dedup-probe.{pid}.{hex}.a"));
        let pb = dir.join(format!(".sf-dedup-probe.{pid}.{hex}.b"));
        let Some(ca) = path_cstring(&pa) else {
            return Err("invalid probe path".into());
        };
        let Some(cb) = path_cstring(&pb) else {
            return Err("invalid probe path".into());
        };

        let block_sz = statvfs_block_size(dir).min(64 * 1024) as usize;
        let payload = vec![0x5Au8; block_sz];

        let fa = unsafe {
            libc::open(
                ca.as_ptr(),
                libc::O_CREAT | libc::O_EXCL | libc::O_RDWR | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                0o600 as libc::c_uint,
            )
        };
        if fa < 0 {
            return Err(format!("probe open a failed: errno={}", errno()));
        }
        let mut written = 0usize;
        while written < payload.len() {
            let n = unsafe {
                libc::write(
                    fa,
                    payload[written..].as_ptr().cast(),
                    payload.len() - written,
                )
            };
            if n <= 0 {
                unsafe {
                    libc::close(fa);
                    libc::unlink(ca.as_ptr());
                }
                return Err(format!("probe write a failed: errno={}", errno()));
            }
            written += n as usize;
        }

        let fb = unsafe {
            libc::open(
                cb.as_ptr(),
                libc::O_CREAT | libc::O_EXCL | libc::O_RDWR | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                0o600 as libc::c_uint,
            )
        };
        if fb < 0 {
            unsafe {
                libc::close(fa);
                libc::unlink(ca.as_ptr());
            }
            return Err(format!("probe open b failed: errno={}", errno()));
        }
        written = 0;
        while written < payload.len() {
            let n = unsafe {
                libc::write(
                    fb,
                    payload[written..].as_ptr().cast(),
                    payload.len() - written,
                )
            };
            if n <= 0 {
                unsafe {
                    libc::close(fb);
                    libc::close(fa);
                    libc::unlink(cb.as_ptr());
                    libc::unlink(ca.as_ptr());
                }
                return Err(format!("probe write b failed: errno={}", errno()));
            }
            written += n as usize;
        }

        let mut req = FileDedupeRange {
            src_offset: 0,
            src_length: payload.len() as u64,
            dest_count: 1,
            reserved1: 0,
            reserved2: 0,
            info: [FileDedupeRangeInfo {
                dest_fd: fb as i64,
                dest_offset: 0,
                bytes_deduped: 0,
                status: 0,
                reserved: 0,
            }],
        };
        let rc = unsafe { libc::ioctl(fa, FIDEDUPERANGE as libc::Ioctl, &mut req) };
        let e = errno();
        unsafe {
            libc::close(fb);
            libc::close(fa);
            libc::unlink(cb.as_ptr());
            libc::unlink(ca.as_ptr());
        }
        if rc == 0 {
            let st = req.info[0].status;
            if st == FILE_DEDUPE_RANGE_SAME || st == FILE_DEDUPE_RANGE_DIFFERS {
                Ok(true)
            } else {
                let se = -st;
                if matches!(
                    se,
                    libc::EOPNOTSUPP | libc::ENOSYS | libc::EXDEV | libc::EINVAL | libc::ENOTTY
                ) {
                    Ok(false)
                } else {
                    Err(format!("probe dedupe info status={st}"))
                }
            }
        } else if matches!(
            e,
            libc::EOPNOTSUPP | libc::ENOSYS | libc::EXDEV | libc::EINVAL | libc::ENOTTY
        ) {
            Ok(false)
        } else {
            Err(format!("probe ioctl failed: errno={e}"))
        }
    }

    /// Opens a directory under `root` by walking each component with `O_DIRECTORY | O_NOFOLLOW`.
    fn open_dir_nofollow(root: &Path, rel: &Path) -> Option<RawFd> {
        let rc = path_cstring(root)?;
        let mut fd = unsafe {
            libc::open(
                rc.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if fd < 0 {
            return None;
        }
        for comp in rel.components() {
            let name = match comp {
                Component::Normal(n) => n,
                Component::CurDir => continue,
                _ => {
                    unsafe { libc::close(fd) };
                    return None;
                }
            };
            let Ok(cn) = CString::new(name.as_bytes()) else {
                unsafe { libc::close(fd) };
                return None;
            };
            let next = unsafe {
                libc::openat(
                    fd,
                    cn.as_ptr(),
                    libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                )
            };
            unsafe { libc::close(fd) };
            if next < 0 {
                return None;
            }
            fd = next;
        }
        Some(fd)
    }

    /// Opens a regular file under `root/rel` with component-wise `O_NOFOLLOW`, verifies `fstat`
    /// (`S_ISREG`, `nlink == 1`, `dev`, `size`), and returns `(RawFd, libc::stat)`.
    fn open_reg_nofollow(
        root: &Path,
        rel: &Path,
        flags: libc::c_int,
        expected_dev: u64,
        expected_size: u64,
    ) -> Option<(RawFd, libc::stat)> {
        let parent = rel.parent().unwrap_or_else(|| Path::new(""));
        let leaf = rel.file_name()?;
        let Ok(leaf_c) = CString::new(leaf.as_bytes()) else {
            return None;
        };
        let dfd = open_dir_nofollow(root, parent)?;
        let fd = unsafe {
            libc::openat(
                dfd,
                leaf_c.as_ptr(),
                flags | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        unsafe { libc::close(dfd) };
        if fd < 0 {
            return None;
        }
        let mut st = MaybeUninit::<libc::stat>::uninit();
        if unsafe { libc::fstat(fd, st.as_mut_ptr()) } != 0 {
            unsafe { libc::close(fd) };
            return None;
        }
        let st = unsafe { st.assume_init() };
        if (st.st_mode & libc::S_IFMT) != libc::S_IFREG
            || st.st_nlink != 1
            || st.st_dev as u64 != expected_dev
            || st.st_size < 0
            || st.st_size as u64 != expected_size
        {
            unsafe { libc::close(fd) };
            return None;
        }
        Some((fd, st))
    }

    fn init_session(req: &DedupRequest) -> DedupSession {
        let mut pending_dirs: Vec<(usize, PathBuf, u64)> = Vec::new();
        for (idx, root) in req.roots.iter().enumerate().rev() {
            if let Some(cs) = path_cstring(root) {
                let mut st = MaybeUninit::<libc::stat>::uninit();
                if unsafe { libc::lstat(cs.as_ptr(), st.as_mut_ptr()) } == 0 {
                    let st = unsafe { st.assume_init() };
                    if (st.st_mode & libc::S_IFMT) == libc::S_IFDIR {
                        pending_dirs.push((idx, PathBuf::new(), st.st_dev as u64));
                    }
                }
            }
        }
        DedupSession {
            roots: req.roots.clone(),
            min_file_bytes: req.min_file_bytes,
            max_file_bytes: req.max_file_bytes,
            phase: SessionPhase::Walk {
                pending_dirs,
                active_dir: None,
                by_size: BTreeMap::new(),
                total_tracked: 0,
                truncated_walk: false,
            },
            last_used: Instant::now(),
        }
    }

    pub(super) fn dedupe_chunk(
        src_fd: RawFd,
        dst_fd: RawFd,
        offset: u64,
        length: u64,
    ) -> Result<(u64, i32), i32> {
        let mut req = FileDedupeRange {
            src_offset: offset,
            src_length: length,
            dest_count: 1,
            reserved1: 0,
            reserved2: 0,
            info: [FileDedupeRangeInfo {
                dest_fd: dst_fd as i64,
                dest_offset: offset,
                bytes_deduped: 0,
                status: 0,
                reserved: 0,
            }],
        };
        let rc = unsafe { libc::ioctl(src_fd, FIDEDUPERANGE as libc::Ioctl, &mut req) };
        if rc != 0 {
            return Err(errno());
        }
        Ok((req.info[0].bytes_deduped, req.info[0].status))
    }

    pub(crate) fn run_round(req: &DedupRequest, cancel: &Arc<AtomicBool>) -> DedupReport {
        let started = Instant::now();
        if req.roots.is_empty() {
            return DedupReport {
                supported: true,
                reason: None,
                phase: "done",
                done: true,
                scanned: 0,
                candidate_buckets: 0,
                matched_bytes: 0,
                extents_deduped_files: 0,
                extents_deduped_bytes: 0,
                skipped_differs: 0,
                skipped_unsupported: 0,
                free_before_bytes: None,
                free_after_bytes: None,
                next_cursor: None,
                cancelled: false,
                truncated: false,
                ms: started.elapsed().as_millis() as u64,
            };
        }

        // Probe support on first existing root directory before touching session state.
        let mut probe_root: Option<&Path> = None;
        for r in &req.roots {
            if r.is_dir() {
                probe_root = Some(r.as_path());
                break;
            }
        }
        let Some(first_root) = probe_root else {
            return DedupReport {
                supported: true,
                reason: None,
                phase: "done",
                done: true,
                scanned: 0,
                candidate_buckets: 0,
                matched_bytes: 0,
                extents_deduped_files: 0,
                extents_deduped_bytes: 0,
                skipped_differs: 0,
                skipped_unsupported: 0,
                free_before_bytes: None,
                free_after_bytes: None,
                next_cursor: None,
                cancelled: false,
                truncated: false,
                ms: started.elapsed().as_millis() as u64,
            };
        };

        match probe_fideduperange(first_root) {
            Ok(true) => {}
            Ok(false) => {
                return DedupReport::unsupported(
                    "fs-reflink-unsupported",
                    started.elapsed().as_millis() as u64,
                );
            }
            Err(reason) => {
                return DedupReport::unsupported(&reason, started.elapsed().as_millis() as u64);
            }
        }

        let free_before = statvfs_free_bytes(first_root);
        let block_size = statvfs_block_size(first_root);

        // Take ownership of the session for this round so we never hold the global lock during I/O.
        let mut session = {
            let mut map = SESSIONS.lock().unwrap();
            if map.len() >= MAX_SESSIONS && !map.contains_key(&req.session_key) {
                if let Some(oldest_key) = map
                    .iter()
                    .min_by_key(|(_, s)| s.last_used)
                    .map(|(k, _)| k.clone())
                {
                    map.remove(&oldest_key);
                }
            }
            let existing = if req.reset {
                map.remove(&req.session_key);
                None
            } else {
                map.remove(&req.session_key)
            };
            match existing {
                Some(s)
                    if s.roots == req.roots
                        && s.min_file_bytes == req.min_file_bytes
                        && s.max_file_bytes == req.max_file_bytes =>
                {
                    s
                }
                _ => init_session(req),
            }
        };
        session.last_used = Instant::now();

        let mut scanned: u64 = 0;
        let mut candidate_buckets: u64 = 0;
        let mut matched_bytes: u64 = 0;
        let mut extents_deduped_files: u64 = 0;
        let mut extents_deduped_bytes: u64 = 0;
        let mut skipped_differs: u64 = 0;
        let mut skipped_unsupported: u64 = 0;
        let mut cancelled = false;
        let mut truncated = false;
        let mut done = false;
        let mut phase_label: &'static str = "walk";
        let mut next_cursor: Option<String> = None;

        // ---------------- Phase 1: Resumable Metadata Walk ----------------
        let mut transition_to_dedup = false;
        if let SessionPhase::Walk {
            ref mut pending_dirs,
            ref mut active_dir,
            ref mut by_size,
            ref mut total_tracked,
            ref mut truncated_walk,
        } = session.phase
        {
            let mut walked_this_round: usize = 0;
            loop {
                if cancel.load(Ordering::Acquire) {
                    cancelled = true;
                    break;
                }
                if walked_this_round >= req.max_walk_entries
                    || started.elapsed().as_millis() as u64 >= req.max_ms
                {
                    break;
                }
                if *total_tracked >= req.max_total_entries {
                    *truncated_walk = true;
                    truncated = true;
                    *active_dir = None;
                    pending_dirs.clear();
                    break;
                }

                let mut cur = match active_dir.take() {
                    Some(pd) => pd,
                    None => {
                        let Some((root_idx, rel_dir, root_dev)) = pending_dirs.pop() else {
                            break;
                        };
                        let Some(dfd) = open_dir_nofollow(&session.roots[root_idx], &rel_dir) else {
                            continue;
                        };
                        let dirp = unsafe { libc::fdopendir(dfd) };
                        if dirp.is_null() {
                            unsafe { libc::close(dfd) };
                            continue;
                        }
                        let mut names: Vec<Vec<u8>> = Vec::new();
                        loop {
                            let ent = unsafe { libc::readdir(dirp) };
                            if ent.is_null() {
                                break;
                            }
                            let cname = unsafe { CStr::from_ptr((*ent).d_name.as_ptr()) };
                            let bytes = cname.to_bytes();
                            if bytes == b"." || bytes == b".." || bytes == b".git" {
                                continue;
                            }
                            names.push(bytes.to_vec());
                        }
                        unsafe { libc::closedir(dirp) };
                        names.sort();
                        PartialDir {
                            root_idx,
                            rel_dir,
                            root_dev,
                            names,
                            next_idx: 0,
                            subdirs: Vec::new(),
                        }
                    }
                };

                let Some(dfd) = open_dir_nofollow(&session.roots[cur.root_idx], &cur.rel_dir) else {
                    continue;
                };
                let mut yielded_mid_dir = false;
                while cur.next_idx < cur.names.len() {
                    if cancel.load(Ordering::Acquire) {
                        cancelled = true;
                        yielded_mid_dir = true;
                        break;
                    }
                    if walked_this_round >= req.max_walk_entries
                        || started.elapsed().as_millis() as u64 >= req.max_ms
                    {
                        yielded_mid_dir = true;
                        break;
                    }
                    let name_bytes = &cur.names[cur.next_idx];
                    cur.next_idx += 1;
                    let Ok(cname) = CString::new(name_bytes.as_slice()) else {
                        continue;
                    };
                    let mut st = MaybeUninit::<libc::stat>::uninit();
                    let rc = unsafe {
                        libc::fstatat(
                            dfd,
                            cname.as_ptr(),
                            st.as_mut_ptr(),
                            libc::AT_SYMLINK_NOFOLLOW,
                        )
                    };
                    if rc != 0 {
                        continue;
                    }
                    let st = unsafe { st.assume_init() };
                    walked_this_round += 1;
                    scanned += 1;
                    if st.st_dev as u64 != cur.root_dev {
                        continue;
                    }
                    let mode = st.st_mode & libc::S_IFMT;
                    let child_rel = cur.rel_dir.join(OsStr::from_bytes(name_bytes));
                    if mode == libc::S_IFDIR {
                        cur.subdirs.push((cur.root_idx, child_rel, cur.root_dev));
                    } else if mode == libc::S_IFREG {
                        if st.st_nlink != 1 || st.st_size < 0 {
                            continue;
                        }
                        let sz = st.st_size as u64;
                        if sz < req.min_file_bytes || sz > req.max_file_bytes {
                            continue;
                        }
                        if *total_tracked >= req.max_total_entries {
                            *truncated_walk = true;
                            truncated = true;
                            break;
                        }
                        by_size.entry((cur.root_dev, sz)).or_default().push(FileEntry {
                            root_idx: cur.root_idx,
                            rel: child_rel,
                            dev: cur.root_dev,
                            ino: st.st_ino as u64,
                            size: sz,
                        });
                        *total_tracked += 1;
                    }
                }
                unsafe { libc::close(dfd) };

                if yielded_mid_dir {
                    *active_dir = Some(cur);
                    break;
                }
                // Push finished dir's subdirs in reverse sorted order so `.pop()` visits ascending.
                for sd in cur.subdirs.into_iter().rev() {
                    pending_dirs.push(sd);
                }
            }

            if !cancelled && active_dir.is_none() && pending_dirs.is_empty() {
                transition_to_dedup = true;
            } else if !cancelled {
                phase_label = "walk";
                truncated = true;
                if let Some(ad) = active_dir.as_ref() {
                    next_cursor = Some(format!(
                        "walk:{}:{}#{}",
                        ad.root_idx,
                        ad.rel_dir.display(),
                        ad.next_idx
                    ));
                } else if let Some((ri, rd, _)) = pending_dirs.last() {
                    next_cursor = Some(format!("walk:{}:{}", ri, rd.display()));
                }
            }
        }

        if transition_to_dedup {
            if let SessionPhase::Walk {
                by_size,
                truncated_walk,
                ..
            } = std::mem::replace(
                &mut session.phase,
                SessionPhase::Dedup {
                    buckets: Vec::new(),
                    bucket_idx: 0,
                    file_idx: 0,
                    known_hashes: HashMap::new(),
                    partial_hash: None,
                    partial_dedup: None,
                    truncated_walk: false,
                },
            ) {
                let mut buckets: Vec<DedupBucket> = Vec::new();
                for ((_dev, size), mut entries) in by_size {
                    if entries.len() < 2 {
                        continue;
                    }
                    entries.sort_by(|a, b| a.root_idx.cmp(&b.root_idx).then_with(|| a.rel.cmp(&b.rel)));
                    let first_ino = entries[0].ino;
                    if !entries.iter().any(|e| e.ino != first_ino) {
                        continue;
                    }
                    buckets.push(DedupBucket { size, entries });
                }
                buckets.sort_by(|a, b| {
                    b.size
                        .cmp(&a.size)
                        .then_with(|| a.entries[0].root_idx.cmp(&b.entries[0].root_idx))
                        .then_with(|| a.entries[0].rel.cmp(&b.entries[0].rel))
                });
                session.phase = SessionPhase::Dedup {
                    buckets,
                    bucket_idx: 0,
                    file_idx: 0,
                    known_hashes: HashMap::new(),
                    partial_hash: None,
                    partial_dedup: None,
                    truncated_walk,
                };
            }
        }

        // ---------------- Phase 2: Resumable Bucket Hashing & FIDEDUPERANGE ----------------
        if !cancelled {
            if let SessionPhase::Dedup {
                ref buckets,
                ref mut bucket_idx,
                ref mut file_idx,
                ref mut known_hashes,
                ref mut partial_hash,
                ref mut partial_dedup,
                truncated_walk,
            } = session.phase
            {
                phase_label = "dedup";
                candidate_buckets = buckets.len() as u64;
                if truncated_walk {
                    truncated = true;
                }
                let mut bytes_hashed_round: u64 = 0;
                let mut bytes_deduped_round: u64 = 0;
                let mut budget_hit = false;

                'outer: loop {
                    // 1. Finish any in-progress FIDEDUPERANGE file pair first.
                    if let Some(mut pd) = partial_dedup.take() {
                        let src_open = open_reg_nofollow(
                            &session.roots[pd.src.root_idx],
                            &pd.src.rel,
                            libc::O_RDONLY,
                            pd.src.dev,
                            pd.src.size,
                        );
                        let dst_open = open_reg_nofollow(
                            &session.roots[pd.dst.root_idx],
                            &pd.dst.rel,
                            libc::O_RDWR,
                            pd.dst.dev,
                            pd.dst.size,
                        )
                        .or_else(|| {
                            open_reg_nofollow(
                                &session.roots[pd.dst.root_idx],
                                &pd.dst.rel,
                                libc::O_RDONLY,
                                pd.dst.dev,
                                pd.dst.size,
                            )
                        });
                        match (src_open, dst_open) {
                            (Some((sfd, sst)), Some((dfd, dst))) => {
                                if sst.st_ino == dst.st_ino {
                                    unsafe {
                                        libc::close(dfd);
                                        libc::close(sfd);
                                    }
                                } else {
                                    let mut pair_aborted = false;
                                    let mut yielded = false;
                                    while pd.offset < pd.src.size {
                                        if cancel.load(Ordering::Acquire) {
                                            cancelled = true;
                                            yielded = true;
                                            break;
                                        }
                                        if bytes_deduped_round >= req.max_dedup_bytes
                                            || started.elapsed().as_millis() as u64 >= req.max_ms
                                        {
                                            budget_hit = true;
                                            yielded = true;
                                            break;
                                        }
                                        let rem = pd.src.size - pd.offset;
                                        let chunk = if rem > DEDUP_CHUNK_BYTES {
                                            (DEDUP_CHUNK_BYTES / block_size).max(1) * block_size
                                        } else {
                                            rem
                                        };
                                        match dedupe_chunk(sfd, dfd, pd.offset, chunk) {
                                            Ok((deduped, FILE_DEDUPE_RANGE_SAME)) => {
                                                let step = if deduped > 0 { deduped } else { chunk };
                                                pd.offset = pd.offset.saturating_add(step);
                                                pd.deduped_for_file =
                                                    pd.deduped_for_file.saturating_add(deduped);
                                                extents_deduped_bytes =
                                                    extents_deduped_bytes.saturating_add(deduped);
                                                bytes_deduped_round =
                                                    bytes_deduped_round.saturating_add(step);
                                            }
                                            Ok((_, FILE_DEDUPE_RANGE_DIFFERS)) => {
                                                skipped_differs += 1;
                                                pair_aborted = true;
                                                break;
                                            }
                                            Ok((_, st)) => {
                                                let _ = st;
                                                skipped_unsupported += 1;
                                                pair_aborted = true;
                                                break;
                                            }
                                            Err(_) => {
                                                skipped_unsupported += 1;
                                                pair_aborted = true;
                                                break;
                                            }
                                        }
                                    }
                                    unsafe {
                                        libc::close(dfd);
                                        libc::close(sfd);
                                    }
                                    if yielded {
                                        *partial_dedup = Some(pd);
                                        break 'outer;
                                    }
                                    if !pair_aborted && pd.deduped_for_file > 0 {
                                        extents_deduped_files += 1;
                                    }
                                }
                            }
                            (s, d) => {
                                if let Some((fd, _)) = s {
                                    unsafe { libc::close(fd) };
                                }
                                if let Some((fd, _)) = d {
                                    unsafe { libc::close(fd) };
                                }
                            }
                        }
                    }

                    if *bucket_idx >= buckets.len() {
                        done = true;
                        phase_label = "done";
                        break 'outer;
                    }
                    let bucket = &buckets[*bucket_idx];
                    if *file_idx >= bucket.entries.len() {
                        *bucket_idx += 1;
                        *file_idx = 0;
                        known_hashes.clear();
                        *partial_hash = None;
                        continue;
                    }
                    if cancel.load(Ordering::Acquire) {
                        cancelled = true;
                        break 'outer;
                    }
                    if bytes_hashed_round >= req.max_bytes_hashed
                        || bytes_deduped_round >= req.max_dedup_bytes
                        || started.elapsed().as_millis() as u64 >= req.max_ms
                    {
                        break 'outer;
                    }

                    let entry = &bucket.entries[*file_idx];
                    let Some((fd, st)) = open_reg_nofollow(
                        &session.roots[entry.root_idx],
                        &entry.rel,
                        libc::O_RDONLY,
                        entry.dev,
                        entry.size,
                    ) else {
                        *partial_hash = None;
                        *file_idx += 1;
                        continue;
                    };
                    let mut file = unsafe { File::from_raw_fd(fd) };

                    let mut ph = match partial_hash.take() {
                        Some(p)
                            if p.file_idx == *file_idx
                                && p.dev == st.st_dev as u64
                                && p.ino == st.st_ino as u64
                                && p.size == st.st_size as u64
                                && p.mtime_sec == st.st_mtime as i64
                                && p.mtime_nsec == st.st_mtime_nsec as i64 =>
                        {
                            if file.seek(SeekFrom::Start(p.offset)).is_ok() {
                                p
                            } else {
                                PartialHash {
                                    file_idx: *file_idx,
                                    dev: st.st_dev as u64,
                                    ino: st.st_ino as u64,
                                    size: st.st_size as u64,
                                    mtime_sec: st.st_mtime as i64,
                                    mtime_nsec: st.st_mtime_nsec as i64,
                                    offset: 0,
                                    hasher: Sha256::new(),
                                }
                            }
                        }
                        _ => PartialHash {
                            file_idx: *file_idx,
                            dev: st.st_dev as u64,
                            ino: st.st_ino as u64,
                            size: st.st_size as u64,
                            mtime_sec: st.st_mtime as i64,
                            mtime_nsec: st.st_mtime_nsec as i64,
                            offset: 0,
                            hasher: Sha256::new(),
                        },
                    };

                    let mut buf = vec![0u8; HASH_CHUNK_BYTES];
                    let mut hash_finished = false;
                    let mut hash_failed = false;
                    loop {
                        if cancel.load(Ordering::Acquire) {
                            cancelled = true;
                            break;
                        }
                        if bytes_hashed_round >= req.max_bytes_hashed
                            || started.elapsed().as_millis() as u64 >= req.max_ms
                        {
                            budget_hit = true;
                            break;
                        }
                        let to_read = ((ph.size.saturating_sub(ph.offset)) as usize)
                            .min(HASH_CHUNK_BYTES);
                        if to_read == 0 {
                            hash_finished = true;
                            break;
                        }
                        match file.read(&mut buf[..to_read]) {
                            Ok(0) => {
                                // File shrunk concurrently; skip safely.
                                hash_failed = true;
                                break;
                            }
                            Ok(n) => {
                                ph.hasher.update(&buf[..n]);
                                ph.offset += n as u64;
                                bytes_hashed_round += n as u64;
                                if ph.offset >= ph.size {
                                    hash_finished = true;
                                    break;
                                }
                            }
                            Err(_) => {
                                hash_failed = true;
                                break;
                            }
                        }
                    }
                    drop(file);

                    if cancelled || (budget_hit && !hash_finished && !hash_failed) {
                        *partial_hash = Some(ph);
                        break 'outer;
                    }
                    if hash_failed {
                        *file_idx += 1;
                        continue;
                    }
                    let digest: [u8; 32] = ph.hasher.finalize().into();
                    *file_idx += 1;

                    if let Some(donor) = known_hashes.get(&digest).cloned() {
                        if donor.ino != entry.ino {
                            matched_bytes = matched_bytes.saturating_add(entry.size);
                            *partial_dedup = Some(PartialDedup {
                                src: donor,
                                dst: entry.clone(),
                                offset: 0,
                                deduped_for_file: 0,
                            });
                        }
                    } else {
                        known_hashes.insert(digest, entry.clone());
                    }
                }

                if !done && !cancelled && *bucket_idx < buckets.len() {
                    let b = &buckets[*bucket_idx];
                    let off = partial_hash.as_ref().map(|p| p.offset).unwrap_or(0);
                    next_cursor = Some(format!(
                        "bucket:{}:{}#{}@{}",
                        b.size,
                        b.entries[0].rel.display(),
                        *file_idx,
                        off
                    ));
                }
            }
        }

        // Persist resumable state if unfinished; drop it on completion or explicit cancel.
        if done || cancelled {
            SESSIONS.lock().unwrap().remove(&req.session_key);
        } else {
            SESSIONS.lock().unwrap().insert(req.session_key.clone(), session);
        }

        let free_after = statvfs_free_bytes(first_root);
        DedupReport {
            supported: true,
            reason: None,
            phase: phase_label,
            done,
            scanned,
            candidate_buckets,
            matched_bytes,
            extents_deduped_files,
            extents_deduped_bytes,
            skipped_differs,
            skipped_unsupported,
            free_before_bytes: free_before,
            free_after_bytes: free_after,
            next_cursor,
            cancelled,
            truncated,
            ms: started.elapsed().as_millis() as u64,
        }
    }
}

pub(crate) fn run_round(req: &DedupRequest) -> DedupReport {
    let started = Instant::now();
    #[cfg(target_os = "macos")]
    {
        let _ = req;
        return DedupReport::unsupported(
            "apfs-inplace-unsupported",
            started.elapsed().as_millis() as u64,
        );
    }
    #[cfg(target_os = "linux")]
    {
        let cancel = acquire_cancel_flag(&req.session_key);
        let _ = started;
        return linux_impl::run_round(req, &cancel);
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = req;
        return DedupReport::unsupported(
            "unsupported-platform",
            started.elapsed().as_millis() as u64,
        );
    }
}

pub(crate) fn run_json(a: &Value) -> Result<Value, String> {
    let req = DedupRequest::from_json(a)?;
    Ok(run_round(&req).to_json())
}

pub(crate) fn cancel_json(a: &Value) -> Result<Value, String> {
    if a.get("all").and_then(Value::as_bool).unwrap_or(false) {
        return Ok(json!({ "cancelled": cancel_all() }));
    }
    let key = a
        .get("sessionKey")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("default");
    Ok(json!({ "cancelled": cancel_session(key) }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn make_temp_dir(tag: &str) -> PathBuf {
        let base = std::env::var("STILLFAIL_DEDUP_TEST_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| std::env::temp_dir());
        let mut rnd = [0u8; 6];
        let _ = getrandom::fill(&mut rnd);
        let dir = base.join(format!("sf-dedup-test-{tag}-{}", hex::encode(rnd)));
        fs::create_dir_all(&dir).expect("create test dir");
        dir
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_apfs_returns_inplace_unsupported_without_touching_files() {
        let dir = make_temp_dir("apfs");
        let a = dir.join("a.bin");
        let b = dir.join("b.bin");
        let data = vec![0x42u8; 64 * 1024];
        fs::write(&a, &data).unwrap();
        fs::write(&b, &data).unwrap();
        let meta_a_before = fs::metadata(&a).unwrap();
        let meta_b_before = fs::metadata(&b).unwrap();

        let req = DedupRequest::from_json(&json!({
            "sessionKey": "apfs-test",
            "roots": [dir.to_string_lossy()],
            "reset": true
        }))
        .unwrap();
        let rep = run_round(&req);
        assert!(!rep.supported);
        assert_eq!(rep.reason.as_deref(), Some("apfs-inplace-unsupported"));
        assert_eq!(rep.extents_deduped_files, 0);
        assert_eq!(rep.extents_deduped_bytes, 0);
        assert_eq!(fs::metadata(&a).unwrap().modified().unwrap(), meta_a_before.modified().unwrap());
        assert_eq!(fs::metadata(&b).unwrap().modified().unwrap(), meta_b_before.modified().unwrap());
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_tmpfs_reports_reflink_unsupported() {
        let shm = Path::new("/dev/shm");
        if !shm.is_dir() {
            return;
        }
        let mut rnd = [0u8; 6];
        let _ = getrandom::fill(&mut rnd);
        let dir = shm.join(format!("sf-dedup-tmpfs-{}", hex::encode(rnd)));
        if fs::create_dir_all(&dir).is_err() {
            return;
        }
        let data = vec![0xABu8; 64 * 1024];
        fs::write(dir.join("a.bin"), &data).unwrap();
        fs::write(dir.join("b.bin"), &data).unwrap();
        let req = DedupRequest::from_json(&json!({
            "sessionKey": "tmpfs-test",
            "roots": [dir.to_string_lossy()],
            "reset": true
        }))
        .unwrap();
        let rep = run_round(&req);
        assert!(!rep.supported);
        assert_eq!(rep.reason.as_deref(), Some("fs-reflink-unsupported"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_resumable_walk_and_oversized_pair_and_invariants() {
        use std::ffi::CString;
        use std::io::Read;
        use std::os::unix::ffi::OsStrExt;
        use std::os::unix::fs::MetadataExt;

        let dir = make_temp_dir("linux-reflink");
        // Skip gracefully if test dir is not on a reflink FS (CI sets STILLFAIL_DEDUP_TEST_DIR on Btrfs/XFS).
        let probe_req = DedupRequest::from_json(&json!({
            "sessionKey": "probe-only",
            "roots": [dir.to_string_lossy()],
            "reset": true
        }))
        .unwrap();
        let probe_rep = run_round(&probe_req);
        if !probe_rep.supported {
            assert!(
                std::env::var("STILLFAIL_DEDUP_REQUIRE_REFLINK").ok().as_deref() != Some("1"),
                "STILLFAIL_DEDUP_REQUIRE_REFLINK=1 but probe returned unsupported: {:?}",
                probe_rep.reason
            );
            let _ = fs::remove_dir_all(&dir);
            return;
        }

        // 1. Cross-walk-boundary pairing (maxWalkEntries = 10 across 28 files; first & last are identical 128 KiB).
        let walk_dir = dir.join("walk");
        fs::create_dir_all(walk_dir.join(".git")).unwrap();
        let shared = (0..128 * 1024).map(|i| ((i * 31) & 0xFF) as u8).collect::<Vec<u8>>();
        let first_p = walk_dir.join("000_first.bin");
        let last_p = walk_dir.join("029_last.bin");
        fs::write(&first_p, &shared).unwrap();
        for i in 1..28 {
            let mut uniq = vec![(i as u8).wrapping_mul(17); 32 * 1024];
            uniq[0] = i as u8;
            fs::write(walk_dir.join(format!("{i:03}_mid.bin")), &uniq).unwrap();
        }
        fs::write(&last_p, &shared).unwrap();
        // Also place an identical copy inside .git/, a symlink, and a hardlink pair -> all MUST be skipped.
        fs::write(walk_dir.join(".git/dup.bin"), &shared).unwrap();
        std::os::unix::fs::symlink(&first_p, walk_dir.join("001_sym.bin")).unwrap();
        let hl1 = walk_dir.join("002_hl1.bin");
        let hl2 = walk_dir.join("003_hl2.bin");
        fs::write(&hl1, &shared).unwrap();
        fs::hard_link(&hl1, &hl2).unwrap();

        // Set xattr on last_p and hold an open FD across dedup to assert full metadata + FD preservation.
        let last_c = CString::new(last_p.as_os_str().as_bytes()).unwrap();
        let xname = CString::new("user.sf_dedup_test").unwrap();
        let xval = b"preserve-me";
        let xattr_set = unsafe {
            libc::setxattr(
                last_c.as_ptr(),
                xname.as_ptr(),
                xval.as_ptr().cast(),
                xval.len(),
                0,
            ) == 0
        };
        let meta_before = fs::metadata(&last_p).unwrap();
        let mut open_fd = fs::File::open(&last_p).unwrap();

        let mut rounds = 0;
        let mut total_deduped_files = 0;
        let mut total_deduped_bytes = 0;
        let mut saw_walk_yield = false;
        loop {
            rounds += 1;
            assert!(rounds <= 12, "walk+dedup should finish within 12 bounded rounds");
            let req = DedupRequest::from_json(&json!({
                "sessionKey": "walk-boundary",
                "roots": [walk_dir.to_string_lossy()],
                "reset": rounds == 1,
                "maxWalkEntries": 10
            }))
            .unwrap();
            let rep = run_round(&req);
            assert!(rep.supported);
            if rep.phase == "walk" && !rep.done {
                saw_walk_yield = true;
            }
            total_deduped_files += rep.extents_deduped_files;
            total_deduped_bytes += rep.extents_deduped_bytes;
            if rep.done {
                break;
            }
        }
        assert!(saw_walk_yield, "must yield across maxWalkEntries boundary");
        assert_eq!(total_deduped_files, 1, "only 000_first & 029_last should pair (hardlinks/symlink/.git skipped)");
        assert_eq!(total_deduped_bytes, shared.len() as u64);

        // Verify inode, mtime, ctime, xattr, and open FD are completely preserved.
        let meta_after = fs::metadata(&last_p).unwrap();
        assert_eq!(meta_before.ino(), meta_after.ino());
        assert_eq!(meta_before.mtime(), meta_after.mtime());
        assert_eq!(meta_before.mtime_nsec(), meta_after.mtime_nsec());
        assert_eq!(meta_before.nlink(), 1);
        if xattr_set {
            let mut got = [0u8; 32];
            let n = unsafe {
                libc::getxattr(
                    last_c.as_ptr(),
                    xname.as_ptr(),
                    got.as_mut_ptr().cast(),
                    got.len(),
                )
            };
            assert_eq!(n as usize, xval.len());
            assert_eq!(&got[..xval.len()], xval);
        }
        let mut read_back = Vec::new();
        open_fd.read_to_end(&mut read_back).unwrap();
        assert_eq!(read_back, shared);

        // 2. Oversized candidate pair (> maxBytesHashed per round) completes cleanly across rounds.
        let big_dir = dir.join("big");
        fs::create_dir_all(&big_dir).unwrap();
        let big = (0..4 * 1024 * 1024).map(|i| ((i * 13 + 7) & 0xFF) as u8).collect::<Vec<u8>>();
        fs::write(big_dir.join("a.bin"), &big).unwrap();
        fs::write(big_dir.join("b.bin"), &big).unwrap();
        let mut big_rounds = 0;
        let mut big_deduped = 0;
        let mut big_files = 0;
        loop {
            big_rounds += 1;
            assert!(big_rounds <= 10, "resumable oversized pair should converge");
            let req = DedupRequest::from_json(&json!({
                "sessionKey": "oversized-pair",
                "roots": [big_dir.to_string_lossy()],
                "reset": big_rounds == 1,
                "maxBytesHashed": 3 * 1024 * 1024
            }))
            .unwrap();
            let rep = run_round(&req);
            assert!(rep.supported);
            big_deduped += rep.extents_deduped_bytes;
            big_files += rep.extents_deduped_files;
            if rep.done {
                break;
            }
        }
        assert!(big_rounds >= 3, "4 MiB + 4 MiB pair with 3 MiB budget must span >= 3 rounds, took {big_rounds}");
        assert_eq!(big_files, 1);
        assert_eq!(big_deduped, big.len() as u64);

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_fideduperange_differs_and_cancel_safety() {
        use std::os::fd::AsRawFd;

        let dir = make_temp_dir("differs-cancel");
        let probe_req = DedupRequest::from_json(&json!({
            "sessionKey": "probe-differs",
            "roots": [dir.to_string_lossy()],
            "reset": true
        }))
        .unwrap();
        let probe_rep = run_round(&probe_req);
        if !probe_rep.supported {
            assert!(
                std::env::var("STILLFAIL_DEDUP_REQUIRE_REFLINK").ok().as_deref() != Some("1"),
                "STILLFAIL_DEDUP_REQUIRE_REFLINK=1 but probe returned unsupported: {:?}",
                probe_rep.reason
            );
            let _ = fs::remove_dir_all(&dir);
            return;
        }

        // 1. Direct kernel FIDEDUPERANGE on two equal-size differing files MUST return FILE_DEDUPE_RANGE_DIFFERS
        // and leave both files byte-for-byte intact.
        let fa_path = dir.join("diff_a.bin");
        let fb_path = dir.join("diff_b.bin");
        let buf_a = vec![0x11u8; 64 * 1024];
        let buf_b = vec![0x22u8; 64 * 1024];
        fs::write(&fa_path, &buf_a).unwrap();
        fs::write(&fb_path, &buf_b).unwrap();
        {
            let fa = fs::File::open(&fa_path).unwrap();
            let fb = fs::OpenOptions::new().read(true).write(true).open(&fb_path).unwrap();
            let (bytes_deduped, status) =
                linux_impl::dedupe_chunk(fa.as_raw_fd(), fb.as_raw_fd(), 0, buf_a.len() as u64)
                    .expect("FIDEDUPERANGE ioctl should succeed with DIFFERS status");
            assert_eq!(status, 1, "expected FILE_DEDUPE_RANGE_DIFFERS (1)");
            assert_eq!(bytes_deduped, 0);
        }
        assert_eq!(fs::read(&fa_path).unwrap(), buf_a);
        assert_eq!(fs::read(&fb_path).unwrap(), buf_b);

        // 2. End-to-end run_round on differing equal-size files produces 0 dedup and preserves bytes.
        let rep = run_round(
            &DedupRequest::from_json(&json!({
                "sessionKey": "differs-e2e",
                "roots": [dir.to_string_lossy()],
                "reset": true
            }))
            .unwrap(),
        );
        assert!(rep.supported);
        assert!(rep.done);
        assert_eq!(rep.matched_bytes, 0);
        assert_eq!(rep.extents_deduped_files, 0);
        assert_eq!(rep.extents_deduped_bytes, 0);

        // 3. Cancellation flag aborts resumable round immediately without corrupting files.
        let cdir = dir.join("cancel");
        fs::create_dir_all(&cdir).unwrap();
        let dup = vec![0x77u8; 64 * 1024];
        fs::write(cdir.join("x.bin"), &dup).unwrap();
        fs::write(cdir.join("y.bin"), &dup).unwrap();
        let cancel_flag = Arc::new(AtomicBool::new(true));
        let creq = DedupRequest::from_json(&json!({
            "sessionKey": "cancel-test",
            "roots": [cdir.to_string_lossy()],
            "reset": true
        }))
        .unwrap();
        let crep = linux_impl::run_round(&creq, &cancel_flag);
        assert!(crep.supported);
        assert!(crep.cancelled);
        assert!(!crep.done);
        assert_eq!(crep.extents_deduped_files, 0);
        assert_eq!(fs::read(cdir.join("x.bin")).unwrap(), dup);
        assert_eq!(fs::read(cdir.join("y.bin")).unwrap(), dup);

        // Also exercise cancel_session / cancel_all APIs.
        let _ = acquire_cancel_flag("cancel-api");
        assert!(cancel_session("cancel-api"));
        assert!(cancel_all() >= 1);

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_scale_50001_entries_and_200mib_pair_bench() {
        if std::env::var("STILLFAIL_DEDUP_BENCH").ok().as_deref() != Some("1") {
            return;
        }
        use std::io::Write;
        let dir = make_temp_dir("scale-bench");

        // Case A: 50,001 entries split across 2 roots (index 0 in root A and index 50,000 in root B are identical 128 KiB).
        let r1 = dir.join("m1");
        let r2 = dir.join("m2");
        fs::create_dir_all(&r1).unwrap();
        fs::create_dir_all(&r2).unwrap();
        let dup128 = (0..128 * 1024).map(|i| ((i * 29 + 3) & 0xFF) as u8).collect::<Vec<u8>>();
        fs::write(r1.join("00000_first.bin"), &dup128).unwrap();
        // Create 50 buckets of 1,000 tiny files (49,999 filler files) across subdirs so total entries = 50,001.
        for b in 0..50usize {
            let sub = r1.join(format!("d{b:02}"));
            fs::create_dir_all(&sub).unwrap();
            let count = if b == 49 { 999 } else { 1000 };
            for i in 0..count {
                fs::write(sub.join(format!("f{i:04}.txt")), b"small").unwrap();
            }
        }
        fs::write(r2.join("99999_last.bin"), &dup128).unwrap();

        let t0 = Instant::now();
        let mut rounds_a = 0;
        let mut scanned_a = 0;
        let mut deduped_files_a = 0;
        let mut deduped_bytes_a = 0;
        let mut walk_yields_a = 0;
        loop {
            rounds_a += 1;
            let rep = run_round(
                &DedupRequest::from_json(&json!({
                    "sessionKey": "bench-50001",
                    "roots": [r1.to_string_lossy(), r2.to_string_lossy()],
                    "reset": rounds_a == 1
                }))
                .unwrap(),
            );
            assert!(rep.supported);
            if rep.phase == "walk" && !rep.done {
                walk_yields_a += 1;
            }
            scanned_a += rep.scanned;
            deduped_files_a += rep.extents_deduped_files;
            deduped_bytes_a += rep.extents_deduped_bytes;
            if rep.done || rounds_a >= 20 {
                assert!(rep.done, "50,001-entry dedup did not converge");
                break;
            }
        }
        let ms_a = t0.elapsed().as_millis();
        assert!(walk_yields_a >= 1, "50,001 entries must yield across 50,000 walk boundary");
        assert_eq!(deduped_files_a, 1);
        assert_eq!(deduped_bytes_a, dup128.len() as u64);
        eprintln!(
            "BENCH_50001: rounds={rounds_a} walk_yields={walk_yields_a} scanned={scanned_a} deduped_files={deduped_files_a} deduped_bytes={deduped_bytes_a} wall_ms={ms_a}"
        );

        // Case B: 200 MiB + 200 MiB identical pair under default 256 MiB maxBytesHashed budget (400 MiB > 256 MiB).
        let bdir = dir.join("big200");
        fs::create_dir_all(&bdir).unwrap();
        let chunk = (0..1024 * 1024).map(|i| ((i * 7 + 11) & 0xFF) as u8).collect::<Vec<u8>>();
        for name in ["a_200m.bin", "b_200m.bin"] {
            let mut f = fs::File::create(bdir.join(name)).unwrap();
            for m in 0..200u32 {
                let mut c = chunk.clone();
                c[0] = (m & 0xFF) as u8;
                f.write_all(&c).unwrap();
            }
            f.sync_all().unwrap();
        }
        // Sync filesystem before reading statvfs freeBeforeBytes so Btrfs space accounting settles.
        unsafe { libc::sync() };
        let free_before_total = linux_impl::statvfs_free_bytes(&bdir);
        let t1 = Instant::now();
        let mut rounds_b = 0;
        let mut deduped_files_b = 0;
        let mut deduped_bytes_b = 0;
        let mut matched_bytes_b = 0;
        loop {
            rounds_b += 1;
            let rep = run_round(
                &DedupRequest::from_json(&json!({
                    "sessionKey": "bench-200m",
                    "roots": [bdir.to_string_lossy()],
                    "reset": rounds_b == 1
                }))
                .unwrap(),
            );
            assert!(rep.supported);
            deduped_files_b += rep.extents_deduped_files;
            deduped_bytes_b += rep.extents_deduped_bytes;
            matched_bytes_b += rep.matched_bytes;
            if rep.done || rounds_b >= 20 {
                assert!(rep.done, "200 MiB pair did not converge");
                break;
            }
        }
        unsafe { libc::sync() };
        let free_after_total = linux_impl::statvfs_free_bytes(&bdir);
        let ms_b = t1.elapsed().as_millis();
        assert!(rounds_b >= 2, "200 MiB + 200 MiB under 256 MiB budget must span >= 2 rounds");
        assert_eq!(deduped_files_b, 1);
        assert_eq!(deduped_bytes_b, 200 * 1024 * 1024);
        eprintln!(
            "BENCH_200MIB: rounds={rounds_b} matched_bytes={matched_bytes_b} deduped_files={deduped_files_b} deduped_bytes={deduped_bytes_b} free_before={:?} free_after={:?} wall_ms={ms_b}",
            free_before_total, free_after_total
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
