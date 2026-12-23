#ifndef TUI_OAUTH_H
#define TUI_OAUTH_H

#include <stdint.h>

/* All calls run on the UI thread. Poll the current fd and use the deadline
 * as the maximum wait while an HTTP request is being read. */
int64_t tui_oauth_listen(void);
int64_t tui_oauth_fd(void);
int64_t tui_oauth_timeout_ms(void);
const char *tui_oauth_read(void);
void tui_oauth_reject(void);
void tui_oauth_finish(int64_t ok);
void tui_oauth_close(void);
/* The words of the callback page, said in `lang` (zh, zh-TW, en, ja or ko; any other is en): what the page tells
 * of a finished, an unfinished and an invalid sign-in. The bytes are copied (each at most 383, cut at a character,
 * an empty one is English) and escaped on output; the caller keeps its own. Until called, the page is English. */
void tui_oauth_set_words(const char *lang, int64_t lang_len,
                         const char *done, int64_t done_len,
                         const char *failed, int64_t failed_len,
                         const char *invalid, int64_t invalid_len);

#endif
