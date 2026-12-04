/* Fake-JavaVM unit tests for stillfail_host_android.c:
 * exercises CoreHost lookup, pion_core_secure_android_use binding, sf_shell_init_android DNS init,
 * CoreHost.dataDir() (including UTF-8 and MBUI_CORE_DATA override), exception hygiene, local-ref
 * cleanup, worker-thread attach/detach, and fail-closed paths without an Android device.
 *
 * Build & run (Linux / macOS, same flags as stillfail_reports_android_test.c):
 *   cc -std=c11 -Wall -Wextra -Werror -fsanitize=address,undefined \
 *     -I"$JAVA_HOME/include" -I"$JAVA_HOME/include/linux" \
 *     pion/app/packages/stillfail_host/native/stillfail_host_android_test.c -lpthread -o /tmp/host_android_test
 *   /tmp/host_android_test */

#define _GNU_SOURCE
#define STILLFAIL_HOST_ANDROID_TEST
#define STILLFAIL_HOST_ANDROID_SHELL_INIT_LOOKUP

#include <assert.h>
#include <jni.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

typedef void (*host_shell_init_android_fn)(void *jvm, void *context);

static host_shell_init_android_fn g_fake_shell_lookup_fn = NULL;
static host_shell_init_android_fn host_android_lookup_shell_init(void **out_handle) {
  *out_handle = NULL;
  return g_fake_shell_lookup_fn;
}

#include "stillfail_host_android.c"

/* ---------- Fake JNI state ---------- */

typedef enum {
  FK_CLS_CORE_HOST = 1,
  FK_CLS_STRING,
  FK_OBJ_CONTEXT,
  FK_OBJ_STRING,
  FK_OBJ_BYTES,
} fake_kind_t;

typedef struct {
  fake_kind_t kind;
  int is_global;
  char *bytes;
  size_t len;
} fake_obj_t;

static struct JNIInvokeInterface_ g_vm_fns;
static JavaVM g_fake_vm = &g_vm_fns;
static struct JNINativeInterface_ g_env_fns;
static JNIEnv g_fake_env = &g_env_fns;

static int g_vm_present = 1;
static int g_thread_detached = 0;
static int g_attach_calls = 0;
static int g_detach_calls = 0;

static int g_core_host_missing = 0;
static int g_data_dir_throw = 0;
static int g_context_throw = 0;
static int g_context_null = 0;
static const char *g_data_dir_val = NULL;

static int g_exception_pending = 0;
static int g_exceptions_cleared = 0;
static int g_live_locals = 0;
static int g_live_globals = 0;

static int g_data_dir_calls = 0;
static int g_context_calls = 0;
static int g_secure_use_calls = 0;
static jclass g_secure_use_cls = NULL;
static int g_secure_use_return = 1;

static int g_shell_init_calls = 0;
static void *g_shell_init_vm = NULL;
static jobject g_shell_init_ctx = NULL;

static int g_mid_data_dir_tag;
static int g_mid_context_tag;
static int g_mid_get_bytes_tag;

static fake_obj_t *fk_alloc(fake_kind_t kind, int is_global, const char *bytes, size_t len) {
  fake_obj_t *o = (fake_obj_t *)calloc(1, sizeof(*o));
  assert(o != NULL);
  o->kind = kind;
  o->is_global = is_global;
  if (bytes) {
    o->bytes = (char *)malloc(len + 1);
    assert(o->bytes != NULL);
    memcpy(o->bytes, bytes, len);
    o->bytes[len] = '\0';
    o->len = len;
  }
  if (is_global) {
    g_live_globals++;
  } else {
    g_live_locals++;
  }
  return o;
}

static void fk_free(fake_obj_t *o) {
  if (!o) return;
  if (o->is_global) {
    assert(g_live_globals > 0);
    g_live_globals--;
  } else {
    assert(g_live_locals > 0);
    g_live_locals--;
  }
  free(o->bytes);
  free(o);
}

JavaVM *mb_android_vm(void) {
  return g_vm_present ? &g_fake_vm : NULL;
}

