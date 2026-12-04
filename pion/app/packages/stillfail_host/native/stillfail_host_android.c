/* Android host glue for the pure-Pion client core (STILLFAIL_CORE=pion):
 *
 * - Resolves `dev.mbui.CoreHost` on the UI/GL thread (`stillfail_host_android_init`, called from
 *   `pion_stillfail_host_attach` before `mb_core_start` spawns the core worker thread). Finding `CoreHost`
 *   there also runs its static initializer (`MBUI_DEVICE_MODEL`, `MBUI_LOCALE`, `MBUI_DEVICE_NAME`) and lets us:
 *     1. Hand `CoreHost` to `core_secure_android.c` via `pion_core_secure_android_use(env, cls)` so the core's
 *        worker thread (whose system class loader cannot find app classes) can reach Keystore / BiometricPrompt.
 *     2. Initialize `libstillfail_shell.so`'s Android DNS resolver once via `sf_shell_init_android(vm, app_ctx)`
 *        with `CoreHost.context()` promoted to a process-lifetime global ref (matching `apps/mbui/src/host/android_core.c`).
 *        Resolved dynamically via `dlsym` so `check-native-host.sh`'s stub link does not need to export it.
 * - Supplies the core's writable data directory (`stillfail_host_android_data_dir`, called by
 *   `stillfail_host_data_dir`), honoring `MBUI_CORE_DATA` first and otherwise asking `CoreHost.dataDir()`
 *   (`<files>/core`, compatible with existing installs and `core_secure_android.c`). Fails closed (returns NULL)
 *   if unavailable rather than falling back to unwritable `/tmp/stillfail-core`.
 *
 * Compiled only for Android (`packages/stillfail_host/pion.toml` `[link.android]`) and by
 * `stillfail_host_android_test.c` against a fake JavaVM; never compiled for `STILLFAIL_CORE=ts`. */

#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif

#include <dlfcn.h>
#include <errno.h>
#include <jni.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

#ifdef __ANDROID__
#include <android/log.h>
#define HOST_ANDROID_LOGW(fmt, ...) __android_log_print(ANDROID_LOG_WARN, "StillFailCore", fmt, ##__VA_ARGS__)
#else
#define HOST_ANDROID_LOGW(fmt, ...) ((void)0)
#endif

/* Exported by invar's android_host.c (and stubbed by stillfail_host_android_test.c). */
extern JavaVM *mb_android_vm(void);

/* Exported by pion/client-core/packages/core_runtime/native/core_secure_android.c. */
extern int32_t pion_core_secure_android_use(JNIEnv *env, jclass core_host);

typedef void (*host_shell_init_android_fn)(void *jvm, void *context);

#ifndef STILLFAIL_HOST_ANDROID_SHELL_INIT_LOOKUP
static host_shell_init_android_fn host_android_lookup_shell_init(void **out_handle) {
  *out_handle = NULL;
  void *sym = dlsym(RTLD_DEFAULT, "sf_shell_init_android");
  if (!sym) {
    void *h = dlopen("libstillfail_shell.so", RTLD_LAZY | RTLD_NOLOAD);
    if (h) {
      sym = dlsym(h, "sf_shell_init_android");
      if (sym) {
        *out_handle = h;
      } else {
        dlclose(h);
      }
    }
  }
  host_shell_init_android_fn fn = NULL;
  if (sym) memcpy(&fn, &sym, sizeof(fn));
  return fn;
}
#endif

static pthread_mutex_t g_host_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_once_t g_host_detach_once = PTHREAD_ONCE_INIT;
static pthread_key_t g_host_detach_key;
static int g_host_detach_key_ok = 0;

static jclass g_host_core_cls = NULL;
static jmethodID g_host_data_dir_mid = NULL;
static jmethodID g_host_context_mid = NULL;
static jclass g_host_string_cls = NULL;
static jmethodID g_host_get_bytes_mid = NULL;
static jstring g_host_utf8_name = NULL;

static int g_host_secure_bound = 0;
static int g_host_shell_inited = 0;
static char *g_host_cached_dir = NULL;

static void host_android_detach_thread(void *vm_ptr) {
  JavaVM *vm = (JavaVM *)vm_ptr;
  if (vm) (*vm)->DetachCurrentThread(vm);
}

