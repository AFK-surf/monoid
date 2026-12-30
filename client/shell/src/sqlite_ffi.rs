//! The bundled SQLite as the apps' `sql_native` calls it (pion/station/packages/sqlite_ffi/native/station_sqlite.c built
//! with `-DSTQ_USE_SF_SQLITE3`): one `sf_sqlite3_*` for each `sqlite3_*` that file declares, passed straight to
//! `libsqlite3-sys` (`sf_sqlite3_open_v2` sets one option too). A `cdylib` (Linux, Windows, Android) exports this crate's own `#[no_mangle]` functions alone, never the
//! C `sqlite3_*` of `libsqlite3-sys` linked into it, so the app's C could not reach those; and under names of their own
//! they never bind to a system `libsqlite3` (Android's `/system/lib64/libsqlite.so`, a Linux distribution's) loaded in
//! the same process. The static library (Apple, the Pion station) carries both.
//!
//! # Safety
//!
//! Each is exactly as safe as the `sqlite3_*` it passes to: its caller keeps SQLite's own contract for that call.
#![allow(clippy::missing_safety_doc)]

use std::ffi::{c_char, c_int, c_uchar, c_void};

use libsqlite3_sys::{self as ffi, sqlite3, sqlite3_backup, sqlite3_destructor_type, sqlite3_stmt};

type ExecCallback = Option<unsafe extern "C" fn(*mut c_void, c_int, *mut *mut c_char, *mut *mut c_char) -> c_int>;
type ProgressCallback = Option<unsafe extern "C" fn(*mut c_void) -> c_int>;
type BusyCallback = Option<unsafe extern "C" fn(*mut c_void, c_int) -> c_int>;
type WalCallback = Option<unsafe extern "C" fn(*mut c_void, *mut sqlite3, *const c_char, c_int) -> c_int>;

// (the bundled SQLite defines it, but `libsqlite3-sys` leaves it out of the bindings it generates)
unsafe extern "C" {
    fn sqlite3_close_v2(db: *mut sqlite3) -> c_int;
}

