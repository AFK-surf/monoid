// What mbc asks of the system (io.c): files whole, a directory's names, the environment, stderr, exit.

///|
#borrow(path)
extern "C" fn c_read_file(path : Bytes) -> Bytes = "mbc_read_file"

///|
extern "C" fn c_read_ok() -> Int = "mbc_read_ok"

///|
#borrow(path, data)
extern "C" fn c_write_file(path : Bytes, data : Bytes) -> Int = "mbc_write_file"

///|
#borrow(from, to)
extern "C" fn c_copy_file(from : Bytes, to : Bytes) -> Int = "mbc_copy_file"

///|
#borrow(from, to)
extern "C" fn c_rename(from : Bytes, to : Bytes) -> Int = "mbc_rename"

///|
#borrow(path)
extern "C" fn c_remove(path : Bytes) -> Int = "mbc_remove"

///|
#borrow(path)
extern "C" fn c_mkdir(path : Bytes) -> Int = "mbc_mkdir"

///|
#borrow(path)
extern "C" fn c_list_dir(path : Bytes) -> Bytes = "mbc_list_dir"

///|
#borrow(name)
extern "C" fn c_getenv(name : Bytes) -> Bytes = "mbc_getenv"

///|
extern "C" fn c_env_was_set() -> Int = "mbc_env_was_set"

///|
#borrow(s)
extern "C" fn c_write_err(s : Bytes) -> Unit = "mbc_write_err"

///|
extern "C" fn c_exit(code : Int) -> Unit = "mbc_exit"

///|
/// A file's bytes, None when it cannot be read.
fn read_file(path : Bytes) -> Bytes? {
  let b = c_read_file(path)
  if c_read_ok() != 0 {
    Some(b)
  } else {
    None
  }
}

///|
fn write_file(path : Bytes, data : Bytes) -> Bool {
  c_write_file(path, data) != 0
}

///|
extern "C" fn c_last_error() -> Bytes = "mbc_last_error"

///|
/// Why the last write_file or c_rename that failed did, as the system says it (strerror): said with `cannot write`
fn write_error() -> String {
  str(c_last_error())
}

///|
fn list_dir(path : Bytes) -> Array[Bytes] {
  let all = c_list_dir(path)
  let out = []
  let mut s = 0
  for i in 0..<all.length() {
    if all[i] == b'\x00' {
      out.push(all[s:i].to_owned())
      s = i + 1
    }
  }
  out
}

///|
/// An environment variable's value, None when it is not set.
fn getenv(name : String) -> Bytes? {
  let v = c_getenv(utf8(name))
  if c_env_was_set() != 0 {
    Some(v)
  } else {
    None
  }
}

///|
fn eprint(s : String) -> Unit {
  c_write_err(utf8(s + "\n"))
}

///|
fn utf8(s : String) -> Bytes {
  let buf = Buffer()
  buf.write_string_utf8(s)
  buf.to_bytes()
}

///|
/// Bytes as a String for a message (UTF-8; anything else as U+FFFD).
fn str(b : BytesView) -> String {
  let sb = StringBuilder()
  let n = b.length()
  let mut i = 0
  while i < n {
    let c = b[i].to_int()
    let (len, init) = if c < 0x80 {
      (1, c)
    } else if c >= 0xC2 && c < 0xE0 {
      (2, c & 0x1F)
    } else if c >= 0xE0 && c < 0xF0 {
      (3, c & 0x0F)
    } else if c >= 0xF0 && c < 0xF5 {
      (4, c & 0x07)
    } else {
      (0, 0)
    }
    let mut cp = init
    let mut ok = len > 0 && i + len <= n
    if ok {
      for k in 1..<len {
        let d = b[i + k].to_int()
        if (d & 0xC0) != 0x80 {
          ok = false
          break
        }
        cp = (cp << 6) | (d & 0x3F)
      }
    }
    if ok {
      sb.write_char(Int::unsafe_to_char(cp))
      i += len
    } else {
      sb.write_char('\u{FFFD}')
      i += 1
    }
  }
  sb.to_string()
}

///|
let tick_on : Bool = getenv("MBC_TIME") is Some(_)

///|
let tick_last : Ref[UInt64] = { val: @env.now() }

///|
/// With MBC_TIME set: how long since the last tick, on stderr
fn tick(label : String) -> Unit {
  if tick_on {
    let now = @env.now()
    eprint("  \{label}: \{now - tick_last.val} ms")
    tick_last.val = now
  }
}

