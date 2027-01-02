/* The app's voice input on Android: speech_calls_utf8.h's calls handed to `dev.mbui.SpeechCapture` (its
 * `capabilities`, `start`, `stop`), and what it hears posted on the `speech` channel as it says it
 * (`SpeechCapture.said`: its JSON and, for `pcm`, its samples beside it). Android has no station of this machine's: these
 * and stillfail_handover_android.c's are the app's native calls whole, handed to the host as it starts. `SpeechCapture` is
 * found from the thread the app's calls come on (the app's, whose class loader has the app's classes), once, and kept.
 * Compiled only for Android (`packages/stillfail_host/pion.toml` `[link.android]`). */

#include <jni.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "handover_calls_utf8.h"
#include "speech_pcm.h"

extern JavaVM *mb_android_vm(void);
extern void mb_post(const char *channel, const char *json, size_t len, const uint8_t *bytes, size_t blen);

static pthread_mutex_t g_speech_lock = PTHREAD_MUTEX_INITIALIZER;
static jclass g_speech_cls;
static jmethodID g_speech_caps;
static jmethodID g_speech_start;
static jmethodID g_speech_start_ex;
static jmethodID g_speech_start_gen;
static jmethodID g_speech_stop;

static JNIEnv *sf_speech_env(void) {
  JavaVM *vm = mb_android_vm();
  if (!vm) return NULL;
  JNIEnv *env = NULL;
  if ((*vm)->GetEnv(vm, (void **)&env, JNI_VERSION_1_6) == JNI_OK) return env;
  if ((*vm)->AttachCurrentThread(vm, (void *)&env, NULL) != JNI_OK) return NULL;
  return env;
}

static int sf_speech_cleared(JNIEnv *env) {
  if ((*env)->ExceptionCheck(env)) {
    (*env)->ExceptionClear(env);
    return 1;
  }
  return 0;
}

/* SpeechCapture found and kept; NULL where it cannot be (its methods then answer nothing) */
static jclass sf_speech_bind(JNIEnv *env) {
  pthread_mutex_lock(&g_speech_lock);
  jclass have = g_speech_cls;
  pthread_mutex_unlock(&g_speech_lock);
  if (have || !env) return have;
  jclass local = (*env)->FindClass(env, "dev/mbui/SpeechCapture");
  if (sf_speech_cleared(env) || !local) return NULL;
  jmethodID caps = (*env)->GetStaticMethodID(env, local, "capabilities", "()Ljava/lang/String;");
  jmethodID start = caps ? (*env)->GetStaticMethodID(env, local, "start", "(Ljava/lang/String;Ljava/lang/String;)V") : NULL;
  jmethodID start_ex = start ? (*env)->GetStaticMethodID(env, local, "start", "(Ljava/lang/String;Ljava/lang/String;ZI)V") : NULL;
  if (!start_ex) sf_speech_cleared(env);
  jmethodID start_gen = start ? (*env)->GetStaticMethodID(env, local, "start", "(Ljava/lang/String;Ljava/lang/String;ZIJ)V") : NULL;
  if (!start_gen) sf_speech_cleared(env);
  jmethodID stop = start ? (*env)->GetStaticMethodID(env, local, "stop", "(Z)V") : NULL;
  if (sf_speech_cleared(env) || !stop) {
    (*env)->DeleteLocalRef(env, local);
    return NULL;
  }
  jclass global = (jclass)(*env)->NewGlobalRef(env, local);
  (*env)->DeleteLocalRef(env, local);
  if (!global) return NULL;
  pthread_mutex_lock(&g_speech_lock);
  if (g_speech_cls) {
    pthread_mutex_unlock(&g_speech_lock);
    (*env)->DeleteGlobalRef(env, global);
    return g_speech_cls;
  }
  g_speech_cls = global;
  g_speech_caps = caps;
  g_speech_start = start;
  g_speech_start_ex = start_ex;
  g_speech_start_gen = start_gen;
  g_speech_stop = stop;
  pthread_mutex_unlock(&g_speech_lock);
  return global;
}

/* a borrowed `(s, n)` (never NUL-terminated) as a Java string; NULL where it cannot be made */
static jstring sf_speech_jstring(JNIEnv *env, const char *s, size_t n) {
  char *z = malloc(n + 1);
  if (!z) return NULL;
  memcpy(z, s, n);
  z[n] = 0;
  jstring out = (*env)->NewStringUTF(env, z);
  free(z);
  if (sf_speech_cleared(env)) return NULL;
  return out;
}

/* the argument's `key` as speech_pcm.h reads it, without it: a small reader of the app's own two keys */
static void sf_speech_android_arg(const char *arg, size_t len, const char *key, char *out, size_t cap) {
  out[0] = 0;
  char pat[32];
  size_t pl = (size_t)snprintf(pat, sizeof pat, "\"%s\":\"", key);
  for (size_t i = 0; i + pl <= len; i++) {
    if (memcmp(arg + i, pat, pl) == 0) {
      size_t j = i + pl, o = 0;
      while (j < len && arg[j] != '"' && o + 1 < cap) out[o++] = arg[j++];
      out[o] = 0;
      return;
    }
  }
}

