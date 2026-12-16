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

static jclass reports_class;
static jmethodID reports_tell;
static jclass string_class;
static jmethodID string_init;
static jstring utf8_name;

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
static atomic_int panic_ready, panic_on, panic_read;
// what the last start's panic said (`panic=<value>`), until `pion_sf_android_detail` takes it
static char panic_detail[SF_PANIC_MAX + 8];
static pthread_mutex_t panic_lock = PTHREAD_MUTEX_INITIALIZER;

// The hook Pion's runtime calls (`PionPanicHook`), once, as it is about to abort: the panic's words made safe, kept.
static void sf_android_pion_panic_hook(const char *msg, const char *file, int32_t line) {
  if (!atomic_load(&panic_on) || !atomic_load(&panic_ready)) return;
  char value[SF_PANIC_MAX + 2];
  size_t n = sf_panic_format(msg, file, line, value, sizeof value - 1);
  if (n == 0) return;
  value[n++] = '\n';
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

// The kept panic, read once a process as the start asks `crash_pending` (reporting on): kept for the detail, 1 when
// there was one. Its file goes once the detail is taken (`pion_sf_android_detail`, which the app asks at once): a
// start that ends before then says it the next time. One that says nothing goes now.
static int panic_take_kept(void) {
  if (atomic_exchange(&panic_read, 1) != 0 || !panic_prepare()) return 0;
  char raw[256];
  ssize_t got = -1;
  int fd = open(panic_path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return 0;
  got = read(fd, raw, sizeof raw - 1);
  close(fd);
  char value[SF_PANIC_MAX + 1];
  if (got > 0) raw[got] = '\0';
  if (got <= 0 || sf_panic_clean(raw, value, sizeof value) == 0) {
    unlink(panic_path);
    return 0;
  }
  pthread_mutex_lock(&panic_lock);
  snprintf(panic_detail, sizeof panic_detail, "panic=%s", value);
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
    if (panic_prepare()) pion_set_panic_hook(sf_android_pion_panic_hook);
  } else if (slice_is(what_ptr, what_len, "set_reporting")) {
    atomic_store(&panic_on, n != 0);
    if (n == 0 && panic_prepare()) unlink(panic_path);
  } else if (slice_is(what_ptr, what_len, "crash_pending")) {
    if (reports_call_word(env, "reporting") == 1) {
      if (panic_take_kept()) r |= 1 | 32;
    } else if (panic_prepare()) {
      unlink(panic_path);
    }
  }
  return (int64_t)r;
}

/// The last start's Pion panic as the native crash's detail (`native_crash`: `panic=<value>`), found by
/// `crash_pending`: malloc'd UTF-8 the caller frees (as `pion_sf_win_detail`), once; NULL for none or anything else.
char *pion_sf_android_detail(const void *what_ptr, int64_t what_len) {
  if (!slice_is(what_ptr, what_len, "native_crash")) return NULL;
  char *out = NULL;
  pthread_mutex_lock(&panic_lock);
  if (panic_detail[0]) {
    out = strdup(panic_detail);
    if (out) {
      panic_detail[0] = '\0';
      unlink(panic_path);
    }
  }
  pthread_mutex_unlock(&panic_lock);
  return out;
}