int32_t pion_core_secure_android_use(JNIEnv *env, jclass core_host) {
  assert(env == &g_fake_env);
  assert(core_host != NULL);
  fake_obj_t *o = (fake_obj_t *)core_host;
  assert(o->kind == FK_CLS_CORE_HOST);
  g_secure_use_calls++;
  g_secure_use_cls = core_host;
  return g_secure_use_return;
}

static void fake_shell_init_android(void *jvm, void *context) {
  g_shell_init_calls++;
  g_shell_init_vm = jvm;
  g_shell_init_ctx = (jobject)context;
  assert(context != NULL);
  fake_obj_t *o = (fake_obj_t *)context;
  assert(o->kind == FK_OBJ_CONTEXT);
  assert(o->is_global == 1);
}

/* ---------- Fake JavaVM callbacks ---------- */

static jint JNICALL fk_get_env(JavaVM *vm, void **penv, jint version) {
  (void)vm;
  assert(version == JNI_VERSION_1_6);
  if (g_thread_detached) {
    *penv = NULL;
    return JNI_EDETACHED;
  }
  *penv = &g_fake_env;
  return JNI_OK;
}

static jint JNICALL fk_attach(JavaVM *vm, void **penv, void *args) {
  (void)vm;
  (void)args;
  g_attach_calls++;
  g_thread_detached = 0;
  *penv = &g_fake_env;
  return JNI_OK;
}

static jint JNICALL fk_detach(JavaVM *vm) {
  (void)vm;
  g_detach_calls++;
  return JNI_OK;
}

/* ---------- Fake JNIEnv callbacks ---------- */

static jboolean JNICALL fk_exc_check(JNIEnv *env) {
  (void)env;
  return g_exception_pending ? JNI_TRUE : JNI_FALSE;
}

static void JNICALL fk_exc_describe(JNIEnv *env) {
  (void)env;
}

static void JNICALL fk_exc_clear(JNIEnv *env) {
  (void)env;
  if (g_exception_pending) {
    g_exception_pending = 0;
    g_exceptions_cleared++;
  }
}

static jclass JNICALL fk_find_class(JNIEnv *env, const char *name) {
  (void)env;
  assert(!g_exception_pending);
  if (strcmp(name, "dev/mbui/CoreHost") == 0) {
    if (g_core_host_missing) {
      g_exception_pending = 1;
      return NULL;
    }
    return (jclass)fk_alloc(FK_CLS_CORE_HOST, 0, NULL, 0);
  }
  if (strcmp(name, "java/lang/String") == 0) {
    return (jclass)fk_alloc(FK_CLS_STRING, 0, NULL, 0);
  }
  g_exception_pending = 1;
  return NULL;
}

static jmethodID JNICALL fk_get_static_mid(JNIEnv *env, jclass cls, const char *name, const char *sig) {
  (void)env;
  assert(!g_exception_pending);
  fake_obj_t *c = (fake_obj_t *)cls;
  assert(c && c->kind == FK_CLS_CORE_HOST);
  if (strcmp(name, "dataDir") == 0 && strcmp(sig, "()Ljava/lang/String;") == 0) {
    return (jmethodID)&g_mid_data_dir_tag;
  }
  if (strcmp(name, "context") == 0 && strcmp(sig, "()Landroid/content/Context;") == 0) {
    return (jmethodID)&g_mid_context_tag;
  }
  g_exception_pending = 1;
  return NULL;
}

static jmethodID JNICALL fk_get_mid(JNIEnv *env, jclass cls, const char *name, const char *sig) {
  (void)env;
  assert(!g_exception_pending);
  fake_obj_t *c = (fake_obj_t *)cls;
  assert(c && c->kind == FK_CLS_STRING);
  if (strcmp(name, "getBytes") == 0 && strcmp(sig, "(Ljava/lang/String;)[B") == 0) {
    return (jmethodID)&g_mid_get_bytes_tag;
  }
  g_exception_pending = 1;
  return NULL;
}

