//! Key-value storage (`storage.*`: a device's own values, kept in files under the shell's directory) and the file
//! helpers the shell's other operations share. The station's `fs.*`, `text.*` and `proc.run` are answered in Pion
//! (`pion/station/packages/station_fs_ops`), never here.

use std::path::PathBuf;

use serde_json::{Value, json};

use crate::{Answer, Done, Inner, err, str_of};

/// File names hold only letters, digits, `-` and `_`; the rest is %XX (as the Rust core had them).
pub(crate) fn storage_path(dir: &std::path::Path, key: &str) -> PathBuf {
    let mut name = String::new();
    for byte in key.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' => name.push(byte as char),
            _ => name.push_str(&format!("%{byte:02X}")),
        }
    }
    dir.join(name)
}

/// A file to write a kept value in (`storage.set`: the partial one, renamed over the value once written). On Unix
/// its user's alone whatever the process's umask (0600, less what the umask takes of that): a value kept is a
/// device's key among others, and was readable by whomever the umask let (0644 under most), unless the program had
/// set the whole process's umask for it. What a crash left there is taken away first and the file made only if none
/// is there, so its mode is the one it is made with (none is set after: a filesystem may refuse that, where writing
/// did not fail before) and nothing is written through a link left in its place. One shell writes its values one
/// at a time (the disk thread). Two processes writing one key at once, which no program does, each write a file of
/// their own, and one of them fails (here, or at its rename), where their bytes went into one file before.
fn create_private(path: &std::path::Path) -> std::io::Result<std::fs::File> {
    #[cfg(unix)]
    {
        match std::fs::remove_file(path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e),
            _ => {}
        }
        let mut options = std::fs::OpenOptions::new();
        std::os::unix::fs::OpenOptionsExt::mode(options.write(true).create_new(true), 0o600);
        options.open(path)
    }
    #[cfg(not(unix))]
    {
        std::fs::File::create(path)
    }
}

/// A file of the program's own made anew where it writes what no one else is to read: 0600.
pub(crate) fn own_file(path: &std::path::Path) -> Result<std::fs::File, String> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let file = options.open(path).map_err(err)?;
    // (made before, with other bits: as archive.ts's chmod)
    #[cfg(unix)]
    file.set_permissions(std::os::unix::fs::PermissionsExt::from_mode(0o600)).map_err(err)?;
    Ok(file)
}

