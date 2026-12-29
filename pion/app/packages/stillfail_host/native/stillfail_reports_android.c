// Android reporting for pure-Pion `stillfail_host` (`packages/stillfail`'s `host_tell`, set by
// `pion_stillfail_set_tell_fn`). A 1:1 port of `host/android_reports.c`: what the app tells handed to
// `dev.mbui.Reports.tell(what, a, b, n, m)` (`the MoonBit app's android/app/src/main/java/dev/mbui/Reports.java`, still.fail's
// own Java in its own package beside invar's host classes, which it reaches through their public `dev.invar.*` API, as
// `the MoonBit app's scripts/android.sh` builds it for `STILLFAIL_UI=pion`), on the UI's (GL) thread it is called from, whose
// class loader finds the app's classes (`invar/packages/host`'s `Java_dev_invar_Native_start` runs the app there). Its
// entry, `pion_sf_android_tell`, takes the Pion strings as
// borrowed UTF-8 `(ptr, len)` (not NUL-terminated) straight into `java.lang.String(byte[], "UTF-8")` instead of
// round-tripping them through UTF-16 (`NewStringUTF` takes modified UTF-8, which an emoji is not, and a NUL-terminated
// string). An app package without `dev.mbui.Reports` answers 0 to everything, as upstream's. Change both together
// until the MoonBit app was deleted.
//
// A Pion panic's words (`stillfail_panic.h`), given to the hook Pion's runtime calls before it aborts, are kept in
// `<files>/crashes/pion-panic.txt` (beside the Java crash marker `Crashes` keeps, the files the core's data dir is in)
// while reporting is on, and the next start's `crash_pending` says them as the native crash's detail
// (`pion_sf_android_detail`, `host_detail("native_crash")`) and counts the crash where the system's exit record does
// not (before Android 11, or an exit it left out).
//
// Its JNI is reached through `invar/packages/host`'s `mb_android_vm` (`native/android_host.c`), as upstream's
// `android_core.c` `core_env` does; `stillfail_reports_android_test.c` runs it over a made-up JNIEnv on any OS.
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif

#include <fcntl.h>
#include <jni.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "stillfail_panic.h"

/* `invar/packages/host` (`native/android_host.c`): the process's VM. */
JavaVM *mb_android_vm(void);
/* `stillfail_host_android.c`: the core's data directory (`<files>/core`), NULL where none. */
const char *stillfail_host_android_data_dir(void);

/* Pion's runtime's panic hook (`AFK-surf/pion` `runtime/pion_rt.h`), the runtime's own where the toolchain the app is
 * built with has it (its definition wins over this weak one); else this one, which keeps nothing, so a build on an
 * older `pion/app/TOOLCHAIN` links. */
__attribute__((weak)) void pion_set_panic_hook(sf_pion_panic_hook_fn hook) { (void)hook; }

#define SF_ANDROID_DETAIL_MAX 480

static jclass reports_class;
static jmethodID reports_tell;
static jmethodID reports_detail;
static jclass string_class;
static jmethodID string_init;
static jmethodID string_get_bytes;
static jstring utf8_name;
static int reports_detail_missing;

static pthread_key_t reports_attached;
static pthread_once_t reports_attached_once = PTHREAD_ONCE_INIT;

static void reports_detach(void *unused) {
  (void)unused;
  JavaVM *vm = mb_android_vm();
  if (vm) (*vm)->DetachCurrentThread(vm);
}

static void reports_attached_key(void) { (void)pthread_key_create(&reports_attached, reports_detach); }

// This thread's JNIEnv (attached for the rest of its life when it was not: `android_core.c`'s `core_env`); NULL with
// no VM.
static JNIEnv *reports_env(void) {
  JavaVM *vm = mb_android_vm();
  if (!vm) return NULL;
  JNIEnv *env = NULL;
  if ((*vm)->GetEnv(vm, (void **)&env, JNI_VERSION_1_6) != JNI_OK) {
    // (`(void *)`: the NDK's jni.h takes `JNIEnv **` here, a JDK's `void **`)
    if ((*vm)->AttachCurrentThread(vm, (void *)&env, NULL) != JNI_OK) return NULL;
    pthread_once(&reports_attached_once, reports_attached_key);
    pthread_setspecific(reports_attached, (void *)1);
  }
  return env;
}