static jstring JNICALL fk_new_string_utf(JNIEnv *env, const char *utf) {
  (void)env;
  assert(!g_exception_pending);
  return (jstring)fk_alloc(FK_OBJ_STRING, 0, utf, strlen(utf));
}

static jobject JNICALL fk_new_global_ref(JNIEnv *env, jobject obj) {
  (void)env;
  assert(obj != NULL);
  fake_obj_t *src = (fake_obj_t *)obj;
  return (jobject)fk_alloc(src->kind, 1, src->bytes, src->len);
}

static void JNICALL fk_delete_global_ref(JNIEnv *env, jobject obj) {
  (void)env;
  if (!obj) return;
  fake_obj_t *o = (fake_obj_t *)obj;
  assert(o->is_global == 1);
  fk_free(o);
}

static void JNICALL fk_delete_local_ref(JNIEnv *env, jobject obj) {
  (void)env;
  if (!obj) return;
  fake_obj_t *o = (fake_obj_t *)obj;
  assert(o->is_global == 0);
  fk_free(o);
}

static jobject JNICALL fk_call_static_obj(JNIEnv *env, jclass cls, jmethodID mid, ...) {
  (void)env;
  assert(!g_exception_pending);
  fake_obj_t *c = (fake_obj_t *)cls;
  assert(c && c->kind == FK_CLS_CORE_HOST);
  if (mid == (jmethodID)&g_mid_data_dir_tag) {
    g_data_dir_calls++;
    if (g_data_dir_throw) {
      g_exception_pending = 1;
      return NULL;
    }
    if (!g_data_dir_val) return NULL;
    return (jobject)fk_alloc(FK_OBJ_STRING, 0, g_data_dir_val, strlen(g_data_dir_val));
  }
  if (mid == (jmethodID)&g_mid_context_tag) {
    g_context_calls++;
    if (g_context_throw) {
      g_exception_pending = 1;
      return NULL;
    }
    if (g_context_null) return NULL;
    return (jobject)fk_alloc(FK_OBJ_CONTEXT, 0, NULL, 0);
  }
  assert(0 && "unexpected static method");
  return NULL;
}

static jobject JNICALL fk_call_obj(JNIEnv *env, jobject obj, jmethodID mid, ...) {
  (void)env;
  assert(!g_exception_pending);
  assert(mid == (jmethodID)&g_mid_get_bytes_tag);
  fake_obj_t *s = (fake_obj_t *)obj;
  assert(s && s->kind == FK_OBJ_STRING);
  va_list ap;
  va_start(ap, mid);
  jstring charset = va_arg(ap, jstring);
  va_end(ap);
  fake_obj_t *cs = (fake_obj_t *)charset;
  assert(cs && cs->kind == FK_OBJ_STRING && strcmp(cs->bytes, "UTF-8") == 0);
  return (jobject)fk_alloc(FK_OBJ_BYTES, 0, s->bytes, s->len);
}

static jsize JNICALL fk_get_array_len(JNIEnv *env, jarray arr) {
  (void)env;
  fake_obj_t *b = (fake_obj_t *)arr;
  assert(b && b->kind == FK_OBJ_BYTES);
  return (jsize)b->len;
}

static void JNICALL fk_get_byte_region(JNIEnv *env, jbyteArray arr, jsize start, jsize len, jbyte *buf) {
  (void)env;
  fake_obj_t *b = (fake_obj_t *)arr;
  assert(b && b->kind == FK_OBJ_BYTES);
  assert(start >= 0 && len >= 0 && (size_t)(start + len) <= b->len);
  memcpy(buf, b->bytes + start, (size_t)len);
}

/* ---------- Test harness helpers ---------- */