static void host_android_make_detach_key(void) {
  g_host_detach_key_ok = pthread_key_create(&g_host_detach_key, host_android_detach_thread) == 0;
}

static JNIEnv *host_android_env(JavaVM **out_vm) {
  JavaVM *vm = mb_android_vm();
  if (out_vm) *out_vm = vm;
  if (!vm) return NULL;
  JNIEnv *env = NULL;
  jint r = (*vm)->GetEnv(vm, (void **)&env, JNI_VERSION_1_6);
  if (r == JNI_OK && env) return env;
  if (r != JNI_EDETACHED) return NULL;
  if ((*vm)->AttachCurrentThread(vm, (void *)&env, NULL) != JNI_OK || !env) return NULL;
  pthread_once(&g_host_detach_once, host_android_make_detach_key);
  if (g_host_detach_key_ok) pthread_setspecific(g_host_detach_key, vm);
  return env;
}

static int host_android_cleared(JNIEnv *env) {
  if (!(*env)->ExceptionCheck(env)) return 0;
  (*env)->ExceptionDescribe(env);
  (*env)->ExceptionClear(env);
  return 1;
}

static jobject host_android_global(JNIEnv *env, jobject local) {
  if (!local) return NULL;
  jobject g = (*env)->NewGlobalRef(env, local);
  if (!g) host_android_cleared(env);
  (*env)->DeleteLocalRef(env, local);
  return g;
}

static int host_android_ensure_utf8_helpers(JNIEnv *env, jmethodID *out_mid, jstring *out_charset) {
  pthread_mutex_lock(&g_host_lock);
  if (g_host_get_bytes_mid && g_host_utf8_name) {
    *out_mid = g_host_get_bytes_mid;
    *out_charset = g_host_utf8_name;
    pthread_mutex_unlock(&g_host_lock);
    return 1;
  }
  pthread_mutex_unlock(&g_host_lock);

  jclass str_local = (*env)->FindClass(env, "java/lang/String");
  if (host_android_cleared(env) || !str_local) {
    if (str_local) (*env)->DeleteLocalRef(env, str_local);
    return 0;
  }
  jmethodID mid = (*env)->GetMethodID(env, str_local, "getBytes", "(Ljava/lang/String;)[B");
  if (host_android_cleared(env) || !mid) {
    (*env)->DeleteLocalRef(env, str_local);
    return 0;
  }
  jstring utf8_local = (*env)->NewStringUTF(env, "UTF-8");
  if (host_android_cleared(env) || !utf8_local) {
    if (utf8_local) (*env)->DeleteLocalRef(env, utf8_local);
    (*env)->DeleteLocalRef(env, str_local);
    return 0;
  }
  jclass str_global = (jclass)host_android_global(env, str_local);
  jstring utf8_global = (jstring)host_android_global(env, utf8_local);
  if (!str_global || !utf8_global) {
    if (str_global) (*env)->DeleteGlobalRef(env, str_global);
    if (utf8_global) (*env)->DeleteGlobalRef(env, utf8_global);
    return 0;
  }

  pthread_mutex_lock(&g_host_lock);
  if (g_host_get_bytes_mid && g_host_utf8_name) {
    *out_mid = g_host_get_bytes_mid;
    *out_charset = g_host_utf8_name;
    pthread_mutex_unlock(&g_host_lock);
    (*env)->DeleteGlobalRef(env, str_global);
    (*env)->DeleteGlobalRef(env, utf8_global);
    return 1;
  }
  g_host_string_cls = str_global;
  g_host_get_bytes_mid = mid;
  g_host_utf8_name = utf8_global;
  *out_mid = mid;
  *out_charset = utf8_global;
  pthread_mutex_unlock(&g_host_lock);
  return 1;
}

