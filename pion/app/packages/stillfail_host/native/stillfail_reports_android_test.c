// Unit test for `stillfail_reports_android.c` over a made-up JavaVM / JNIEnv (no Java needed): borrowed UTF-8
// `(ptr, len)` slices reach `dev.mbui.Reports.tell` as exactly their bytes (not NUL-terminated, CJK and emoji whole,
// empty and NULL slices as ""), `n` and `m` pass through, its answer comes back, and every failure (no VM, no Reports
// class, a Java exception) answers 0 with the exception cleared and no local reference left. Built and run with any
// C compiler and a JDK's `jni.h`, e.g.
// `cc -Wall -Wextra -Werror -std=c11 -I"$JAVA_HOME/include" -I"$JAVA_HOME/include/<os>"
// pion/app/packages/stillfail_host/native/stillfail_reports_android_test.c -lpthread` (one line)
// (CI: `pion-ui-check`). A Pion panic's hook, its file and `crash_pending`'s count and detail of it run in a
// temporary directory.
#ifdef __APPLE__
#define _DARWIN_C_SOURCE
#endif
#define _POSIX_C_SOURCE 200809L
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "stillfail_reports_android.c"

typedef struct JNINativeInterface_ fake_env_fns;
typedef struct JNIInvokeInterface_ fake_vm_fns;

static int bad = 0;

static void check(const char *what, int cond) {
  if (!cond) {
    printf("stillfail_reports_android_test: FAIL: %s\n", what);
    bad = 1;
  }
}

// ── the made-up Java ──

enum { K_CLASS = 1, K_BYTES, K_STRING };
typedef struct {
  int kind;
  char *data;  // K_BYTES / K_STRING: the bytes (NUL added for printing), K_CLASS: the name
  size_t len;
} fake_obj;

static struct {
  int have_vm, attached, have_reports, throw_in_tell, pending, described;
  int attaches, finds, live_locals, globals, live_globals;
  int global_fail_at;  // n > 0: the n-th NewGlobalRef from now runs out of memory (NULL and an OutOfMemoryError)
  jint answer;
  char said[3][128];
  size_t said_len[3];
  jint said_n, said_m;
  int tells;
  int reporting;  // what `tell("reporting")` answers: 0 as any other (`answer`), 1 on, 2 off
  int missing_detail, missing_get_bytes, throw_in_detail, throw_in_detail_with_obj, throw_in_get_bytes;
  int throw_in_get_bytes_with_obj;
  int detail_calls, get_bytes_calls, delete_local_calls;
  char detail_what[128];
  size_t detail_what_len;
  char last_match_query[128];
  int saw_match_query;
  const char *override_native_match_ret;
  const char *detail_val[3];  // [0]=native_crash, [1]=watchdog_hang, [2]=memory_runaway
  size_t detail_len[3];
  const char *app_tag_val;
  struct {
    int32_t pid;
    int64_t ts;
    const char *app;
    const char *val;
  } native_exits[8];
} J;

static fake_obj *fake_new(int kind, const void *p, size_t n) {
  fake_obj *o = (fake_obj *)calloc(1, sizeof *o);
  o->kind = kind;
  o->data = (char *)calloc(1, n + 1);
  if (n) memcpy(o->data, p, n);
  o->len = n;
  J.live_locals++;
  return o;
}

static jclass JNICALL f_find_class(JNIEnv *env, const char *name) {
  (void)env;
  J.finds++;
  if (!strcmp(name, "dev/mbui/Reports") && !J.have_reports) {
    J.pending = 1;  // ClassNotFoundException
    return NULL;
  }
  return (jclass)fake_new(K_CLASS, name, strlen(name));
}
static jmethodID JNICALL f_get_method_id(JNIEnv *env, jclass c, const char *name, const char *sig) {
  (void)env;
  const char *cls = ((fake_obj *)c)->data;
  if (!strcmp(cls, "java/lang/String") && !strcmp(name, "getBytes") && !strcmp(sig, "(Ljava/lang/String;)[B")) {
    if (J.missing_get_bytes) {
      J.pending = 1;  // NoSuchMethodError
      return NULL;
    }
    return (jmethodID)(uintptr_t)3;
  }
  check("String(byte[], String) asked of java/lang/String",
        !strcmp(cls, "java/lang/String") && !strcmp(name, "<init>") &&
            !strcmp(sig, "([BLjava/lang/String;)V"));
  return (jmethodID)(uintptr_t)1;
}
static jmethodID JNICALL f_get_static_method_id(JNIEnv *env, jclass c, const char *name, const char *sig) {
  (void)env;
  const char *cls = ((fake_obj *)c)->data;
  if (!strcmp(cls, "dev/mbui/Reports") && !strcmp(name, "detail") &&
      !strcmp(sig, "(Ljava/lang/String;)Ljava/lang/String;")) {
    if (J.missing_detail) {
      J.pending = 1;  // NoSuchMethodError
      return NULL;
    }
    return (jmethodID)(uintptr_t)4;
  }
  check("Reports.tell(String, String, String, int, int) int",
        !strcmp(cls, "dev/mbui/Reports") && !strcmp(name, "tell") &&
            !strcmp(sig, "(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;II)I"));
  return (jmethodID)(uintptr_t)2;
}
static jobject JNICALL f_new_global_ref(JNIEnv *env, jobject o) {
  (void)env;
  if (J.global_fail_at > 0 && --J.global_fail_at == 0) {
    J.pending = 1;
    return NULL;
  }
  J.globals++;
  J.live_globals++;
  fake_obj *src = (fake_obj *)o;
  fake_obj *g = (fake_obj *)calloc(1, sizeof *g);
  *g = *src;
  g->data = (char *)calloc(1, src->len + 1);
  memcpy(g->data, src->data, src->len);
  return (jobject)g;
}
static void JNICALL f_delete_global_ref(JNIEnv *env, jobject o) {
  (void)env;
  if (!o) return;
  fake_obj *f = (fake_obj *)o;
  free(f->data);
  free(f);
  J.live_globals--;
}
static void JNICALL f_delete_local_ref(JNIEnv *env, jobject o) {
  (void)env;
  J.delete_local_calls++;
  check("DeleteLocalRef never called with exception sentinel",
        o != (jobject)(uintptr_t)0x1 && o != (jobject)(uintptr_t)0x2);
  if (!o || o == (jobject)(uintptr_t)0x1 || o == (jobject)(uintptr_t)0x2) return;
  fake_obj *f = (fake_obj *)o;
  free(f->data);
  free(f);
  J.live_locals--;
}
static jboolean JNICALL f_exception_check(JNIEnv *env) {
  (void)env;
  return J.pending ? JNI_TRUE : JNI_FALSE;
}
static void JNICALL f_exception_describe(JNIEnv *env) {
  (void)env;
  J.described++;
}
static void JNICALL f_exception_clear(JNIEnv *env) {
  (void)env;
  J.pending = 0;
}
static jstring JNICALL f_new_string_utf(JNIEnv *env, const char *s) {
  (void)env;
  return (jstring)fake_new(K_STRING, s, strlen(s));
}
static jbyteArray JNICALL f_new_byte_array(JNIEnv *env, jsize n) {
  (void)env;
  check("NewByteArray length is not negative", n >= 0);
  fake_obj *o = fake_new(K_BYTES, "", 0);
  free(o->data);
  o->data = (char *)calloc(1, (size_t)n + 1);
  o->len = (size_t)n;
  return (jbyteArray)o;
}
static void JNICALL f_set_byte_array_region(JNIEnv *env, jbyteArray a, jsize start, jsize n, const jbyte *buf) {
  (void)env;
  fake_obj *o = (fake_obj *)a;
  check("SetByteArrayRegion stays inside the array", start == 0 && (size_t)n <= o->len);
  memcpy(o->data + start, buf, (size_t)n);
}
static jobject JNICALL f_new_object(JNIEnv *env, jclass c, jmethodID init, ...) {
  (void)env;
  check("new String(...)", c != NULL && !strcmp(((fake_obj *)c)->data, "java/lang/String") && init == (jmethodID)(uintptr_t)1);
  va_list ap;
  va_start(ap, init);
  fake_obj *bytes = (fake_obj *)va_arg(ap, jobject);
  fake_obj *charset = (fake_obj *)va_arg(ap, jobject);
  va_end(ap);
  check("String's charset is UTF-8", charset && !strcmp(charset->data, "UTF-8"));
  return (jobject)fake_new(K_STRING, bytes->data, bytes->len);
}
static jint JNICALL f_call_static_int(JNIEnv *env, jclass c, jmethodID m, ...) {
  (void)env;
  check("tell on Reports", !strcmp(((fake_obj *)c)->data, "dev/mbui/Reports") && m == (jmethodID)(uintptr_t)2);
  va_list ap;
  va_start(ap, m);
  for (int i = 0; i < 3; i++) {
    fake_obj *s = (fake_obj *)va_arg(ap, jobject);
    check("tell takes Strings", s && s->kind == K_STRING && s->len < sizeof J.said[i]);
    memcpy(J.said[i], s->data, s->len);
    J.said[i][s->len] = 0;
    J.said_len[i] = s->len;
  }
  J.said_n = va_arg(ap, jint);
  J.said_m = va_arg(ap, jint);
  va_end(ap);
  J.tells++;
  if (J.reporting && !strcmp(J.said[0], "reporting")) return J.reporting == 1 ? 1 : 0;
  if (J.throw_in_tell) {
    J.pending = 1;
    return 99;
  }
  return J.answer;
}