///|
/// t[from:end]'s first byte c (memchr): its index, or -1
#borrow(t)
extern "C" fn c_find_byte(t : Bytes, from : Int, end : Int, c : Int) -> Int = "mbc_find_byte"

///|
/// t[from:end]'s first s (memmem where there is one): its index, or -1
#borrow(t, s)
extern "C" fn c_find(t : Bytes, from : Int, end : Int, s : Bytes) -> Int = "mbc_find"

///|
/// hash_range of t[s:e]
#borrow(t)
extern "C" fn c_hash(t : Bytes, s : Int, e : Int) -> Int = "mbc_hash"

///|
/// The end of the run of identifier characters in t[i:end]
#borrow(t)
extern "C" fn c_ident_end(t : Bytes, i : Int, end : Int) -> Int = "mbc_ident_end"

///|
/// clen of t[s:e]
#borrow(t)
extern "C" fn c_clen(t : Bytes, s : Int, e : Int) -> Int = "mbc_clen"

///|
/// blank of t[start:start + n], into out
#borrow(t, out)
extern "C" fn c_blank(t : Bytes, start : Int, n : Int, out : FixedArray[Byte]) -> Unit = "mbc_blank"

///|
extern "C" fn c_cpu_count() -> Int = "mbc_cpu_count"

///|
/// fork(2): 0 in the child, -1 where there is none (Windows)
extern "C" fn c_fork() -> Int = "mbc_fork"

///|
/// Waits for every child: nonzero when one failed
extern "C" fn c_wait_all() -> Int = "mbc_wait_all"

///|
extern "C" fn c_child_exit(code : Int) -> Unit = "mbc_child_exit"

///|
extern "C" fn c_is_windows() -> Int = "mbc_is_windows"

///|
extern "C" fn c_is_linux() -> Int = "mbc_is_linux"

///|
#borrow(s)
extern "C" fn c_write_out(s : Bytes) -> Unit = "mbc_write_out"

///|
#borrow(name, value)
extern "C" fn c_setenv(name : Bytes, value : Bytes) -> Int = "mbc_setenv"

///|
#borrow(path)
extern "C" fn c_stat(path : Bytes) -> Int = "mbc_stat"

///|
extern "C" fn c_stat_size() -> Int64 = "mbc_stat_size"

///|
extern "C" fn c_stat_mtime() -> Int64 = "mbc_stat_mtime"

///|
#borrow(path)
extern "C" fn c_touch(path : Bytes) -> Int = "mbc_touch"

///|
#borrow(path)
extern "C" fn c_rmdir(path : Bytes) -> Int = "mbc_rmdir"

///|
#borrow(target, link)
extern "C" fn c_symlink(target : Bytes, link : Bytes) -> Int = "mbc_symlink"

///|
#borrow(path)
extern "C" fn c_chmod(path : Bytes, mode : Int) -> Int = "mbc_chmod"

///|
#borrow(path)
extern "C" fn c_executable(path : Bytes) -> Int = "mbc_executable"

///|
extern "C" fn c_getcwd() -> Bytes = "mbc_getcwd"

///|
#borrow(path)
extern "C" fn c_realpath(path : Bytes) -> Bytes = "mbc_realpath"

///|
extern "C" fn c_getpid() -> Int = "mbc_getpid"

///|
#borrow(path)
extern "C" fn c_lock(path : Bytes, wait : Int) -> Int = "mbc_lock"

///|
extern "C" fn c_unlock(fd : Int) -> Unit = "mbc_unlock"

///|
#borrow(words, cmdline, out)
extern "C" fn c_spawn(words : Bytes, cmdline : Bytes, out : Bytes) -> Int = "mbc_spawn"

///|
extern "C" fn c_wait_any() -> Int = "mbc_wait_any"

///|
extern "C" fn c_status() -> Int = "mbc_status"

///|
let windows : Bool = c_is_windows() != 0

///|
/// A file's kind (0 none, 1 file, 2 directory, 3 other)
fn kind_of_path(p : Bytes) -> Int {
  c_stat(p)
}

///|
fn is_file(p : Bytes) -> Bool {
  c_stat(p) == 1
}

///|
fn is_dir(p : Bytes) -> Bool {
  c_stat(p) == 2
}

///|
fn exists(p : Bytes) -> Bool {
  c_stat(p) != 0
}

///|
/// (size, mtime in ns), None when it is not there
fn stat(p : Bytes) -> (Int64, Int64)? {
  if c_stat(p) == 0 {
    None
  } else {
    Some((c_stat_size(), c_stat_mtime()))
  }
}

///|
fn out_line(s : Bytes) -> Unit {
  c_write_out(cat([s, b"\n"]))
}