/* Convert a Java String to true UTF-8 (via String.getBytes("UTF-8"), avoiding Modified UTF-8). */
static char *host_android_utf8(JNIEnv *env, jstring s) {
  if (!s) return NULL;
  jmethodID get_bytes = NULL;
  jstring utf8 = NULL;
  if (!host_android_ensure_utf8_helpers(env, &get_bytes, &utf8)) return NULL;
  jbyteArray bytes = (jbyteArray)(*env)->CallObjectMethod(env, s, get_bytes, utf8);
  if (host_android_cleared(env) || !bytes) {
    if (bytes) (*env)->DeleteLocalRef(env, bytes);
    return NULL;
  }
  jsize n = (*env)->GetArrayLength(env, bytes);
  if (n < 0) {
    (*env)->DeleteLocalRef(env, bytes);
    return NULL;
  }
  char *out = (char *)malloc((size_t)n + 1);
  if (!out) {
    (*env)->DeleteLocalRef(env, bytes);
    return NULL;
  }
  if (n > 0) {
    (*env)->GetByteArrayRegion(env, bytes, 0, n, (jbyte *)out);
    if (host_android_cleared(env)) {
      free(out);
      (*env)->DeleteLocalRef(env, bytes);
      return NULL;
    }
  }
  out[n] = '\0';
  (*env)->DeleteLocalRef(env, bytes);
  return out;
}

static void host_android_mkdir_p(const char *path) {
  if (!path || !*path) return;
  size_t len = strlen(path);
  char *buf = (char *)malloc(len + 1);
  if (!buf) return;
  memcpy(buf, path, len + 1);
  for (char *p = buf + 1; *p; p++) {
    if (*p == '/') {
      *p = '\0';
      (void)mkdir(buf, 0700);
      *p = '/';
    }
  }
  (void)mkdir(buf, 0700);
  free(buf);
}

static jclass host_android_ensure_core_host(JNIEnv *env, jmethodID *out_data_dir, jmethodID *out_context) {
  pthread_mutex_lock(&g_host_lock);
  if (g_host_core_cls) {
    jclass cls = g_host_core_cls;
    if (out_data_dir) *out_data_dir = g_host_data_dir_mid;
    if (out_context) *out_context = g_host_context_mid;
    pthread_mutex_unlock(&g_host_lock);
    return cls;
  }
  pthread_mutex_unlock(&g_host_lock);

  jclass local_cls = (*env)->FindClass(env, "dev/mbui/CoreHost");
  if (host_android_cleared(env) || !local_cls) {
    if (local_cls) (*env)->DeleteLocalRef(env, local_cls);
    HOST_ANDROID_LOGW("dev.mbui.CoreHost not found");
    return NULL;
  }
  jmethodID data_dir_mid = (*env)->GetStaticMethodID(env, local_cls, "dataDir", "()Ljava/lang/String;");
  if (host_android_cleared(env)) data_dir_mid = NULL;
  jmethodID context_mid = (*env)->GetStaticMethodID(env, local_cls, "context", "()Landroid/content/Context;");
  if (host_android_cleared(env)) context_mid = NULL;

  jclass global_cls = (jclass)host_android_global(env, local_cls);
  if (!global_cls) return NULL;

  pthread_mutex_lock(&g_host_lock);
  if (g_host_core_cls) {
    jclass existing = g_host_core_cls;
    if (out_data_dir) *out_data_dir = g_host_data_dir_mid;
    if (out_context) *out_context = g_host_context_mid;
    pthread_mutex_unlock(&g_host_lock);
    (*env)->DeleteGlobalRef(env, global_cls);
    return existing;
  }
  g_host_core_cls = global_cls;
  g_host_data_dir_mid = data_dir_mid;
  g_host_context_mid = context_mid;
  if (out_data_dir) *out_data_dir = data_dir_mid;
  if (out_context) *out_context = context_mid;
  pthread_mutex_unlock(&g_host_lock);
  return global_cls;
}

static void host_android_init_shell(JNIEnv *env, JavaVM *vm, jclass core_cls, jmethodID context_mid) {
  pthread_mutex_lock(&g_host_lock);
  int done = g_host_shell_inited;
  pthread_mutex_unlock(&g_host_lock);
  if (done || !context_mid) return;

  jobject local_ctx = (*env)->CallStaticObjectMethod(env, core_cls, context_mid);
  if (host_android_cleared(env) || !local_ctx) {
    if (local_ctx) (*env)->DeleteLocalRef(env, local_ctx);
    return;
  }

  void *dl_handle = NULL;
  host_shell_init_android_fn init_fn = host_android_lookup_shell_init(&dl_handle);
  if (!init_fn) {
    (*env)->DeleteLocalRef(env, local_ctx);
    return;
  }

  jobject global_ctx = host_android_global(env, local_ctx);
  if (!global_ctx) {
    if (dl_handle) dlclose(dl_handle);
    return;
  }

  /* Guard against two threads racing into sf_shell_init_android. */
  pthread_mutex_lock(&g_host_lock);
  if (g_host_shell_inited) {
    pthread_mutex_unlock(&g_host_lock);
    (*env)->DeleteGlobalRef(env, global_ctx);
    if (dl_handle) dlclose(dl_handle);
    return;
  }
  g_host_shell_inited = 1;
  pthread_mutex_unlock(&g_host_lock);

  /* libstillfail_shell.so retains the global Context reference for the process lifetime. */
  init_fn((void *)vm, (void *)global_ctx);
  if (dl_handle) dlclose(dl_handle);
}