static int detail_slot(const char *w) {
  if (!strcmp(w, "native_crash")) return 0;
  if (!strcmp(w, "watchdog_hang")) return 1;
  if (!strcmp(w, "memory_runaway")) return 2;
  return -1;
}

static int64_t parse_positive_i64_slice(const char *s, size_t n) {
  if (!s || n == 0) return 0;
  int64_t val = 0;
  for (size_t i = 0; i < n; i++) {
    unsigned char c = (unsigned char)s[i];
    if (c < '0' || c > '9') return 0;
    int64_t d = (int64_t)(c - '0');
    if (val > (INT64_MAX - d) / 10) return 0;
    val = val * 10 + d;
  }
  return val > 0 ? val : 0;
}

static jobject JNICALL f_call_static_object(JNIEnv *env, jclass c, jmethodID m, ...) {
  (void)env;
  check("detail on Reports", !strcmp(((fake_obj *)c)->data, "dev/mbui/Reports") && m == (jmethodID)(uintptr_t)4);
  va_list ap;
  va_start(ap, m);
  fake_obj *w = (fake_obj *)va_arg(ap, jobject);
  va_end(ap);
  check("detail takes String", w && w->kind == K_STRING && w->len < sizeof J.detail_what);
  memcpy(J.detail_what, w->data, w->len);
  J.detail_what[w->len] = '\0';
  J.detail_what_len = w->len;
  J.detail_calls++;
  if (J.throw_in_detail) {
    J.pending = 1;
    // Return a non-NULL sentinel when simulating an exception with an invalid return value; DeleteLocalRef must not run.
    return J.throw_in_detail_with_obj ? (jobject)(uintptr_t)0x1 : NULL;
  }
  if (!strcmp(J.detail_what, "app_tag")) {
    return J.app_tag_val ? (jobject)fake_new(K_STRING, J.app_tag_val, strlen(J.app_tag_val)) : NULL;
  }
  if (!strncmp(J.detail_what, "native_crash_match=", 19)) {
    const char *spec = J.detail_what + 19;
    snprintf(J.last_match_query, sizeof J.last_match_query, "%s", J.detail_what);
    J.saw_match_query = 1;
    J.detail_val[0] = NULL;
    J.detail_len[0] = 0;
    const char *override = J.override_native_match_ret;
    J.override_native_match_ret = NULL;
    if (override) {
      memset(J.native_exits, 0, sizeof J.native_exits);
      return (jobject)fake_new(K_STRING, override, strlen(override));
    }
    const char *c1 = strchr(spec, ',');
    const char *c2 = c1 ? strchr(c1 + 1, ',') : NULL;
    const char *c3 = c2 ? strchr(c2 + 1, ',') : NULL;
    int32_t want_pid = 0;
    int64_t want_mtime = 0;
    char want_app[64];
    want_app[0] = '\0';
    if (c1 && c2 && !c3) {
      want_pid = parse_positive_pid_slice(spec, (size_t)(c1 - spec));
      want_mtime = parse_positive_i64_slice(c1 + 1, (size_t)(c2 - c1 - 1));
      parse_app_tag(c2 + 1, want_app, sizeof want_app);
    }
    const char *hit = NULL;
    int64_t best_delta = INT64_MAX;
    int64_t best_ts = INT64_MIN;
    int64_t min_ts = want_mtime > 2000LL ? want_mtime - 2000LL : 0;
    int64_t max_ts = want_mtime <= INT64_MAX - 60000LL ? want_mtime + 60000LL : INT64_MAX;
    for (size_t i = 0; i < sizeof J.native_exits / sizeof J.native_exits[0]; i++) {
      if (want_pid > 0 && want_mtime > 0 && want_app[0] &&
          J.native_exits[i].pid == want_pid &&
          J.native_exits[i].app && J.native_exits[i].app[0] &&
          !strcmp(J.native_exits[i].app, want_app) &&
          J.native_exits[i].ts >= min_ts && J.native_exits[i].ts <= max_ts &&
          J.native_exits[i].val) {
        int64_t ts = J.native_exits[i].ts;
        int64_t delta = ts >= want_mtime ? ts - want_mtime : want_mtime - ts;
        int better = !hit || delta < best_delta ||
                     (delta == best_delta && ts >= want_mtime && best_ts < want_mtime);
        if (better) {
          hit = J.native_exits[i].val;
          best_delta = delta;
          best_ts = ts;
        }
      }
      memset(&J.native_exits[i], 0, sizeof J.native_exits[i]);
    }
    return hit ? (jobject)fake_new(K_STRING, hit, strlen(hit)) : NULL;
  }
  int slot = detail_slot(J.detail_what);
  if (slot < 0) return NULL;
  const char *val = J.detail_val[slot];
  size_t len = J.detail_len[slot];
  if (slot == 0) {
    J.detail_val[0] = NULL;
    J.detail_len[0] = 0;
    memset(J.native_exits, 0, sizeof J.native_exits);
  }
  if (!val) return NULL;
  if (!len) len = strlen(val);
  return (jobject)fake_new(K_STRING, val, len);
}

static jobject JNICALL f_call_object(JNIEnv *env, jobject obj, jmethodID m, ...) {
  (void)env;
  fake_obj *s = (fake_obj *)obj;
  check("String.getBytes on String", s && s->kind == K_STRING && m == (jmethodID)(uintptr_t)3);
  va_list ap;
  va_start(ap, m);
  fake_obj *cs = (fake_obj *)va_arg(ap, jobject);
  va_end(ap);
  check("getBytes charset is UTF-8", cs && cs->kind == K_STRING && !strcmp(cs->data, "UTF-8"));
  J.get_bytes_calls++;
  if (J.throw_in_get_bytes) {
    J.pending = 1;
    return J.throw_in_get_bytes_with_obj ? (jobject)(uintptr_t)0x2 : NULL;
  }
  return (jobject)fake_new(K_BYTES, s->data, s->len);
}

static jsize JNICALL f_get_array_length(JNIEnv *env, jarray a) {
  (void)env;
  fake_obj *o = (fake_obj *)a;
  check("GetArrayLength takes byte[]", o && o->kind == K_BYTES);
  return (jsize)o->len;
}

