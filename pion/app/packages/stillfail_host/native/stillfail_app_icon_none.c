// The app's icon where its system gives an app no way to change it as it runs (Linux: a desktop entry's icon is a
// file of the desktop's, a window's a name in its icon theme): no icons offered, so the app shows no setting for them
// (app_icon_calls_utf8.h). `appIcon.set` is answered as refused, the icon as it was.
#include <stdint.h>

#include "app_icon_calls_utf8.h"

extern void mb_post(const char *channel, const char *json, size_t len, const uint8_t *bytes, size_t blen);

int sf_icon_said_utf8(const char *name, size_t name_len, sf_icon_sink_fn reply, void *reply_ctx) {
  (void)reply;
  (void)reply_ctx;
  return sf_icon_name_is(name, name_len, "appIcon.state");
}

int sf_icon_tell_utf8(const char *name, size_t name_len, const char *arg, size_t arg_len) {
  (void)arg;
  (void)arg_len;
  if (!sf_icon_name_is(name, name_len, "appIcon.set")) return 0;
  static const char refused[] = "{\"current\":\"\",\"error\":\"unsupported\"}";
  mb_post("app_icon", refused, sizeof refused - 1, NULL, 0);
  return 1;
}