// Whether a Java exception was pending (described, then cleared): `android_core.c`'s `cleared`.
static int reports_cleared(JNIEnv *env) {
  if (!(*env)->ExceptionCheck(env)) return 0;
  (*env)->ExceptionDescribe(env);
  (*env)->ExceptionClear(env);
  return 1;
}

// `new String(byte[], "UTF-8")` of the `len` bytes at `p` (not NUL-terminated; what is not UTF-8 becomes U+FFFD);
// NULL when Java could not make it (its exception cleared).
static jstring reports_string(JNIEnv *env, const void *p, int64_t len) {
  if (len > INT32_MAX) return NULL;
  jsize n = (p && len > 0) ? (jsize)len : 0;
  jbyteArray b = (*env)->NewByteArray(env, n);
  if (reports_cleared(env) || !b) return NULL;
  if (n) (*env)->SetByteArrayRegion(env, b, 0, n, (const jbyte *)p);
  jstring s = reports_cleared(env) ? NULL : (jstring)(*env)->NewObject(env, string_class, string_init, b, utf8_name);
  if (reports_cleared(env)) s = NULL;
  (*env)->DeleteLocalRef(env, b);
  return s;
}

// `dev.mbui.Reports.tell` and `String(byte[], String)`, found once: 1, else 0 (looked for again next time).
static int reports_ready(JNIEnv *env) {
  if (reports_tell) return 1;
  if (!string_init) {
    jclass sc = (*env)->FindClass(env, "java/lang/String");
    if (reports_cleared(env) || !sc) return 0;
    jmethodID init = (*env)->GetMethodID(env, sc, "<init>", "([BLjava/lang/String;)V");
    jstring name = init && !reports_cleared(env) ? (*env)->NewStringUTF(env, "UTF-8") : NULL;
    if (reports_cleared(env) || !init || !name) {
      (*env)->DeleteLocalRef(env, sc);
      return 0;
    }
    // (a global reference Java could not make, out of memory, is NULL: nothing is kept then, the one that was made
    // let go and its exception cleared, so the next call looks again rather than calling through NULL)
    jclass gsc = (jclass)(*env)->NewGlobalRef(env, sc);
    jstring gname = gsc ? (jstring)(*env)->NewGlobalRef(env, name) : NULL;
    (*env)->DeleteLocalRef(env, sc);
    (*env)->DeleteLocalRef(env, name);
    if (!gsc || !gname) {
      if (gsc) (*env)->DeleteGlobalRef(env, gsc);
      (void)reports_cleared(env);
      return 0;
    }
    string_class = gsc;
    utf8_name = gname;
    string_init = init;
  }
  jclass c = (*env)->FindClass(env, "dev/mbui/Reports");
  if (reports_cleared(env) || !c) return 0;
  jmethodID tell = (*env)->GetStaticMethodID(env, c, "tell", "(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;II)I");
  if (reports_cleared(env) || !tell) {
    (*env)->DeleteLocalRef(env, c);
    return 0;
  }
  jclass gc = (jclass)(*env)->NewGlobalRef(env, c);
  (*env)->DeleteLocalRef(env, c);
  if (!gc) {
    (void)reports_cleared(env);
    return 0;
  }
  reports_class = gc;
  reports_tell = tell;
  return 1;
}

// Reports.tell(what, a, b, n, m) on `env`, Reports found: what it answers (0 on a Java exception, cleared).
static jint reports_call(JNIEnv *env, const void *what_ptr, int64_t what_len, const void *a_ptr, int64_t a_len,
                         const void *b_ptr, int64_t b_len, int64_t n, int64_t m) {
  jstring jw = reports_string(env, what_ptr, what_len);
  jstring ja = reports_string(env, a_ptr, a_len);
  jstring jb = reports_string(env, b_ptr, b_len);
  jint r = 0;
  if (jw && ja && jb) {
    r = (*env)->CallStaticIntMethod(env, reports_class, reports_tell, jw, ja, jb, (jint)n, (jint)m);
    if (reports_cleared(env)) r = 0;
  }
  if (jw) (*env)->DeleteLocalRef(env, jw);
  if (ja) (*env)->DeleteLocalRef(env, ja);
  if (jb) (*env)->DeleteLocalRef(env, jb);
  return r;
}