static void JNICALL f_get_byte_array_region(JNIEnv *env, jbyteArray a, jsize start, jsize n, jbyte *buf) {
  (void)env;
  fake_obj *o = (fake_obj *)a;
  check("GetByteArrayRegion stays inside array",
        o && o->kind == K_BYTES && start >= 0 && n >= 0 && (size_t)start + (size_t)n <= o->len && buf != NULL);
  if (n > 0) memcpy(buf, o->data + start, (size_t)n);
}

static fake_env_fns env_fns;
static const fake_env_fns *env_ptr = &env_fns;

static jint JNICALL f_get_env(JavaVM *vm, void **out, jint version) {
  (void)vm;
  check("JNI 1.6", version == JNI_VERSION_1_6);
  if (!J.attached) {
    *out = NULL;
    return JNI_EDETACHED;
  }
  *out = (void *)&env_ptr;
  return JNI_OK;
}
static jint JNICALL f_attach(JavaVM *vm, void **out, void *args) {
  (void)vm;
  (void)args;
  J.attaches++;
  J.attached = 1;
  *out = (void *)&env_ptr;
  return JNI_OK;
}
static jint JNICALL f_detach(JavaVM *vm) {
  (void)vm;
  J.attached = 0;
  return JNI_OK;
}

static fake_vm_fns vm_fns;
static const fake_vm_fns *vm_ptr = &vm_fns;

JavaVM *mb_android_vm(void) { return J.have_vm ? (JavaVM *)&vm_ptr : NULL; }

static int64_t tell(const char *what, int64_t wl, const char *a, int64_t al, const char *b, int64_t bl, int64_t n,
                    int64_t m) {
  return pion_sf_android_tell(what, wl, a, al, b, bl, n, m);
}

// the core's data directory, as `stillfail_host_android.c` gives it ("" none yet)
static char test_data_dir[512];
const char *stillfail_host_android_data_dir(void) { return test_data_dir[0] ? test_data_dir : NULL; }

static size_t read_file(const char *path, char *out, size_t cap) {
  FILE *f = fopen(path, "rb");
  if (!f) return (size_t)-1;
  size_t n = fread(out, 1, cap - 1, f);
  fclose(f);
  out[n] = 0;
  return n;
}

static int is_detail(const char *want) {
  char *got = pion_sf_android_detail("native_crash", 12);
  int same = (got == NULL && want == NULL) || (got && want && !strcmp(got, want));
  if (!same) printf("  detail got: %s\n  want: %s\n", got ? got : "(null)", want ? want : "(null)");
  free(got);
  return same;
}

// A Pion panic: its hook kept as the app says hello, what it keeps made safe and found by the next start's
// crash_pending once (a native crash past what Java said), said as its detail once; nothing kept with reporting off.
static void test_pion_panic(void) {
  char base[] = "/tmp/sf_reports_android_XXXXXX";
  check("temporary directory", mkdtemp(base) != NULL);
  snprintf(test_data_dir, sizeof test_data_dir, "%s/core", base);
  mkdir(test_data_dir, 0700);
  char kept[600], got[512];
  snprintf(kept, sizeof kept, "%s/crashes/pion-panic.txt", base);

  // before hello: the hook keeps nothing
  sf_android_pion_panic_hook("early", "a.pion", 1);
  check("no panic kept before hello", read_file(kept, got, sizeof got) == (size_t)-1);

  J.answer = 1;
  J.reporting = 1;
  check("hello answered", tell("hello", 5, "", 0, "", 0, 0, 0) == 1);
  check("hello: the panic's file made ready", atomic_load(&panic_ready) && atomic_load(&panic_on));
  char want_hook[256];
  snprintf(want_hook, sizeof want_hook, "sfbase/src/a.pion:9:index_7_out_of_bounds_len_3_in\npid=%d\n", (int)getpid());
  sf_android_pion_panic_hook("index 7 out of bounds (len 3) in /home/lin/notes for lin@example.com",
                             "/home/lin/.pion/cas/ab/sfbase/src/a.pion", 9);
  check("the hook keeps its words made safe",
        read_file(kept, got, sizeof got) != (size_t)-1 && !strcmp(got, want_hook));
  check("no detail before crash_pending", is_detail(NULL));

  // the next start: Java's ANR, and the panic counted as a native crash
  J.answer = 2;
  check("crash_pending: Java's bits and a native crash", tell("crash_pending", 13, "", 0, "", 0, 0, 0) == (2 | 1 | 32));
  check("crash_pending: the panic's file kept until its detail is taken", read_file(kept, got, sizeof got) != (size_t)-1);
  check("native_crash detail: the panic", is_detail("panic=sfbase/src/a.pion:9:index_7_out_of_bounds_len_3_in"));
  check("native_crash detail taken: the panic's file gone", read_file(kept, got, sizeof got) == (size_t)-1);
  check("native_crash detail: once", is_detail(NULL));
  char *hang = pion_sf_android_detail("watchdog_hang", 13);
  check("no watchdog_hang detail", hang == NULL);
  free(hang);
  check("crash_pending: once a process", tell("crash_pending", 13, "", 0, "", 0, 0, 0) == 2);

  // a kept file someone changed: held to the value's bytes again (read as a later process would)
  FILE *f = fopen(kept, "wb");
  fputs("a b=c,d\nmail@x\n", f);
  fclose(f);
  atomic_store(&panic_read, 0);
  check("a changed panic that names no source file: not counted", tell("crash_pending", 13, "", 0, "", 0, 0, 0) == 2);
  check("a changed panic that names no source file: nothing said", is_detail(NULL));
  // what a changed file could say of a person: made again, none of it is said
  const char *changed[][2] = {
      {"/Users/alex/file\n", NULL},
      {"/Users/alex/PrivateNotes.txt\n", NULL},
      {"alex@example.com:3:x\n", "panic=:3:x"},
      {"https://example.com/alex\n", NULL},
      {"sfbase/src/a.pion:12:call_+12025550123_at_lin@example.com_now\n", "panic=sfbase/src/a.pion:12:call_at_now"},
      {"/Users/alex/src/a.pion:3:open_Documents/notes.txt\n", "panic=src/a.pion:3:open"},
  };
  for (size_t i = 0; i < sizeof changed / sizeof changed[0]; i++) {
    f = fopen(kept, "wb");
    fputs(changed[i][0], f);
    fclose(f);
    atomic_store(&panic_read, 0);
    int64_t mask = tell("crash_pending", 13, "", 0, "", 0, 0, 0);
    check(changed[i][0], is_detail(changed[i][1]) && mask == (changed[i][1] ? (2 | 1 | 32) : 2));
  }
  // a path whose names hold spaces, kept by the hook: none of it said
  sf_android_pion_panic_hook("open C:\\Users\\Alex Example\\My PrivateNotes.txt", "sfbase/src/a.pion", 9);
  atomic_store(&panic_read, 0);
  check("a path with spaces: counted", tell("crash_pending", 13, "", 0, "", 0, 0, 0) == (2 | 1 | 32));
  check("a path with spaces: left out whole", is_detail("panic=sfbase/src/a.pion:9:open"));
  sf_android_pion_panic_hook("open '/Users/alex/My PrivateNotes.txt' then style: Space Exact(-2) is below 0", "/Users/alex/src/a.pion", 9);
  atomic_store(&panic_read, 0);
  tell("crash_pending", 13, "", 0, "", 0, 0, 0);
  check("a quoted path: left out whole", is_detail("panic=src/a.pion:9:open_then_style:_Space_Exact_-2_is_below_0"));
  // a file that says nothing goes at once, with no crash counted
  f = fopen(kept, "wb");
  fclose(f);
  atomic_store(&panic_read, 0);
  check("an empty panic file counts nothing", tell("crash_pending", 13, "", 0, "", 0, 0, 0) == 2);
  check("an empty panic file goes at once", read_file(kept, got, sizeof got) == (size_t)-1);
  // a start that ends before the detail is taken: the next start says it
  sf_android_pion_panic_hook("boom", "x/src/y.pion", 4);
  atomic_store(&panic_read, 0);
  tell("crash_pending", 13, "", 0, "", 0, 0, 0);
  pthread_mutex_lock(&panic_lock);
  panic_detail[0] = '\0';  // (the process ended here)
  pthread_mutex_unlock(&panic_lock);
  atomic_store(&panic_read, 0);
  check("not taken: counted again the next start", tell("crash_pending", 13, "", 0, "", 0, 0, 0) == (2 | 1 | 32));
  check("not taken: said the next start", is_detail("panic=x/src/y.pion:4:boom"));

  // reporting off: nothing kept, what was kept let go
  f = fopen(kept, "wb");
  fputs("x.pion:1:boom\n", f);
  fclose(f);
  J.answer = 0;
  tell("set_reporting", 13, "", 0, "", 0, 0, 0);
  check("reporting off: the kept panic let go", read_file(kept, got, sizeof got) == (size_t)-1);
  sf_android_pion_panic_hook("boom", "x.pion", 1);
  check("reporting off: the hook keeps nothing", read_file(kept, got, sizeof got) == (size_t)-1);
  f = fopen(kept, "wb");
  fputs("x.pion:1:boom\n", f);
  fclose(f);
  J.reporting = 2;
  atomic_store(&panic_read, 0);
  check("reporting off: crash_pending says no panic", tell("crash_pending", 13, "", 0, "", 0, 0, 0) == 0);
  check("reporting off: and lets it go", read_file(kept, got, sizeof got) == (size_t)-1 && is_detail(NULL));
  J.reporting = 0;

  char crashes[600];
  snprintf(crashes, sizeof crashes, "%s/crashes", base);
  rmdir(crashes);
  rmdir(test_data_dir);
  rmdir(base);
}