static void reset_all(void) {
  stillfail_host_android_test_reset(&g_fake_env);
  if (g_shell_init_ctx) {
    fk_delete_global_ref(&g_fake_env, g_shell_init_ctx);
    g_shell_init_ctx = NULL;
  }
  assert(g_live_locals == 0);
  assert(g_live_globals == 0);

  g_vm_present = 1;
  g_thread_detached = 0;
  g_attach_calls = 0;
  g_detach_calls = 0;
  g_core_host_missing = 0;
  g_data_dir_throw = 0;
  g_context_throw = 0;
  g_context_null = 0;
  g_data_dir_val = NULL;
  g_exception_pending = 0;
  g_exceptions_cleared = 0;
  g_data_dir_calls = 0;
  g_context_calls = 0;
  g_secure_use_calls = 0;
  g_secure_use_cls = NULL;
  g_secure_use_return = 1;
  g_shell_init_calls = 0;
  g_shell_init_vm = NULL;
  g_fake_shell_lookup_fn = fake_shell_init_android;
  unsetenv("MBUI_CORE_DATA");
}

static int dir_exists(const char *path) {
  struct stat st;
  return stat(path, &st) == 0 && S_ISDIR(st.st_mode);
}

static void *worker_thread_fn(void *arg) {
  (void)arg;
  g_thread_detached = 1;
  const char *d = stillfail_host_android_data_dir();
  assert(d != NULL && strcmp(d, g_data_dir_val) == 0);
  assert(g_live_locals == 0);
  return NULL;
}