void stillfail_host_android_init(void) {
  JavaVM *vm = NULL;
  JNIEnv *env = host_android_env(&vm);
  if (!env || !vm) return;

  jmethodID context_mid = NULL;
  jclass core_cls = host_android_ensure_core_host(env, NULL, &context_mid);
  if (!core_cls) return;

  pthread_mutex_lock(&g_host_lock);
  int secure_bound = g_host_secure_bound;
  pthread_mutex_unlock(&g_host_lock);
  if (!secure_bound) {
    if (pion_core_secure_android_use(env, core_cls)) {
      pthread_mutex_lock(&g_host_lock);
      g_host_secure_bound = 1;
      pthread_mutex_unlock(&g_host_lock);
    }
  }

  host_android_init_shell(env, vm, core_cls, context_mid);
}

static const char *host_android_cache_dir(char *dir) {
  host_android_mkdir_p(dir);
  pthread_mutex_lock(&g_host_lock);
  if (g_host_cached_dir) {
    const char *existing = g_host_cached_dir;
    pthread_mutex_unlock(&g_host_lock);
    free(dir);
    return existing;
  }
  g_host_cached_dir = dir;
  pthread_mutex_unlock(&g_host_lock);
  return dir;
}

const char *stillfail_host_android_data_dir(void) {
  pthread_mutex_lock(&g_host_lock);
  if (g_host_cached_dir) {
    const char *cached = g_host_cached_dir;
    pthread_mutex_unlock(&g_host_lock);
    return cached;
  }
  pthread_mutex_unlock(&g_host_lock);

  const char *env_dir = getenv("MBUI_CORE_DATA");
  if (env_dir && *env_dir) {
    char *copy = strdup(env_dir);
    if (!copy) return NULL;
    return host_android_cache_dir(copy);
  }

  JavaVM *vm = NULL;
  JNIEnv *env = host_android_env(&vm);
  if (!env || !vm) return NULL;

  jmethodID data_dir_mid = NULL;
  jclass core_cls = host_android_ensure_core_host(env, &data_dir_mid, NULL);
  if (!core_cls || !data_dir_mid) return NULL;

  jstring s = (jstring)(*env)->CallStaticObjectMethod(env, core_cls, data_dir_mid);
  if (host_android_cleared(env) || !s) {
    if (s) (*env)->DeleteLocalRef(env, s);
    return NULL;
  }
  char *path = host_android_utf8(env, s);
  (*env)->DeleteLocalRef(env, s);
  if (!path || !*path) {
    free(path);
    return NULL;
  }
  return host_android_cache_dir(path);
}

#ifdef STILLFAIL_HOST_ANDROID_TEST
static void stillfail_host_android_test_reset(JNIEnv *env) {
  pthread_mutex_lock(&g_host_lock);
  if (env) {
    if (g_host_core_cls) (*env)->DeleteGlobalRef(env, g_host_core_cls);
    if (g_host_string_cls) (*env)->DeleteGlobalRef(env, g_host_string_cls);
    if (g_host_utf8_name) (*env)->DeleteGlobalRef(env, g_host_utf8_name);
  }
  g_host_core_cls = NULL;
  g_host_data_dir_mid = NULL;
  g_host_context_mid = NULL;
  g_host_string_cls = NULL;
  g_host_get_bytes_mid = NULL;
  g_host_utf8_name = NULL;
  g_host_secure_bound = 0;
  g_host_shell_inited = 0;
  free(g_host_cached_dir);
  g_host_cached_dir = NULL;
  pthread_mutex_unlock(&g_host_lock);
}
#endif
