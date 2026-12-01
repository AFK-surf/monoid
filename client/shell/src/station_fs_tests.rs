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
        assert_eq!(
            sts_write_file_mode(file_c.as_ptr(), msg.as_ptr(), 16, 0o600, 0),
            1
        );

        let mut rlen = 0i64;
        let chunk = take_bytes(sts_read_range(file_c.as_ptr(), 10, 6, &mut rlen), rlen);
        assert_eq!(chunk, b"ABCDEF");

        let mut llen = 0i64;
        let lst1 =
            String::from_utf8(take_bytes(sts_lstat(file_c.as_ptr(), &mut llen), llen)).unwrap();
        assert!(lst1.starts_with("file|16|"), "got {lst1}");

        assert_eq!(sts_truncate_in_place(file_c.as_ptr(), 0), 1);
        let lst2 =
            String::from_utf8(take_bytes(sts_lstat(file_c.as_ptr(), &mut llen), llen)).unwrap();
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
        assert_eq!(
            sts_write_at(
                drv_c.as_ptr(),
                0,
                b"abc".as_ptr(),
                3,
                0,
                0,
                0,
                0,
                0,
                0,
                &mut sz,
                &mut is_short
            ),
            -2
        );
        assert_eq!(
            sts_write_at(
                drv_c.as_ptr(),
                0,
                b"0123456789".as_ptr(),
                10,
                1,
                0,
                0,
                0,
                0,
                1,
                &mut sz,
                &mut is_short
            ),
            0
        );
        assert_eq!((sz, is_short), (10, 0));
        assert_eq!(
            sts_write_at(
                drv_c.as_ptr(),
                10,
                b"ZZ".as_ptr(),
                2,
                0,
                1,
                20,
                0,
                0,
                0,
                &mut sz,
                &mut is_short
            ),
            0
        );
        assert_eq!((sz, is_short), (10, 1));
        assert_eq!(
            sts_write_at(
                drv_c.as_ptr(),
                4,
                b"ABCD".as_ptr(),
                4,
                0,
                1,
                10,
                1,
                9,
                1,
                &mut sz,
                &mut is_short
            ),
            0
        );
        assert_eq!((sz, is_short), (9, 0));
        assert_eq!(sts_sync_file(drv_c.as_ptr()), 0);
        assert_eq!(
            sts_sync_file(cstr("/tmp/sts_rs_nonexistent_9999").as_ptr()),
            -2
        );

        let (mut rlen, mut rtot, mut rmtime, mut rerr) = (0i64, 0i64, 0i64, -1i32);
        let r = take_bytes(
            sts_read_range_meta(
                drv_c.as_ptr(),
                3,
                5,
                &mut rlen,
                &mut rtot,
                &mut rmtime,
                &mut rerr,
            ),
            rlen,
        );
        assert_eq!((rerr, rtot), (0, 9));
        assert!(rmtime > 0);
        assert_eq!(r, b"3ABCD");

        // Directory rejected with -4, overflow rejected with -6
        let dir_c = cs(&dir);
        assert!(
            sts_read_range_meta(
                dir_c.as_ptr(),
                0,
                4,
                &mut rlen,
                &mut rtot,
                &mut rmtime,
                &mut rerr
            )
            .is_null()
        );
        assert_eq!(rerr, -4);
        assert!(
            sts_read_range_meta(
                drv_c.as_ptr(),
                i64::MAX - 2,
                10,
                &mut rlen,
                &mut rtot,
                &mut rmtime,
                &mut rerr
            )
            .is_null()
        );
        assert_eq!(rerr, -6);
        assert_eq!(
            sts_write_at(
                drv_c.as_ptr(),
                i64::MAX - 2,
                b"abc".as_ptr(),
                3,
                0,
                0,
                0,
                0,
                0,
                0,
                &mut sz,
                &mut is_short
            ),
            -6
        );

        // Atomic write + strict read + capped read + 255-byte NAME_MAX basename
        let sec = dir.join("secret.bin");
        let sec_c = cs(&sec);
        let payload: [u8; 4] = [0x00, 0xFF, 0x7F, 0x80];
        assert_eq!(
            sts_write_file_atomic(sec_c.as_ptr(), payload.as_ptr(), 4, 0o600),
            1
        );
        let (mut flen, mut ferr) = (0i64, 0i32);
        let got = take_bytes(
            sts_read_file_strict(sec_c.as_ptr(), &mut flen, &mut ferr),
            flen,
        );
        assert_eq!(ferr, 0);
        assert_eq!(got, payload);
        let got_cap = take_bytes(
            sts_read_file_strict_capped(sec_c.as_ptr(), 4, &mut flen, &mut ferr),
            flen,
        );
        assert_eq!((ferr, got_cap.as_slice()), (0, payload.as_slice()));
        assert!(sts_read_file_strict_capped(sec_c.as_ptr(), 3, &mut flen, &mut ferr).is_null());
        assert_eq!(ferr, 4);
        assert!(
            sts_read_file_strict(cs(&dir.join("missing.bin")).as_ptr(), &mut flen, &mut ferr)
                .is_null()
        );
        assert_eq!(ferr, 1);

        // 255-byte NAME_MAX atomic write
        let long_name = format!("{}.bin", "x".repeat(251));
        let long_c = cs(&dir.join(long_name));
        assert_eq!(
            sts_write_file_atomic(long_c.as_ptr(), payload.as_ptr(), 4, -1),
            1
        );
        let lgot = take_bytes(
            sts_read_file_strict(long_c.as_ptr(), &mut flen, &mut ferr),
            flen,
        );
        assert_eq!((ferr, lgot.as_slice()), (0, payload.as_slice()));

        #[cfg(target_os = "linux")]
        {
            let proc_c = cstr("/proc/cmdline");
            let cmd = take_bytes(
                sts_read_file_strict(proc_c.as_ptr(), &mut flen, &mut ferr),
                flen,
            );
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
        assert_eq!(
            sts_write_file_atomic(fa.as_ptr(), buf_a.as_ptr(), sz as i64, 0o644),
            1
        );
        assert_eq!(
            sts_write_file_atomic(fb.as_ptr(), buf_b.as_ptr(), sz as i64, 0o644),
            1
        );

        let (mut fsz, mut ferr) = (0i64, 0i32);
        assert!(sts_file_open_ro(cs(&dir).as_ptr(), &mut fsz, &mut ferr) < 0);
        assert_eq!(ferr, -4);
        assert!(
            sts_file_open_ro(
                cstr("/nonexistent_sts_ro_xyz").as_ptr(),
                &mut fsz,
                &mut ferr
            ) < 0
        );
        assert_eq!(ferr, -2);

        let fh = sts_file_open_ro(fa.as_ptr(), &mut fsz, &mut ferr);
        assert!(fh > 0 && ferr == 0 && fsz == sz as i64);
        assert_eq!(sts_rename(fb.as_ptr(), fa.as_ptr()), 1);

        #[cfg(unix)]
        {
            let mut off = 0i64;
            while off < fsz {
                let (mut rlen, mut rerr) = (0i64, -1i32);
                let chunk = take_bytes(
                    sts_file_pread(fh, off, 32 * 1024, &mut rlen, &mut rerr),
                    rlen,
                );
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
        assert_eq!(
            sts_write_under_nofollow(
                root_c.as_ptr(),
                cstr("sub/a.txt").as_ptr(),
                b"hello ".as_ptr(),
                6,
                0,
                0o600,
                0
            ),
            1
        );
        assert_eq!(
            sts_write_under_nofollow(
                root_c.as_ptr(),
                cstr("sub/a.txt").as_ptr(),
                b"world!".as_ptr(),
                6,
                99,
                0o600,
                1
            ),
            -2
        );
        assert_eq!(
            sts_write_under_nofollow(
                root_c.as_ptr(),
                cstr("sub/a.txt").as_ptr(),
                b"world!".as_ptr(),
                6,
                6,
                0o600,
                1
            ),
            1
        );
        let (mut rlen, mut rsz) = (0i64, 0i64);
        let rbuf = take_bytes(
            sts_read_under_nofollow(
                root_c.as_ptr(),
                cstr("sub/a.txt").as_ptr(),
                0,
                64,
                &mut rlen,
                &mut rsz,
            ),
            rlen,
        );
        assert_eq!((rsz, rbuf.as_slice()), (12, b"hello world!".as_slice()));
        assert!(
            sts_read_under_nofollow(
                root_c.as_ptr(),
                cstr("../etc/passwd").as_ptr(),
                0,
                16,
                &mut rlen,
                &mut rsz
            )
            .is_null()
        );

        // create_excl + write_at + publish_noreplace + publish_replace + write_atomic + unlink + rmdir + ensure_dir_mode
        assert_eq!(
            sts_create_excl_under_nofollow(root_c.as_ptr(), cstr("sub/file.part").as_ptr(), 0o600),
            0
        );
        assert_eq!(
            sts_create_excl_under_nofollow(root_c.as_ptr(), cstr("sub/file.part").as_ptr(), 0o600),
            -7
        );
        assert_eq!(
            sts_create_excl_under_nofollow(root_c.as_ptr(), cstr("../escape.part").as_ptr(), 0o600),
            -5
        );
        assert_eq!(
            sts_write_at_under_nofollow(
                root_c.as_ptr(),
                cstr("sub/file.part").as_ptr(),
                b"hello ".as_ptr(),
                6,
                0,
                0
            ),
            0
        );
        assert_eq!(
            sts_write_at_under_nofollow(
                root_c.as_ptr(),
                cstr("sub/file.part").as_ptr(),
                b"world".as_ptr(),
                5,
                6,
                1
            ),
            0
        );

        let mut sz = 0i64;
        let mut sh = 0i32;
        assert_eq!(
            sts_write_at_put_under_nofollow(
                root_c.as_ptr(),
                cstr("sub/put.txt").as_ptr(),
                0,
                b"12345".as_ptr(),
                5,
                1,
                0,
                0,
                0,
                0,
                1,
                &mut sz,
                &mut sh
            ),
            0
        );
        assert_eq!((sz, sh), (5, 0));
        assert_eq!(
            sts_unlink_under_nofollow(root_c.as_ptr(), cstr("sub/put.txt").as_ptr()),
            0
        );

        assert_eq!(
            sts_publish_noreplace_under_nofollow(
                root_c.as_ptr(),
                cstr("sub/file.part").as_ptr(),
                cstr("sub/a.txt").as_ptr()
            ),
            -7
        );
        assert_eq!(
            sts_publish_noreplace_under_nofollow(
                root_c.as_ptr(),
                cstr("sub/file.part").as_ptr(),
                cstr("sub/final.txt").as_ptr()
            ),
            0
        );
        assert_eq!(
            sts_unlink_under_nofollow(root_c.as_ptr(), cstr("sub/file.part").as_ptr()),
            -2
        );

        let (mut ro_sz, mut ro_err) = (0i64, 0i32);
        let roh = sts_open_ro_under_nofollow(
            root_c.as_ptr(),
            cstr("sub/final.txt").as_ptr(),
            &mut ro_sz,
            &mut ro_err,
        );
        assert!(roh > 0 && ro_err == 0 && ro_sz == 11);
        let (mut plen, mut perr) = (0i64, 0i32);
        let pbuf = take_bytes(sts_file_pread(roh, 0, 11, &mut plen, &mut perr), plen);
        assert_eq!((perr, pbuf.as_slice()), (0, b"hello world".as_slice()));
        assert_eq!(sts_file_close(roh), 1);

        assert_eq!(
            sts_publish_replace_under_nofollow(
                root_c.as_ptr(),
                cstr("sub/final.txt").as_ptr(),
                cstr("sub/a.txt").as_ptr()
            ),
            0
        );
        assert_eq!(
            sts_write_atomic_under_nofollow(
                root_c.as_ptr(),
                cstr("nested/deep/file.md").as_ptr(),
                b"ATOMIC_NESTED_V1".as_ptr(),
                16,
                0o644
            ),
            0
        );
        assert_eq!(
            sts_ensure_dir_mode_under_nofollow(
                root_c.as_ptr(),
                cstr("nested/empty").as_ptr(),
                0o700
            ),
            0
        );
        assert_eq!(
            sts_rmdir_under_nofollow(root_c.as_ptr(), cstr("nested/empty").as_ptr()),
            0
        );
        assert_eq!(
            sts_rmdir_under_nofollow(root_c.as_ptr(), cstr("nested/empty").as_ptr()),
            -2
        );

        #[cfg(unix)]
        {
            assert_eq!(
                sts_create_excl_under_nofollow(
                    root_c.as_ptr(),
                    cstr("symdir/escape.part").as_ptr(),
                    0o600
                ),
                -5
            );
            assert_eq!(
                sts_write_atomic_under_nofollow(
                    root_c.as_ptr(),
                    cstr("symdir/escape.md").as_ptr(),
                    b"X".as_ptr(),
                    1,
                    0o644
                ),
                -5
            );
            assert_eq!(
                sts_open_ro_under_nofollow(
                    root_c.as_ptr(),
                    cstr("symdir/x").as_ptr(),
                    &mut ro_sz,
                    &mut ro_err
                ),
                -1
            );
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
        assert_eq!(
            sts_same_cloneable_volume(dir_c.as_ptr(), dir_c.as_ptr()),
            if can_clone == 1 { 1 } else { 0 }
        );

        let src = cs(&dir.join("src.bin"));
        let dst = cs(&dir.join("dst.bin"));
        let payload = vec![0x5Au8; 64 * 1024];
        assert_eq!(
            sts_write_file_mode(
                src.as_ptr(),
                payload.as_ptr(),
                payload.len() as i64,
                0o644,
                0
            ),
            1
        );
        let crc = sts_clone_file(src.as_ptr(), dst.as_ptr(), 1);
        assert_eq!(crc, if can_clone == 1 { 1 } else { 2 });
        assert_eq!(sts_clone_file(src.as_ptr(), dst.as_ptr(), 1), -7);
        assert_eq!(
            sts_clone_file(src.as_ptr(), dst.as_ptr(), 0),
            if can_clone == 1 { 1 } else { 2 }
        );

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
        assert_eq!(
            sts_write_file_atomic(tfile.as_ptr(), b"stale".as_ptr(), 5, 0o644),
            1
        );
        assert_eq!(
            sts_write_file_atomic(tkeep.as_ptr(), b"keep".as_ptr(), 4, 0o644),
            1
        );
        assert_eq!(sts_utimes_now(tkeep.as_ptr()), 1);
        assert_eq!(sts_utimes_dir_children_now(dir_c.as_ptr()), 1);
        assert_eq!(sts_utimes_now(std::ptr::null()), 0);
        assert_eq!(sts_utimes_now(cstr("").as_ptr()), 0);

        assert_eq!(
            sts_cleanup_stale_tar_extracts_dir(dir_c.as_ptr(), 2_000_000_000_000, 0),
            1
        );
        assert!(!dir.join("tar-extract-stale.bin").exists());
        assert!(dir.join("keep.bin").exists());
    }
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// RW streaming handles, async fsync/publish & deterministic cancel gate
// ---------------------------------------------------------------------------

mod fsync_capture {
    use super::*;
    use std::sync::{Condvar, LazyLock, Mutex};
    use std::time::{Duration, Instant};

    pub static LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));
    static EVENTS: LazyLock<(Mutex<Vec<(u64, i32)>>, Condvar)> =
        LazyLock::new(|| (Mutex::new(Vec::new()), Condvar::new()));
    pub static WORKER_BEGINS: AtomicI32 = AtomicI32::new(0);
    pub static WORKER_ENDS: AtomicI32 = AtomicI32::new(0);

    unsafe extern "C" fn on_push(event_id: u64, data: *const u8, len: usize) {
        if len >= 5 && !data.is_null() {
            let s = unsafe { std::slice::from_raw_parts(data, len) };
            if s[0] == STS_EV_FSYNC_DONE {
                let rc = i32::from_le_bytes([s[1], s[2], s[3], s[4]]);
                let (lock, cv) = &*EVENTS;
                lock.lock().unwrap().push((event_id, rc));
                cv.notify_all();
            }
        }
    }

    unsafe extern "C" fn on_begin() {
        WORKER_BEGINS.fetch_add(1, Ordering::AcqRel);
    }

    unsafe extern "C" fn on_end() {
        WORKER_ENDS.fetch_add(1, Ordering::AcqRel);
    }

    pub fn install() {
        unsafe {
            let hooks: [*mut c_void; 3] = [
                on_push as *mut c_void,
                on_begin as *mut c_void,
                on_end as *mut c_void,
            ];
            sts_fs_register_sys_hooks(hooks.as_ptr());
        }
    }

    pub fn wait_rc(target_id: u64, timeout: Duration) -> Option<i32> {
        let (lock, cv) = &*EVENTS;
        let deadline = Instant::now() + timeout;
        let mut guard = lock.lock().unwrap();
        loop {
            if let Some(pos) = guard.iter().position(|&(id, _)| id == target_id) {
                return Some(guard.remove(pos).1);
            }
            let now = Instant::now();
            if now >= deadline {
                return None;
            }
            let (g, _) = cv.wait_timeout(guard, deadline - now).unwrap();
            guard = g;
        }
    }
}

#[test]
fn test_rw_handles_fsync_publish_and_cancel_gate() {
    let _serial = fsync_capture::LOCK.lock().unwrap();
    fsync_capture::install();

    let dir = temp_dir("rw_fsync");
    let outside = temp_dir("rw_fsync_outside");
    let root_c = cs(&dir);
    let c1 = b"hello ";
    let c2 = b"world";

    unsafe {
        #[cfg(unix)]
        {
            let symdir = cs(&dir.join("symdir"));
            assert_eq!(sts_symlink(cs(&outside).as_ptr(), symdir.as_ptr(), 1), 1);
        }

        // 1. Exclusive open + duplicate (-7) + escape (-5) + pwrite + async fsync_close
        let mut rw_err = 0i32;
        let rwh = sts_create_excl_open_under_nofollow(
            root_c.as_ptr(),
            cstr("sub/stream.part").as_ptr(),
            0o600,
            &mut rw_err,
        );
        assert!(rwh > 0 && rw_err == 0);
        assert_eq!(
            sts_create_excl_open_under_nofollow(
                root_c.as_ptr(),
                cstr("sub/stream.part").as_ptr(),
                0o600,
                &mut rw_err
            ),
            -1
        );
        assert_eq!(rw_err, -7);
        assert_eq!(
            sts_create_excl_open_under_nofollow(
                root_c.as_ptr(),
                cstr("../escape.part").as_ptr(),
                0o600,
                &mut rw_err
            ),
            -1
        );
        assert_eq!(rw_err, -5);
        #[cfg(unix)]
        {
            assert_eq!(
                sts_create_excl_open_under_nofollow(
                    root_c.as_ptr(),
                    cstr("symdir/escape.part").as_ptr(),
                    0o600,
                    &mut rw_err
                ),
                -1
            );
            assert_eq!(rw_err, -5);
        }
        assert_eq!(sts_file_pwrite(rwh, c1.as_ptr(), 6, 0), 0);
        assert_eq!(sts_file_pwrite(rwh, c2.as_ptr(), 5, 6), 0);
        let ev1 = 999_101u64;
        assert_eq!(sts_file_fsync_close_async(ev1, rwh), 1);
        // Double-close after async handoff must be a safe no-op.
        assert_eq!(sts_file_rw_close(rwh), 0);
        assert_eq!(
            fsync_capture::wait_rc(ev1, std::time::Duration::from_secs(3)),
            Some(0)
        );
        assert_eq!(
            sts_unlink_under_nofollow(root_c.as_ptr(), cstr("sub/stream.part").as_ptr()),
            0
        );

        // 2. Identity-bound fsync + publish_noreplace_async
        let rwh2 = sts_create_excl_open_under_nofollow(
            root_c.as_ptr(),
            cstr("sub/idpub.part").as_ptr(),
            0o600,
            &mut rw_err,
        );
        assert!(rwh2 > 0 && rw_err == 0);
        assert_eq!(sts_file_pwrite(rwh2, c1.as_ptr(), 6, 0), 0);
        assert_eq!(sts_file_pwrite(rwh2, c2.as_ptr(), 5, 6), 0);
        let ev2 = 999_102u64;
        assert_eq!(
            sts_file_fsync_publish_noreplace_async(
                ev2,
                rwh2,
                root_c.as_ptr(),
                cstr("sub/idpub.part").as_ptr(),
                cstr("sub/idpub_final.txt").as_ptr(),
            ),
            1
        );
        assert_eq!(
            fsync_capture::wait_rc(ev2, std::time::Duration::from_secs(3)),
            Some(0)
        );
        assert_eq!(
            sts_unlink_under_nofollow(root_c.as_ptr(), cstr("sub/idpub.part").as_ptr()),
            -2
        );
        let (mut flen, mut ferr) = (0i64, 0i32);
        let fin_p = cs(&dir.join("sub").join("idpub_final.txt"));
        let fin_bytes = take_bytes(
            sts_read_file_strict(fin_p.as_ptr(), &mut flen, &mut ferr),
            flen,
        );
        assert_eq!((ferr, fin_bytes.as_slice()), (0, b"hello world".as_slice()));

        // EEXIST on noreplace publish -> -7 and staging `.part` cleaned up by worker
        let rwh_dup = sts_create_excl_open_under_nofollow(
            root_c.as_ptr(),
            cstr("sub/dup.part").as_ptr(),
            0o600,
            &mut rw_err,
        );
        assert!(rwh_dup > 0 && rw_err == 0);
        assert_eq!(sts_file_pwrite(rwh_dup, b"dup".as_ptr(), 3, 0), 0);
        let ev_dup = 999_105u64;
        assert_eq!(
            sts_file_fsync_publish_noreplace_async(
                ev_dup,
                rwh_dup,
                root_c.as_ptr(),
                cstr("sub/dup.part").as_ptr(),
                cstr("sub/idpub_final.txt").as_ptr(),
            ),
            1
        );
        assert_eq!(
            fsync_capture::wait_rc(ev_dup, std::time::Duration::from_secs(3)),
            Some(-7)
        );
        assert_eq!(
            sts_unlink_under_nofollow(root_c.as_ptr(), cstr("sub/dup.part").as_ptr()),
            -2
        );
        assert_eq!(
            sts_unlink_under_nofollow(root_c.as_ptr(), cstr("sub/idpub_final.txt").as_ptr()),
            0
        );

        // 3. Concurrent staging replacement attack (POSIX): "IMPOSTER" must NEVER be published!
        #[cfg(unix)]
        {
            let rwh3 = sts_create_excl_open_under_nofollow(
                root_c.as_ptr(),
                cstr("sub/race.part").as_ptr(),
                0o600,
                &mut rw_err,
            );
            assert!(rwh3 > 0 && rw_err == 0);
            assert_eq!(sts_file_pwrite(rwh3, c1.as_ptr(), 6, 0), 0);
            assert_eq!(
                sts_unlink_under_nofollow(root_c.as_ptr(), cstr("sub/race.part").as_ptr()),
                0
            );
            std::fs::write(dir.join("sub").join("race.part"), b"IMPOSTER").unwrap();
            let ev3 = 999_103u64;
            assert_eq!(
                sts_file_fsync_publish_noreplace_async(
                    ev3,
                    rwh3,
                    root_c.as_ptr(),
                    cstr("sub/race.part").as_ptr(),
                    cstr("sub/race_dst.txt").as_ptr(),
                ),
                1
            );
            let race_rc = fsync_capture::wait_rc(ev3, std::time::Duration::from_secs(3)).unwrap();
            if race_rc == 0 {
                // Linux /proc/self/fd direct link publishes legitimate "hello " and leaves imposter untouched.
                let rd = take_bytes(
                    sts_read_file_strict(
                        cs(&dir.join("sub").join("race_dst.txt")).as_ptr(),
                        &mut flen,
                        &mut ferr,
                    ),
                    flen,
                );
                assert_eq!((ferr, rd.as_slice()), (0, b"hello ".as_slice()));
                assert_eq!(
                    sts_unlink_under_nofollow(root_c.as_ptr(), cstr("sub/race_dst.txt").as_ptr()),
                    0
                );
            } else {
                assert_eq!(race_rc, -5);
                assert_eq!(
                    sts_unlink_under_nofollow(root_c.as_ptr(), cstr("sub/race_dst.txt").as_ptr()),
                    -2
                );
            }
            assert_eq!(
                sts_unlink_under_nofollow(root_c.as_ptr(), cstr("sub/race.part").as_ptr()),
                0
            );
        }

        // 4. Deterministic 3-state atomic cancel gate before publish (replaces removed C prod selftest).
        let h_can = sts_create_excl_open_under_nofollow(
            root_c.as_ptr(),
            cstr("sub/cancel_gate.part").as_ptr(),
            0o600,
            &mut rw_err,
        );
        assert!(h_can > 0 && rw_err == 0);
        assert_eq!(sts_file_pwrite(h_can, b"do-not-publish".as_ptr(), 14, 0), 0);
        let rw = imp::take_rw_for_test(h_can).unwrap();
        let ev_can = 999_199u64;
        FSYNC_INFLIGHT.fetch_add(1, Ordering::AcqRel);
        let (slot_idx, state) = fsync_slot_alloc(ev_can).unwrap();
        assert_eq!(sts_fsync_slot_active(ev_can), 1);
        assert_eq!(sts_fsync_cancel(ev_can), 1);
        assert_eq!(sts_fsync_cancel(ev_can), 0);
        #[cfg(unix)]
        let task = imp::FsyncTask {
            event_id: ev_can,
            slot_idx,
            state,
            rw,
            do_publish: true,
            root: Some(root_c.clone()),
            part_rel: Some(cstr("sub/cancel_gate.part")),
            dst_rel: Some(cstr("sub/cancel_gate_dst.txt")),
        };
        #[cfg(windows)]
        let task = imp::FsyncTask {
            event_id: ev_can,
            slot_idx,
            state,
            rw,
            do_publish: true,
            root: Some(dir.to_str().unwrap().to_owned()),
            dst_rel: Some("sub/cancel_gate_dst.txt".to_owned()),
        };
        imp::fsync_run_task(task);
        assert_eq!(sts_fsync_slot_active(ev_can), 0);
        assert_eq!(
            fsync_capture::wait_rc(ev_can, std::time::Duration::from_secs(1)),
            Some(-9)
        );
        assert!(!dir.join("sub").join("cancel_gate_dst.txt").exists());
        assert!(!dir.join("sub").join("cancel_gate.part").exists());
    }

    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&outside);
}

