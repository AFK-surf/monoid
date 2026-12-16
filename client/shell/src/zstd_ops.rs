//! Zstd compression, streaming decompression and tar archive dispatch for the native shell.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};

#[cfg(any(feature = "station", not(any(target_os = "ios", target_os = "android")), test))]
use crate::tar;
use crate::{Answer, Done, Handle, Inner, err, id_of, str_of};

/// A zstd stream being taken apart, a piece at a time as the core is given them: libzstd's streaming decoder (frames
/// one after another, a piece cut anywhere), and whether what it took so far ended a frame.
pub(crate) struct Unzstd {
    decoder: zstd::stream::raw::Decoder<'static>,
    pub(crate) whole: bool,
    pending: Vec<u8>,
    pending_pos: usize,
}

impl Unzstd {
    pub(crate) fn new() -> Result<Unzstd, String> {
        Ok(Unzstd {
            decoder: zstd::stream::raw::Decoder::new().map_err(err)?,
            whole: true,
            pending: Vec::new(),
            pending_pos: 0,
        })
    }

    /// `input` taken apart: all it makes when `chunk` is `None`, or at most `chunk` bytes when `Some(limit)`
    /// (pausing with unconsumed input buffered and returning `more = true` until drained with empty input).
    pub(crate) fn take(&mut self, input: &[u8], most: usize, chunk: Option<usize>) -> Result<(Vec<u8>, bool), String> {
        use zstd::stream::raw::{InBuffer, Operation, OutBuffer};
        let (pending_buf, pending_start) = if self.pending_pos < self.pending.len() {
            let mut buf = std::mem::take(&mut self.pending);
            let start = std::mem::replace(&mut self.pending_pos, 0);
            if !input.is_empty() {
                if start > 0 {
                    buf.drain(..start);
                }
                buf.extend_from_slice(input);
                (buf, 0)
            } else {
                (buf, start)
            }
        } else {
            self.pending.clear();
            self.pending_pos = 0;
            (Vec::new(), 0)
        };
        let data: &[u8] = if pending_buf.is_empty() { input } else { &pending_buf[pending_start..] };
        let mut out = Vec::new();
        let mut src = InBuffer::around(data);
        let ceiling = most.saturating_add(1).min(chunk.unwrap_or(usize::MAX));
        let mut more = false;
        loop {
            let remaining = most - out.len();
            let start = out.len();
            if start == out.capacity() {
                let target = start.saturating_mul(2).max(128 * 1024).min(ceiling);
                out.try_reserve_exact(target - start).map_err(err)?;
            }
            // WriteBuf sets Vec's initialized length as libzstd produces bytes.
            let capacity = out.capacity() - start;
            let mut dst = OutBuffer::around_pos(&mut out, start);
            let before = src.pos();
            let hint = self.decoder.run(&mut src, &mut dst).map_err(err)?;
            let made = dst.pos() - start;
            let consumed = src.pos() - before;
            if made > remaining {
                return Err(format!("more than {most} bytes unpacked"));
            }
            // (0: a frame ended and all of it is out; said only of what took something or finished a frame,
            // an empty piece that neither consumes nor produces nor finishes a frame says nothing)
            if made > 0 || consumed > 0 || hint == 0 {
                self.whole = hint == 0;
            }
            if let Some(limit) = chunk {
                if out.len() >= limit {
                    more = src.pos() < data.len() || (hint != 0 && made == capacity);
                    break;
                }
            }
            if src.pos() >= data.len() && (hint == 0 || made < capacity) {
                break;
            }
        }
        let consumed_total = src.pos();
        let data_len = data.len();
        if consumed_total < data_len {
            if pending_buf.is_empty() {
                self.pending = input[consumed_total..].to_vec();
                self.pending_pos = 0;
            } else {
                self.pending = pending_buf;
                self.pending_pos = pending_start + consumed_total;
            }
        }
        Ok((out, more))
    }
}

