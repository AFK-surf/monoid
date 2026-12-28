// The app's calls on going on in monoid with still.fail's account (sfbase's handover.pion says each), as its native code
// answers them in UTF-8: `sf_handover_said_utf8` (`handover.can`) and `sf_handover_tell_utf8` (the others), each
// answering whether the name was its own, defined where a host can look at whose app the other is
// (stillfail_handover_{apple.m,win.c,android.c}). The desktops' station calls (station_calls_utf8.h) hand them the names
// they do not take; on Android they and the voice input's are the app's own calls whole. `name` and `arg` are borrowed
// and never NUL-terminated.
#ifndef SF_HANDOVER_CALLS_UTF8_H
#define SF_HANDOVER_CALLS_UTF8_H
#include "speech_calls_utf8.h"

#ifdef __cplusplus
extern "C" {
#endif
int sf_handover_said_utf8(const char *name, size_t name_len, invar_utf8_sink_fn reply, void *reply_ctx);
int sf_handover_tell_utf8(const char *name, size_t name_len, const char *arg, size_t arg_len);
#ifdef __cplusplus
}
#endif

// Whether the borrowed `(s, n)` is one of `handover.*`.
static inline int sf_handover_name(const char *s, size_t n) { return s != NULL && n > 9 && memcmp(s, "handover.", 9) == 0; }

#endif