static int is_detail_for(const char *what, const char *want) {
  char *got = pion_sf_android_detail(what, (int64_t)strlen(what));
  int same = (got == NULL && want == NULL) || (got && want && !strcmp(got, want));
  if (!same) printf("  detail(%s) got: %s\n  want: %s\n", what, got ? got : "(null)", want ? want : "(null)");
  free(got);
  return same;
}

static void reset_detail_cache(void) {
  reports_detail = NULL;
  string_get_bytes = NULL;
  reports_detail_missing = 0;
  memset(J.detail_val, 0, sizeof J.detail_val);
  memset(J.detail_len, 0, sizeof J.detail_len);
  memset(J.native_exits, 0, sizeof J.native_exits);
  J.last_match_query[0] = '\0';
  J.saw_match_query = 0;
  J.override_native_match_ret = NULL;
  J.app_tag_val = NULL;
  J.missing_detail = 0;
  J.missing_get_bytes = 0;
  J.throw_in_detail = 0;
  J.throw_in_detail_with_obj = 0;
  J.throw_in_get_bytes = 0;
  J.throw_in_get_bytes_with_obj = 0;
  atomic_store(&panic_pid_now, 0);
  atomic_store(&panic_app_len, 0);
  panic_app_now[0] = '\0';
  atomic_store(&last_crash_mask, 0);
  panic_clear_kept();
}

static int64_t file_mtime_ms(const char *path) {
  struct stat st;
  if (stat(path, &st) != 0) return 0;
  return stat_mtime_ms(&st);
}

static void write_bytes_file(const char *path, const char *data, size_t len) {
  FILE *f = fopen(path, "wb");
  if (!f) return;
  (void)fwrite(data, 1, len, f);
  fclose(f);
}

