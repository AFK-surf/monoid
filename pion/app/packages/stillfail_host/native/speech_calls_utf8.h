// The app's voice input calls (sfbase's speech_input.pion) as its native code answers them in UTF-8: each platform's
// speech file (stillfail_speech_{apple.m,android.c,linux.c,win.c}) defines `sf_speech_said_utf8` (what
// `speech.capabilities` says, answered through `reply` before it returns) and `sf_speech_tell_utf8` (`speech.start`,
// `speech.stop`), each answering whether the name was its own. The desktops' station calls (station_calls_utf8.h) hand
// them every name they do not take; iOS and Android, with no station of their own, hand them to the host alone
// (`SF_SPEECH_CALLS_ALONE`, in their speech file). `name` and `arg` are borrowed and never NUL-terminated: read by
// length alone.
#ifndef SF_SPEECH_CALLS_UTF8_H
#define SF_SPEECH_CALLS_UTF8_H
#include <stddef.h>
#include <string.h>

#ifndef INVAR_APP_CALLS_API_H
// The ABI of `invar/packages/host/native/app_calls_api.h` at the pinned invar rev, as station_calls_utf8.h has it.
#define INVAR_APP_CALLS_API_H
#ifdef __cplusplus
extern "C" {
#endif
typedef void (*invar_utf8_sink_fn)(void *ctx, const char *utf8, size_t len);
typedef void (*invar_app_said_utf8_fn)(
    const char *name,
    size_t name_len,
    invar_utf8_sink_fn reply,
    void *reply_ctx);
typedef void (*invar_app_tell_utf8_fn)(
    const char *name,
    size_t name_len,
    const char *arg,
    size_t arg_len);
void invar_host_app_calls_utf8(invar_app_said_utf8_fn said, invar_app_tell_utf8_fn tell);
#ifdef __cplusplus
}
#endif
#endif

#include "app_icon_calls_utf8.h"

#ifdef __cplusplus
extern "C" {
#endif
int sf_speech_said_utf8(const char *name, size_t name_len, invar_utf8_sink_fn reply, void *reply_ctx);
int sf_speech_tell_utf8(const char *name, size_t name_len, const char *arg, size_t arg_len);
#ifdef __cplusplus
}
#endif

// whether the borrowed `(s, n)` is exactly the ASCII `name`
static inline int sf_speech_name_is(const char *s, size_t n, const char *name) {
  size_t k = strlen(name);
  return s != NULL && n == k && memcmp(s, name, k) == 0;
}

// The speech calls (the app's icon's asked first: app_icon_calls_utf8.h) as the app's only native calls, handed to the host: by a constructor where the C has them, and by
// `stillfail_speech_calls_use` (the host glue's attach, MSVC having none).
#ifndef _MSC_VER
#define SF_SPEECH_CTOR __attribute__((constructor))
#else
#define SF_SPEECH_CTOR
#endif
#define SF_SPEECH_CALLS_ALONE                                                                              \
  static void sf_speech_alone_said(const char *n, size_t nl, invar_utf8_sink_fn r, void *c) {              \
    if (!sf_icon_said_utf8(n, nl, r, c)) (void)sf_speech_said_utf8(n, nl, r, c);                           \
  }                                                                                                        \
  static void sf_speech_alone_tell(const char *n, size_t nl, const char *a, size_t al) {                   \
    if (!sf_icon_tell_utf8(n, nl, a, al)) (void)sf_speech_tell_utf8(n, nl, a, al);                         \
  }                                                                                                        \
  void stillfail_speech_calls_use(void) { invar_host_app_calls_utf8(sf_speech_alone_said, sf_speech_alone_tell); } \
  SF_SPEECH_CTOR static void sf_speech_calls_at_start(void) { stillfail_speech_calls_use(); }

#endif
