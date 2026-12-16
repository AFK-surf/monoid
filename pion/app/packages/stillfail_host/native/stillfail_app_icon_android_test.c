// Unit test for `stillfail_app_icon_android.c` over a made-up JavaVM / JNIEnv (no Java needed): `appIcon.state` is
// AppIcons.state's words as they are (none where it says ""); `appIcon.set` hands AppIcons.set an id of up to eight
// letters whole and NUL-ended, and refuses on the `app_icon` channel (`{current: "", error}`, so the app reads the icon
// again as it was and may ask again) an id too long or not an id, no VM, no AppIcons class, and a Java exception (left
// cleared); a refusal of a missing class is not kept, so the next ask binds once the class is there. Built and run with
// any C compiler and a JDK's `jni.h`, e.g. `cc -Wall -Wextra -Werror -std=c11 -fsanitize=address,undefined
// -I"$JAVA_HOME/include" -I"$JAVA_HOME/include/<os>" pion/app/packages/stillfail_host/native/stillfail_app_icon_android_test.c
// -lpthread` (one line; CI: `pion-ui-check`).
#define _POSIX_C_SOURCE 200809L
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "stillfail_app_icon_android.c"

typedef struct JNINativeInterface_ fake_env_fns;
typedef struct JNIInvokeInterface_ fake_vm_fns;

static int bad = 0;

static void check(const char *what, int cond) {
  if (!cond) {
    printf("stillfail_app_icon_android_test: FAIL: %s\n", what);
    bad = 1;
  }
}

static struct {
  int have_vm, have_class, throw_in_set, pending, live_locals, sets;
  char state[128];
  char set_arg[32];
  char posted[128];
  int posts;
} J;

void mb_post(const char *channel, const char *json, size_t len, const uint8_t *bytes, size_t blen) {
  (void)bytes;
  (void)blen;
  check("posted on app_icon", strcmp(channel, "app_icon") == 0);
  size_t n = len < sizeof J.posted - 1 ? len : sizeof J.posted - 1;
  memcpy(J.posted, json, n);
  J.posted[n] = 0;
  J.posts++;
}

static jclass JNICALL f_find_class(JNIEnv *env, const char *name) {
  (void)env;
  if (!J.have_class || strcmp(name, "dev/mbui/AppIcons") != 0) {
    J.pending = 1;
    return NULL;
  }
  J.live_locals++;
  return (jclass)strdup(name);
}
static jmethodID JNICALL f_get_static_method_id(JNIEnv *env, jclass c, const char *name, const char *sig) {
  (void)env;
  (void)c;
  if (strcmp(name, "state") == 0 && strcmp(sig, "()Ljava/lang/String;") == 0) return (jmethodID)1;
  if (strcmp(name, "set") == 0 && strcmp(sig, "(Ljava/lang/String;)V") == 0) return (jmethodID)2;
  J.pending = 1;
  return NULL;
}
static jobject JNICALL f_new_global_ref(JNIEnv *env, jobject o) {
  (void)env;
  return (jobject)strdup((const char *)o);
}
static void JNICALL f_delete_global_ref(JNIEnv *env, jobject o) {
  (void)env;
  free(o);
}
static void JNICALL f_delete_local_ref(JNIEnv *env, jobject o) {
  (void)env;
  J.live_locals--;
  free(o);
}
static jboolean JNICALL f_exception_check(JNIEnv *env) {
  (void)env;
  return J.pending ? JNI_TRUE : JNI_FALSE;
}
static void JNICALL f_exception_clear(JNIEnv *env) {
  (void)env;
  J.pending = 0;
}
static jstring JNICALL f_new_string_utf(JNIEnv *env, const char *s) {
  (void)env;
  J.live_locals++;
  return (jstring)strdup(s);
}
static const char *JNICALL f_get_string_utf_chars(JNIEnv *env, jstring s, jboolean *copy) {
  (void)env;
  if (copy) *copy = JNI_FALSE;
  return (const char *)s;
}
static void JNICALL f_release_string_utf_chars(JNIEnv *env, jstring s, const char *chars) {
  (void)env;
  (void)s;
  (void)chars;
}
static jobject JNICALL f_call_static_object(JNIEnv *env, jclass c, jmethodID m, ...) {
  (void)env;
  (void)c;
  check("state is the method called", m == (jmethodID)1);
  J.live_locals++;
  return (jobject)strdup(J.state);
}
static void JNICALL f_call_static_void(JNIEnv *env, jclass c, jmethodID m, ...) {
  (void)env;
  (void)c;
  check("set is the method called", m == (jmethodID)2);
  va_list ap;
  va_start(ap, m);
  const char *id = va_arg(ap, const char *);
  va_end(ap);
  snprintf(J.set_arg, sizeof J.set_arg, "%s", id);
  J.sets++;
  if (J.throw_in_set) J.pending = 1;
}

static fake_env_fns env_fns;
static const fake_env_fns *env_ptr = &env_fns;

static jint JNICALL f_get_env(JavaVM *vm, void **out, jint version) {
  (void)vm;
  (void)version;
  *out = (void *)&env_ptr;
  return JNI_OK;
}