// ---------------------------------------------------------------------------
// POSIX-specific security & edge-case regression tests (1:1 from station_sys_test.c)
// ---------------------------------------------------------------------------

#[cfg(unix)]
mod posix_tests {
    use super::*;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn test_posix_fifo_nonblocking_and_part_symlink() {
        let dir = temp_dir("posix_fifo");
        let root_c = cs(&dir);
        let fifo = dir.join("pipe.fifo");
        let fifo_c = cs(&fifo);
        unsafe {
            assert_eq!(libc::mkfifo(fifo_c.as_ptr(), 0o600), 0);

            // FIFO MUST fail immediately without hanging across all entrypoints.
            let (mut rlen, mut rtot, mut rmtime, mut rerr) = (0i64, 0i64, 0i64, 0i32);
            let (mut sz, mut is_short) = (0i64, 0i32);
            assert!(
                sts_read_range_meta(
                    fifo_c.as_ptr(),
                    0,
                    8,
                    &mut rlen,
                    &mut rtot,
                    &mut rmtime,
                    &mut rerr,
                )
                .is_null()
            );
            assert_eq!(rerr, -5);
            assert_eq!(
                sts_write_at(
                    fifo_c.as_ptr(),
                    0,
                    b"x".as_ptr(),
                    1,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    &mut sz,
                    &mut is_short,
                ),
                -5
            );
            assert_eq!(sts_sync_file(fifo_c.as_ptr()), -5);
            assert_eq!(sts_truncate_in_place(fifo_c.as_ptr(), 0), 0);

            let (mut nlen, mut nsz) = (0i64, 0i64);
            assert!(
                sts_read_under_nofollow(
                    root_c.as_ptr(),
                    cstr("pipe.fifo").as_ptr(),
                    0,
                    16,
                    &mut nlen,
                    &mut nsz,
                )
                .is_null()
            );
            assert_eq!(
                sts_write_under_nofollow(
                    root_c.as_ptr(),
                    cstr("pipe.fifo").as_ptr(),
                    b"hello ".as_ptr(),
                    6,
                    0,
                    0o600,
                    1,
                ),
                0
            );

            // `.part` symlink rejected via O_NOFOLLOW (-5).
            let reg = dir.join("reg.bin");
            let reg_c = cs(&reg);
            let part_sym = dir.join("evil.part");
            let part_c = cs(&part_sym);
            assert_eq!(
                sts_write_at(
                    reg_c.as_ptr(),
                    0,
                    b"keep".as_ptr(),
                    4,
                    1,
                    0,
                    0,
                    0,
                    0,
                    0,
                    &mut sz,
                    &mut is_short,
                ),
                0
            );
            assert_eq!(sts_symlink(reg_c.as_ptr(), part_c.as_ptr(), 0), 1);
            assert_eq!(
                sts_write_at(
                    part_c.as_ptr(),
                    0,
                    b"Z".as_ptr(),
                    1,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    &mut sz,
                    &mut is_short,
                ),
                -5
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_posix_sparse_over_4gib_and_eacces_vs_enoent() {
        let dir = temp_dir("posix_4g_eacces");
        let drv = dir.join("sparse.bin");
        let drv_c = cs(&drv);
        unsafe {
            let (mut sz, mut is_short) = (0i64, 0i32);
            assert_eq!(
                sts_write_at(
                    drv_c.as_ptr(),
                    0,
                    b"start".as_ptr(),
                    5,
                    1,
                    0,
                    0,
                    0,
                    0,
                    0,
                    &mut sz,
                    &mut is_short,
                ),
                0
            );
            let big_off = (1i64 << 32) + 123;
            assert_eq!(
                sts_write_at(
                    drv_c.as_ptr(),
                    big_off,
                    b"OVER4G!".as_ptr(),
                    7,
                    0,
                    0,
                    0,
                    0,
                    0,
                    1,
                    &mut sz,
                    &mut is_short,
                ),
                0
            );
            assert_eq!((sz, is_short), (big_off + 7, 0));
            let (mut rlen, mut rtot, mut rmtime, mut rerr) = (0i64, 0i64, 0i64, -1i32);
            let r4g = take_bytes(
                sts_read_range_meta(
                    drv_c.as_ptr(),
                    big_off,
                    7,
                    &mut rlen,
                    &mut rtot,
                    &mut rmtime,
                    &mut rerr,
                ),
                rlen,
            );
            assert_eq!(
                (rerr, rtot, r4g.as_slice()),
                (0, big_off + 7, b"OVER4G!".as_slice())
            );

            // EACCES (-3) vs ENOENT (-2) on stat_err / lstat_err / realpath_err
            let (mut st_len, mut serr) = (0i64, 0i32);
            let miss = cstr("/tmp/sts-no-such-file-rs-999999");
            assert!(sts_stat_err(miss.as_ptr(), &mut st_len, &mut serr).is_null() && serr == -2);
            assert!(sts_lstat_err(miss.as_ptr(), &mut st_len, &mut serr).is_null() && serr == -2);
            assert!(
                sts_realpath_err(miss.as_ptr(), &mut st_len, &mut serr).is_null() && serr == -2
            );

            if libc::geteuid() != 0 {
                let locked = dir.join("locked");
                let child = locked.join("secret.txt");
                let locked_c = cs(&locked);
                let child_c = cs(&child);
                assert_eq!(sts_mkdir_p(locked_c.as_ptr()), 1);
                assert_eq!(
                    sts_write_at(
                        child_c.as_ptr(),
                        0,
                        b"s".as_ptr(),
                        1,
                        1,
                        0,
                        0,
                        0,
                        0,
                        0,
                        &mut sz,
                        &mut is_short,
                    ),
                    0
                );
                assert_eq!(libc::chmod(locked_c.as_ptr(), 0o000), 0);
                assert!(
                    sts_stat_err(child_c.as_ptr(), &mut st_len, &mut serr).is_null() && serr == -3
                );
                assert!(
                    sts_lstat_err(child_c.as_ptr(), &mut st_len, &mut serr).is_null() && serr == -3
                );
                assert!(
                    sts_realpath_err(child_c.as_ptr(), &mut st_len, &mut serr).is_null()
                        && serr == -3
                );
                assert_eq!(libc::chmod(locked_c.as_ptr(), 0o700), 0);
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_posix_long_names_1gib_cap_dangling_and_mkdir_p_mode() {
        let dir = temp_dir("posix_long_cap");
        let payload: [u8; 4] = [0x00, 0xFF, 0x7F, 0x80];
        unsafe {
            // Both 240B and 255B (NAME_MAX) basenames succeed in sts_write_file_atomic.
            for blen in [240usize, 255usize] {
                let bname = format!("{}.bin", "x".repeat(blen - 4));
                assert_eq!(bname.len(), blen);
                let lp = cs(&dir.join(&bname));
                assert_eq!(
                    sts_write_file_atomic(lp.as_ptr(), payload.as_ptr(), 4, -1),
                    1
                );
                let (mut flen, mut ferr) = (0i64, 0i32);
                let got = take_bytes(
                    sts_read_file_strict(lp.as_ptr(), &mut flen, &mut ferr),
                    flen,
                );
                assert_eq!((ferr, got.as_slice()), (0, payload.as_slice()));
                assert_eq!(sts_unlink(lp.as_ptr()), 1);
            }

            // 1 GiB cap on small file keeps small allocation (32 live buffers simultaneously).
            let small = cs(&dir.join("small.bin"));
            assert_eq!(
                sts_write_file_atomic(small.as_ptr(), payload.as_ptr(), 4, 0o600),
                1
            );
            let mut ptrs = Vec::with_capacity(32);
            for _ in 0..32 {
                let (mut flen, mut ferr) = (0i64, -1i32);
                let p =
                    sts_read_file_strict_capped(small.as_ptr(), 1i64 << 30, &mut flen, &mut ferr);
                assert!(!p.is_null() && flen == 4 && ferr == 0);
                ptrs.push(p);
            }
            for p in ptrs {
                libc::free(p);
            }

            // Dangling symlink: readlink returns exact target, realpath returns NULL.
            let dangle = cs(&dir.join("dangle"));
            let target = b"/nonexistent_sts_target_xyz";
            assert_eq!(
                sts_symlink(
                    cstr("/nonexistent_sts_target_xyz").as_ptr(),
                    dangle.as_ptr(),
                    0
                ),
                1
            );
            let mut dllen = 0i64;
            let dl = take_bytes(sts_readlink(dangle.as_ptr(), &mut dllen), dllen);
            assert_eq!(dl, target);
            let mut drplen = 0i64;
            assert!(sts_realpath(dangle.as_ptr(), &mut drplen).is_null());

            // sts_mkdir_p creates directories with mode 0755 & !umask (never 0777).
            let mp = dir.join("mp_a").join("mp_b");
            let mp_c = cs(&mp);
            assert_eq!(sts_mkdir_p(mp_c.as_ptr()), 1);
            let m = std::fs::metadata(&mp).unwrap().permissions().mode() & 0o777;
            assert_eq!(
                m & 0o022,
                0,
                "sts_mkdir_p must not grant group/other write: {m:o}"
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_posix_clone_tree_and_extents() {
        let dir = temp_dir("posix_clone_tree");
        let dir_c = cs(&dir);
        let payload = vec![0x5Au8; 128 * 1024];
        unsafe {
            let can_clone = sts_clones_at(dir_c.as_ptr());
            assert!(can_clone == 0 || can_clone == 1);
            assert_eq!(
                sts_clones_at(cstr("/nonexistent/stillfail_no_such_dir_xyz").as_ptr()),
                -1
            );

            let src = dir.join("src.bin");
            let dst = dir.join("dst.bin");
            let sym = dir.join("sym.bin");
            let (src_c, dst_c, sym_c) = (cs(&src), cs(&dst), cs(&sym));
            assert_eq!(
                sts_write_file_mode(
                    src_c.as_ptr(),
                    payload.as_ptr(),
                    payload.len() as i64,
                    0o644,
                    0
                ),
                1
            );
            assert_eq!(sts_symlink(src_c.as_ptr(), sym_c.as_ptr(), 0), 1);
            assert_eq!(sts_clone_file(sym_c.as_ptr(), dst_c.as_ptr(), 1), -5);
            assert_eq!(
                sts_clone_file(src_c.as_ptr(), dst_c.as_ptr(), 1),
                if can_clone == 1 { 1 } else { 2 }
            );

            if can_clone == 1 {
                #[cfg(target_os = "linux")]
                {
                    // FS_IOC_FIEMAP physical extent sharing check on Btrfs/XFS
                    let mut req1 = [0u8; 88];
                    let mut req2 = [0u8; 88];
                    let fmlen = 1u64 << 60;
                    let fmext = 1u32;
                    req1[8..16].copy_from_slice(&fmlen.to_ne_bytes());
                    req1[24..28].copy_from_slice(&fmext.to_ne_bytes());
                    req2[8..16].copy_from_slice(&fmlen.to_ne_bytes());
                    req2[24..28].copy_from_slice(&fmext.to_ne_bytes());
                    let f1 = libc::open(src_c.as_ptr(), libc::O_RDONLY);
                    let f2 = libc::open(dst_c.as_ptr(), libc::O_RDONLY);
                    assert!(f1 >= 0 && f2 >= 0);
                    let fiemap_cmd = 0xC020_660Bu64 as libc::Ioctl;
                    if libc::ioctl(f1, fiemap_cmd, req1.as_mut_ptr()) == 0
                        && libc::ioctl(f2, fiemap_cmd, req2.as_mut_ptr()) == 0
                    {
                        let m1 = u32::from_ne_bytes(req1[20..24].try_into().unwrap());
                        let m2 = u32::from_ne_bytes(req2[20..24].try_into().unwrap());
                        let p1 = u64::from_ne_bytes(req1[40..48].try_into().unwrap());
                        let p2 = u64::from_ne_bytes(req2[40..48].try_into().unwrap());
                        assert!(m1 >= 1 && m2 >= 1 && p1 > 0 && p1 == p2);
                    }
                    libc::close(f1);
                    libc::close(f2);
                }

                // sts_clone_tree with 0555 read-only subdir + symlink + regular file
                let tsrc = dir.join("tsrc");
                let tdst = dir.join("tdst");
                let tro = tsrc.join("ro");
                let tf = tro.join("big.bin");
                let ts = tsrc.join("link");
                assert_eq!(sts_mkdir_p(cs(&tro).as_ptr()), 1);
                assert_eq!(
                    sts_write_file_mode(
                        cs(&tf).as_ptr(),
                        payload.as_ptr(),
                        payload.len() as i64,
                        0o444,
                        0
                    ),
                    1
                );
                assert_eq!(
                    sts_symlink(cstr("ro/big.bin").as_ptr(), cs(&ts).as_ptr(), 0),
                    1
                );
                assert_eq!(libc::chmod(cs(&tro).as_ptr(), 0o555), 0);

                assert_eq!(sts_clone_tree(cs(&tsrc).as_ptr(), cs(&tdst).as_ptr()), 1);
                let dro = tdst.join("ro");
                let dts = tdst.join("link");
                assert_eq!(
                    std::fs::symlink_metadata(&dro)
                        .unwrap()
                        .permissions()
                        .mode()
                        & 0o777,
                    0o555
                );
                assert!(
                    std::fs::symlink_metadata(&dts)
                        .unwrap()
                        .file_type()
                        .is_symlink()
                );

                // Multi-level non-existent parent dirs (nearest existing ancestor check)
                let deep_dst = dir.join("deep1").join("deep2").join("tdst");
                assert_eq!(
                    sts_clone_tree(cs(&tsrc).as_ptr(), cs(&deep_dst).as_ptr()),
                    1
                );
                let deep_ro = deep_dst.join("ro");
                assert_eq!(
                    std::fs::symlink_metadata(&deep_ro)
                        .unwrap()
                        .permissions()
                        .mode()
                        & 0o777,
                    0o555
                );
                let _ = libc::chmod(cs(&deep_ro).as_ptr(), 0o700);
                let _ = libc::chmod(cs(&dro).as_ptr(), 0o700);
                let _ = libc::chmod(cs(&tro).as_ptr(), 0o700);
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_posix_utimes_nofollow_and_unlink_publish_symlink_guards() {
        let dir = temp_dir("posix_utimes_guards");
        let outside = temp_dir("posix_utimes_outside");
        let root_c = cs(&dir);
        let msg = b"utimes";
        unsafe {
            // 1. utimes_now must not touch symlink target mtime (`AT_SYMLINK_NOFOLLOW`).
            let tgt = dir.join("target.txt");
            let sym = dir.join("link.txt");
            let (tgt_c, sym_c) = (cs(&tgt), cs(&sym));
            assert_eq!(
                sts_write_file_atomic(tgt_c.as_ptr(), msg.as_ptr(), 6, 0o644),
                1
            );
            let old_ts = [
                libc::timespec {
                    tv_sec: 1_000_000_000,
                    tv_nsec: 0,
                },
                libc::timespec {
                    tv_sec: 1_000_000_000,
                    tv_nsec: 0,
                },
            ];
            assert_eq!(
                libc::utimensat(libc::AT_FDCWD, tgt_c.as_ptr(), old_ts.as_ptr(), 0),
                0
            );
            assert_eq!(sts_symlink(tgt_c.as_ptr(), sym_c.as_ptr(), 0), 1);
            let _ = sts_utimes_now(sym_c.as_ptr());
            let mut st = std::mem::MaybeUninit::<libc::stat>::uninit();
            assert_eq!(libc::stat(tgt_c.as_ptr(), st.as_mut_ptr()), 0);
            assert_eq!(st.assume_init().st_mtime, 1_000_000_000);

            // 2. utimes_dir_children_now & cleanup_stale_tar_extracts_dir reject symlinked parent dir
            //    and skip symlink/dir children.
            let ulinkdir = dir.with_file_name(format!(
                "{}_sym",
                dir.file_name().unwrap().to_str().unwrap()
            ));
            let ulink_c = cs(&ulinkdir);
            let _ = std::fs::remove_file(&ulinkdir);
            assert_eq!(sts_symlink(root_c.as_ptr(), ulink_c.as_ptr(), 1), 1);
            assert_eq!(sts_utimes_dir_children_now(ulink_c.as_ptr()), 0);
            assert_eq!(sts_utimes_dir_children_now(root_c.as_ptr()), 1);

            let tfile = dir.join("tar-extract-stale.bin");
            let tkeep = dir.join("keep.bin");
            let tsym = dir.join("tar-extract-sym.bin");
            let tsub = dir.join("tar-extract-sub.bin");
            assert_eq!(
                sts_write_file_atomic(cs(&tfile).as_ptr(), msg.as_ptr(), 6, 0o644),
                1
            );
            assert_eq!(
                sts_write_file_atomic(cs(&tkeep).as_ptr(), msg.as_ptr(), 6, 0o644),
                1
            );
            assert_eq!(sts_symlink(cs(&tkeep).as_ptr(), cs(&tsym).as_ptr(), 0), 1);
            assert_eq!(sts_mkdir_mode(cs(&tsub).as_ptr(), 0o755), 1);
            assert_eq!(
                sts_cleanup_stale_tar_extracts_dir(ulink_c.as_ptr(), 2_000_000_000_000, 0),
                -1
            );
            assert_eq!(
                sts_cleanup_stale_tar_extracts_dir(root_c.as_ptr(), 2_000_000_000_000, 0),
                1
            );
            assert!(!tfile.exists());
            assert!(tkeep.exists());
            assert!(std::fs::symlink_metadata(&tsym).is_ok());
            assert!(tsub.is_dir());
            let _ = std::fs::remove_file(&ulinkdir);

            // 3. unlink_under_nofollow rejects symlinked parent dir (-5) without touching outside file.
            let out_f = outside.join("keep_outside.txt");
            std::fs::write(&out_f, b"SAFE").unwrap();
            let symdir = dir.join("symdir");
            assert_eq!(
                sts_symlink(cs(&outside).as_ptr(), cs(&symdir).as_ptr(), 1),
                1
            );
            assert_eq!(
                sts_unlink_under_nofollow(
                    root_c.as_ptr(),
                    cstr("symdir/keep_outside.txt").as_ptr()
                ),
                -5
            );
            assert!(out_f.exists());

            // 4. publish_replace_under_nofollow rejects symlink destination (-5) and leaves target intact.
            assert_eq!(
                sts_create_excl_under_nofollow(
                    root_c.as_ptr(),
                    cstr("sub/rep.part").as_ptr(),
                    0o600
                ),
                0
            );
            assert_eq!(
                sts_write_at_under_nofollow(
                    root_c.as_ptr(),
                    cstr("sub/rep.part").as_ptr(),
                    b"NEW".as_ptr(),
                    3,
                    0,
                    1,
                ),
                0
            );
            let dst_sym = dir.join("sub").join("dst_sym.txt");
            assert_eq!(
                sts_symlink(cs(&out_f).as_ptr(), cs(&dst_sym).as_ptr(), 0),
                1
            );
            assert_eq!(
                sts_publish_replace_under_nofollow(
                    root_c.as_ptr(),
                    cstr("sub/rep.part").as_ptr(),
                    cstr("sub/dst_sym.txt").as_ptr(),
                ),
                -5
            );
            assert_eq!(std::fs::read(&out_f).unwrap(), b"SAFE");
            assert_eq!(
                sts_publish_replace_under_nofollow(
                    root_c.as_ptr(),
                    cstr("sub/rep.part").as_ptr(),
                    cstr("symdir/escape.txt").as_ptr(),
                ),
                -5
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    fn test_posix_non_utf8_paths_byte_transparent() {
        let dir = temp_dir("posix_non_utf8");
        let dir_bytes = dir.as_os_str().as_bytes();
        let bad_name: &[u8] = b"bad_\xff\xfe.txt";
        let mut full_bytes = Vec::with_capacity(dir_bytes.len() + 1 + bad_name.len());
        full_bytes.extend_from_slice(dir_bytes);
        full_bytes.push(b'/');
        full_bytes.extend_from_slice(bad_name);
        let full_c = CString::new(full_bytes).unwrap();
        let dir_c = cs(&dir);
        unsafe {
            assert_eq!(
                sts_write_file_mode(full_c.as_ptr(), b"rawbytes".as_ptr(), 8, 0o600, 0),
                1
            );

            let (mut flen, mut ferr) = (0i64, -1i32);
            let got = take_bytes(
                sts_read_file_strict(full_c.as_ptr(), &mut flen, &mut ferr),
                flen,
            );
            assert_eq!((ferr, got.as_slice()), (0, b"rawbytes".as_slice()));

            let mut dlen = 0i64;
            let ents = take_bytes(sts_read_dir(dir_c.as_ptr(), &mut dlen), dlen);
            let mut expected = bad_name.to_vec();
            expected.push(0);
            assert_eq!(
                ents, expected,
                "sts_read_dir must preserve raw non-UTF-8 filename bytes"
            );

            assert_eq!(sts_truncate_in_place(full_c.as_ptr(), 3), 1);
            let got2 = take_bytes(
                sts_read_file_strict(full_c.as_ptr(), &mut flen, &mut ferr),
                flen,
            );
            assert_eq!((ferr, got2.as_slice()), (0, b"raw".as_slice()));

            assert_eq!(sts_unlink(full_c.as_ptr()), 1);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}

// ---------------------------------------------------------------------------
// Windows-specific security & edge-case regression tests (1:1 from station_sys_test.c)
// ---------------------------------------------------------------------------

#[cfg(windows)]
mod win_tests {
    use super::*;
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::null_mut;

    fn wide(s: &str) -> Vec<u16> {
        OsStr::new(s).encode_wide().chain(Some(0)).collect()
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetLastError() -> u32;
        fn CreateFileW(
            n: *const u16,
            acc: u32,
            sh: u32,
            s: *mut c_void,
            d: u32,
            f: u32,
            t: *mut c_void,
        ) -> *mut c_void;
        fn CloseHandle(h: *mut c_void) -> i32;
        fn SetFileAttributesW(n: *const u16, a: u32) -> i32;
        fn CreateSymbolicLinkW(link: *const u16, target: *const u16, flags: u32) -> u8;
        fn DeleteFileW(n: *const u16) -> i32;
    }

    #[test]
    fn test_win_drive_io_and_reparse() {
        let dir = temp_dir("win_drive_io");
        let ex_dir = dir.join("excl");
        let ex_c = cs(&ex_dir);
        unsafe {
            assert_eq!(sts_mkdir_exclusive(ex_c.as_ptr()), 1);
            assert_eq!(sts_mkdir_exclusive(ex_c.as_ptr()), 0);

            let target_path = ex_dir.join("target.bin");
            let part_sym = ex_dir.join("evil.part");
            let target_c = cs(&target_path);
            let part_c = cs(&part_sym);
            let keep = b"KEEP_ME_INTACT_12345";
            let (mut sz, mut is_short) = (0i64, 0i32);
            assert_eq!(
                sts_write_at(
                    target_c.as_ptr(),
                    0,
                    keep.as_ptr(),
                    20,
                    1,
                    0,
                    0,
                    0,
                    0,
                    1,
                    &mut sz,
                    &mut is_short,
                ),
                0
            );
            assert_eq!((sz, is_short), (20, 0));
            assert_eq!(sts_sync_file(target_c.as_ptr()), 0);

            // Directory -> -4 on read_range_meta, -5 on write_at / sync_file
            let (mut rlen, mut rtot, mut rmtime, mut rerr) = (0i64, 0i64, 0i64, 0i32);
            assert_eq!(
                sts_write_at(
                    ex_c.as_ptr(),
                    0,
                    b"x".as_ptr(),
                    1,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    &mut sz,
                    &mut is_short
                ),
                -5
            );
            assert_eq!(
                sts_write_at(
                    ex_c.as_ptr(),
                    0,
                    b"x".as_ptr(),
                    1,
                    1,
                    0,
                    0,
                    0,
                    0,
                    0,
                    &mut sz,
                    &mut is_short
                ),
                -5
            );
            assert_eq!(sts_sync_file(ex_c.as_ptr()), -5);
            assert!(
                sts_read_range_meta(
                    ex_c.as_ptr(),
                    0,
                    16,
                    &mut rlen,
                    &mut rtot,
                    &mut rmtime,
                    &mut rerr,
                )
                .is_null()
            );
            assert_eq!(rerr, -4);

            // Non-disk device \\.\NUL -> -5 across write_at / sync_file / read_range_meta
            let nul_c = cstr("\\\\.\\NUL");
            assert_eq!(
                sts_write_at(
                    nul_c.as_ptr(),
                    0,
                    b"x".as_ptr(),
                    1,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    &mut sz,
                    &mut is_short
                ),
                -5
            );
            assert_eq!(sts_sync_file(nul_c.as_ptr()), -5);
            assert!(
                sts_read_range_meta(
                    nul_c.as_ptr(),
                    0,
                    16,
                    &mut rlen,
                    &mut rtot,
                    &mut rmtime,
                    &mut rerr,
                )
                .is_null()
            );
            assert_eq!(rerr, -5);

            // Read-only regular file -> -3 (EACCES) on sts_write_at
            let ro_path = ex_dir.join("readonly.bin");
            let ro_c = cs(&ro_path);
            assert_eq!(
                sts_write_at(
                    ro_c.as_ptr(),
                    0,
                    b"ro".as_ptr(),
                    2,
                    1,
                    0,
                    0,
                    0,
                    0,
                    0,
                    &mut sz,
                    &mut is_short
                ),
                0
            );
            let wro = wide(ro_path.to_str().unwrap());
            assert_ne!(SetFileAttributesW(wro.as_ptr(), 0x1), 0);
            assert_eq!(
                sts_write_at(
                    ro_c.as_ptr(),
                    0,
                    b"x".as_ptr(),
                    1,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    &mut sz,
                    &mut is_short
                ),
                -3
            );
            assert_ne!(SetFileAttributesW(wro.as_ptr(), 0x80), 0);
            assert_eq!(sts_unlink(ro_c.as_ptr()), 1);

            // `.part` symlink reparse-point anti-truncate (-5)
            let wtarget = wide(target_path.to_str().unwrap());
            let wlink = wide(part_sym.to_str().unwrap());
            let mut sym_ok = CreateSymbolicLinkW(wlink.as_ptr(), wtarget.as_ptr(), 0x2);
            let mut sym_err = if sym_ok != 0 { 0 } else { GetLastError() };
            if sym_ok == 0 && sym_err == 87 {
                sym_ok = CreateSymbolicLinkW(wlink.as_ptr(), wtarget.as_ptr(), 0);
                sym_err = if sym_ok != 0 { 0 } else { GetLastError() };
            }
            if sym_ok != 0 {
                assert_eq!(
                    sts_write_at(
                        part_c.as_ptr(),
                        0,
                        b"X".as_ptr(),
                        1,
                        1,
                        0,
                        0,
                        0,
                        0,
                        0,
                        &mut sz,
                        &mut is_short
                    ),
                    -5
                );
                assert_eq!(
                    sts_write_at(
                        part_c.as_ptr(),
                        0,
                        b"X".as_ptr(),
                        1,
                        0,
                        0,
                        0,
                        0,
                        0,
                        0,
                        &mut sz,
                        &mut is_short
                    ),
                    -5
                );
                assert_eq!(sts_sync_file(part_c.as_ptr()), -5);
                let rbuf = take_bytes(
                    sts_read_range_meta(
                        target_c.as_ptr(),
                        0,
                        32,
                        &mut rlen,
                        &mut rtot,
                        &mut rmtime,
                        &mut rerr,
                    ),
                    rlen,
                );
                assert_eq!((rerr, rtot, rbuf.as_slice()), (0, 20, keep.as_slice()));
                assert_ne!(DeleteFileW(wlink.as_ptr()), 0);
            } else {
                assert_eq!(
                    sym_err, 1314,
                    "CreateSymbolicLinkW failed unexpectedly: {sym_err}"
                );
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_win_cli_prims() {
        let dir = temp_dir("win_cli_prims");
        let payload: [u8; 4] = [0xDE, 0xAD, 0xBE, 0xEF];
        unsafe {
            // 200-byte basename atomic write + strict read
            let name200 = format!("{}.bin", "a".repeat(196));
            let long_file = cs(&dir.join(&name200));
            assert_eq!(
                sts_write_file_atomic(long_file.as_ptr(), payload.as_ptr(), 4, -1),
                1
            );
            let (mut rlen, mut rerr) = (0i64, 0i32);
            let got = take_bytes(
                sts_read_file_strict(long_file.as_ptr(), &mut rlen, &mut rerr),
                rlen,
            );
            assert_eq!((rerr, got.as_slice()), (0, payload.as_slice()));
            assert_eq!(sts_unlink(long_file.as_ptr()), 1);

            // Drive-relative path atomic write (e.g. "C:sf_drive_rel_test_<pid>.bin")
            let mut cwd_len = 0i64;
            let cwd = String::from_utf8(take_bytes(sts_getcwd(&mut cwd_len), cwd_len)).unwrap();
            assert!(cwd.len() >= 2 && cwd.as_bytes()[1] == b':');
            let drive_rel = cstr(&format!(
                "{}:sf_drive_rel_test_{}.bin",
                cwd.as_bytes()[0] as char,
                std::process::id()
            ));
            assert_eq!(
                sts_write_file_atomic(drive_rel.as_ptr(), payload.as_ptr(), 4, -1),
                1
            );
            let dgot = take_bytes(
                sts_read_file_strict(drive_rel.as_ptr(), &mut rlen, &mut rerr),
                rlen,
            );
            assert_eq!((rerr, dgot.as_slice()), (0, payload.as_slice()));
            assert_eq!(sts_unlink(drive_rel.as_ptr()), 1);

            // Dangling dir & file symlinks (`sts_is_dir_symlink` without following target)
            let dlink = dir.join("dangling_dir_link");
            let flink = dir.join("dangling_file_link");
            let (dlink_c, flink_c) = (cs(&dlink), cs(&flink));
            if sts_symlink(cstr("nonexistent_dir_target").as_ptr(), dlink_c.as_ptr(), 1) == 1 {
                assert_eq!(sts_is_dir_symlink(dlink_c.as_ptr()), 1);
                let _ = std::fs::remove_dir(&dlink);
            }
            if sts_symlink(
                cstr("nonexistent_file_target").as_ptr(),
                flink_c.as_ptr(),
                0,
            ) == 1
            {
                assert_eq!(sts_is_dir_symlink(flink_c.as_ptr()), 0);
                let _ = std::fs::remove_file(&flink);
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_win_atomic_write_retry() {
        let dir = temp_dir("win_atomic_retry");
        let fpath = dir.join("held.json");
        let f_c = cs(&fpath);
        let old_msg = b"old";
        let new_msg = b"new content";
        unsafe {
            assert_eq!(
                sts_write_file_atomic(f_c.as_ptr(), old_msg.as_ptr(), old_msg.len() as i64, -1),
                1
            );
            let wpath = wide(fpath.to_str().unwrap());
            // Hold target open without FILE_SHARE_DELETE (0x3 = FILE_SHARE_READ | FILE_SHARE_WRITE)
            let h = CreateFileW(
                wpath.as_ptr(),
                0x8000_0000,
                0x3,
                null_mut(),
                3,
                0x80,
                null_mut(),
            );
            assert_ne!(h, -1isize as *mut c_void);
            let h_addr = h as usize;
            let th = std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(35));
                CloseHandle(h_addr as *mut c_void);
            });
            assert_eq!(
                sts_write_file_atomic(f_c.as_ptr(), new_msg.as_ptr(), new_msg.len() as i64, -1),
                1
            );
            th.join().unwrap();
            let (mut rlen, mut rerr) = (0i64, 0i32);
            let got = take_bytes(
                sts_read_file_strict(f_c.as_ptr(), &mut rlen, &mut rerr),
                rlen,
            );
            assert_eq!((rerr, got.as_slice()), (0, new_msg.as_slice()));
            for ent in std::fs::read_dir(&dir).unwrap() {
                let name = ent.unwrap().file_name().to_string_lossy().into_owned();
                assert!(!name.starts_with(".sf-tmp."), "leftover temp file: {name}");
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_win_utimes_now() {
        let dir = temp_dir("win_utimes");
        let fpath = dir.join("file.txt");
        let miss = dir.join("missing.txt");
        let (dir_c, f_c, miss_c) = (cs(&dir), cs(&fpath), cs(&miss));
        unsafe {
            assert_eq!(
                sts_write_file_atomic(f_c.as_ptr(), b"utimes".as_ptr(), 6, 420),
                1
            );
            assert_eq!(sts_utimes_now(f_c.as_ptr()), 1);
            assert_eq!(sts_utimes_now(dir_c.as_ptr()), 1);
            assert_eq!(sts_utimes_now(miss_c.as_ptr()), 0);
            assert_eq!(sts_utimes_now(std::ptr::null()), 0);
            assert_eq!(sts_utimes_now(cstr("").as_ptr()), 0);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
