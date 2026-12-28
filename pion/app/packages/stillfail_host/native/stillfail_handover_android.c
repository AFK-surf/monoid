/* Going on in monoid with still.fail's account, on Android: handover_calls_utf8.h's calls handed to
 * `dev.mbui.Handover` (its `can` and `tell`), and what it says posted on the `handover` channel (`Handover.said`).
 * `Handover` is found from the thread the app's calls come on (the app's, whose class loader has the app's classes),
 * once, and kept. A text goes either way as its UTF-8 bytes, never JNI's modified UTF-8.
 * Compiled only for Android (`packages/stillfail_host/pion.toml` `[link.android]`). */

#include <jni.h>
#include <pthread.h>
#include <stdint.h>
#include <string.h>

#include "handover_calls_utf8.h"

extern JavaVM *mb_android_vm(void);
extern void mb_post(const char *channel, const char *json, size_t len, const uint8_t *bytes, size_t blen);

static pthread_mutex_t g_handover_lock = PTHREAD_MUTEX_INITIALIZER;
static jclass g_handover_cls;
static jmethodID g_handover_can;
static jmethodID g_handover_tell;

static JNIEnv *sf_handover_env(void) {
  JavaVM *vm = mb_android_vm();
  if (!vm) return NULL;
  JNIEnv *env = NULL;
  if ((*vm)->GetEnv(vm, (void **)&env, JNI_VERSION_1_6) == JNI_OK) return env;
  if ((*vm)->AttachCurrentThread(vm, (void *)&env, NULL) != JNI_OK) return NULL;
  return env;
}

static int sf_handover_cleared(JNIEnv *env) {
  if (!(*env)->ExceptionCheck(env)) return 0;
  (*env)->ExceptionClear(env);
  return 1;
}

/* Handover found and kept; NULL where it cannot be (its calls then answer nothing) */
static jclass sf_handover_bind(JNIEnv *env) {
  if (!env) return NULL;
  pthread_mutex_lock(&g_handover_lock);
  if (!g_handover_cls) {
    jclass local = (*env)->FindClass(env, "dev/mbui/Handover");
    if (!sf_handover_cleared(env) && local) {
      jmethodID can = (*env)->GetStaticMethodID(env, local, "can", "()Z");
      jmethodID tell = can ? (*env)->GetStaticMethodID(env, local, "tell", "([B[B)V") : NULL;
      if (!sf_handover_cleared(env) && tell) {
        g_handover_cls = (jclass)(*env)->NewGlobalRef(env, local);
        g_handover_can = can;
        g_handover_tell = tell;
      }
      (*env)->DeleteLocalRef(env, local);
    }
  }
  jclass have = g_handover_cls;
  pthread_mutex_unlock(&g_handover_lock);
  return have;
}

static jbyteArray sf_handover_bytes(JNIEnv *env, const char *s, size_t n) {
  if (n > INT32_MAX) return NULL;
  jbyteArray out = (*env)->NewByteArray(env, (jsize)n);
  if (sf_handover_cleared(env) || !out) return NULL;
  if (n) (*env)->SetByteArrayRegion(env, out, 0, (jsize)n, (const jbyte *)s);
  return out;
}

int sf_handover_said_utf8(const char *name, size_t name_len, invar_utf8_sink_fn reply, void *reply_ctx) {
  if (!sf_handover_name(name, name_len)) return 0;
  if (!sf_speech_name_is(name, name_len, "handover.can")) return 1;
  JNIEnv *env = sf_handover_env();
  jclass cls = sf_handover_bind(env);
  if (!cls) return 1;
  jboolean can = (*env)->CallStaticBooleanMethod(env, cls, g_handover_can);
  if (!sf_handover_cleared(env) && can) reply(reply_ctx, "1", 1);
  return 1;
}

int sf_handover_tell_utf8(const char *name, size_t name_len, const char *arg, size_t arg_len) {
  if (!sf_handover_name(name, name_len)) return 0;
  JNIEnv *env = sf_handover_env();
  jclass cls = sf_handover_bind(env);
  if (!cls) return 1;
  jbyteArray n = sf_handover_bytes(env, name, name_len);
  jbyteArray a = n ? sf_handover_bytes(env, arg, arg ? arg_len : 0) : NULL;
  if (a) {
    (*env)->CallStaticVoidMethod(env, cls, g_handover_tell, n, a);
    (void)sf_handover_cleared(env);
    (*env)->DeleteLocalRef(env, a);
  }
  if (n) (*env)->DeleteLocalRef(env, n);
  return 1;
}

/* What Handover says (any thread): posted on the `handover` channel. */
JNIEXPORT void JNICALL Java_dev_mbui_Handover_said(JNIEnv *env, jclass cls, jbyteArray json) {
  (void)cls;
  if (!json) return;
  jsize n = (*env)->GetArrayLength(env, json);
  jbyte *j = (*env)->GetByteArrayElements(env, json, NULL);
  if (!j) return;
  mb_post("handover", (const char *)j, (size_t)n, NULL, 0);
  (*env)->ReleaseByteArrayElements(env, json, j, JNI_ABORT);
}
