/* The app's icon on Android: app_icon_calls_utf8.h's calls handed to `dev.mbui.AppIcons` (its `state`, `set`), and
 * what it made of a change posted on the `app_icon` channel as it says it (`AppIcons.said`). `AppIcons` is found from
 * the thread the app's calls come on (the app's, whose class loader has the app's classes), once, and kept. Compiled
 * only for Android (`packages/stillfail_host/pion.toml` `[link.android]`). */

#include <jni.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "app_icon_calls_utf8.h"

extern JavaVM *mb_android_vm(void);
extern void mb_post(const char *channel, const char *json, size_t len, const uint8_t *bytes, size_t blen);

static pthread_mutex_t g_icon_lock = PTHREAD_MUTEX_INITIALIZER;
static jclass g_icon_cls;
static jmethodID g_icon_state;
static jmethodID g_icon_set;

static JNIEnv *sf_icon_env(void) {
  JavaVM *vm = mb_android_vm();
  if (!vm) return NULL;
  JNIEnv *env = NULL;
  if ((*vm)->GetEnv(vm, (void **)&env, JNI_VERSION_1_6) == JNI_OK) return env;
  if ((*vm)->AttachCurrentThread(vm, (void *)&env, NULL) != JNI_OK) return NULL;
  return env;
}

static int sf_icon_cleared(JNIEnv *env) {
  if ((*env)->ExceptionCheck(env)) {
    (*env)->ExceptionClear(env);
    return 1;
  }
  return 0;
}

/* AppIcons found and kept; NULL where it cannot be (its calls then answer nothing) */
static jclass sf_icon_bind(JNIEnv *env) {
  /* (no environment to call it in: none, bound before or not) */
  if (!env) return NULL;
  pthread_mutex_lock(&g_icon_lock);
  jclass have = g_icon_cls;
  pthread_mutex_unlock(&g_icon_lock);
  if (have) return have;
  jclass local = (*env)->FindClass(env, "dev/mbui/AppIcons");
  if (sf_icon_cleared(env) || !local) return NULL;
  jmethodID state = (*env)->GetStaticMethodID(env, local, "state", "()Ljava/lang/String;");
  jmethodID set = state ? (*env)->GetStaticMethodID(env, local, "set", "(Ljava/lang/String;)V") : NULL;
  if (sf_icon_cleared(env) || !set) {
    (*env)->DeleteLocalRef(env, local);
    return NULL;
  }
  jclass global = (jclass)(*env)->NewGlobalRef(env, local);
  (*env)->DeleteLocalRef(env, local);
  if (!global) return NULL;
  pthread_mutex_lock(&g_icon_lock);
  if (g_icon_cls) {
    pthread_mutex_unlock(&g_icon_lock);
    (*env)->DeleteGlobalRef(env, global);
    return g_icon_cls;
  }
  g_icon_cls = global;
  g_icon_state = state;
  g_icon_set = set;
  pthread_mutex_unlock(&g_icon_lock);
  return global;
}

int sf_icon_said_utf8(const char *name, size_t name_len, sf_icon_sink_fn reply, void *reply_ctx) {
  if (!sf_icon_name_is(name, name_len, "appIcon.state")) return 0;
  JNIEnv *env = sf_icon_env();
  jclass cls = sf_icon_bind(env);
  if (!cls) return 1;
  jstring said = (jstring)(*env)->CallStaticObjectMethod(env, cls, g_icon_state);
  if (sf_icon_cleared(env) || !said) return 1;
  const char *utf = (*env)->GetStringUTFChars(env, said, NULL);
  if (utf) {
    if (utf[0]) reply(reply_ctx, utf, strlen(utf));
    (*env)->ReleaseStringUTFChars(env, said, utf);
  }
  (*env)->DeleteLocalRef(env, said);
  return 1;
}

/* A change that never reached AppIcons said refused: the app reads the icon again (as it was) and may ask again. */
static void sf_icon_refused(const char *why) {
  char json[64];
  int n = snprintf(json, sizeof json, "{\"current\":\"\",\"error\":\"%s\"}", why);
  if (n > 0 && (size_t)n < sizeof json) mb_post("app_icon", json, (size_t)n, NULL, 0);
}

int sf_icon_tell_utf8(const char *name, size_t name_len, const char *arg, size_t arg_len) {
  if (!sf_icon_name_is(name, name_len, "appIcon.set")) return 0;
  /* (an id as app_icon_calls_utf8.h reads one: at most 8, and the NUL after it) */
  char id[9] = {0};
  if (!sf_icon_id_ok(arg, arg_len)) {
    sf_icon_refused("unknown");
    return 1;
  }
  memcpy(id, arg, arg_len);
  JNIEnv *env = sf_icon_env();
  jclass cls = sf_icon_bind(env);
  if (!cls) {
    sf_icon_refused("unbound");
    return 1;
  }
  jstring jid = (*env)->NewStringUTF(env, id);
  if (sf_icon_cleared(env) || !jid) {
    sf_icon_refused("unbound");
    return 1;
  }
  (*env)->CallStaticVoidMethod(env, cls, g_icon_set, jid);
  if (sf_icon_cleared(env)) sf_icon_refused("failed");
  (*env)->DeleteLocalRef(env, jid);
  return 1;
}

/* What AppIcons says of a change (any of its threads): posted on the `app_icon` channel. */
JNIEXPORT void JNICALL Java_dev_mbui_AppIcons_said(JNIEnv *env, jclass cls, jbyteArray json) {
  (void)cls;
  if (!json) return;
  jsize jl = (*env)->GetArrayLength(env, json);
  jbyte *j = (*env)->GetByteArrayElements(env, json, NULL);
  if (!j) return;
  mb_post("app_icon", (const char *)j, (size_t)jl, NULL, 0);
  (*env)->ReleaseByteArrayElements(env, json, j, JNI_ABORT);
}