impl Inner {
    pub(crate) async fn run_zstd(&self, op: &str, a: &Value, bytes: Option<Vec<u8>>) -> Done {
        match op {
            // `bytes` compressed whole at `level` with a window of 2^`window` (station/mesh/compress.ts's: what a station's
            // program answers a device that asks for zstd), off the caller's thread.
            "zstd.compress" => {
                let level = a.get("level").and_then(Value::as_i64).unwrap_or(3) as i32;
                let window = a.get("window").and_then(Value::as_u64).unwrap_or(20) as u32;
                let input = bytes.unwrap_or_default();
                let out = tokio::task::spawn_blocking(move || -> Result<Vec<u8>, String> {
                    let mut z = zstd::bulk::Compressor::new(level).map_err(err)?;
                    z.set_parameter(zstd::zstd_safe::CParameter::WindowLog(window)).map_err(err)?;
                    z.compress(&input).map_err(err)
                })
                .await
                .map_err(err)??;
                Ok(Answer::bytes(json!({}), out))
            }
            // What the zstd frames in `bytes` (or in the file at `path`) hold, `most` bytes of it at most: more is refused,
            // unpacked no further. A sync's pieces as another station sent them (station/mb src/reader/dirsync.mbt
            // `put_blobs`), off the caller's thread.
            "zstd.unpack" => {
                let most = a.get("most").and_then(Value::as_u64).ok_or("most is required")?;
                let path = a.get("path").and_then(Value::as_str).map(PathBuf::from);
                let input = bytes.unwrap_or_default();
                let out = tokio::task::spawn_blocking(move || -> Result<Vec<u8>, String> {
                    let packed = match path {
                        Some(path) => std::fs::read(path).map_err(err)?,
                        None => input,
                    };
                    let mut z = Unzstd::new()?;
                    z.whole = false;
                    let (out, _) = z.take(&packed, most as usize, None)?;
                    if !z.whole {
                        return Err("incomplete frame".into());
                    }
                    Ok(out)
                })
                .await
                .map_err(err)??;
                Ok(Answer::bytes(json!({}), out))
            }
            // A zstd stream made of what is given it piece by piece (`zstd.push`), each piece flushed: what an event stream
            // a station's program answers goes out as (station/mesh/compress.ts `compressedStream`), `level` and a window of
            // 2^`window` its.
            "zstd.stream" => {
                let level = a.get("level").and_then(Value::as_i64).unwrap_or(3) as i32;
                let window = a.get("window").and_then(Value::as_u64).unwrap_or(20) as u32;
                let mut e = zstd::stream::raw::Encoder::new(level).map_err(err)?;
                e.set_parameter(zstd::zstd_safe::CParameter::WindowLog(window)).map_err(err)?;
                Ok(Answer::json(json!({ "id": self.keep(Handle::Zstd(Arc::new(Mutex::new(e)))) })))
            }
            "zstd.open" => Ok(Answer::json(json!({ "id": self.keep(Handle::Unzstd(Arc::new(Mutex::new(Unzstd::new()?)))) }))),
            "zstd.push" => {
                if let Handle::Zstd(z) = self.handle(id_of(a)?)? {
                    use zstd::stream::raw::{InBuffer, Operation, OutBuffer};
                    let input = bytes.unwrap_or_default();
                    let finish = a.get("finish").and_then(Value::as_bool).unwrap_or(false);
                    let mut z = z.lock().unwrap();
                    let mut out = Vec::with_capacity(input.len() / 2 + 64);
                    let mut chunk = vec![0u8; 64 * 1024];
                    let mut inb = InBuffer::around(&input);
                    while inb.pos() < input.len() {
                        let mut o = OutBuffer::around(&mut chunk[..]);
                        z.run(&mut inb, &mut o).map_err(err)?;
                        let n = o.pos();
                        out.extend_from_slice(&chunk[..n]);
                    }
                    loop {
                        let mut o = OutBuffer::around(&mut chunk[..]);
                        let left = if finish {
                            z.finish(&mut o, true).map_err(err)?
                        } else {
                            z.flush(&mut o).map_err(err)?
                        };
                        let n = o.pos();
                        out.extend_from_slice(&chunk[..n]);
                        if left == 0 {
                            break;
                        }
                    }
                    return Ok(Answer::bytes(json!({}), out));
                }
                let Handle::Unzstd(z) = self.handle(id_of(a)?)? else { return Err("not a zstd stream".into()) };
                let input = bytes.unwrap_or_default();
                let mut z = z.lock().unwrap();
                let most = match a.get("most") {
                    Some(value) => value.as_u64().and_then(|n| usize::try_from(n).ok()).ok_or("invalid zstd output limit")?,
                    None => usize::MAX,
                };
                let chunk = match a.get("chunk") {
                    Some(value) => Some(value.as_u64().filter(|&n| n > 0).and_then(|n| usize::try_from(n).ok()).ok_or("invalid zstd chunk size")?),
                    None => None,
                };
                let (out, more) = z.take(&input, most, chunk)?;
                let meta = if chunk.is_some() {
                    json!({ "whole": z.whole, "more": more })
                } else {
                    json!({ "whole": z.whole })
                };
                Ok(Answer::bytes(meta, out))
            }
            // A workspace put away as a GNU tar in zstd (mod tar; station/mb src/packed for sessions/archive.ts), each off
            // the caller's thread, a block at a time. `tar.pack` {dir, out}: the tree at `dir` (no link followed) into
            // `out` (made anew, 0600, on disk), read back to its zstd checksum, and the tree found unchanged meanwhile.
            #[cfg(any(feature = "station", not(any(target_os = "ios", target_os = "android")), test))]
            "tar.pack" => {
                let dir = PathBuf::from(str_of(a, "dir")?);
                let out = PathBuf::from(str_of(a, "out")?);
                let value = tokio::task::spawn_blocking(move || tar::pack(&dir, &out)).await.map_err(err)??;
                Ok(Answer::json(value))
            }
            // `tar.unpack` {path, dest, prefix?}: the archive at `path` made in `dest` (only what is under `prefix`, its
            // files and directories, where given), read to its zstd checksum; {refused: [[path, target]…]}, the links the
            // machine refused (Windows without the privilege).
            #[cfg(any(feature = "station", not(any(target_os = "ios", target_os = "android")), test))]
            "tar.unpack" => {
                let path = PathBuf::from(str_of(a, "path")?);
                let dest = PathBuf::from(str_of(a, "dest")?);
                let prefix = a.get("prefix").and_then(Value::as_str).map(str::to_string);
                let value = tokio::task::spawn_blocking(move || tar::unpack(&path, &dest, prefix.as_deref())).await.map_err(err)??;
                Ok(Answer::json(value))
            }
            // `tar.file` {path, wanted, out}: the file named `wanted` (its path's components) in the archive at `path`
            // written to `out` (made anew, 0600) where it is there: {found, size}.
            #[cfg(any(feature = "station", not(any(target_os = "ios", target_os = "android")), test))]
            "tar.file" => {
                let path = PathBuf::from(str_of(a, "path")?);
                let out = PathBuf::from(str_of(a, "out")?);
                let wanted = a
                    .get("wanted")
                    .and_then(Value::as_array)
                    .ok_or("wanted is required")?
                    .iter()
                    .map(|p| p.as_str().map(str::to_string).ok_or("wanted is a path's components"))
                    .collect::<Result<Vec<_>, _>>()?;
                let value = tokio::task::spawn_blocking(move || tar::file(&path, &wanted, &out)).await.map_err(err)??;
                Ok(Answer::json(value))
            }
            other => Err(format!("no operation {other}")),
        }
    }
}
