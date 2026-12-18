//! The bundled SQLite as the apps' `sql_native` calls it (pion/station/packages/sqlite_ffi/native/station_sqlite.c built
//! with `-DSTQ_USE_SF_SQLITE3`): one `sf_sqlite3_*` for each `sqlite3_*` that file declares, passed straight to
//! `libsqlite3-sys`. A `cdylib` (Linux, Windows, Android) exports this crate's own `#[no_mangle]` functions alone, never the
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

// (the bundled SQLite defines it, but `libsqlite3-sys` leaves it out of the bindings it generates)
unsafe extern "C" {
    fn sqlite3_close_v2(db: *mut sqlite3) -> c_int;
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_sqlite3_open_v2(filename: *const c_char, db: *mut *mut sqlite3, flags: c_int, vfs: *const c_char) -> c_int {
    unsafe { ffi::sqlite3_open_v2(filename, db, flags, vfs) }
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
        // Earlier releases can lose writes when a checkpoint races a WAL reset.
        unsafe {
            assert!(ffi::sqlite3_libversion_number() >= 3051003);
            #[cfg(unix)]
            assert!(!ffi::sqlite3_vfs_find(c"unix-excl".as_ptr()).is_null());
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