/// Every connection is opened with the query planner's stability guarantee on. Without it, clearing
/// a kept statement's bindings has SQLite compile it again at its next use: one with `LIMIT ?`, and from 3.54 on one that
/// joins or sorts and says a column equals a parameter.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_open_v2(filename: *const c_char, db: *mut *mut sqlite3, flags: c_int, vfs: *const c_char) -> c_int {
    let rc = unsafe { ffi::sqlite3_open_v2(filename, db, flags, vfs) };
    if rc == ffi::SQLITE_OK && !db.is_null() && unsafe { !(*db).is_null() } {
        let on: c_int = 1;
        let mut out: c_int = 0;
        let qrc = unsafe { ffi::sqlite3_db_config(*db, ffi::SQLITE_DBCONFIG_ENABLE_QPSG, on, &mut out) };
        if qrc != ffi::SQLITE_OK {
            return qrc;
        }
        if out != on {
            return ffi::SQLITE_ERROR;
        }
    }
    rc
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_close_v2(db: *mut sqlite3) -> c_int {
    unsafe { sqlite3_close_v2(db) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_busy_timeout(db: *mut sqlite3, ms: c_int) -> c_int {
    unsafe { ffi::sqlite3_busy_timeout(db, ms) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_exec(db: *mut sqlite3, sql: *const c_char, callback: ExecCallback, arg: *mut c_void, errmsg: *mut *mut c_char) -> c_int {
    unsafe { ffi::sqlite3_exec(db, sql, callback, arg, errmsg) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_errmsg(db: *mut sqlite3) -> *const c_char {
    unsafe { ffi::sqlite3_errmsg(db) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_errcode(db: *mut sqlite3) -> c_int {
    unsafe { ffi::sqlite3_errcode(db) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_errstr(rc: c_int) -> *const c_char {
    unsafe { ffi::sqlite3_errstr(rc) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_changes(db: *mut sqlite3) -> c_int {
    unsafe { ffi::sqlite3_changes(db) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_total_changes64(db: *mut sqlite3) -> i64 {
    unsafe { ffi::sqlite3_total_changes64(db) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_get_autocommit(db: *mut sqlite3) -> c_int {
    unsafe { ffi::sqlite3_get_autocommit(db) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_wal_checkpoint_v2(db: *mut sqlite3, z_db: *const c_char, e_mode: c_int, pn_log: *mut c_int, pn_ckpt: *mut c_int) -> c_int {
    unsafe { ffi::sqlite3_wal_checkpoint_v2(db, z_db, e_mode, pn_log, pn_ckpt) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_backup_init(dst: *mut sqlite3, dst_name: *const c_char, src: *mut sqlite3, src_name: *const c_char) -> *mut sqlite3_backup {
    unsafe { ffi::sqlite3_backup_init(dst, dst_name, src, src_name) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_backup_step(b: *mut sqlite3_backup, pages: c_int) -> c_int {
    unsafe { ffi::sqlite3_backup_step(b, pages) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_backup_finish(b: *mut sqlite3_backup) -> c_int {
    unsafe { ffi::sqlite3_backup_finish(b) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_prepare_v2(db: *mut sqlite3, sql: *const c_char, bytes: c_int, stmt: *mut *mut sqlite3_stmt, tail: *mut *const c_char) -> c_int {
    unsafe { ffi::sqlite3_prepare_v2(db, sql, bytes, stmt, tail) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_finalize(stmt: *mut sqlite3_stmt) -> c_int {
    unsafe { ffi::sqlite3_finalize(stmt) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_reset(stmt: *mut sqlite3_stmt) -> c_int {
    unsafe { ffi::sqlite3_reset(stmt) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_clear_bindings(stmt: *mut sqlite3_stmt) -> c_int {
    unsafe { ffi::sqlite3_clear_bindings(stmt) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_step(stmt: *mut sqlite3_stmt) -> c_int {
    unsafe { ffi::sqlite3_step(stmt) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_stmt_readonly(stmt: *mut sqlite3_stmt) -> c_int {
    unsafe { ffi::sqlite3_stmt_readonly(stmt) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_stmt_status(stmt: *mut sqlite3_stmt, op: c_int, reset_flg: c_int) -> c_int {
    unsafe { ffi::sqlite3_stmt_status(stmt, op, reset_flg) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_progress_handler(db: *mut sqlite3, n: c_int, cb: ProgressCallback, arg: *mut c_void) {
    unsafe { ffi::sqlite3_progress_handler(db, n, cb, arg) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_busy_handler(db: *mut sqlite3, cb: BusyCallback, arg: *mut c_void) -> c_int {
    unsafe { ffi::sqlite3_busy_handler(db, cb, arg) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_db_status(db: *mut sqlite3, op: c_int, cur: *mut c_int, hiwtr: *mut c_int, reset_flg: c_int) -> c_int {
    unsafe { ffi::sqlite3_db_status(db, op, cur, hiwtr, reset_flg) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_bind_parameter_count(stmt: *mut sqlite3_stmt) -> c_int {
    unsafe { ffi::sqlite3_bind_parameter_count(stmt) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_bind_null(stmt: *mut sqlite3_stmt, i: c_int) -> c_int {
    unsafe { ffi::sqlite3_bind_null(stmt, i) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_bind_int64(stmt: *mut sqlite3_stmt, i: c_int, v: i64) -> c_int {
    unsafe { ffi::sqlite3_bind_int64(stmt, i, v) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_bind_double(stmt: *mut sqlite3_stmt, i: c_int, v: f64) -> c_int {
    unsafe { ffi::sqlite3_bind_double(stmt, i, v) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_bind_text(stmt: *mut sqlite3_stmt, i: c_int, v: *const c_char, n: c_int, destructor: sqlite3_destructor_type) -> c_int {
    unsafe { ffi::sqlite3_bind_text(stmt, i, v, n, destructor) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_bind_blob(stmt: *mut sqlite3_stmt, i: c_int, v: *const c_void, n: c_int, destructor: sqlite3_destructor_type) -> c_int {
    unsafe { ffi::sqlite3_bind_blob(stmt, i, v, n, destructor) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_column_count(stmt: *mut sqlite3_stmt) -> c_int {
    unsafe { ffi::sqlite3_column_count(stmt) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_column_name(stmt: *mut sqlite3_stmt, i: c_int) -> *const c_char {
    unsafe { ffi::sqlite3_column_name(stmt, i) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_column_type(stmt: *mut sqlite3_stmt, i: c_int) -> c_int {
    unsafe { ffi::sqlite3_column_type(stmt, i) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_column_int64(stmt: *mut sqlite3_stmt, i: c_int) -> i64 {
    unsafe { ffi::sqlite3_column_int64(stmt, i) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_column_double(stmt: *mut sqlite3_stmt, i: c_int) -> f64 {
    unsafe { ffi::sqlite3_column_double(stmt, i) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_column_text(stmt: *mut sqlite3_stmt, i: c_int) -> *const c_uchar {
    unsafe { ffi::sqlite3_column_text(stmt, i) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_column_blob(stmt: *mut sqlite3_stmt, i: c_int) -> *const c_void {
    unsafe { ffi::sqlite3_column_blob(stmt, i) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_column_bytes(stmt: *mut sqlite3_stmt, i: c_int) -> c_int {
    unsafe { ffi::sqlite3_column_bytes(stmt, i) }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_libversion_number() -> c_int {
    unsafe { ffi::sqlite3_libversion_number() }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_vfs_find(name: *const c_char) -> *mut c_void {
    unsafe { ffi::sqlite3_vfs_find(name) as *mut c_void }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_wal_hook(db: *mut sqlite3, cb: WalCallback, arg: *mut c_void) -> *mut c_void {
    unsafe { ffi::sqlite3_wal_hook(db, cb, arg) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::{CStr, CString};
    use std::ptr;

    unsafe extern "C" fn count_rows(arg: *mut c_void, _n: c_int, _vals: *mut *mut c_char, _names: *mut *mut c_char) -> c_int {
        unsafe { *(arg as *mut c_int) += 1 };
        0
    }

    #[test]
    fn bundled_sqlite_supports_concurrent_wal_checkpoints() {
        // Releases before 3.51.3 can lose writes when a checkpoint races a WAL reset. Those before 3.54 cannot open a database
        // on Windows while the -shm file of a process that was just ended is still mapped.
        unsafe {
            assert!(ffi::sqlite3_libversion_number() >= 3054001);
            #[cfg(unix)]
            assert!(!ffi::sqlite3_vfs_find(c"unix-excl".as_ptr()).is_null());
        }
    }

    unsafe extern "C" fn note_frames(arg: *mut c_void, _db: *mut sqlite3, name: *const c_char, frames: c_int) -> c_int {
        if unsafe { CStr::from_ptr(name) }.to_bytes() == b"main" {
            unsafe { *(arg as *mut c_int) = frames };
        }
        ffi::SQLITE_OK
    }

    fn scratch_dir(what: &str) -> std::path::PathBuf {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("sf-sqlite-{what}-{}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    unsafe fn exec_ok(db: *mut sqlite3, sql: &str) {
        let c = CString::new(sql).unwrap();
        let rc = unsafe { sf_sqlite3_exec(db, c.as_ptr(), None, ptr::null_mut(), ptr::null_mut()) };
        assert_eq!(rc, ffi::SQLITE_OK, "{sql}: {}", unsafe { CStr::from_ptr(sf_sqlite3_errmsg(db)) }.to_string_lossy());
    }

    unsafe fn text_of(db: *mut sqlite3, sql: &str) -> String {
        let c = CString::new(sql).unwrap();
        let mut stmt: *mut sqlite3_stmt = ptr::null_mut();
        assert_eq!(unsafe { sf_sqlite3_prepare_v2(db, c.as_ptr(), -1, &mut stmt, ptr::null_mut()) }, ffi::SQLITE_OK);
        assert_eq!(unsafe { sf_sqlite3_step(stmt) }, ffi::SQLITE_ROW);
        let t = unsafe { sf_sqlite3_column_text(stmt, 0) };
        let n = unsafe { sf_sqlite3_column_bytes(stmt, 0) } as usize;
        let out = String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(t, n) }).into_owned();
        assert_eq!(unsafe { sf_sqlite3_finalize(stmt) }, ffi::SQLITE_OK);
        out
    }

    #[test]
    fn sqlite_ffi_names_the_version_the_vfs_and_the_wal_hook() {
        unsafe {
            assert_eq!(sf_sqlite3_libversion_number(), ffi::sqlite3_libversion_number());
            assert!(sf_sqlite3_libversion_number() >= 3051003);
            assert!(sf_sqlite3_vfs_find(c"no-such-vfs".as_ptr()).is_null());
            assert!(!sf_sqlite3_vfs_find(ptr::null()).is_null(), "NULL names the default VFS");
            #[cfg(unix)]
            assert!(!sf_sqlite3_vfs_find(c"unix-excl".as_ptr()).is_null());

            let dir = scratch_dir("hook");
            let path = CString::new(dir.join("h.db").to_str().unwrap()).unwrap();
            let mut db: *mut sqlite3 = ptr::null_mut();
            let flags = ffi::SQLITE_OPEN_READWRITE | ffi::SQLITE_OPEN_CREATE | ffi::SQLITE_OPEN_NOMUTEX;
            assert_eq!(sf_sqlite3_open_v2(path.as_ptr(), &mut db, flags, ptr::null()), ffi::SQLITE_OK);
            exec_ok(db, "PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (v)");
            let mut frames: c_int = -1;
            let arg = &mut frames as *mut c_int as *mut c_void;
            assert!(sf_sqlite3_wal_hook(db, Some(note_frames), arg).is_null(), "no hook before (autocheckpoint 0)");
            exec_ok(db, "INSERT INTO t VALUES (zeroblob(20000))");
            assert!(frames >= 5, "frames told after the commit: {frames}");
            let told = frames;
            exec_ok(db, "INSERT INTO t VALUES (1)");
            assert!(frames > told, "the WAL's frames, growing: {frames}");
            assert_eq!(sf_sqlite3_wal_hook(db, None, ptr::null_mut()), arg, "the hook replaced gives its argument back");
            frames = -1;
            exec_ok(db, "INSERT INTO t VALUES (2)");
            assert_eq!(frames, -1, "none told once let go of");
            assert_eq!(sf_sqlite3_close_v2(db), ffi::SQLITE_OK);
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    // The bundled SQLite as sql_native's background checkpointer uses it (its native
    // `sql_native_wal_worker_test.c` runs that file on this same version): two connections of this process on
    // `unix-excl` with `locking_mode = NORMAL`, one writing and a thread's own checkpointing PASSIVE after each batch
    // (the two taking turns by channel, so every checkpoint finds the batch before it and nothing after), the WAL index
    // in the process's memory (no `-shm`), every row kept and the file whole.
    #[cfg(unix)]
    #[test]
    fn bundled_sqlite_checkpoints_passive_on_a_thread_beside_a_writer_on_unix_excl() {
        use std::sync::mpsc;
        unsafe {
            let dir = scratch_dir("excl");
            let file = dir.join("a.db");
            let uri = CString::new(format!("file://{}?vfs=unix-excl", file.to_str().unwrap())).unwrap();
            let flags = ffi::SQLITE_OPEN_READWRITE | ffi::SQLITE_OPEN_CREATE | ffi::SQLITE_OPEN_URI | ffi::SQLITE_OPEN_NOMUTEX;
            let mut db: *mut sqlite3 = ptr::null_mut();
            assert_eq!(sf_sqlite3_open_v2(uri.as_ptr(), &mut db, flags, ptr::null()), ffi::SQLITE_OK);
            exec_ok(db, "PRAGMA locking_mode = NORMAL; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (k INTEGER PRIMARY KEY, v BLOB)");
            assert_eq!(text_of(db, "PRAGMA locking_mode"), "normal");

            const BATCHES: i64 = 6;
            let (go_tx, go_rx) = mpsc::channel::<bool>();
            let (said_tx, said_rx) = mpsc::channel::<(c_int, c_int, c_int)>();
            let worker = {
                let uri = uri.clone();
                std::thread::spawn(move || {
                    let mut w: *mut sqlite3 = ptr::null_mut();
                    let wflags = ffi::SQLITE_OPEN_READWRITE | ffi::SQLITE_OPEN_URI | ffi::SQLITE_OPEN_NOMUTEX;
                    assert_eq!(sf_sqlite3_open_v2(uri.as_ptr(), &mut w, wflags, ptr::null()), ffi::SQLITE_OK);
                    exec_ok(w, "PRAGMA busy_timeout = 0; PRAGMA synchronous = NORMAL");
                    // (opened: the writer may begin)
                    said_tx.send((ffi::SQLITE_OK, 0, 0)).unwrap();
                    while go_rx.recv().unwrap() {
                        let (mut log, mut done) = (-1, -1);
                        let rc = sf_sqlite3_wal_checkpoint_v2(w, c"main".as_ptr(), ffi::SQLITE_CHECKPOINT_PASSIVE, &mut log, &mut done);
                        said_tx.send((rc, log, done)).unwrap();
                    }
                    assert_eq!(sf_sqlite3_close_v2(w), ffi::SQLITE_OK);
                })
            };
            assert_eq!(said_rx.recv().unwrap().0, ffi::SQLITE_OK);
            let ins = CString::new("INSERT INTO t (k, v) VALUES (?, zeroblob(3000))").unwrap();
            let mut stmt: *mut sqlite3_stmt = ptr::null_mut();
            assert_eq!(sf_sqlite3_prepare_v2(db, ins.as_ptr(), -1, &mut stmt, ptr::null_mut()), ffi::SQLITE_OK);
            for b in 0..BATCHES {
                for k in b * 500..(b + 1) * 500 {
                    assert_eq!(sf_sqlite3_bind_int64(stmt, 1, k), ffi::SQLITE_OK);
                    assert_eq!(sf_sqlite3_step(stmt), ffi::SQLITE_DONE);
                    assert_eq!(sf_sqlite3_reset(stmt), ffi::SQLITE_OK);
                }
                go_tx.send(true).unwrap();
                let (rc, log, done) = said_rx.recv().unwrap();
                assert_eq!(rc, ffi::SQLITE_OK, "batch {b}: PASSIVE");
                assert!(log > 0 && done == log, "batch {b}: every frame given back by the thread: {done}/{log}");
            }
            assert_eq!(sf_sqlite3_finalize(stmt), ffi::SQLITE_OK);
            go_tx.send(false).unwrap();
            worker.join().unwrap();
            let mut sidecar = file.clone().into_os_string();
            sidecar.push("-shm");
            assert!(!std::path::Path::new(&sidecar).exists(), "unix-excl keeps the WAL index in memory");
            let (mut log, mut done) = (-1, -1);
            assert_eq!(sf_sqlite3_wal_checkpoint_v2(db, c"main".as_ptr(), ffi::SQLITE_CHECKPOINT_PASSIVE, &mut log, &mut done), ffi::SQLITE_OK);
            assert_eq!(log, done, "all given back");
            assert_eq!(text_of(db, "SELECT count(*) FROM t"), (BATCHES * 500).to_string());
            assert_eq!(text_of(db, "PRAGMA integrity_check"), "ok");
            assert_eq!(sf_sqlite3_close_v2(db), ffi::SQLITE_OK);
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    #[test]
    fn a_kept_statement_is_compiled_once_however_often_its_bindings_are_cleared() {
        unsafe {
            let mut db: *mut sqlite3 = ptr::null_mut();
            let flags = ffi::SQLITE_OPEN_READWRITE | ffi::SQLITE_OPEN_CREATE;
            assert_eq!(sf_sqlite3_open_v2(c":memory:".as_ptr(), &mut db, flags, ptr::null()), ffi::SQLITE_OK);
            exec_ok(db, "CREATE TABLE t (a, b, c); CREATE INDEX t_a ON t (a); INSERT INTO t VALUES (0, 0, 0), (1, 1, 1), (7, 7, 7)");
            for sql in [
                c"SELECT c FROM t WHERE a = ? AND b = ? ORDER BY c",
                c"SELECT t.c FROM t JOIN t AS u ON u.a = t.a WHERE t.a = ? AND u.b = ?",
                c"SELECT c FROM t WHERE a = ? LIMIT ?",
            ] {
                let mut stmt: *mut sqlite3_stmt = ptr::null_mut();
                assert_eq!(sf_sqlite3_prepare_v2(db, sql.as_ptr(), -1, &mut stmt, ptr::null_mut()), ffi::SQLITE_OK);
                for k in [7, 1, 7, 7, 1] {
                    assert_eq!(sf_sqlite3_bind_int64(stmt, 1, k), ffi::SQLITE_OK);
                    assert_eq!(sf_sqlite3_bind_int64(stmt, 2, k), ffi::SQLITE_OK);
                    assert_eq!(sf_sqlite3_step(stmt), ffi::SQLITE_ROW);
                    assert_eq!(sf_sqlite3_column_int64(stmt, 0), k);
                    assert_eq!(sf_sqlite3_reset(stmt), ffi::SQLITE_OK);
                    assert_eq!(sf_sqlite3_clear_bindings(stmt), ffi::SQLITE_OK);
                }
                assert_eq!(sf_sqlite3_stmt_status(stmt, ffi::SQLITE_STMTSTATUS_REPREPARE, 0), 0, "{sql:?}");
                assert_eq!(sf_sqlite3_finalize(stmt), ffi::SQLITE_OK);
            }
            assert_eq!(sf_sqlite3_close_v2(db), ffi::SQLITE_OK);
        }
    }

    #[test]
    fn sqlite_ffi_reads_and_writes_in_memory() {
        unsafe {
            let mut db: *mut sqlite3 = ptr::null_mut();
            let name = CString::new(":memory:").unwrap();
            let flags = ffi::SQLITE_OPEN_READWRITE | ffi::SQLITE_OPEN_CREATE;
            assert_eq!(sf_sqlite3_open_v2(name.as_ptr(), &mut db, flags, ptr::null()), ffi::SQLITE_OK);
            assert_eq!(sf_sqlite3_busy_timeout(db, 10), ffi::SQLITE_OK);
            let ddl = CString::new("CREATE TABLE t(a INTEGER, b REAL, c TEXT, d BLOB, e)").unwrap();
            assert_eq!(sf_sqlite3_exec(db, ddl.as_ptr(), None, ptr::null_mut(), ptr::null_mut()), ffi::SQLITE_OK);
            assert_eq!(sf_sqlite3_get_autocommit(db), 1);

            let ins = CString::new("INSERT INTO t VALUES(?, ?, ?, ?, ?)").unwrap();
            let mut stmt: *mut sqlite3_stmt = ptr::null_mut();
            assert_eq!(sf_sqlite3_prepare_v2(db, ins.as_ptr(), -1, &mut stmt, ptr::null_mut()), ffi::SQLITE_OK);
            assert_eq!(sf_sqlite3_bind_parameter_count(stmt), 5);
            assert_eq!(sf_sqlite3_stmt_readonly(stmt), 0);
            let text = "héllo";
            let blob = [0u8, 1, 2, 255];
            assert_eq!(sf_sqlite3_bind_int64(stmt, 1, i64::MAX), ffi::SQLITE_OK);
            assert_eq!(sf_sqlite3_bind_double(stmt, 2, 1.5), ffi::SQLITE_OK);
            assert_eq!(sf_sqlite3_bind_text(stmt, 3, text.as_ptr() as *const c_char, text.len() as c_int, ffi::SQLITE_TRANSIENT()), ffi::SQLITE_OK);
            assert_eq!(sf_sqlite3_bind_blob(stmt, 4, blob.as_ptr() as *const c_void, blob.len() as c_int, ffi::SQLITE_TRANSIENT()), ffi::SQLITE_OK);
            assert_eq!(sf_sqlite3_bind_null(stmt, 5), ffi::SQLITE_OK);
            assert_eq!(sf_sqlite3_step(stmt), ffi::SQLITE_DONE);
            assert_eq!(sf_sqlite3_changes(db), 1);
            assert_eq!(sf_sqlite3_reset(stmt), ffi::SQLITE_OK);
            assert_eq!(sf_sqlite3_clear_bindings(stmt), ffi::SQLITE_OK);
            assert_eq!(sf_sqlite3_step(stmt), ffi::SQLITE_DONE);
            assert_eq!(sf_sqlite3_total_changes64(db), 2);
            assert_eq!(sf_sqlite3_finalize(stmt), ffi::SQLITE_OK);

            let sel = CString::new("SELECT a, b, c, d, e FROM t ORDER BY rowid").unwrap();
            assert_eq!(sf_sqlite3_prepare_v2(db, sel.as_ptr(), -1, &mut stmt, ptr::null_mut()), ffi::SQLITE_OK);
            assert_eq!(sf_sqlite3_step(stmt), ffi::SQLITE_ROW);
            assert_eq!(sf_sqlite3_column_count(stmt), 5);
            assert_eq!(CStr::from_ptr(sf_sqlite3_column_name(stmt, 2)).to_str().unwrap(), "c");
            assert_eq!(sf_sqlite3_column_type(stmt, 0), ffi::SQLITE_INTEGER);
            assert_eq!(sf_sqlite3_column_int64(stmt, 0), i64::MAX);
            assert_eq!(sf_sqlite3_column_double(stmt, 1), 1.5);
            let t = sf_sqlite3_column_text(stmt, 2);
            let tn = sf_sqlite3_column_bytes(stmt, 2) as usize;
            assert_eq!(std::slice::from_raw_parts(t, tn), text.as_bytes());
            let b = sf_sqlite3_column_blob(stmt, 3) as *const u8;
            let bn = sf_sqlite3_column_bytes(stmt, 3) as usize;
            assert_eq!(std::slice::from_raw_parts(b, bn), &blob);
            assert_eq!(sf_sqlite3_column_type(stmt, 4), ffi::SQLITE_NULL);
            assert!(sf_sqlite3_stmt_status(stmt, ffi::SQLITE_STMTSTATUS_VM_STEP, 0) > 0);
            assert_eq!(sf_sqlite3_step(stmt), ffi::SQLITE_ROW);
            assert_eq!(sf_sqlite3_step(stmt), ffi::SQLITE_DONE);
            assert_eq!(sf_sqlite3_finalize(stmt), ffi::SQLITE_OK);

            let mut rows: c_int = 0;
            let all = CString::new("SELECT * FROM t").unwrap();
            assert_eq!(sf_sqlite3_exec(db, all.as_ptr(), Some(count_rows), &mut rows as *mut c_int as *mut c_void, ptr::null_mut()), ffi::SQLITE_OK);
            assert_eq!(rows, 2);

            let bad = CString::new("SELECT nope FROM t").unwrap();
            assert_eq!(sf_sqlite3_prepare_v2(db, bad.as_ptr(), -1, &mut stmt, ptr::null_mut()), ffi::SQLITE_ERROR);
            assert_eq!(sf_sqlite3_errcode(db), ffi::SQLITE_ERROR);
            assert!(CStr::from_ptr(sf_sqlite3_errmsg(db)).to_str().unwrap().contains("nope"));
            assert!(!sf_sqlite3_errstr(ffi::SQLITE_BUSY).is_null());

            let (mut cur, mut hi) = (0, 0);
            assert_eq!(sf_sqlite3_db_status(db, ffi::SQLITE_DBSTATUS_CACHE_USED, &mut cur, &mut hi, 0), ffi::SQLITE_OK);
            sf_sqlite3_progress_handler(db, 0, None, ptr::null_mut());
            assert_eq!(sf_sqlite3_busy_handler(db, None, ptr::null_mut()), ffi::SQLITE_OK);
            let main = CString::new("main").unwrap();
            assert_ne!(sf_sqlite3_wal_checkpoint_v2(db, main.as_ptr(), ffi::SQLITE_CHECKPOINT_PASSIVE, ptr::null_mut(), ptr::null_mut()), ffi::SQLITE_MISUSE);

            let mut copy: *mut sqlite3 = ptr::null_mut();
            assert_eq!(sf_sqlite3_open_v2(name.as_ptr(), &mut copy, flags, ptr::null()), ffi::SQLITE_OK);
            let backup = sf_sqlite3_backup_init(copy, main.as_ptr(), db, main.as_ptr());
            assert!(!backup.is_null());
            assert_eq!(sf_sqlite3_backup_step(backup, -1), ffi::SQLITE_DONE);
            assert_eq!(sf_sqlite3_backup_finish(backup), ffi::SQLITE_OK);
            rows = 0;
            assert_eq!(sf_sqlite3_exec(copy, all.as_ptr(), Some(count_rows), &mut rows as *mut c_int as *mut c_void, ptr::null_mut()), ffi::SQLITE_OK);
            assert_eq!(rows, 2);
            assert_eq!(sf_sqlite3_close_v2(copy), ffi::SQLITE_OK);
            assert_eq!(sf_sqlite3_close_v2(db), ffi::SQLITE_OK);
        }
    }
}
