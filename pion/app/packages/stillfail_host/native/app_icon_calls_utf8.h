// The app's icon calls (sfbase's app_icon_choice.pion) as its native code answers them in UTF-8: each platform's icon
// file (stillfail_app_icon_{apple.m,android.c,win.c,none.c}) defines `sf_icon_said_utf8` (`appIcon.state`, answered
// through `reply` before it returns, nothing where this build offers no icons) and `sf_icon_tell_utf8`
// (`appIcon.set <id>`, what it made of it posted on the `app_icon` channel), each answering whether the name was its
// own. They are asked before the speech calls, by the desktops' station calls (station_calls_utf8.h) and by the phones'
// speech calls (speech_calls_utf8.h's SF_SPEECH_CALLS_ALONE). `name` and `arg` are borrowed and never NUL-terminated:
// read by length alone.
#ifndef SF_APP_ICON_CALLS_UTF8_H
#define SF_APP_ICON_CALLS_UTF8_H
#include <stddef.h>
#include <string.h>

#ifdef __cplusplus
extern "C" {
#endif
typedef void (*sf_icon_sink_fn)(void *ctx, const char *utf8, size_t len);
int sf_icon_said_utf8(const char *name, size_t name_len, sf_icon_sink_fn reply, void *reply_ctx);
int sf_icon_tell_utf8(const char *name, size_t name_len, const char *arg, size_t arg_len);
#ifdef __cplusplus
}
#endif

// whether the borrowed `(s, n)` is exactly the ASCII `name`
static inline int sf_icon_name_is(const char *s, size_t n, const char *name) {
  size_t k = strlen(name);
  return s != NULL && n == k && memcmp(s, name, k) == 0;
}

// whether the borrowed `(s, n)` reads as an icon's id (1 to 8 letters or digits: icons.json's) or is "" (the default);
// which ids there are is what the build put in, never counted here
static inline int sf_icon_id_ok(const char *s, size_t n) {
  if (n == 0) return 1;
  if (s == NULL || n > 8) return 0;
  for (size_t i = 0; i < n; i++) {
    char c = s[i];
    if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z'))) return 0;
  }
  return 1;
}
#endif