static void test_java_detail(void) {
  char base[] = "/tmp/sf_reports_detail_XXXXXX";
  check("detail temp dir", mkdtemp(base) != NULL);
  snprintf(test_data_dir, sizeof test_data_dir, "%s/core", base);
  mkdir(test_data_dir, 0700);
  char kept[600];
  snprintf(kept, sizeof kept, "%s/crashes/pion-panic.txt", base);
  atomic_store(&panic_ready, 0);
  atomic_store(&panic_on, 1);
  atomic_store(&panic_read, 0);
  check("detail panic_prepare", panic_prepare() == 1);

  reset_detail_cache();
  J.reporting = 1;
  J.answer = 0;

  // unknown `what` never touches JNI
  int calls_before = J.detail_calls;
  check("update_open returns NULL", is_detail_for("update_open", NULL));
  check("metric_hang returns NULL", is_detail_for("metric_hang", NULL));
  check("NULL what returns NULL", pion_sf_android_detail(NULL, 12) == NULL);
  check("empty what returns NULL", pion_sf_android_detail("", 0) == NULL);
  check("unknown what skipped JNI", J.detail_calls == calls_before);

  // watchdog_hang, memory_runaway, native_crash (Java only)
  J.detail_val[0] = "reason=crash_native sig=11 imp=100 app=0.1.19740(19740)";
  J.detail_val[1] = "reason=anr imp=100 rss_mb=320 app=0.1.19740(19740)";
  J.detail_val[2] = "reason=low_memory imp=100 pss_mb=512 app=0.1.19740(19740)";
  check("watchdog_hang Java detail", is_detail_for("watchdog_hang", J.detail_val[1]));
  check("memory_runaway Java detail", is_detail_for("memory_runaway", J.detail_val[2]));
  check("native_crash Java-only detail", is_detail_for("native_crash", J.detail_val[0]));
  check("no local ref leak (basic java detail)", J.live_locals == 0);

  // empty Java string returns NULL
  J.detail_val[1] = "";
  J.detail_len[1] = 0;
  check("empty string detail returns NULL", is_detail_for("watchdog_hang", NULL));
  check("no local ref leak (empty java detail)", J.live_locals == 0);

  // native_crash panic-only (Java returns NULL)
  J.detail_val[0] = NULL;
  sf_android_pion_panic_hook("boom", "sfbase/src/a.pion", 7);
  atomic_store(&panic_read, 0);
  check("panic-only crash_pending", (tell("crash_pending", 13, "", 0, "", 0, 0, 0) & (1 | 32)) == (1 | 32));
  check("native_crash panic-only detail", is_detail_for("native_crash", "panic=sfbase/src/a.pion:7:boom"));

  // native_crash panic + matching Java native exit merged (with exact pid, mtime_ms, app query)
  atomic_store(&panic_pid_now, 1001);
  memcpy(panic_app_now, "app=0.1.19744(19744)", 21);
  atomic_store(&panic_app_len, 20);
  sf_android_pion_panic_hook("oom", "sfbase/src/b.pion", 12);
  int64_t hook_mtime = file_mtime_ms(kept);
  atomic_store(&panic_read, 0);
  J.detail_val[0] = "reason=crash_native sig=6 imp=100 app=0.1.19744(19744)";
  J.native_exits[0].pid = 1001;
  J.native_exits[0].ts = hook_mtime + 200;
  J.native_exits[0].app = "app=0.1.19744(19744)";
  J.native_exits[0].val = "reason=crash_native sig=6 imp=100 app=0.1.19744(19744)";
  J.saw_match_query = 0;
  check("panic+java crash_pending", (tell("crash_pending", 13, "", 0, "", 0, 0, 0) & (1 | 32)) == (1 | 32));
  char want_query[128];
  snprintf(want_query, sizeof want_query, "native_crash_match=1001,%lld,app=0.1.19744(19744)", (long long)hook_mtime);
  check("native_crash panic+java merged",
        is_detail_for("native_crash", "panic=sfbase/src/b.pion:12:oom reason=crash_native sig=6 imp=100 app=0.1.19744(19744)"));
  check("exact native_crash_match query sent", J.saw_match_query && !strcmp(J.last_match_query, want_query));
  check("panic_kept_mtime_ms cleared after consume", panic_kept_mtime_ms == 0);
  check("no local ref leak (panic+java)", J.live_locals == 0);

  // hello caches valid app_tag and rejects invalid app_tag without adding global refs
  J.app_tag_val = "app=0.1.19744(19744)";
  atomic_store(&panic_app_len, 0);
  panic_app_now[0] = '\0';
  J.answer = 1;
  check("hello caches app_tag", tell("hello", 5, "", 0, "", 0, 0, 0) == 1 && !strcmp(panic_app_now, "app=0.1.19744(19744)"));
  J.app_tag_val = "app=0.1-bad(1)";
  atomic_store(&panic_app_len, 0);
  panic_app_now[0] = '\0';
  check("hello rejects invalid app_tag", tell("hello", 5, "", 0, "", 0, 0, 0) == 1 && atomic_load(&panic_app_len) == 0);
  J.app_tag_val = "app=example.name(dev_4)";
  check("hello rejects alpha-leading/alpha-build app_tag",
        tell("hello", 5, "", 0, "", 0, 0, 0) == 1 && atomic_load(&panic_app_len) == 0);
  J.app_tag_val = NULL;

  // Tightened parse_app_tag parity with CrashBits.parseAppTag
  {
    char parsed[64];
    check("parse_app_tag accepts version+build", parse_app_tag("app=0.1.19744(19744)", parsed, sizeof parsed) > 0);
    check("parse_app_tag accepts digit-leading rc version",
          parse_app_tag("app=0.1.19740_rc1", parsed, sizeof parsed) > 0);
    check("parse_app_tag accepts build-only digits", parse_app_tag("app=(19740)", parsed, sizeof parsed) > 0);
    check("parse_app_tag rejects example.name(dev_4)",
          parse_app_tag("app=example.name(dev_4)", parsed, sizeof parsed) == 0);
    check("parse_app_tag rejects 1.2.3(dev_4)", parse_app_tag("app=1.2.3(dev_4)", parsed, sizeof parsed) == 0);
    check("parse_app_tag rejects a.1.2(1)", parse_app_tag("app=a.1.2(1)", parsed, sizeof parsed) == 0);
    check("parse_app_tag rejects a.1.2", parse_app_tag("app=a.1.2", parsed, sizeof parsed) == 0);
    check("parse_app_tag rejects 0.1.1(12a)", parse_app_tag("app=0.1.1(12a)", parsed, sizeof parsed) == 0);
  }

  // P1 regression: version A panic (pid=1001, app=0.1.19744(19744)) then version B Java crash (pid=2002, app=0.1.19745(19745))
  atomic_store(&panic_pid_now, 1001);
  memcpy(panic_app_now, "app=0.1.19744(19744)", 21);
  atomic_store(&panic_app_len, 20);
  sf_android_pion_panic_hook("old_panic", "sfbase/src/old.pion", 42);
  atomic_store(&panic_read, 0);
  J.answer = 17;  // Java crash bits (PENDING_CRASH | PENDING_JAVA_CRASH)
  J.detail_val[0] = "reason=crash imp=100 app=0.1.19745(19745)";
  check("A panic + B Java crash_pending returns 49", tell("crash_pending", 13, "", 0, "", 0, 0, 0) == 49);
  check("A panic does not merge B Java crash and keeps A app + kinds=java+native",
        is_detail_for("native_crash", "panic=sfbase/src/old.pion:42:old_panic app=0.1.19744(19744) kinds=java+native"));
  check("B stale Java detail was consumed and cleared", J.detail_val[0] == NULL);

  // P1 regression: same PID different version (A/B order, B/A order, B-only) must never cross-attribute
  sf_android_pion_panic_hook("old_panic", "sfbase/src/old.pion", 43);
  hook_mtime = file_mtime_ms(kept);
  atomic_store(&panic_read, 0);
  J.answer = 49;
  J.detail_val[0] = "reason=crash imp=100 app=0.1.19745(19745)";
  J.native_exits[0].pid = 1001;
  J.native_exits[0].ts = hook_mtime + 100;
  J.native_exits[0].app = "app=0.1.19744(19744)";
  J.native_exits[0].val = "reason=crash_native sig=6 imp=100 app=0.1.19744(19744)";
  J.native_exits[1].pid = 1001;
  J.native_exits[1].ts = hook_mtime + 50;
  J.native_exits[1].app = "app=0.1.19745(19745)";
  J.native_exits[1].val = "reason=crash_native sig=11 imp=100 app=0.1.19745(19745)";
  check("A panic + same-PID A/B exits crash_pending", tell("crash_pending", 13, "", 0, "", 0, 0, 0) == 49);
  check("A panic merges only matching pid+app+mtime native exit (A/B order)",
        is_detail_for("native_crash",
                      "panic=sfbase/src/old.pion:43:old_panic reason=crash_native sig=6 imp=100 app=0.1.19744(19744) kinds=java+native"));
  check("matching path cleared Java stale detail", J.detail_val[0] == NULL && J.native_exits[0].pid == 0);

  // Reverse order (B before A)
  sf_android_pion_panic_hook("old_panic", "sfbase/src/old.pion", 44);
  hook_mtime = file_mtime_ms(kept);
  atomic_store(&panic_read, 0);
  J.answer = 33;
  J.native_exits[0].pid = 1001;
  J.native_exits[0].ts = hook_mtime + 50;
  J.native_exits[0].app = "app=0.1.19745(19745)";
  J.native_exits[0].val = "reason=crash_native sig=11 imp=100 app=0.1.19745(19745)";
  J.native_exits[1].pid = 1001;
  J.native_exits[1].ts = hook_mtime + 100;
  J.native_exits[1].app = "app=0.1.19744(19744)";
  J.native_exits[1].val = "reason=crash_native sig=6 imp=100 app=0.1.19744(19744)";
  tell("crash_pending", 13, "", 0, "", 0, 0, 0);
  check("A panic merges only A in B/A order",
        is_detail_for("native_crash",
                      "panic=sfbase/src/old.pion:44:old_panic reason=crash_native sig=6 imp=100 app=0.1.19744(19744)"));

  // B-only with same PID
  sf_android_pion_panic_hook("old_panic", "sfbase/src/old.pion", 45);
  hook_mtime = file_mtime_ms(kept);
  atomic_store(&panic_read, 0);
  J.answer = 33;
  J.native_exits[0].pid = 1001;
  J.native_exits[0].ts = hook_mtime + 50;
  J.native_exits[0].app = "app=0.1.19745(19745)";
  J.native_exits[0].val = "reason=crash_native sig=11 imp=100 app=0.1.19745(19745)";
  tell("crash_pending", 13, "", 0, "", 0, 0, 0);
  check("A panic rejects B-only same-PID native exit",
        is_detail_for("native_crash", "panic=sfbase/src/old.pion:45:old_panic app=0.1.19744(19744)"));

  // Same PID candidate missing app= is rejected
  sf_android_pion_panic_hook("old_panic", "sfbase/src/old.pion", 46);
  hook_mtime = file_mtime_ms(kept);
  atomic_store(&panic_read, 0);
  J.answer = 33;
  J.native_exits[0].pid = 1001;
  J.native_exits[0].ts = hook_mtime;
  J.native_exits[0].app = "";
  J.native_exits[0].val = "reason=crash_native sig=11 imp=100";
  tell("crash_pending", 13, "", 0, "", 0, 0, 0);
  check("same PID candidate without app= is rejected",
        is_detail_for("native_crash", "panic=sfbase/src/old.pion:46:old_panic app=0.1.19744(19744)"));

  // Same PID same app outside causal time window is rejected
  sf_android_pion_panic_hook("old_panic", "sfbase/src/old.pion", 47);
  hook_mtime = file_mtime_ms(kept);
  atomic_store(&panic_read, 0);
  J.answer = 33;
  J.native_exits[0].pid = 1001;
  J.native_exits[0].ts = hook_mtime - 2001;
  J.native_exits[0].app = "app=0.1.19744(19744)";
  J.native_exits[0].val = "reason=crash_native sig=11 imp=100 app=0.1.19744(19744)";
  J.native_exits[1].pid = 1001;
  J.native_exits[1].ts = hook_mtime + 60001;
  J.native_exits[1].app = "app=0.1.19744(19744)";
  J.native_exits[1].val = "reason=crash_native sig=6 imp=100 app=0.1.19744(19744)";
  tell("crash_pending", 13, "", 0, "", 0, 0, 0);
  check("same PID same app outside window is rejected",
        is_detail_for("native_crash", "panic=sfbase/src/old.pion:47:old_panic app=0.1.19744(19744)"));

  // C defensive double-check: discard Java return missing app=, wrong app=, or conflicting dual app=
  const char *bad_java_rets[] = {
      "reason=crash_native sig=11 imp=100",
      "reason=crash_native sig=11 imp=100 app=0.1.19745(19745)",
      "reason=crash_native sig=11 imp=100 app=0.1.19744(19744) app=0.1.19745(19745)",
  };
  for (size_t i = 0; i < sizeof bad_java_rets / sizeof bad_java_rets[0]; i++) {
    sf_android_pion_panic_hook("old_panic", "sfbase/src/old.pion", (int32_t)(48 + i));
    atomic_store(&panic_read, 0);
    J.answer = 33;
    J.override_native_match_ret = bad_java_rets[i];
    tell("crash_pending", 13, "", 0, "", 0, 0, 0);
    char want_buf[128];
    snprintf(want_buf, sizeof want_buf, "panic=sfbase/src/old.pion:%d:old_panic app=0.1.19744(19744)", (int)(48 + i));
    check("C defensive check discards mismatched/conflicting Java app=",
          is_detail_for("native_crash", want_buf));
  }

  // Legacy single-line pion-panic.txt (no pid/app) sends native_crash_match=0 and discards even non-NULL Java reply
  FILE *lf = fopen(kept, "wb");
  fputs("sfbase/src/legacy.pion:5:boom\n", lf);
  fclose(lf);
  atomic_store(&panic_read, 0);
  J.answer = 17;
  J.detail_val[0] = "reason=crash imp=100 app=0.1.19745(19745)";
  J.override_native_match_ret = "reason=crash_native sig=6 imp=100 app=0.1.19745(19745)";
  J.saw_match_query = 0;
  check("legacy panic + Java crash_pending returns 49", tell("crash_pending", 13, "", 0, "", 0, 0, 0) == 49);
  check("legacy single-line panic drops new exit details and appends kinds=java+native",
        is_detail_for("native_crash", "panic=sfbase/src/legacy.pion:5:boom kinds=java+native"));
  check("legacy path sent native_crash_match=0 and consumed Java detail",
        J.saw_match_query && !strcmp(J.last_match_query, "native_crash_match=0") && J.detail_val[0] == NULL);

  // Tampered line 2 (invalid app / extra / duplicate / empty / NUL / line 3 / truncated) rejects ENTIRE line 2
  const char *bad_files[] = {
      "sfbase/src/t.pion:8:err\npid=1001 app=0.1-bad(1);evil extra=lin@example.com\n",
      "sfbase/src/t.pion:9:err\npid=1001 pid=2002 app=0.1.19744(19744)evil\n",
      "sfbase/src/t.pion:10:err\npid=1001 app=0.1.19749(19749) app=0.1.19748(19748)\n",
      "sfbase/src/t.pion:11:err\npid= pid=1001 app=0.1.19744(19744)\n",
      "sfbase/src/t.pion:12:err\npid=1001 app=\n",
      "sfbase/src/t.pion:13:err\npid=1001 app=0.1.19744(19744) app=\n",
      "sfbase/src/t.pion:14:err\npid=1001 app=example.name(dev_4)\n",
      "sfbase/src/t.pion:15:err\npid=1001 app=0.1.19744(19744) unknown=1\n",
      "sfbase/src/t.pion:16:err\npid=1001 app=0.1.19744(19744)\nextra\n",
      "sfbase/src/t.pion:17:err\npid=1001 app=0.1.19744(19744)\n \n",
  };
  for (size_t i = 0; i < sizeof bad_files / sizeof bad_files[0]; i++) {
    write_bytes_file(kept, bad_files[i], strlen(bad_files[i]));
    atomic_store(&panic_read, 0);
    J.answer = 33;
    J.native_exits[0].pid = 1001;
    J.native_exits[0].ts = file_mtime_ms(kept);
    J.native_exits[0].app = "app=0.1.19744(19744)";
    J.native_exits[0].val = "reason=crash_native sig=6 imp=100 app=0.1.19744(19744)";
    J.saw_match_query = 0;
    tell("crash_pending", 13, "", 0, "", 0, 0, 0);
    char want_buf[64];
    snprintf(want_buf, sizeof want_buf, "panic=sfbase/src/t.pion:%d:err", (int)(8 + i));
    check("tampered line 2 rejects entire metadata",
          is_detail_for("native_crash", want_buf) && J.saw_match_query &&
          !strcmp(J.last_match_query, "native_crash_match=0"));
  }

  // Embedded NUL before second pid= in line 2 rejects entire metadata
  {
    const char nul_meta[] = "sfbase/src/t.pion:18:err\npid=1001\0pid=2002 app=0.1.19744(19744)\n";
    write_bytes_file(kept, nul_meta, sizeof nul_meta - 1);
    atomic_store(&panic_read, 0);
    J.answer = 33;
    J.native_exits[0].pid = 1001;
    J.native_exits[0].ts = file_mtime_ms(kept);
    J.native_exits[0].app = "app=0.1.19744(19744)";
    J.native_exits[0].val = "reason=crash_native sig=6 imp=100 app=0.1.19744(19744)";
    J.saw_match_query = 0;
    tell("crash_pending", 13, "", 0, "", 0, 0, 0);
    check("embedded NUL rejects entire metadata",
          is_detail_for("native_crash", "panic=sfbase/src/t.pion:18:err") &&
          J.saw_match_query && !strcmp(J.last_match_query, "native_crash_match=0"));
  }

  // Embedded NUL in line 1 rejects entire line-2 metadata
  {
    const char nul_l1[] = "sfbase/src/t.pion:19:err\0junk\npid=1001 app=0.1.19744(19744)\n";
    write_bytes_file(kept, nul_l1, sizeof nul_l1 - 1);
    atomic_store(&panic_read, 0);
    J.answer = 33;
    J.saw_match_query = 0;
    tell("crash_pending", 13, "", 0, "", 0, 0, 0);
    check("embedded NUL in line 1 rejects entire metadata",
          is_detail_for("native_crash", "panic=sfbase/src/t.pion:19:err") &&
          J.saw_match_query && !strcmp(J.last_match_query, "native_crash_match=0"));
  }

  // CRLF ending on valid line 2 is accepted
  {
    const char crlf_ok[] = "sfbase/src/t.pion:20:err\npid=1001 app=0.1.19744(19744)\r\n";
    write_bytes_file(kept, crlf_ok, strlen(crlf_ok));
    hook_mtime = file_mtime_ms(kept);
    atomic_store(&panic_read, 0);
    J.answer = 33;
    J.native_exits[0].pid = 1001;
    J.native_exits[0].ts = hook_mtime;
    J.native_exits[0].app = "app=0.1.19744(19744)";
    J.native_exits[0].val = "reason=crash_native sig=6 imp=100 app=0.1.19744(19744)";
    tell("crash_pending", 13, "", 0, "", 0, 0, 0);
    check("CRLF line 2 ending accepted and matched",
          is_detail_for("native_crash",
                        "panic=sfbase/src/t.pion:20:err reason=crash_native sig=6 imp=100 app=0.1.19744(19744)"));
  }

  // Truncated file (>= 511 bytes) rejects entire line-2 metadata
  {
    char big[520];
    memset(big, 'x', sizeof big);
    const char head[] = "sfbase/src/t.pion:21:err\npid=1001 app=0.1.19744(19744)\n";
    memcpy(big, head, strlen(head));
    write_bytes_file(kept, big, sizeof big);
    atomic_store(&panic_read, 0);
    J.answer = 33;
    J.saw_match_query = 0;
    tell("crash_pending", 13, "", 0, "", 0, 0, 0);
    check("truncated file rejects entire metadata",
          is_detail_for("native_crash", "panic=sfbase/src/t.pion:21:err") &&
          J.saw_match_query && !strcmp(J.last_match_query, "native_crash_match=0"));
  }

  // P2-1 Java-only native_crash with final mask 49 appends kinds=java+native without duplicating;
  // a later crash_pending returning 0 does not clobber last_crash_mask, and detail consumes it once.
  J.detail_val[0] = "reason=crash imp=100 app=0.1.19749(19749)";
  atomic_store(&last_crash_mask, 49);
  J.answer = 0;
  check("second crash_pending returning 0 keeps accumulated mask",
        tell("crash_pending", 13, "", 0, "", 0, 0, 0) == 0 && atomic_load(&last_crash_mask) == 49);
  check("Java-only detail gets kinds=java+native when mask=49",
        is_detail_for("native_crash", "reason=crash imp=100 app=0.1.19749(19749) kinds=java+native"));
  check("native_crash detail atomically cleared last_crash_mask", atomic_load(&last_crash_mask) == 0);
  J.detail_val[0] = "reason=crash imp=100 kinds=java+native";
  atomic_store(&last_crash_mask, 49);
  check("kinds=java+native is not duplicated",
        is_detail_for("native_crash", "reason=crash imp=100 kinds=java+native"));
  atomic_store(&last_crash_mask, 0);
  J.answer = 0;

  // over-480B ASCII truncation
  char long_ascii[520];
  memset(long_ascii, 'x', 519);
  long_ascii[519] = '\0';
  J.detail_val[1] = long_ascii;
  char *trunc = pion_sf_android_detail("watchdog_hang", 13);
  check("ascii > 480 truncated to 480", trunc != NULL && strlen(trunc) == SF_ANDROID_DETAIL_MAX);
  free(trunc);

  // over-480B UTF-8 truncation does not split multi-byte char (3-byte CJK at bytes 479..481)
  char long_utf8[520];
  memset(long_utf8, 'a', 479);
  long_utf8[479] = (char)0xE4;
  long_utf8[480] = (char)0xB8;
  long_utf8[481] = (char)0xAD;
  long_utf8[482] = 'z';
  long_utf8[483] = '\0';
  J.detail_val[1] = long_utf8;
  trunc = pion_sf_android_detail("watchdog_hang", 13);
  check("utf8 split at 480 trims before lead byte", trunc != NULL && strlen(trunc) == 479);
  free(trunc);

  // complete 3-byte CJK ending exactly at byte 480 is preserved
  memset(long_utf8, 'a', 477);
  long_utf8[477] = (char)0xE4;
  long_utf8[478] = (char)0xB8;
  long_utf8[479] = (char)0xAD;
  long_utf8[480] = 'z';
  long_utf8[481] = '\0';
  J.detail_val[1] = long_utf8;
  trunc = pion_sf_android_detail("watchdog_hang", 13);
  check("utf8 ending at 480 preserved whole", trunc != NULL && strlen(trunc) == 480 && (unsigned char)trunc[479] == 0xAD);
  free(trunc);

  // panic + Java merged > 480B truncated cleanly to <= 480B without splitting UTF-8
  pthread_mutex_lock(&panic_lock);
  snprintf(panic_detail, sizeof panic_detail, "panic=sfbase/src/c.pion:99:long_err");
  panic_kept_pid = 1001;
  panic_kept_mtime_ms = 1700000000000LL;
  memcpy(panic_kept_app, "app=0.1.19744(19744)", 21);
  pthread_mutex_unlock(&panic_lock);
  atomic_store(&last_crash_mask, 0);
  size_t pl = strlen("panic=sfbase/src/c.pion:99:long_err");
  size_t room = SF_ANDROID_DETAIL_MAX - pl - 1;
  const char *app_tok = "app=0.1.19744(19744) ";
  size_t at_len = strlen(app_tok);
  memcpy(long_utf8, app_tok, at_len);
  memset(long_utf8 + at_len, 'b', room - at_len - 1);
  long_utf8[room - 1] = (char)0xF0;
  long_utf8[room] = (char)0x9F;
  long_utf8[room + 1] = (char)0x9A;
  long_utf8[room + 2] = (char)0x80;
  long_utf8[room + 3] = '\0';
  J.native_exits[0].pid = 1001;
  J.native_exits[0].ts = 1700000000000LL;
  J.native_exits[0].app = "app=0.1.19744(19744)";
  J.native_exits[0].val = long_utf8;
  trunc = pion_sf_android_detail("native_crash", 12);
  check("panic+java truncated on utf8 boundary",
        trunc != NULL && strlen(trunc) == pl + 1 + (room - 1) && trunc[pl] == ' ');
  free(trunc);
  check("no local ref leak (truncation)", J.live_locals == 0);

  // Near-480B detail skips appending kinds=java+native rather than overflowing or splitting UTF-8
  memset(long_utf8, 'k', SF_ANDROID_DETAIL_MAX - 5);
  long_utf8[SF_ANDROID_DETAIL_MAX - 5] = '\0';
  J.detail_val[0] = long_utf8;
  atomic_store(&last_crash_mask, 49);
  trunc = pion_sf_android_detail("native_crash", 12);
  check("near-480B detail omits kinds suffix instead of truncating",
        trunc != NULL && strlen(trunc) == SF_ANDROID_DETAIL_MAX - 5 && !strstr(trunc, "kinds="));
  free(trunc);
  atomic_store(&last_crash_mask, 0);

  // Java exception in Reports.detail (with NULL and with non-NULL sentinel return)
  int described = J.described;
  J.throw_in_detail = 1;
  J.throw_in_detail_with_obj = 0;
  check("exception in detail (NULL) returns NULL", is_detail_for("watchdog_hang", NULL));
  check("exception in detail cleared", !J.pending && J.described == described + 1);
  int deletes_before = J.delete_local_calls;
  J.throw_in_detail_with_obj = 1;
  check("exception in detail (non-NULL sentinel) returns NULL", is_detail_for("watchdog_hang", NULL));
  // Expected: 1 in reports_string (jbyteArray) + 1 for jw; never the sentinel return value.
  check("exception in detail (sentinel) skips DeleteLocalRef on invalid ref",
        !J.pending && J.described == described + 2 && J.delete_local_calls == deletes_before + 2 && J.live_locals == 0);
  J.throw_in_detail = 0;
  J.throw_in_detail_with_obj = 0;

  // Java exception in String.getBytes (with NULL and with non-NULL sentinel return)
  J.detail_val[1] = "reason=anr imp=100";
  J.throw_in_get_bytes = 1;
  described = J.described;
  check("exception in getBytes returns NULL", is_detail_for("watchdog_hang", NULL));
  check("exception in getBytes cleared and freed",
        !J.pending && J.described == described + 1 && J.live_locals == 0);
  deletes_before = J.delete_local_calls;
  J.throw_in_get_bytes_with_obj = 1;
  check("exception in getBytes (non-NULL sentinel) returns NULL", is_detail_for("watchdog_hang", NULL));
  // Expected: 1 in reports_string (jbyteArray) + 1 for jw + 1 for js; never the sentinel return value.
  check("exception in getBytes (sentinel) skips DeleteLocalRef on invalid ref",
        !J.pending && J.described == described + 2 && J.delete_local_calls == deletes_before + 3 && J.live_locals == 0);
  J.throw_in_get_bytes = 0;
  J.throw_in_get_bytes_with_obj = 0;

  // missing Reports.detail: cleared, remembered, tell and pion-panic still work
  reset_detail_cache();
  J.missing_detail = 1;
  described = J.described;
  check("missing Reports.detail returns NULL", is_detail_for("watchdog_hang", NULL));
  check("missing Reports.detail cleared", !J.pending && J.described == described + 1 && reports_detail_missing == 1);
  check("missing Reports.detail remembered (no retry exception)",
        is_detail_for("memory_runaway", NULL) && J.described == described + 1);
  J.answer = 4;
  check("tell still works without Reports.detail", tell("hello", 5, "", 0, "", 0, 0, 0) == 4);
  sf_android_pion_panic_hook("still_ok", "sfbase/src/d.pion", 3);
  atomic_store(&panic_read, 0);
  check("panic crash_pending works without Reports.detail",
        (tell("crash_pending", 13, "", 0, "", 0, 0, 0) & (1 | 32)) == (1 | 32));
  check("panic detail still returned without Reports.detail",
        is_detail_for("native_crash", "panic=sfbase/src/d.pion:3:still_ok"));

  // missing String.getBytes: cleared, remembered
  reset_detail_cache();
  J.missing_get_bytes = 1;
  described = J.described;
  check("missing String.getBytes returns NULL", is_detail_for("watchdog_hang", NULL));
  check("missing String.getBytes cleared and remembered",
        !J.pending && J.described == described + 1 && reports_detail_missing == 1);
  check("no local ref leak (missing methods)", J.live_locals == 0);

  reset_detail_cache();
  unlink(kept);
  char crashes[600];
  snprintf(crashes, sizeof crashes, "%s/crashes", base);
  rmdir(crashes);
  rmdir(test_data_dir);
  rmdir(base);
}

