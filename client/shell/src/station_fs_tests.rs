use super::imp::*;
use super::*;
use std::ffi::{CString, c_void};
use std::sync::atomic::{AtomicU64, Ordering};

static TEST_SEQ: AtomicU64 = AtomicU64::new(1);

fn temp_dir(tag: &str) -> std::path::PathBuf {
    let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
    let p = std::env::temp_dir().join(format!("sts_rs_{tag}_{}_{seq}", std::process::id()));
    let _ = std::fs::remove_dir_all(&p);
    std::fs::create_dir_all(&p).unwrap();
    p
}

fn cs(p: &std::path::Path) -> CString {
    CString::new(p.to_str().unwrap()).unwrap()
}

fn cstr(s: &str) -> CString {
    CString::new(s).unwrap()
}

unsafe fn take_bytes(ptr: *mut c_void, len: i64) -> Vec<u8> {
    assert!(!ptr.is_null());
    let out = if len > 0 {
        unsafe { std::slice::from_raw_parts(ptr.cast::<u8>(), len as usize) }.to_vec()
    } else {
        Vec::new()
    };
    unsafe { libc::free(ptr) };
    out
}

#[test]
fn test_random_bytes_and_ids() {
    unsafe {
        let mut r1 = [0u8; 24];
        let mut r2 = [0u8; 24];
        assert_eq!(sts_random_bytes(r1.as_mut_ptr(), 24), 1);
        assert_eq!(sts_random_bytes(r2.as_mut_ptr(), 24), 1);
        assert_ne!(r1, r2);
        assert_eq!(sts_random_bytes(std::ptr::null_mut(), 0), 1);
        assert_eq!(sts_random_bytes(std::ptr::null_mut(), 4), 0);
        assert_eq!(sts_random_bytes(r1.as_mut_ptr(), -1), 0);

        #[cfg(unix)]
        {
            assert!(sts_getuid() >= 0);
            assert!(sts_geteuid() >= 0);
            assert!(sts_getpgrp() > 0);
        }
        #[cfg(windows)]
        {
            assert_eq!(sts_getuid(), -1);
            assert_eq!(sts_geteuid(), -1);
            assert_eq!(sts_getpgrp(), -1);
        }
    }
}