///|
#borrow(path, data)
extern "C" fn c_append(path : Bytes, data : Bytes) -> Int = "mbc_append"

///|
#borrow(path)
extern "C" fn c_chdir(path : Bytes) -> Int = "mbc_chdir"

///|
/// A process's slot free again, its end taken
extern "C" fn c_release(slot : Int) -> Unit = "mbc_release"

///|
extern "C" fn c_wait_short() -> Unit = "mbc_wait_short"

///|
/// First `hex_len` (0..40) lowercase hex digits of SHA-1 of `data[off:off+len]`
#borrow(data)
extern "C" fn c_sha1(data : Bytes, off : Int, len : Int, hex_len : Int) -> Bytes = "mbc_sha1"

///|
/// First `hex_len` (0..40) lowercase hex digits of SHA-1 of `a[a_off:a_off+a_len] ++ b[b_off:b_off+b_len]`
#borrow(a, b)
extern "C" fn c_sha1_pair(
  a : Bytes,
  a_off : Int,
  a_len : Int,
  b : Bytes,
  b_off : Int,
  b_len : Int,
  hex_len : Int,
) -> Bytes = "mbc_sha1_pair"

///|
/// 40 lowercase hex digits of the file's SHA-1 streamed in 64 KiB chunks, or empty Bytes when unreadable
#borrow(path)
extern "C" fn c_file_sha1(path : Bytes) -> Bytes = "mbc_file_sha1"

///|
/// `#include`/`#import` targets of `path` streamed in 64 KiB chunks, encoded as `<'1'|'0'><name>\0` records
#borrow(path)
extern "C" fn c_file_includes(path : Bytes) -> Bytes = "mbc_file_includes"

///|
#borrow(a, b)
extern "C" fn c_bcmp(
  a : Bytes,
  ao : Int,
  alen : Int,
  b : Bytes,
  bo : Int,
  blen : Int,
) -> Int = "mbc_bcmp"

///|
#borrow(bytes, key_at)
extern "C" fn c_sort_key_indices(
  bytes : FixedArray[Byte],
  key_at : FixedArray[Int],
  n : Int,
) -> FixedArray[Int] = "mbc_sort_key_indices"

///|
#borrow(t)
extern "C" fn c_line_starts_arr(t : Bytes) -> FixedArray[Int] = "mbc_line_starts_arr"

///|
#borrow(src, ls)
extern "C" fn c_items_of(
  src : Bytes,
  ls : FixedArray[Int],
  lo : Int,
  hi : Int,
  lnbase : Int,
) -> FixedArray[Int] = "mbc_items_of"

///|
#borrow(t)
extern "C" fn c_classify(t : Bytes, start : Int, len : Int) -> FixedArray[Int] = "mbc_classify"

///|
#borrow(t)
extern "C" fn c_needs_blank(t : Bytes, off : Int, len : Int) -> Int = "mbc_needs_blank"

///|
#borrow(t)
extern "C" fn c_find_str_lits(t : Bytes, start : Int, len : Int) -> FixedArray[Int] = "mbc_find_str_lits"

///|
#borrow(t)
extern "C" fn c_func_name_span(t : Bytes, start : Int, len : Int) -> FixedArray[Int] = "mbc_func_name_span"

///|
#borrow(slots, hashes, key_at, bytes, t)
extern "C" fn c_btab_find(
  slots : FixedArray[Int],
  hashes : FixedArray[Int],
  key_at : FixedArray[Int],
  bytes : FixedArray[Byte],
  t : Bytes,
  off : Int,
  len : Int,
  h : Int,
) -> Int = "mbc_btab_find"

///|
#borrow(t)
extern "C" fn c_flatten(t : Bytes, start : Int, len : Int) -> Bytes = "mbc_flatten"

///|
#borrow(t)
extern "C" fn c_layout_matches(t : Bytes, start : Int, len : Int) -> FixedArray[Int] = "mbc_layout_matches"

///|
#borrow(t)
extern "C" fn c_tag_findall(t : Bytes, start : Int, len : Int) -> FixedArray[Int] = "mbc_tag_findall"

///|
#borrow(t)
extern "C" fn c_by_value_all(t : Bytes, start : Int, len : Int) -> FixedArray[Int] = "mbc_by_value_all"

///|
#borrow(t)
extern "C" fn c_decl_vars(t : Bytes, start : Int, len : Int) -> FixedArray[Int] = "mbc_decl_vars"

///|
extern "C" fn c_used_begin() -> Unit = "mbc_used_begin"