static fake_vm_fns vm_fns;
static const fake_vm_fns *vm_ptr = &vm_fns;

JavaVM *mb_android_vm(void) { return J.have_vm ? (JavaVM *)&vm_ptr : NULL; }

static char replied[256];
static void reply(void *ctx, const char *s, size_t n) {
  (void)ctx;
  snprintf(replied, sizeof replied, "%.*s", (int)n, s);
}

static void set(const char *id) {
  J.posted[0] = 0;
  J.set_arg[0] = 0;
  check("appIcon.set taken", sf_icon_tell_utf8("appIcon.set", 11, id, strlen(id)) == 1);
}

int main(void) {
  env_fns.FindClass = f_find_class;
  env_fns.GetStaticMethodID = f_get_static_method_id;
  env_fns.NewGlobalRef = f_new_global_ref;
  env_fns.DeleteGlobalRef = f_delete_global_ref;
  env_fns.DeleteLocalRef = f_delete_local_ref;
  env_fns.ExceptionCheck = f_exception_check;
  env_fns.ExceptionClear = f_exception_clear;
  env_fns.NewStringUTF = f_new_string_utf;
  env_fns.GetStringUTFChars = f_get_string_utf_chars;
  env_fns.ReleaseStringUTFChars = f_release_string_utf_chars;
  env_fns.CallStaticObjectMethod = f_call_static_object;
  env_fns.CallStaticVoidMethod = f_call_static_void;
  vm_fns.GetEnv = f_get_env;

  // other names are not these calls'
  check("speech.start not taken", sf_icon_tell_utf8("speech.start", 12, "", 0) == 0);
  check("speech.capabilities not taken", sf_icon_said_utf8("speech.capabilities", 19, reply, NULL) == 0);

  // no VM, then no class: refused, nothing kept, retried once the class is there
  set("05");
  check("no VM: refused", strcmp(J.posted, "{\"current\":\"\",\"error\":\"unbound\"}") == 0);
  J.have_vm = 1;
  set("05");
  check("no class: refused", strcmp(J.posted, "{\"current\":\"\",\"error\":\"unbound\"}") == 0);
  check("no class: exception cleared", J.pending == 0);
  replied[0] = 0;
  check("state taken with no class", sf_icon_said_utf8("appIcon.state", 13, reply, NULL) == 1 && replied[0] == 0);
  J.have_class = 1;
  set("05");
  check("bound on retry: 05 asked", strcmp(J.set_arg, "05") == 0 && J.posted[0] == 0);

  // ids: eight letters whole and NUL-ended; nine, a path, a NUL inside refused without asking Java
  int before = J.sets;
  set("abcdefgh");
  check("eight letters whole", strcmp(J.set_arg, "abcdefgh") == 0 && J.sets == before + 1);
  set("abcdefghi");
  check("nine refused", strcmp(J.posted, "{\"current\":\"\",\"error\":\"unknown\"}") == 0 && J.sets == before + 1);
  set("../x");
  check("a path refused", strcmp(J.posted, "{\"current\":\"\",\"error\":\"unknown\"}") == 0 && J.sets == before + 1);
  J.posted[0] = 0;
  check("a NUL inside refused", sf_icon_tell_utf8("appIcon.set", 11, "0\0", 2) == 1 &&
                                    strstr(J.posted, "unknown") != NULL && J.sets == before + 1);
  set("");
  check("the default asked as empty", strcmp(J.set_arg, "") == 0 && J.sets == before + 2);

  // bound, then no environment to call it in: refused and nothing said, bound again as one comes back
  J.have_vm = 0;
  set("05");
  check("bound but no VM: refused", strcmp(J.posted, "{\"current\":\"\",\"error\":\"unbound\"}") == 0);
  replied[0] = 0;
  snprintf(J.state, sizeof J.state, "{\"icons\":[\"01\"]}");
  check("bound but no VM: no state", sf_icon_said_utf8("appIcon.state", 13, reply, NULL) == 1 && replied[0] == 0);
  J.have_vm = 1;
  set("06");
  check("the VM back: 06 asked", strcmp(J.set_arg, "06") == 0 && J.posted[0] == 0);
  J.state[0] = 0;

  // Java throws: refused, the exception cleared
  J.throw_in_set = 1;
  set("07");
  check("a Java exception refused", strcmp(J.posted, "{\"current\":\"\",\"error\":\"failed\"}") == 0 && J.pending == 0);
  J.throw_in_set = 0;

  // state: AppIcons' words as they are; none where it says ""
  snprintf(J.state, sizeof J.state, "{\"icons\":[\"01\"],\"current\":\"\",\"way\":\"launcher\",\"face\":\"stable\"}");
  replied[0] = 0;
  sf_icon_said_utf8("appIcon.state", 13, reply, NULL);
  check("state said", strcmp(replied, J.state) == 0);
  J.state[0] = 0;
  replied[0] = 0;
  sf_icon_said_utf8("appIcon.state", 13, reply, NULL);
  check("none said", replied[0] == 0);
  check("no local reference left", J.live_locals == 0);

  if (bad) return 1;
  printf("stillfail_app_icon_android_test: ok\n");
  return 0;
}