int main(void) {
  env_fns.FindClass = f_find_class;
  env_fns.GetMethodID = f_get_method_id;
  env_fns.GetStaticMethodID = f_get_static_method_id;
  env_fns.NewGlobalRef = f_new_global_ref;
  env_fns.DeleteLocalRef = f_delete_local_ref;
  env_fns.DeleteGlobalRef = f_delete_global_ref;
  env_fns.ExceptionCheck = f_exception_check;
  env_fns.ExceptionDescribe = f_exception_describe;
  env_fns.ExceptionClear = f_exception_clear;
  env_fns.NewStringUTF = f_new_string_utf;
  env_fns.NewByteArray = f_new_byte_array;
  env_fns.SetByteArrayRegion = f_set_byte_array_region;
  env_fns.NewObject = f_new_object;
  env_fns.CallStaticIntMethod = f_call_static_int;
  env_fns.CallStaticObjectMethod = f_call_static_object;
  env_fns.CallObjectMethod = f_call_object;
  env_fns.GetArrayLength = f_get_array_length;
  env_fns.GetByteArrayRegion = f_get_byte_array_region;
  vm_fns.GetEnv = f_get_env;
  vm_fns.AttachCurrentThread = f_attach;
  vm_fns.DetachCurrentThread = f_detach;

  // no VM: nothing to tell
  check("no VM answers 0", tell("hello", 5, "", 0, "", 0, 0, 0) == 0);
  check("no VM asks nothing of Java", J.finds == 0);

  // out of memory making String's global references (its class, then "UTF-8"): 0, the exception cleared, the one
  // made let go, nothing kept (nothing called through a NULL reference), looked for again on the next call
  J.have_vm = 1;
  for (int at = 1; at <= 2; at++) {
    J.global_fail_at = at;
    int described = J.described;
    check("String's global reference OOM answers 0", tell("hello", 5, "", 0, "", 0, 0, 0) == 0);
    check("String's global reference OOM described and cleared", !J.pending && J.described == described + 1);
    check("no global kept after String's OOM", J.live_globals == 0 && !string_class && !utf8_name && !string_init);
    check("no local reference left (String's OOM)", J.live_locals == 0);
  }
  check("Reports not asked for without String", J.tells == 0);
  J.globals = 0;
  J.described = 0;

  check("no Reports class answers 0", tell("hello", 5, "", 0, "", 0, 0, 0) == 0);
  check("thread attached once", J.attaches == 1 && J.attached);
  check("ClassNotFound described and cleared", J.described == 1 && !J.pending);
  check("no local reference left (no Reports)", J.live_locals == 0);
  J.have_reports = 1;
  // out of memory making Reports' global reference: 0, cleared, nothing kept, String's kept
  J.global_fail_at = 1;
  check("Reports' global reference OOM answers 0", tell("hello", 5, "", 0, "", 0, 0, 0) == 0);
  check("Reports' OOM cleared", !J.pending && J.described == 2);
  check("Reports not kept after its OOM", !reports_class && !reports_tell && J.live_globals == 2 && string_init);
  check("no local reference left (Reports' OOM)", J.live_locals == 0);
  J.answer = 1;
  check("Reports found on a later call", tell("hello", 5, "", 0, "", 0, 0, 0) == 1);
  check("attached only once", J.attaches == 1);

  // borrowed slices of bigger buffers: exactly `len` bytes each, CJK and emoji whole, NULL as ""
  const char what_buf[] = "signed_inXYZ";
  const char acct_buf[] = "林@example.com 🚀<not this>";
  int64_t acct_len = (int64_t)strlen("林@example.com 🚀");
  J.answer = 42;
  int64_t r = tell(what_buf, 9, acct_buf, acct_len, NULL, 5, 7, -3);
  check("answer passed back", r == 42);
  check("what is its 9 bytes", J.said_len[0] == 9 && !strcmp(J.said[0], "signed_in"));
  check("a is its bytes whole (CJK + 4-byte emoji)", J.said_len[1] == (size_t)acct_len &&
                                                         !memcmp(J.said[1], "林@example.com 🚀", (size_t)acct_len));
  check("NULL b is \"\"", J.said_len[2] == 0);
  check("n and m passed through", J.said_n == 7 && J.said_m == -3);
  check("no local reference left (tell)", J.live_locals == 0);

  // edges: zero and negative lengths are "", a slice ending at a NUL inside is cut by its length, not the NUL
  const char nul_buf[] = {'a', '\0', 'b'};
  tell("hang", 4, nul_buf, 3, "x", -1, 0, 0);
  check("bytes past a NUL are kept (the length decides)", J.said_len[1] == 3 && J.said[1][2] == 'b');
  check("negative length is \"\"", J.said_len[2] == 0);
  tell("hang", 0, "ignored", 0, "", 0, 0, 0);
  check("zero length is \"\"", J.said_len[0] == 0 && J.said_len[1] == 0);

  // a Java exception in tell: 0, cleared
  J.throw_in_tell = 1;
  int described = J.described;
  check("exception in tell answers 0", tell("bar_switch", 10, "{}", 2, "", 0, 0, 0) == 0);
  check("exception in tell cleared", !J.pending && J.described == described + 1);
  check("no local reference left (exception)", J.live_locals == 0);
  J.throw_in_tell = 0;

  test_pion_panic();
  check("no local reference left (panic)", J.live_locals == 0);

  test_java_detail();
  check("no local reference left (java detail)", J.live_locals == 0);

  check("globals: String, \"UTF-8\", Reports", J.globals == 3 && J.live_globals == 3);
  if (!bad) printf("stillfail_reports_android_test: ok (%d tells)\n", J.tells);
  return bad;
}
