// The engine's side on native hosts: core_native.c (what it says posted to mbui's queue, and the engine an app links in,
// src/host/core_api.h).

#borrow(data_dir, cloud)
extern "C" fn ffi_start(data_dir : String, cloud : String, beta : Int) -> Int = "mbc_start"

#borrow(json)
extern "C" fn ffi_send(json : String) -> Unit = "mbc_send"

#borrow(json, bytes)
extern "C" fn ffi_send_bytes(json : String, bytes : Bytes) -> Unit = "mbc_send_bytes"

///|
extern "C" fn ffi_stop() -> Unit = "mbc_stop"

extern "C" fn ffi_has_web_auth() -> Int = "mbc_has_web_auth"

#borrow(url, scheme)
extern "C" fn ffi_web_auth(token : Int, url : String, scheme : String) -> Int = "mbc_web_auth"

extern "C" fn ffi_now() -> Double = "mbc_now_ms"

extern "C" fn ffi_wall_ms() -> Double = "mbc_wall_ms"

extern "C" fn ffi_screen_ack(call : Double, ts : Double) -> Int = "mbc_screen_ack"

#borrow(input)
extern "C" fn ffi_screen_input(call : Double, input : String) -> Int = "mbc_screen_input"

extern "C" fn ffi_auth_scheme() -> String = "mbc_auth_scheme"

///|
/// The scheme the system's browser session comes back on: the engine's (Android: the app's package), else stillfail.
fn auth_scheme() -> String {
  ffi_auth_scheme()
}

///|
/// Where the cloud sends a sign-in back to: the app's own scheme, which the system's browser session hands back.
fn auth_redirect() -> String {
  auth_scheme() + "://auth/callback"
}

///|
fn auth_return_to() -> String {
  "/"
}

///|
/// Native code-unit length of `s` for O(1) pure-ASCII wire framing (`head_of`, `tail_wire_gen`, `js_array_index`) and
/// telemetry byte counts (`perf_in`, `unheld_at`). On MoonBit this is UTF-16 code units; on Pion (`native.pion` /
/// `wasm.pion`) it reads raw UTF-8 byte length directly without scanning UTF-16.
fn wire_byte_len(s : String) -> Int {
  s.length()
}

///|
/// Native code unit at offset `i` for O(1) pure-ASCII wire scanning (`0 <= i < wire_byte_len(s)`). In UTF-8 every
/// ASCII byte `< 0x80` is self-synchronizing and never appears inside a multi-byte sequence, so scanning ASCII
/// prefixes/suffixes via raw UTF-8 bytes on Pion is exact and avoids UTF-16 index building / mutex / RC freezing.
fn wire_byte_at(s : String, i : Int) -> Int {
  s.unsafe_get(i).to_int()
}

///|
/// Exact UTF-8 byte length of `s`. On MoonBit (`String` is UTF-16) this counts bytes across UTF-16 units (a surrogate
/// pair contributes 4 bytes); on Pion (`native.pion` / `wasm.pion`, where `String` is UTF-8) it returns `s.length()`
/// in O(1) without UTF-16 conversion or `U16_CACHE` locking.
fn utf8_byte_len(s : String) -> Int {
  let mut n = 0
  for i in 0..<s.length() {
    let u = s.unsafe_get(i).to_int()
    n += if u < 0x80 {
      1
    } else if u < 0x800 {
      2
    } else if u >= 0xD800 && u <= 0xDFFF {
      2
    } else {
      3
    }
  }
  n
}