/// As much as `source` gives up to `buf`'s length (less only at its end).
pub(crate) fn read_up_to(source: &mut dyn std::io::Read, buf: &mut [u8]) -> std::io::Result<usize> {
    let mut got = 0;
    while got < buf.len() {
        match source.read(&mut buf[got..]) {
            Ok(0) => break,
            Ok(n) => got += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    Ok(got)
}

impl Inner {
    pub(crate) async fn run_storage(&self, op: &str, a: &Value, bytes: Option<Vec<u8>>) -> Done {
        match op {
            "storage.get" => {
                let path = storage_path(&self.dir, str_of(a, "key")?);
                let want_sha256 = a
                    .get("sha256")
                    .and_then(Value::as_str)
                    .filter(|s| s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
                    .map(str::to_owned);
                let read = self
                    .disk(move || match std::fs::read(&path) {
                        Ok(bytes) => Ok(Some(bytes)),
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
                        Err(e) => Err(err(e)),
                    })
                    .await?;
                match (read, want_sha256) {
                    (None, _) => Ok(Answer::json(json!({ "none": true }))),
                    (Some(bytes), None) => Ok(Answer::bytes(json!({}), bytes)),
                    (Some(bytes), Some(want)) => tokio::task::spawn_blocking(move || {
                        let digest = aws_lc_rs::digest::digest(&aws_lc_rs::digest::SHA256, &bytes);
                        if hex::encode(digest.as_ref()) == want {
                            Ok(Answer::bytes(json!({ "verified": true }), bytes))
                        } else {
                            drop(bytes);
                            Ok(Answer::json(json!({ "damaged": true })))
                        }
                    })
                    .await
                    .map_err(err)?,
                }
            }
            "storage.set" => {
                let path = storage_path(&self.dir, str_of(a, "key")?);
                let value = bytes.unwrap_or_default();
                self.disk(move || {
                    // Written aside and renamed over: a crash leaves the old value or the new one, never half.
                    // Synced through the handle it was written with: Windows syncs only a handle that may write (one
                    // opened again to read, as this did, failed every storage.set there).
                    let partial = path.with_extension("partial");
                    let mut file = create_private(&partial).map_err(err)?;
                    std::io::Write::write_all(&mut file, &value).and_then(|()| file.sync_all()).map_err(err)?;
                    drop(file);
                    std::fs::rename(&partial, &path).map_err(err)?;
                    #[cfg(unix)]
                    sync_parent_dir(&path).map_err(err)?;
                    Ok(Answer::json(json!({})))
                })
                .await
            }
            "storage.delete" => {
                let path = storage_path(&self.dir, str_of(a, "key")?);
                self.disk(move || match std::fs::remove_file(&path) {
                    Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(err(e)),
                    _ => Ok(Answer::json(json!({}))),
                })
                .await
            }
            other => Err(format!("no operation {other}")),
        }
    }

    /// The file a key's value is kept in, for what reads it there itself (a face's file: client/core-ts
    /// font-files.ts); null while none is kept.
    pub(crate) fn storage_path_of(&self, a: &Value) -> Result<Value, String> {
        let path = storage_path(&self.dir, str_of(a, "key")?);
        Ok(if path.is_file() { json!(path.to_string_lossy()) } else { Value::Null })
    }
}

/// Parse an optional Unix permission mode (`0..=0o777`). Missing is `Ok(None)`; any present value that is not a
/// non-negative integer in `0..=0o777` (e.g. a string like `"0600"`, negative, float, null, or out-of-range) fails
/// before touching the filesystem so callers never silently fall back to umask defaults.
pub(crate) fn optional_mode(a: &Value) -> Result<Option<u32>, String> {
    let Some(v) = a.get("mode") else { return Ok(None) };
    let m = v.as_u64().filter(|&m| m <= 0o777).ok_or_else(|| "mode must be an integer 0..=0o777".to_string())?;
    Ok(Some(m as u32))
}

/// Fsync `path`'s parent directory so a preceding `rename()` entry survives power loss / hard reboot
/// (required on Btrfs/XFS/ext4 where `fsync(file)` only persists the pre-rename dentry).
/// Permission / unsupported-operation errors (e.g. write-only dirs, SMB/FUSE/virtual mounts) are
/// ignored after `rename()` has already succeeded so we never fail a completed atomic publish or
/// trigger a spurious rename retry; real storage errors (such as EIO/ENOSPC/EDQUOT) still propagate.
#[cfg(unix)]
pub(crate) fn sync_parent_dir(path: &std::path::Path) -> std::io::Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    let dir = match path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        _ => std::path::Path::new("."),
    };
    let is_ignorable = |e: &std::io::Error| {
        // On Linux `ENOTSUP == EOPNOTSUPP`, whereas on macOS they are distinct errno values.
        #[allow(unreachable_patterns)]
        matches!(
            e.raw_os_error(),
            Some(
                libc::EINVAL
                    | libc::EROFS
                    | libc::EBADF
                    | libc::ENOTSUP
                    | libc::EOPNOTSUPP
                    | libc::ENOSYS
                    | libc::EPERM
                    | libc::EACCES
            )
        )
    };
    let file = match std::fs::OpenOptions::new().read(true).custom_flags(libc::O_DIRECTORY).open(dir) {
        Ok(f) => f,
        Err(e) if is_ignorable(&e) => return Ok(()),
        Err(e) => return Err(e),
    };
    match file.sync_all() {
        Ok(()) => Ok(()),
        Err(e) if is_ignorable(&e) => Ok(()),
        Err(e) => Err(e),
    }
}