///|
extern "C" fn c_used_finish() -> Bytes = "mbc_used_finish"

///|
extern "C" fn c_file_ids_begin() -> Unit = "mbc_file_ids_begin"

///|
#borrow(b)
extern "C" fn c_file_ids_add_bytes(b : Bytes, off : Int, len : Int, h : Int) -> Unit = "mbc_file_ids_add_bytes"

///|
extern "C" fn c_file_ids_finish() -> Bytes = "mbc_file_ids_finish"

///|
#borrow(tv, n_slots, n_hashes, n_key_at, n_bytes, n_vals, n_text, n_out_at, n_out_hash, ok_slots, ok_hashes, ok_key_at, ok_bytes, pl_slots, pl_hashes, pl_key_at, pl_bytes)
extern "C" fn c_rename_text(
  tv : Bytes,
  start : Int,
  len : Int,
  n_slots : FixedArray[Int],
  n_hashes : FixedArray[Int],
  n_key_at : FixedArray[Int],
  n_bytes : FixedArray[Byte],
  n_vals : FixedArray[Int],
  n_text : Bytes,
  n_out_at : FixedArray[Int],
  n_out_hash : FixedArray[Int],
  ok_slots : FixedArray[Int],
  ok_hashes : FixedArray[Int],
  ok_key_at : FixedArray[Int],
  ok_bytes : FixedArray[Byte],
  pl_slots : FixedArray[Int],
  pl_hashes : FixedArray[Int],
  pl_key_at : FixedArray[Int],
  pl_bytes : FixedArray[Byte],
  mode : Int,
) -> Bytes = "mbc_rename_text"

///|
#borrow(packed, excl, s_slots, s_hashes, s_key_at, s_bytes, s_vals)
extern "C" fn c_ids_of_packed(
  packed : Bytes,
  off : Int,
  plen : Int,
  excl : Bytes,
  excl_off : Int,
  excl_len : Int,
  s_slots : FixedArray[Int],
  s_hashes : FixedArray[Int],
  s_key_at : FixedArray[Int],
  s_bytes : FixedArray[Byte],
  s_vals : FixedArray[Int],
) -> FixedArray[Int] = "mbc_ids_of_packed"

///|
#borrow(t)
extern "C" fn c_scan_locals(t : Bytes, start : Int, len : Int) -> FixedArray[Int] = "mbc_scan_locals"

///|
extern "C" fn c_dn_begin() -> Unit = "mbc_dn_begin"

///|
extern "C" fn c_dn_finish() -> Bytes = "mbc_dn_finish"

///|
#borrow(tv, tp_slots, tp_hashes, tp_key_at, tp_bytes, g_slots, g_hashes, g_key_at, g_bytes, g_tid, g_ptrs, f_at, f_hash, f_noff, f_nlen, f_nbytes, f_tid, f_ptrs)
extern "C" fn c_dn_func(
  tv : Bytes,
  start : Int,
  len : Int,
  tp_slots : FixedArray[Int],
  tp_hashes : FixedArray[Int],
  tp_key_at : FixedArray[Int],
  tp_bytes : FixedArray[Byte],
  g_slots : FixedArray[Int],
  g_hashes : FixedArray[Int],
  g_key_at : FixedArray[Int],
  g_bytes : FixedArray[Byte],
  g_tid : FixedArray[Int],
  g_ptrs : FixedArray[Int],
  f_at : FixedArray[Int],
  f_hash : FixedArray[Int],
  f_noff : FixedArray[Int],
  f_nlen : FixedArray[Int],
  f_nbytes : FixedArray[Byte],
  f_tid : FixedArray[Int],
  f_ptrs : FixedArray[Int],
) -> Int = "mbc_dn_func"

///|
#borrow(k_text, k_at, d_text, d_at)
extern "C" fn c_rank_pairs(
  k_text : Bytes,
  k_at : FixedArray[Int],
  d_text : Bytes,
  d_at : FixedArray[Int],
  n : Int,
) -> FixedArray[Int] = "mbc_rank_pairs"

///|
#borrow(e_text, e_at)
extern "C" fn c_rank_single(
  e_text : Bytes,
  e_at : FixedArray[Int],
  n : Int,
) -> FixedArray[Int] = "mbc_rank_single"

///|
#borrow(d)
extern "C" fn c_decl_own_scan(d : Bytes) -> FixedArray[Int] = "mbc_decl_own_scan"

///|
#borrow(e)
extern "C" fn c_extern_scan(e : Bytes) -> FixedArray[Int] = "mbc_extern_scan"