int sf_speech_said_utf8(const char *name, size_t name_len, invar_utf8_sink_fn reply, void *reply_ctx) {
  if (!sf_speech_name_is(name, name_len, "speech.capabilities")) return 0;
  JNIEnv *env = sf_speech_env();
  jclass cls = sf_speech_bind(env);
  if (!cls) return 1;
  jstring said = (jstring)(*env)->CallStaticObjectMethod(env, cls, g_speech_caps);
  if (sf_speech_cleared(env) || !said) return 1;
  const char *utf = (*env)->GetStringUTFChars(env, said, NULL);
  if (utf) {
    reply(reply_ctx, utf, strlen(utf));
    (*env)->ReleaseStringUTFChars(env, said, utf);
  }
  (*env)->DeleteLocalRef(env, said);
  return 1;
}

int sf_speech_tell_utf8(const char *name, size_t name_len, const char *arg, size_t arg_len) {
  int start = sf_speech_name_is(name, name_len, "speech.start");
  int stop = sf_speech_name_is(name, name_len, "speech.stop");
  if (!start && !stop) return 0;
  JNIEnv *env = sf_speech_env();
  jclass cls = sf_speech_bind(env);
  if (!cls) return 1;
  if (start) {
    char mode[16], locale[40];
    sf_speech_android_arg(arg, arg_len, "mode", mode, sizeof mode);
    sf_speech_android_arg(arg, arg_len, "locale", locale, sizeof locale);
    jstring jm = sf_speech_jstring(env, mode, strlen(mode));
    jstring jl = sf_speech_jstring(env, locale, strlen(locale));
    if (jm && jl) {
      int voice_call = sf_speech_arg_bool(arg, arg_len, "voiceCall");
      int piece_ms = sf_speech_arg_int(arg, arg_len, "pieceMs", voice_call ? 20 : 100);
      uint64_t req_gen = sf_speech_arg_u64(arg, arg_len, "gen");
      if (g_speech_start_gen) {
        (*env)->CallStaticVoidMethod(env, cls, g_speech_start_gen, jm, jl, voice_call ? JNI_TRUE : JNI_FALSE, (jint)piece_ms, (jlong)req_gen);
      } else if (g_speech_start_ex) {
        (*env)->CallStaticVoidMethod(env, cls, g_speech_start_ex, jm, jl, voice_call ? JNI_TRUE : JNI_FALSE, (jint)piece_ms);
      } else {
        (*env)->CallStaticVoidMethod(env, cls, g_speech_start, jm, jl);
      }
      sf_speech_cleared(env);
    }
    if (jm) (*env)->DeleteLocalRef(env, jm);
    if (jl) (*env)->DeleteLocalRef(env, jl);
  } else {
    char reason[16];
    sf_speech_android_arg(arg, arg_len, "reason", reason, sizeof reason);
    (*env)->CallStaticVoidMethod(env, cls, g_speech_stop, strcmp(reason, "commit") == 0 ? JNI_TRUE : JNI_FALSE);
    sf_speech_cleared(env);
  }
  return 1;
}

/* What SpeechCapture says (any of its threads): posted on the `speech` channel, the samples beside the JSON. */
JNIEXPORT void JNICALL Java_dev_mbui_SpeechCapture_said(JNIEnv *env, jclass cls, jbyteArray json, jbyteArray pcm) {
  (void)cls;
  if (!json) return;
  jsize jl = (*env)->GetArrayLength(env, json);
  jbyte *j = (*env)->GetByteArrayElements(env, json, NULL);
  if (!j) return;
  jbyte *p = NULL;
  jsize pl = 0;
  if (pcm) {
    pl = (*env)->GetArrayLength(env, pcm);
    p = (*env)->GetByteArrayElements(env, pcm, NULL);
  }
  mb_post("speech", (const char *)j, (size_t)jl, (const uint8_t *)p, p ? (size_t)pl : 0);
  if (p) (*env)->ReleaseByteArrayElements(env, pcm, p, JNI_ABORT);
  (*env)->ReleaseByteArrayElements(env, json, j, JNI_ABORT);
}

static void sf_android_said(const char *name, size_t name_len, invar_utf8_sink_fn reply, void *reply_ctx) {
  if (!sf_handover_said_utf8(name, name_len, reply, reply_ctx)) (void)sf_speech_said_utf8(name, name_len, reply, reply_ctx);
}

static void sf_android_tell(const char *name, size_t name_len, const char *arg, size_t arg_len) {
  if (!sf_handover_tell_utf8(name, name_len, arg, arg_len)) (void)sf_speech_tell_utf8(name, name_len, arg, arg_len);
}

/* (by the host glue's attach too, which keeps this object in the library) */
void stillfail_speech_calls_use(void) { invar_host_app_calls_utf8(sf_android_said, sf_android_tell); }
__attribute__((constructor)) static void sf_android_calls_at_start(void) { stillfail_speech_calls_use(); }