// ── a Pion panic ──

// Where the hook keeps it, made before any panic (`panic_prepare`): the hook uses no heap and calls no Java.
static char panic_path[1024], panic_tmp[1040];
static char panic_app_now[64];
static atomic_int panic_pid_now;
static atomic_size_t panic_app_len;
static atomic_int panic_ready, panic_on, panic_read, last_crash_mask;
// what the last start's panic said (`panic=<value>`) and its optional line-2 provenance and mtime, until taken
static char panic_detail[SF_PANIC_MAX + 8];
static int32_t panic_kept_pid;
static int64_t panic_kept_mtime_ms;
static char panic_kept_app[64];
static pthread_mutex_t panic_lock = PTHREAD_MUTEX_INITIALIZER;

static int is_ascii_digit(unsigned char c) { return c >= '0' && c <= '9'; }

static int is_app_char(unsigned char c) {
  return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || is_ascii_digit(c) || c == '.' || c == '_';
}

// Strictly validates `app=<ver>(<build>)`, `app=<ver>`, or `app=(<build>)` matching CrashBits.parseAppTag.
static size_t parse_app_tag(const char *s, char *out, size_t cap) {
  if (!s || !out || cap == 0) return 0;
  out[0] = '\0';
  if (strncmp(s, "app=", 4) != 0) return 0;
  const char *rest = s + 4;
  size_t rlen = 0;
  while (rest[rlen] && rlen <= 42) rlen++;
  if (rlen == 0 || rlen > 42) return 0;
  const char *open = (const char *)memchr(rest, '(', rlen);
  if (!open) {
    if (rlen > 24 || !is_ascii_digit((unsigned char)rest[0])) return 0;
    for (size_t i = 0; i < rlen; i++) {
      if (!is_app_char((unsigned char)rest[i])) return 0;
    }
  } else {
    if (rest[rlen - 1] != ')') return 0;
    size_t vlen = (size_t)(open - rest);
    size_t blen = rlen - vlen - 2;
    if (vlen > 24 || blen == 0 || blen > 16) return 0;
    if (vlen > 0) {
      if (!is_ascii_digit((unsigned char)rest[0])) return 0;
      for (size_t i = 0; i < vlen; i++) {
        if (!is_app_char((unsigned char)rest[i])) return 0;
      }
    }
    for (size_t i = 0; i < blen; i++) {
      if (!is_ascii_digit((unsigned char)open[1 + i])) return 0;
    }
  }
  size_t total = 4 + rlen;
  if (total + 1 > cap) return 0;
  memcpy(out, s, total);
  out[total] = '\0';
  return total;
}

static size_t append_u32_dec(char *out, size_t cap, size_t o, uint32_t v) {
  char digits[10];
  size_t d = 0;
  do {
    digits[d++] = (char)('0' + (v % 10u));
    v /= 10u;
  } while (v != 0 && d < sizeof digits);
  while (d > 0 && o < cap) out[o++] = digits[--d];
  return o;
}