#[test]
fn test_flock_and_nofollow() {
    let dir = temp_dir("flock");
    let lf = dir.join("lock.file");
    let lfc = cs(&lf);
    unsafe {
        let h1 = sts_flock_try(lfc.as_ptr());
        assert!(h1 > 0);
        assert_eq!(sts_flock_try(lfc.as_ptr()), 0);
        assert_eq!(sts_flock_unlock(h1), 1);
        assert_eq!(sts_flock_unlock(h1), 0);

        let missing = cs(&dir.join("missing.lock"));
        assert_eq!(sts_flock_try_nofollow(missing.as_ptr(), 0), -2);
        let h2 = sts_flock_try_nofollow(missing.as_ptr(), 1);
        assert!(h2 > 0);
        assert_eq!(sts_flock_try_nofollow(missing.as_ptr(), 0), 0);
        assert_eq!(sts_flock_unlock(h2), 1);

        #[cfg(unix)]
        {
            let sym = cs(&dir.join("sym.lock"));
            assert_eq!(sts_symlink(lfc.as_ptr(), sym.as_ptr(), 0), 1);
            assert_eq!(sts_flock_try_nofollow(sym.as_ptr(), 0), -1);
            assert_eq!(sts_flock_try_nofollow(sym.as_ptr(), 1), -1);
            assert_eq!(sts_unlink(sym.as_ptr()), 1);
        }
        assert_eq!(sts_unlink(lfc.as_ptr()), 1);
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn test_basic_fs_stat_realpath_read_dir() {
    let dir = temp_dir("basic");
    let sub = dir.join("a").join("b");
    let file_p = sub.join("data.log");
    let sub_c = cs(&sub);
    let file_c = cs(&file_p);
    unsafe {
        assert_eq!(sts_mkdir_p(sub_c.as_ptr()), 1);
        let msg = b"0123456789ABCDEF";
        assert_eq!(sts_write_file_mode(file_c.as_ptr(), msg.as_ptr(), 16, 0o600, 0), 1);

        let mut rlen = 0i64;
        let chunk = take_bytes(sts_read_range(file_c.as_ptr(), 10, 6, &mut rlen), rlen);
        assert_eq!(chunk, b"ABCDEF");

        let mut llen = 0i64;
        let lst1 = String::from_utf8(take_bytes(sts_lstat(file_c.as_ptr(), &mut llen), llen)).unwrap();
        assert!(lst1.starts_with("file|16|"), "got {lst1}");

        assert_eq!(sts_truncate_in_place(file_c.as_ptr(), 0), 1);
        let lst2 = String::from_utf8(take_bytes(sts_lstat(file_c.as_ptr(), &mut llen), llen)).unwrap();
        assert!(lst2.starts_with("file|0|"), "got {lst2}");

        let mut dlen = 0i64;
        let ents = take_bytes(sts_read_dir(sub_c.as_ptr(), &mut dlen), dlen);
        assert_eq!(ents, b"data.log\0");

        let mut cwd_len = 0i64;
        let cwd = String::from_utf8(take_bytes(sts_getcwd(&mut cwd_len), cwd_len)).unwrap();
        assert!(!cwd.is_empty());

        let excl = cs(&dir.join("excl"));
        assert_eq!(sts_mkdir_exclusive(excl.as_ptr()), 1);
        assert_eq!(sts_mkdir_exclusive(excl.as_ptr()), 0);
        assert_eq!(sts_rmdir(excl.as_ptr()), 1);

        let mdir = cs(&dir.join("mode_dir"));
        assert_eq!(sts_mkdir_mode(mdir.as_ptr(), 0o700), 1);
        assert_eq!(sts_mkdir_mode(mdir.as_ptr(), 0o700), -2);
        assert_eq!(sts_rmdir(mdir.as_ptr()), 1);

        let mut serr = 0i32;
        let miss = cstr("/nonexistent_sts_rs_xyz_9999");
        assert!(sts_stat_err(miss.as_ptr(), &mut llen, &mut serr).is_null());
        assert_eq!(serr, -2);
        assert!(sts_lstat_err(miss.as_ptr(), &mut llen, &mut serr).is_null());
        assert_eq!(serr, -2);
        assert!(sts_realpath_err(miss.as_ptr(), &mut llen, &mut serr).is_null());
        assert_eq!(serr, -2);

        #[cfg(unix)]
        {
            let link_p = cs(&dir.join("sym"));
            assert_eq!(sts_symlink(sub_c.as_ptr(), link_p.as_ptr(), 0), 1);
            assert_eq!(sts_is_dir_symlink(link_p.as_ptr()), 0);
            let mut rllen = 0i64;
            let rl = take_bytes(sts_readlink(link_p.as_ptr(), &mut rllen), rllen);
            assert_eq!(rl, sub.to_str().unwrap().as_bytes());
            let mut rplen = 0i64;
            let rp = take_bytes(sts_realpath(link_p.as_ptr(), &mut rplen), rplen);
            assert!(!rp.is_empty());

            let dangle = cs(&dir.join("dangle"));
            let target = cstr("/nonexistent_sts_target_xyz");
            assert_eq!(sts_symlink(target.as_ptr(), dangle.as_ptr(), 0), 1);
            assert!(sts_realpath(dangle.as_ptr(), &mut rplen).is_null());
            assert_eq!(sts_unlink(dangle.as_ptr()), 1);
            assert_eq!(sts_unlink(link_p.as_ptr()), 1);
        }

        assert_eq!(sts_unlink(file_c.as_ptr()), 1);
        assert_eq!(sts_rmdir(sub_c.as_ptr()), 1);
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn test_drive_positioned_io_and_strict_read_atomic_write() {
    let dir = temp_dir("drive");
    let drv = dir.join("io.bin");
    let drv_c = cs(&drv);
    unsafe {
        let mut sz = 0i64;
        let mut is_short = 0i32;
        assert_eq!(sts_write_at(drv_c.as_ptr(), 0, b"abc".as_ptr(), 3, 0, 0, 0, 0, 0, 0, &mut sz, &mut is_short), -2);
        assert_eq!(sts_write_at(drv_c.as_ptr(), 0, b"0123456789".as_ptr(), 10, 1, 0, 0, 0, 0, 1, &mut sz, &mut is_short), 0);
        assert_eq!((sz, is_short), (10, 0));
        assert_eq!(sts_write_at(drv_c.as_ptr(), 10, b"ZZ".as_ptr(), 2, 0, 1, 20, 0, 0, 0, &mut sz, &mut is_short), 0);
        assert_eq!((sz, is_short), (10, 1));
        assert_eq!(sts_write_at(drv_c.as_ptr(), 4, b"ABCD".as_ptr(), 4, 0, 1, 10, 1, 9, 1, &mut sz, &mut is_short), 0);
        assert_eq!((sz, is_short), (9, 0));
        assert_eq!(sts_sync_file(drv_c.as_ptr()), 0);
        assert_eq!(sts_sync_file(cstr("/tmp/sts_rs_nonexistent_9999").as_ptr()), -2);

        let (mut rlen, mut rtot, mut rmtime, mut rerr) = (0i64, 0i64, 0i64, -1i32);
        let r = take_bytes(sts_read_range_meta(drv_c.as_ptr(), 3, 5, &mut rlen, &mut rtot, &mut rmtime, &mut rerr), rlen);
        assert_eq!((rerr, rtot), (0, 9));
        assert!(rmtime > 0);
        assert_eq!(r, b"3ABCD");

        // Directory rejected with -4, overflow rejected with -6
        let dir_c = cs(&dir);
        assert!(sts_read_range_meta(dir_c.as_ptr(), 0, 4, &mut rlen, &mut rtot, &mut rmtime, &mut rerr).is_null());
        assert_eq!(rerr, -4);
        assert!(sts_read_range_meta(drv_c.as_ptr(), i64::MAX - 2, 10, &mut rlen, &mut rtot, &mut rmtime, &mut rerr).is_null());
        assert_eq!(rerr, -6);
        assert_eq!(sts_write_at(drv_c.as_ptr(), i64::MAX - 2, b"abc".as_ptr(), 3, 0, 0, 0, 0, 0, 0, &mut sz, &mut is_short), -6);

        // Atomic write + strict read + capped read + 255-byte NAME_MAX basename
        let sec = dir.join("secret.bin");
        let sec_c = cs(&sec);
        let payload: [u8; 4] = [0x00, 0xFF, 0x7F, 0x80];
        assert_eq!(sts_write_file_atomic(sec_c.as_ptr(), payload.as_ptr(), 4, 0o600), 1);
        let (mut flen, mut ferr) = (0i64, 0i32);
        let got = take_bytes(sts_read_file_strict(sec_c.as_ptr(), &mut flen, &mut ferr), flen);
        assert_eq!(ferr, 0);
        assert_eq!(got, payload);
        let got_cap = take_bytes(sts_read_file_strict_capped(sec_c.as_ptr(), 4, &mut flen, &mut ferr), flen);
        assert_eq!((ferr, got_cap.as_slice()), (0, payload.as_slice()));
        assert!(sts_read_file_strict_capped(sec_c.as_ptr(), 3, &mut flen, &mut ferr).is_null());
        assert_eq!(ferr, 4);
        assert!(sts_read_file_strict(cs(&dir.join("missing.bin")).as_ptr(), &mut flen, &mut ferr).is_null());
        assert_eq!(ferr, 1);

        // 255-byte NAME_MAX atomic write
        let long_name = format!("{}.bin", "x".repeat(251));
        let long_c = cs(&dir.join(long_name));
        assert_eq!(sts_write_file_atomic(long_c.as_ptr(), payload.as_ptr(), 4, -1), 1);
        let lgot = take_bytes(sts_read_file_strict(long_c.as_ptr(), &mut flen, &mut ferr), flen);
        assert_eq!((ferr, lgot.as_slice()), (0, payload.as_slice()));

        #[cfg(target_os = "linux")]
        {
            let proc_c = cstr("/proc/cmdline");
            let cmd = take_bytes(sts_read_file_strict(proc_c.as_ptr(), &mut flen, &mut ferr), flen);
            assert_eq!(ferr, 0);
            assert!(!cmd.is_empty());
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn test_ro_streaming_handles_tear_free_and_concurrent() {
    let dir = temp_dir("ro_stream");
    let fa = cs(&dir.join("a.bin"));
    let fb = cs(&dir.join("b.bin"));
    let sz = 128 * 1024usize;
    let buf_a = vec![b'A'; sz];
    let buf_b = vec![b'B'; sz];
    unsafe {
        assert_eq!(sts_write_file_atomic(fa.as_ptr(), buf_a.as_ptr(), sz as i64, 0o644), 1);
        assert_eq!(sts_write_file_atomic(fb.as_ptr(), buf_b.as_ptr(), sz as i64, 0o644), 1);

        let (mut fsz, mut ferr) = (0i64, 0i32);
        assert!(sts_file_open_ro(cs(&dir).as_ptr(), &mut fsz, &mut ferr) < 0);
        assert_eq!(ferr, -4);
        assert!(sts_file_open_ro(cstr("/nonexistent_sts_ro_xyz").as_ptr(), &mut fsz, &mut ferr) < 0);
        assert_eq!(ferr, -2);

        let fh = sts_file_open_ro(fa.as_ptr(), &mut fsz, &mut ferr);
        assert!(fh > 0 && ferr == 0 && fsz == sz as i64);
        assert_eq!(sts_rename(fb.as_ptr(), fa.as_ptr()), 1);

        #[cfg(unix)]
        {
            let mut off = 0i64;
            while off < fsz {
                let (mut rlen, mut rerr) = (0i64, -1i32);
                let chunk = take_bytes(sts_file_pread(fh, off, 32 * 1024, &mut rlen, &mut rerr), rlen);
                assert_eq!(rerr, 0);
                assert!(!chunk.is_empty());
                assert!(chunk.iter().all(|&b| b == b'A'));
                off += rlen;
            }
        }
        assert_eq!(sts_file_close(fh), 1);
        assert_eq!(sts_file_close(fh), 0);

        // Concurrent pread + close stress
        for _ in 0..16 {
            let cfh = sts_file_open_ro(fa.as_ptr(), &mut fsz, &mut ferr);
            assert!(cfh > 0 && ferr == 0);
            let mut ths = Vec::new();
            for _ in 0..4 {
                ths.push(std::thread::spawn(move || {
                    for _ in 0..8 {
                        let (mut rl, mut re) = (0i64, 0i32);
                        let p = sts_file_pread(cfh, 0, 64, &mut rl, &mut re);
                        if !p.is_null() {
                            libc::free(p);
                        }
                    }
                }));
            }
            assert_eq!(sts_file_close(cfh), 1);
            for t in ths {
                t.join().unwrap();
            }
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn test_nofollow_under_root_suite() {
    let dir = temp_dir("nofollow");
    let outside = temp_dir("nofollow_outside");
    let root_c = cs(&dir);
    unsafe {
        #[cfg(unix)]
        {
            let symdir = cs(&dir.join("symdir"));
            assert_eq!(sts_symlink(cs(&outside).as_ptr(), symdir.as_ptr(), 1), 1);
        }

        // write_under_nofollow + read_under_nofollow
        assert_eq!(sts_write_under_nofollow(root_c.as_ptr(), cstr("sub/a.txt").as_ptr(), b"hello ".as_ptr(), 6, 0, 0o600, 0), 1);
        assert_eq!(sts_write_under_nofollow(root_c.as_ptr(), cstr("sub/a.txt").as_ptr(), b"world!".as_ptr(), 6, 99, 0o600, 1), -2);
        assert_eq!(sts_write_under_nofollow(root_c.as_ptr(), cstr("sub/a.txt").as_ptr(), b"world!".as_ptr(), 6, 6, 0o600, 1), 1);
        let (mut rlen, mut rsz) = (0i64, 0i64);
        let rbuf = take_bytes(sts_read_under_nofollow(root_c.as_ptr(), cstr("sub/a.txt").as_ptr(), 0, 64, &mut rlen, &mut rsz), rlen);
        assert_eq!((rsz, rbuf.as_slice()), (12, b"hello world!".as_slice()));
        assert!(sts_read_under_nofollow(root_c.as_ptr(), cstr("../etc/passwd").as_ptr(), 0, 16, &mut rlen, &mut rsz).is_null());

        // create_excl + write_at + publish_noreplace + publish_replace + write_atomic + unlink + rmdir + ensure_dir_mode
        assert_eq!(sts_create_excl_under_nofollow(root_c.as_ptr(), cstr("sub/file.part").as_ptr(), 0o600), 0);
        assert_eq!(sts_create_excl_under_nofollow(root_c.as_ptr(), cstr("sub/file.part").as_ptr(), 0o600), -7);
        assert_eq!(sts_create_excl_under_nofollow(root_c.as_ptr(), cstr("../escape.part").as_ptr(), 0o600), -5);
        assert_eq!(sts_write_at_under_nofollow(root_c.as_ptr(), cstr("sub/file.part").as_ptr(), b"hello ".as_ptr(), 6, 0, 0), 0);
        assert_eq!(sts_write_at_under_nofollow(root_c.as_ptr(), cstr("sub/file.part").as_ptr(), b"world".as_ptr(), 5, 6, 1), 0);

        let mut sz = 0i64;
        let mut sh = 0i32;
        assert_eq!(sts_write_at_put_under_nofollow(root_c.as_ptr(), cstr("sub/put.txt").as_ptr(), 0, b"12345".as_ptr(), 5, 1, 0, 0, 0, 0, 1, &mut sz, &mut sh), 0);
        assert_eq!((sz, sh), (5, 0));
        assert_eq!(sts_unlink_under_nofollow(root_c.as_ptr(), cstr("sub/put.txt").as_ptr()), 0);

        assert_eq!(sts_publish_noreplace_under_nofollow(root_c.as_ptr(), cstr("sub/file.part").as_ptr(), cstr("sub/a.txt").as_ptr()), -7);
        assert_eq!(sts_publish_noreplace_under_nofollow(root_c.as_ptr(), cstr("sub/file.part").as_ptr(), cstr("sub/final.txt").as_ptr()), 0);
        assert_eq!(sts_unlink_under_nofollow(root_c.as_ptr(), cstr("sub/file.part").as_ptr()), -2);

        let (mut ro_sz, mut ro_err) = (0i64, 0i32);
        let roh = sts_open_ro_under_nofollow(root_c.as_ptr(), cstr("sub/final.txt").as_ptr(), &mut ro_sz, &mut ro_err);
        assert!(roh > 0 && ro_err == 0 && ro_sz == 11);
        let (mut plen, mut perr) = (0i64, 0i32);
        let pbuf = take_bytes(sts_file_pread(roh, 0, 11, &mut plen, &mut perr), plen);
        assert_eq!((perr, pbuf.as_slice()), (0, b"hello world".as_slice()));
        assert_eq!(sts_file_close(roh), 1);

        assert_eq!(sts_publish_replace_under_nofollow(root_c.as_ptr(), cstr("sub/final.txt").as_ptr(), cstr("sub/a.txt").as_ptr()), 0);
        assert_eq!(sts_write_atomic_under_nofollow(root_c.as_ptr(), cstr("nested/deep/file.md").as_ptr(), b"ATOMIC_NESTED_V1".as_ptr(), 16, 0o644), 0);
        assert_eq!(sts_ensure_dir_mode_under_nofollow(root_c.as_ptr(), cstr("nested/empty").as_ptr(), 0o700), 0);
        assert_eq!(sts_rmdir_under_nofollow(root_c.as_ptr(), cstr("nested/empty").as_ptr()), 0);
        assert_eq!(sts_rmdir_under_nofollow(root_c.as_ptr(), cstr("nested/empty").as_ptr()), -2);

        #[cfg(unix)]
        {
            assert_eq!(sts_create_excl_under_nofollow(root_c.as_ptr(), cstr("symdir/escape.part").as_ptr(), 0o600), -5);
            assert_eq!(sts_write_atomic_under_nofollow(root_c.as_ptr(), cstr("symdir/escape.md").as_ptr(), b"X".as_ptr(), 1, 0o644), -5);
            assert_eq!(sts_open_ro_under_nofollow(root_c.as_ptr(), cstr("symdir/x").as_ptr(), &mut ro_sz, &mut ro_err), -1);
            assert_eq!(ro_err, -5);
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&outside);
}

#[test]
fn test_clone_and_utimes_and_stale_tar_cleanup() {
    let dir = temp_dir("clone_utimes");
    let dir_c = cs(&dir);
    unsafe {
        let can_clone = sts_clones_at(dir_c.as_ptr());
        assert!(can_clone == 0 || can_clone == 1);
        assert_eq!(sts_same_cloneable_volume(dir_c.as_ptr(), dir_c.as_ptr()), if can_clone == 1 { 1 } else { 0 });

        let src = cs(&dir.join("src.bin"));
        let dst = cs(&dir.join("dst.bin"));
        let payload = vec![0x5Au8; 64 * 1024];
        assert_eq!(sts_write_file_mode(src.as_ptr(), payload.as_ptr(), payload.len() as i64, 0o644, 0), 1);
        let crc = sts_clone_file(src.as_ptr(), dst.as_ptr(), 1);
        assert_eq!(crc, if can_clone == 1 { 1 } else { 2 });
        assert_eq!(sts_clone_file(src.as_ptr(), dst.as_ptr(), 1), -7);
        assert_eq!(sts_clone_file(src.as_ptr(), dst.as_ptr(), 0), if can_clone == 1 { 1 } else { 2 });

        let dst_only = cs(&dir.join("dst_only.bin"));
        let orc = sts_clone_file_only(src.as_ptr(), dst_only.as_ptr(), 1);
        if can_clone == 1 {
            assert_eq!(orc, 1);
            assert_eq!(sts_clone_file_only(src.as_ptr(), dst_only.as_ptr(), 1), -7);
            assert_eq!(sts_clone_file_only(src.as_ptr(), dst_only.as_ptr(), 0), 1);
        } else {
            assert_eq!(orc, -8);
        }

        // utimes & stale tar cleanup
        let tfile = cs(&dir.join("tar-extract-stale.bin"));
        let tkeep = cs(&dir.join("keep.bin"));
        assert_eq!(sts_write_file_atomic(tfile.as_ptr(), b"stale".as_ptr(), 5, 0o644), 1);
        assert_eq!(sts_write_file_atomic(tkeep.as_ptr(), b"keep".as_ptr(), 4, 0o644), 1);
        assert_eq!(sts_utimes_now(tkeep.as_ptr()), 1);
        assert_eq!(sts_utimes_dir_children_now(dir_c.as_ptr()), 1);
        assert_eq!(sts_utimes_now(std::ptr::null()), 0);
        assert_eq!(sts_utimes_now(cstr("").as_ptr()), 0);

        assert_eq!(sts_cleanup_stale_tar_extracts_dir(dir_c.as_ptr(), 2_000_000_000_000, 0), 1);
        assert!(!dir.join("tar-extract-stale.bin").exists());
        assert!(dir.join("keep.bin").exists());
    }
    let _ = std::fs::remove_dir_all(&dir);
}
