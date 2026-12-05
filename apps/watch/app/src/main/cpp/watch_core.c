// The still.fail client core on the watch (apps/watch, README.md): the engine in client/hermes-host/engine (its
// C API engine.h, built for the watch's ABI as libstillfail_hermes.so by scripts/native.sh), the core's bytecode its
// watch entry (client/hermes-host/core/watch-hermes.ts), under fail.still.watch.Core. As
// client/hermes-host/android_core.c binds it for the main Android app, smaller: one core, one client (the watch's UI),
// and what the core says handed to Java (Core.said) on the core's thread, attached to the VM as Hermes needs. The calls
// only an app answers (`secure.*`: a locked workspace, the vault; `listen.*`, `picked.*`, `kept.*`) are refused: the
// watch has none of them yet.
#include <jni.h>
#include <android/log.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "engine.h"

#define LOG(...) __android_log_print(ANDROID_LOG_INFO, "sfcore", __VA_ARGS__)

static JavaVM *vm;
static jclass core_class;
static jmethodID said_method;
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static sf_engine *engine;

JNIEXPORT jint JNI_OnLoad(JavaVM *v, void *reserved) {
  (void)reserved;
  vm = v;
  return JNI_VERSION_1_6;
}

static JNIEnv *env_here(void) {
  JNIEnv *env = NULL;
  if ((*vm)->GetEnv(vm, (void **)&env, JNI_VERSION_1_6) == JNI_OK) return env;
  if ((*vm)->AttachCurrentThread(vm, &env, NULL) != JNI_OK) return NULL;
  return env;
}

/// The core's thread, attached for the core's life: Hermes answers normalize, Intl and the rest in Java on it.
static void on_thread(void *ctx) {
  (void)ctx;
  env_here();
}

/// What the core says: its JSON and optional binary bytes (e.g. `station.file` images) handed to Core.said.
static void on_say(void *ctx, const char *json, size_t len, const uint8_t *bytes, size_t blen) {
  (void)ctx;
  JNIEnv *env = env_here();
  if (env == NULL) return;
  jbyteArray array = (*env)->NewByteArray(env, (jsize)len);
  if (array == NULL) return;
  (*env)->SetByteArrayRegion(env, array, 0, (jsize)len, (const jbyte *)json);
  jbyteArray bin = NULL;
  if (bytes != NULL && blen > 0) {
    bin = (*env)->NewByteArray(env, (jsize)blen);
    if (bin != NULL) {
      (*env)->SetByteArrayRegion(env, bin, 0, (jsize)blen, (const jbyte *)bytes);
    } else if ((*env)->ExceptionCheck(env)) {
      (*env)->ExceptionClear(env);
    }
  }
  (*env)->CallStaticVoidMethod(env, core_class, said_method, array, bin);
  if ((*env)->ExceptionCheck(env)) {
    (*env)->ExceptionDescribe(env);
    (*env)->ExceptionClear(env);
  }
  if (bin != NULL) (*env)->DeleteLocalRef(env, bin);
  (*env)->DeleteLocalRef(env, array);
}

static void on_app_call(void *ctx, uint64_t id, const char *op, const char *json, size_t len, const uint8_t *bytes, size_t blen) {
  (void)ctx;
  (void)json;
  (void)len;
  (void)bytes;
  (void)blen;
  char why[160];
  int n = snprintf(why, sizeof why, "%s: not on the watch", op);
  pthread_mutex_lock(&lock);
  if (engine != NULL) sf_engine_complete(engine, id, NULL, 0, why, (size_t)n, NULL, 0);
  pthread_mutex_unlock(&lock);
}

static void on_log(void *ctx, int level, const char *text, size_t len) {
  (void)ctx;
  int priority = level >= 3 ? ANDROID_LOG_ERROR : level == 2 ? ANDROID_LOG_WARN : level == 1 ? ANDROID_LOG_INFO : ANDROID_LOG_DEBUG;
  __android_log_print(priority, "sfcore", "%.*s", (int)len, text);
}

/// Starts the core once: its bytecode, its files' directory, still.fail cloud and its channel. False if it did not start.
JNIEXPORT jboolean JNICALL Java_fail_still_watch_Core_start(JNIEnv *env, jclass cls, jbyteArray script, jstring dir, jstring cloud, jboolean beta) {
  pthread_mutex_lock(&lock);
  if (engine != NULL) {
    pthread_mutex_unlock(&lock);
    return JNI_TRUE;
  }
  core_class = (*env)->NewGlobalRef(env, cls);
  said_method = (*env)->GetStaticMethodID(env, cls, "said", "([B[B)V");
  jsize size = (*env)->GetArrayLength(env, script);
  jbyte *code = (*env)->GetByteArrayElements(env, script, NULL);
  const char *data_dir = (*env)->GetStringUTFChars(env, dir, NULL);
  const char *origin = (*env)->GetStringUTFChars(env, cloud, NULL);
  static sf_engine_host host;
  host.ctx = NULL;
  host.say = on_say;
  host.app_call = on_app_call;
  host.log = on_log;
  host.thread = on_thread;
  host.app_sync = NULL;
  host.shell = NULL;
  engine = sf_engine_start((const uint8_t *)code, (size_t)size, "core.hbc", data_dir, origin, beta ? 1 : 0, "android", &host);
  LOG("core %s (%d bytes of bytecode)", engine != NULL ? "started" : "did not start", (int)size);
  (*env)->ReleaseStringUTFChars(env, cloud, origin);
  (*env)->ReleaseStringUTFChars(env, dir, data_dir);
  (*env)->ReleaseByteArrayElements(env, script, code, JNI_ABORT);
  jboolean started = engine != NULL ? JNI_TRUE : JNI_FALSE;
  pthread_mutex_unlock(&lock);
  return started;
}

/// What the watch's UI says to the core: one message of the protocol (client/core-ts/src/protocol.ts), UTF-8 JSON.
JNIEXPORT void JNICALL Java_fail_still_watch_Core_send(JNIEnv *env, jclass cls, jbyteArray json) {
  (void)cls;
  jsize len = (*env)->GetArrayLength(env, json);
  jbyte *bytes = (*env)->GetByteArrayElements(env, json, NULL);
  pthread_mutex_lock(&lock);
  if (engine != NULL) sf_engine_receive(engine, (const char *)bytes, (size_t)len, NULL, 0);
  pthread_mutex_unlock(&lock);
  (*env)->ReleaseByteArrayElements(env, json, bytes, JNI_ABORT);
}