int main(void) {
  g_vm_fns.GetEnv = fk_get_env;
  g_vm_fns.AttachCurrentThread = fk_attach;
  g_vm_fns.DetachCurrentThread = fk_detach;

  g_env_fns.ExceptionCheck = fk_exc_check;
  g_env_fns.ExceptionDescribe = fk_exc_describe;
  g_env_fns.ExceptionClear = fk_exc_clear;
  g_env_fns.FindClass = fk_find_class;
  g_env_fns.GetStaticMethodID = fk_get_static_mid;
  g_env_fns.GetMethodID = fk_get_mid;
  g_env_fns.NewStringUTF = fk_new_string_utf;
  g_env_fns.NewGlobalRef = fk_new_global_ref;
  g_env_fns.DeleteGlobalRef = fk_delete_global_ref;
  g_env_fns.DeleteLocalRef = fk_delete_local_ref;
  g_env_fns.CallStaticObjectMethod = fk_call_static_obj;
  g_env_fns.CallObjectMethod = fk_call_obj;
  g_env_fns.GetArrayLength = fk_get_array_len;
  g_env_fns.GetByteArrayRegion = fk_get_byte_region;

  char base_tpl[] = "/tmp/stillfail-host-android-test-XXXXXX";
  char *base = mkdtemp(base_tpl);
  assert(base != NULL);

  /* 1. Happy path: init binds CoreHost + secure + shell DNS once; data_dir returns UTF-8 path and caches it. */
  reset_all();
  char dir1[512];
  snprintf(dir1, sizeof(dir1), "%s/用户数据/core", base);
  g_data_dir_val = dir1;

  stillfail_host_android_init();
  assert(g_secure_use_calls == 1);
  assert(g_secure_use_cls == g_host_core_cls);
  assert(g_shell_init_calls == 1);
  assert(g_shell_init_vm == &g_fake_vm);
  assert(g_shell_init_ctx != NULL);
  assert(g_live_locals == 0);

  /* Idempotent second init does not re-bind secure or re-init shell. */
  stillfail_host_android_init();
  assert(g_secure_use_calls == 1);
  assert(g_shell_init_calls == 1);
  assert(g_context_calls == 1);
  assert(g_live_locals == 0);

  const char *d1 = stillfail_host_android_data_dir();
  assert(d1 != NULL && strcmp(d1, dir1) == 0);
  assert(dir_exists(dir1));
  assert(g_data_dir_calls == 1);
  assert(g_live_locals == 0);

  /* Cached on subsequent call. */
  const char *d1_again = stillfail_host_android_data_dir();
  assert(d1_again == d1);
  assert(g_data_dir_calls == 1);

  /* 2. MBUI_CORE_DATA overrides CoreHost.dataDir() and works even without a JVM. */
  reset_all();
  g_vm_present = 0;
  char dir2[512];
  snprintf(dir2, sizeof(dir2), "%s/env-override/core", base);
  assert(setenv("MBUI_CORE_DATA", dir2, 1) == 0);
  const char *d2 = stillfail_host_android_data_dir();
  assert(d2 != NULL && strcmp(d2, dir2) == 0);
  assert(dir_exists(dir2));
  assert(g_data_dir_calls == 0);

  /* 3. CoreHost.dataDir() throws: exception cleared, returns NULL (fail-closed), retries later. */
  reset_all();
  g_data_dir_throw = 1;
  assert(stillfail_host_android_data_dir() == NULL);
  assert(g_exceptions_cleared == 1);
  assert(g_live_locals == 0);

  char dir3[512];
  snprintf(dir3, sizeof(dir3), "%s/retry/core", base);
  g_data_dir_throw = 0;
  g_data_dir_val = dir3;
  const char *d3 = stillfail_host_android_data_dir();
  assert(d3 != NULL && strcmp(d3, dir3) == 0);
  assert(dir_exists(dir3));
  assert(g_live_locals == 0);

  /* 4. CoreHost.dataDir() returns NULL or empty string: fail-closed. */
  reset_all();
  g_data_dir_val = NULL;
  assert(stillfail_host_android_data_dir() == NULL);
  g_data_dir_val = "";
  assert(stillfail_host_android_data_dir() == NULL);
  assert(g_live_locals == 0);

  /* 5. Missing dev.mbui.CoreHost: clears exception, no crash, fail-closed. */
  reset_all();
  g_core_host_missing = 1;
  stillfail_host_android_init();
  assert(g_exceptions_cleared == 1);
  assert(g_secure_use_calls == 0);
  assert(g_shell_init_calls == 0);
  assert(stillfail_host_android_data_dir() == NULL);
  assert(g_exceptions_cleared == 2);
  assert(g_live_locals == 0);

  /* 6. CoreHost.context() returns NULL or throws: secure + dataDir still succeed. */
  reset_all();
  g_context_throw = 1;
  char dir6[512];
  snprintf(dir6, sizeof(dir6), "%s/ctx-throw/core", base);
  g_data_dir_val = dir6;
  stillfail_host_android_init();
  assert(g_exceptions_cleared == 1);
  assert(g_secure_use_calls == 1);
  assert(g_shell_init_calls == 0);
  assert(strcmp(stillfail_host_android_data_dir(), dir6) == 0);
  assert(g_live_locals == 0);

  reset_all();
  g_context_null = 1;
  stillfail_host_android_init();
  assert(g_secure_use_calls == 1);
  assert(g_shell_init_calls == 0);
  assert(g_live_locals == 0);

  /* 7. Missing sf_shell_init_android symbol (e.g. stub link): local Context deleted cleanly. */
  reset_all();
  g_fake_shell_lookup_fn = NULL;
  stillfail_host_android_init();
  assert(g_secure_use_calls == 1);
  assert(g_context_calls == 1);
  assert(g_shell_init_calls == 0);
  assert(g_live_locals == 0);

  /* 8. No JavaVM: init is a safe no-op, data_dir fails closed. */
  reset_all();
  g_vm_present = 0;
  stillfail_host_android_init();
  assert(stillfail_host_android_data_dir() == NULL);
  assert(g_secure_use_calls == 0);
  assert(g_shell_init_calls == 0);

  /* 9. Detached worker thread attaches via AttachCurrentThread and detaches on exit. */
  reset_all();
  char dir9[512];
  snprintf(dir9, sizeof(dir9), "%s/worker/core", base);
  g_data_dir_val = dir9;
  pthread_t th;
  assert(pthread_create(&th, NULL, worker_thread_fn, NULL) == 0);
  assert(pthread_join(th, NULL) == 0);
  assert(g_attach_calls == 1);
  assert(g_detach_calls == 1);
  assert(dir_exists(dir9));

  reset_all();
  /* Clean up temporary directories. */
  char rm_cmd[600];
  snprintf(rm_cmd, sizeof(rm_cmd), "rm -rf '%s'", base);
  (void)system(rm_cmd);

  printf("stillfail_host_android_test: all 9 cases passed\n");
  return 0;
}