// The hook Pion's runtime calls (`PionPanicHook`), once, as it is about to abort: the panic's words made safe, kept.
// Line 1 stays `<value>\n` for backward compatibility; optional line 2 keeps `pid=<pid> app=<ver>(<build>)\n`.
static void sf_android_pion_panic_hook(const char *msg, const char *file, int32_t line) {
  if (!atomic_load(&panic_on) || !atomic_load(&panic_ready)) return;
  char value[SF_PANIC_MAX + 128];
  size_t n = sf_panic_format(msg, file, line, value, SF_PANIC_MAX + 1);
  if (n == 0) return;
  value[n++] = '\n';
  int32_t pid = atomic_load_explicit(&panic_pid_now, memory_order_acquire);
  size_t alen = atomic_load_explicit(&panic_app_len, memory_order_acquire);
  if (alen > sizeof panic_app_now - 1) alen = 0;
  if ((pid > 0 || alen > 0) && n < sizeof value) {
    size_t start = n;
    if (pid > 0 && n + 4 < sizeof value) {
      value[n++] = 'p';
      value[n++] = 'i';
      value[n++] = 'd';
      value[n++] = '=';
      n = append_u32_dec(value, sizeof value - 1, n, (uint32_t)pid);
    }
    if (alen > 0) {
      if (n > start && n + 1 < sizeof value) value[n++] = ' ';
      if (n + alen < sizeof value) {
        for (size_t i = 0; i < alen; i++) value[n++] = panic_app_now[i];
      }
    }
    if (n > start && n < sizeof value) value[n++] = '\n';
  }
  int fd = open(panic_tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
  if (fd < 0) return;
  size_t put = 0;
  while (put < n) {
    ssize_t w = write(fd, value + put, n - put);
    if (w <= 0) break;
    put += (size_t)w;
  }
  close(fd);
  if (put == n) rename(panic_tmp, panic_path);
  else unlink(panic_tmp);
}

// The panic's file, `crashes/pion-panic.txt` beside the core's data directory: 1 made, else 0.
static int panic_prepare(void) {
  if (atomic_load(&panic_ready)) return 1;
  const char *data = stillfail_host_android_data_dir();
  if (!data || !*data) return 0;
  size_t n = strlen(data);
  while (n > 1 && data[n - 1] == '/') n--;
  size_t cut = n;
  while (cut > 0 && data[cut - 1] != '/') cut--;
  char dir[1000];
  int w = cut > 1 ? snprintf(dir, sizeof dir, "%.*scrashes", (int)cut, data) : snprintf(dir, sizeof dir, "%.*s/crashes", (int)n, data);
  if (w <= 0 || (size_t)w >= sizeof dir) return 0;
  (void)mkdir(dir, 0700);
  snprintf(panic_path, sizeof panic_path, "%s/pion-panic.txt", dir);
  snprintf(panic_tmp, sizeof panic_tmp, "%s/pion-panic.txt.tmp", dir);
  atomic_store(&panic_ready, 1);
  return 1;
}

static int32_t parse_positive_pid_slice(const char *s, size_t n) {
  if (!s || n == 0) return 0;
  int32_t val = 0;
  for (size_t i = 0; i < n; i++) {
    unsigned char c = (unsigned char)s[i];
    if (c < '0' || c > '9') return 0;
    int32_t d = (int32_t)(c - '0');
    if (val > (INT32_MAX - d) / 10) return 0;
    val = val * 10 + d;
  }
  return val > 0 ? val : 0;
}

static int64_t stat_mtime_ms(const struct stat *st) {
  if (!st) return 0;
#if defined(__APPLE__)
#if !defined(_POSIX_C_SOURCE) || defined(_DARWIN_C_SOURCE)
  int64_t sec = (int64_t)st->st_mtimespec.tv_sec;
  int64_t nsec = (int64_t)st->st_mtimespec.tv_nsec;
#else
  int64_t sec = (int64_t)st->st_mtime;
  int64_t nsec = (int64_t)st->st_mtimensec;
#endif
#else
  int64_t sec = (int64_t)st->st_mtim.tv_sec;
  int64_t nsec = (int64_t)st->st_mtim.tv_nsec;
#endif
  if (sec <= 0 || nsec < 0 || nsec >= 1000000000LL) return 0;
  if (sec > (INT64_MAX - 999LL) / 1000LL) return 0;
  return sec * 1000LL + nsec / 1000000LL;
}

static void parse_panic_meta(const char *raw, size_t len, int truncated, int32_t *out_pid, char *out_app,
                             size_t app_cap) {
  *out_pid = 0;
  out_app[0] = '\0';
  if (!raw || len == 0 || truncated) return;
  // Reject the whole line-2 metadata if any NUL byte appears within the read length.
  if (memchr(raw, '\0', len) != NULL) return;
  size_t line1_len = 0;
  while (line1_len < len && raw[line1_len] != '\n') line1_len++;
  if (line1_len >= len || raw[line1_len] != '\n') return;
  const char *p = raw + line1_len + 1;
  size_t rem = len - line1_len - 1;
  size_t line_len = 0;
  while (line_len < rem && p[line_len] != '\n' && p[line_len] != '\r') line_len++;
  // Reject any non-empty content after line 2 (third line or trailing data after CR/LF).
  for (size_t k = line_len; k < rem; k++) {
    if (p[k] != '\n' && p[k] != '\r') return;
  }
  int32_t pid = 0;
  char app[64];
  app[0] = '\0';
  int saw_pid = 0;
  int saw_app = 0;
  size_t i = 0;
  while (i < line_len) {
    while (i < line_len && p[i] == ' ') i++;
    if (i >= line_len) break;
    size_t start = i;
    while (i < line_len && p[i] != ' ') i++;
    size_t tlen = i - start;
    if (tlen >= 4 && memcmp(p + start, "pid=", 4) == 0) {
      if (saw_pid || tlen == 4) return;
      saw_pid = 1;
      pid = parse_positive_pid_slice(p + start + 4, tlen - 4);
      if (pid <= 0) return;
    } else if (tlen >= 4 && memcmp(p + start, "app=", 4) == 0) {
      if (saw_app || tlen == 4) return;
      saw_app = 1;
      char cand[64];
      if (tlen >= sizeof cand) return;
      memcpy(cand, p + start, tlen);
      cand[tlen] = '\0';
      if (parse_app_tag(cand, app, sizeof app) == 0) return;
    } else {
      return;
    }
  }
  size_t alen = strlen(app);
  if (alen + 1 > app_cap) return;
  *out_pid = pid;
  memcpy(out_app, app, alen + 1);
}

static void panic_clear_kept(void) {
  pthread_mutex_lock(&panic_lock);
  panic_detail[0] = '\0';
  panic_kept_pid = 0;
  panic_kept_mtime_ms = 0;
  panic_kept_app[0] = '\0';
  pthread_mutex_unlock(&panic_lock);
}

// The kept panic, read once a process as the start asks `crash_pending` (reporting on): kept for the detail, 1 when
// there was one. Its file goes once the detail is taken (`pion_sf_android_detail`, which the app asks at once): a
// start that ends before then says it the next time. One that says nothing goes now.
static int panic_take_kept(void) {
  if (atomic_exchange(&panic_read, 1) != 0 || !panic_prepare()) return 0;
  char raw[512];
  ssize_t got = -1;
  struct stat st;
  int st_ok = 0;
  int fd = open(panic_path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return 0;
  st_ok = (fstat(fd, &st) == 0);
  got = read(fd, raw, sizeof raw - 1);
  close(fd);
  char value[SF_PANIC_MAX + 1];
  if (got > 0) raw[got] = '\0';
  if (got <= 0 || sf_panic_clean(raw, value, sizeof value) == 0) {
    unlink(panic_path);
    return 0;
  }
  int64_t kept_mtime_ms = st_ok ? stat_mtime_ms(&st) : 0;
  int truncated = (got == (ssize_t)(sizeof raw - 1)) || (st_ok && st.st_size > (off_t)got);
  int32_t kept_pid = 0;
  char kept_app[64];
  parse_panic_meta(raw, (size_t)got, truncated, &kept_pid, kept_app, sizeof kept_app);
  pthread_mutex_lock(&panic_lock);
  snprintf(panic_detail, sizeof panic_detail, "panic=%s", value);
  panic_kept_pid = kept_pid;
  panic_kept_mtime_ms = kept_mtime_ms;
  memcpy(panic_kept_app, kept_app, strlen(kept_app) + 1);
  pthread_mutex_unlock(&panic_lock);
  return 1;
}

static int slice_is(const void *p, int64_t len, const char *word) {
  size_t n = strlen(word);
  return p && len == (int64_t)n && memcmp(p, word, n) == 0;
}

static jint reports_call_word(JNIEnv *env, const char *what) {
  return reports_call(env, what, (int64_t)strlen(what), "", 0, "", 0, 0, 0);
}

static char *reports_java_detail(const void *what_ptr, int64_t what_len);

/// Reports.tell(what, a, b, n, m): what it answers (0 when there is no Reports to tell). Past it, a Pion panic's: its
/// hook given to the runtime as the app first says `hello` (reporting on), kept or not as reporting is turned on or
/// off, and the last start's counted and said by `crash_pending` (a native crash, bit 1 and 32).
int64_t pion_sf_android_tell(
    const void *what_ptr,
    int64_t what_len,
    const void *a_ptr,
    int64_t a_len,
    const void *b_ptr,
    int64_t b_len,
    int64_t n,
    int64_t m) {
  JNIEnv *env = reports_env();
  if (!env || !reports_ready(env)) return 0;
  jint r = reports_call(env, what_ptr, what_len, a_ptr, a_len, b_ptr, b_len, n, m);
  if (slice_is(what_ptr, what_len, "hello") && r == 1) {
    atomic_store(&panic_on, reports_call_word(env, "reporting") == 1);
    int32_t pid = (int32_t)getpid();
    if (pid > 0) atomic_store_explicit(&panic_pid_now, pid, memory_order_release);
    if (atomic_load_explicit(&panic_app_len, memory_order_acquire) == 0) {
      char *app = reports_java_detail("app_tag", 7);
      if (app) {
        char clean[64];
        size_t clen = parse_app_tag(app, clean, sizeof clean);
        free(app);
        if (clen > 0) {
          pthread_mutex_lock(&panic_lock);
          if (atomic_load_explicit(&panic_app_len, memory_order_relaxed) == 0) {
            memcpy(panic_app_now, clean, clen + 1);
            atomic_store_explicit(&panic_app_len, clen, memory_order_release);
          }
          pthread_mutex_unlock(&panic_lock);
        }
      }
    }
    if (panic_prepare()) pion_set_panic_hook(sf_android_pion_panic_hook);
  } else if (slice_is(what_ptr, what_len, "set_reporting")) {
    atomic_store(&panic_on, n != 0);
    if (n == 0) {
      atomic_store(&last_crash_mask, 0);
      panic_clear_kept();
      if (panic_prepare()) unlink(panic_path);
    }
  } else if (slice_is(what_ptr, what_len, "crash_pending")) {
    if (reports_call_word(env, "reporting") == 1) {
      if (panic_take_kept()) r |= 1 | 32;
      if (r != 0) (void)atomic_fetch_or(&last_crash_mask, (int)r);
    } else {
      atomic_store(&last_crash_mask, 0);
      panic_clear_kept();
      if (panic_prepare()) unlink(panic_path);
    }
  }
  return (int64_t)r;
}

// Trims `len` bytes to at most `max_len` without splitting a UTF-8 sequence.
static size_t utf8_trim_len(const char *s, size_t len, size_t max_len) {
  if (len <= max_len) return len;
  size_t i = max_len;
  while (i > 0 && ((unsigned char)s[i - 1] & 0xC0u) == 0x80u) i--;
  if (i == 0) return 0;
  unsigned char lead = (unsigned char)s[i - 1];
  size_t need = 1;
  if ((lead & 0x80u) == 0) need = 1;
  else if ((lead & 0xE0u) == 0xC0u) need = 2;
  else if ((lead & 0xF0u) == 0xE0u) need = 3;
  else if ((lead & 0xF8u) == 0xF0u) need = 4;
  else return i - 1;
  return (i - 1 + need <= max_len) ? (i - 1 + need) : (i - 1);
}

// Lazily resolves `dev.mbui.Reports.detail(String)` and `String.getBytes(String)` using the globals cached by
// `reports_ready`. Missing methods are remembered so older APKs keep `tell` and `pion-panic.txt` working.
static int reports_detail_ready(JNIEnv *env) {
  if (reports_detail_missing) return 0;
  if (!reports_detail) {
    jmethodID dm = (*env)->GetStaticMethodID(env, reports_class, "detail", "(Ljava/lang/String;)Ljava/lang/String;");
    if (reports_cleared(env) || !dm) {
      reports_detail_missing = 1;
      return 0;
    }
    reports_detail = dm;
  }
  if (!string_get_bytes) {
    jmethodID gb = (*env)->GetMethodID(env, string_class, "getBytes", "(Ljava/lang/String;)[B");
    if (reports_cleared(env) || !gb) {
      reports_detail_missing = 1;
      return 0;
    }
    string_get_bytes = gb;
  }
  return 1;
}

static char *reports_java_detail(const void *what_ptr, int64_t what_len) {
  if (!what_ptr || what_len <= 0) return NULL;
  JNIEnv *env = reports_env();
  if (!env || !reports_ready(env) || !reports_detail_ready(env)) return NULL;
  jstring jw = reports_string(env, what_ptr, what_len);
  if (!jw) return NULL;
  jstring js = (jstring)(*env)->CallStaticObjectMethod(env, reports_class, reports_detail, jw);
  (*env)->DeleteLocalRef(env, jw);
  if (reports_cleared(env)) return NULL;
  if (!js) return NULL;
  jbyteArray jb = (jbyteArray)(*env)->CallObjectMethod(env, js, string_get_bytes, utf8_name);
  (*env)->DeleteLocalRef(env, js);
  if (reports_cleared(env)) return NULL;
  if (!jb) return NULL;
  jsize n = (*env)->GetArrayLength(env, jb);
  if (reports_cleared(env) || n <= 0) {
    (*env)->DeleteLocalRef(env, jb);
    return NULL;
  }
  jsize take = n > SF_ANDROID_DETAIL_MAX ? SF_ANDROID_DETAIL_MAX : n;
  char buf[SF_ANDROID_DETAIL_MAX + 1];
  (*env)->GetByteArrayRegion(env, jb, 0, take, (jbyte *)buf);
  (*env)->DeleteLocalRef(env, jb);
  if (reports_cleared(env)) return NULL;
  size_t end = utf8_trim_len(buf, (size_t)n, (size_t)take);
  if (end == 0 || buf[0] == '\0') return NULL;
  char *out = (char *)malloc(end + 1);
  if (!out) return NULL;
  memcpy(out, buf, end);
  out[end] = '\0';
  return out;
}

static int has_detail_token(const char *s, const char *tok, int prefix_only) {
  if (!s || !tok) return 0;
  size_t tlen = strlen(tok);
  const char *p = s;
  while (*p) {
    while (*p == ' ') p++;
    const char *start = p;
    while (*p && *p != ' ') p++;
    size_t wlen = (size_t)(p - start);
    if (prefix_only ? (wlen >= tlen && memcmp(start, tok, tlen) == 0)
                    : (wlen == tlen && memcmp(start, tok, tlen) == 0)) {
      return 1;
    }
  }
  return 0;
}

static int detail_matches_app_token(const char *s, const char *kept_app) {
  if (!s || !kept_app || !kept_app[0]) return 0;
  size_t klen = strlen(kept_app);
  int saw_match = 0;
  const char *p = s;
  while (*p) {
    while (*p == ' ') p++;
    if (!*p) break;
    const char *start = p;
    while (*p && *p != ' ') p++;
    size_t wlen = (size_t)(p - start);
    if (wlen >= 4 && memcmp(start, "app=", 4) == 0) {
      if (wlen == klen && memcmp(start, kept_app, klen) == 0) saw_match = 1;
      else return 0;
    }
  }
  return saw_match;
}

static void append_detail_token(char *buf, size_t *len, const char *part) {
  if (!part || !part[0] || *len == 0) return;
  size_t plen = strlen(part);
  if (*len + 1 + plen > SF_ANDROID_DETAIL_MAX) return;
  buf[(*len)++] = ' ';
  memcpy(buf + *len, part, plen);
  *len += plen;
  buf[*len] = '\0';
}

/// Sanitized detail for `native_crash`, `watchdog_hang`, or `memory_runaway`: malloc'd UTF-8 the caller frees
/// (as `pion_sf_win_detail`), consumed once; NULL for none or anything else. For `native_crash`, merges a kept
/// Pion panic (`panic=<value>`) only with a `REASON_CRASH_NATIVE` exit matching the panic's saved PID, app tag,
/// and causal mtime window, verifies Java's returned `app=` token matches `kept_app` with no conflict, and appends
/// `kinds=java+native` when the final `crash_pending` mask holds both bits 16 and 32.
char *pion_sf_android_detail(const void *what_ptr, int64_t what_len) {
  int is_crash = slice_is(what_ptr, what_len, "native_crash");
  int is_hang = !is_crash && slice_is(what_ptr, what_len, "watchdog_hang");
  int is_mem = !is_crash && !is_hang && slice_is(what_ptr, what_len, "memory_runaway");
  if (!is_crash && !is_hang && !is_mem) return NULL;
  if (!is_crash) return reports_java_detail(what_ptr, what_len);

  int crash_mask = atomic_exchange(&last_crash_mask, 0);
  char *panic = NULL;
  int32_t kept_pid = 0;
  int64_t kept_mtime_ms = 0;
  char kept_app[64];
  kept_app[0] = '\0';
  pthread_mutex_lock(&panic_lock);
  if (panic_detail[0]) {
    panic = strdup(panic_detail);
    if (panic) {
      kept_pid = panic_kept_pid;
      kept_mtime_ms = panic_kept_mtime_ms;
      memcpy(kept_app, panic_kept_app, strlen(panic_kept_app) + 1);
      panic_detail[0] = '\0';
      panic_kept_pid = 0;
      panic_kept_mtime_ms = 0;
      panic_kept_app[0] = '\0';
      unlink(panic_path);
    }
  }
  pthread_mutex_unlock(&panic_lock);

  char buf[SF_ANDROID_DETAIL_MAX + 1];
  size_t len = 0;
  buf[0] = '\0';
  if (panic) {
    char *java = NULL;
    if (kept_pid > 0 && kept_app[0] != '\0' && kept_mtime_ms > 0) {
      char query[128];
      int qn = snprintf(query, sizeof query, "native_crash_match=%d,%lld,%s",
                        (int)kept_pid, (long long)kept_mtime_ms, kept_app);
      if (qn > 0 && (size_t)qn < sizeof query) {
        java = reports_java_detail(query, (int64_t)qn);
      } else {
        char *ignored = reports_java_detail("native_crash_match=0", 20);
        free(ignored);
      }
    } else {
      // Legacy single-line panic file or missing/rejected provenance: consume Java's pending detail and discard it.
      char *ignored = reports_java_detail("native_crash_match=0", 20);
      free(ignored);
    }
    if (java && kept_app[0] && !detail_matches_app_token(java, kept_app)) {
      free(java);
      java = NULL;
    }
    len = utf8_trim_len(panic, strlen(panic), SF_ANDROID_DETAIL_MAX);
    if (len > 0) memcpy(buf, panic, len);
    buf[len] = '\0';
    if (java) {
      if (len + 1 < SF_ANDROID_DETAIL_MAX) {
        size_t room = SF_ANDROID_DETAIL_MAX - len - 1;
        size_t jtake = utf8_trim_len(java, strlen(java), room);
        if (jtake > 0) {
          buf[len++] = ' ';
          memcpy(buf + len, java, jtake);
          len += jtake;
          buf[len] = '\0';
        }
      }
      if (!has_detail_token(java, "app=", 1) && kept_app[0]) {
        append_detail_token(buf, &len, kept_app);
      }
      free(java);
    } else if (kept_pid > 0 && kept_app[0]) {
      append_detail_token(buf, &len, kept_app);
    }
    free(panic);
  } else {
    char *java = reports_java_detail(what_ptr, what_len);
    if (!java) return NULL;
    len = utf8_trim_len(java, strlen(java), SF_ANDROID_DETAIL_MAX);
    if (len > 0) memcpy(buf, java, len);
    buf[len] = '\0';
    free(java);
  }
  if (len == 0) return NULL;
  if ((crash_mask & (16 | 32)) == (16 | 32) &&
      !has_detail_token(buf, "kinds=java+native", 0)) {
    append_detail_token(buf, &len, "kinds=java+native");
  }
  char *out = (char *)malloc(len + 1);
  if (!out) return NULL;
  memcpy(out, buf, len + 1);
  return out;
}
