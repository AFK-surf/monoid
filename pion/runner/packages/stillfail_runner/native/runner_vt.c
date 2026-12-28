#include <stdint.h>
#include <stdlib.h>
#include <stdbool.h>
#include <limits.h>
#include <string.h>
extern int ghostty_terminal_new(void *, void **, uint16_t, uint16_t);
extern void ghostty_terminal_free(void *);
extern int ghostty_terminal_set(void *, int, const void *);
extern void ghostty_terminal_vt_write(void *, const uint8_t *, size_t);
extern int ghostty_terminal_resize(void *, uint16_t, uint16_t, uint32_t, uint32_t);
extern int ghostty_formatter_terminal_new(void *, void **, void *);
extern int ghostty_formatter_set(void *, int, const void *);
extern int ghostty_formatter_format_alloc(void *, void *, uint8_t **, size_t *);
extern void ghostty_formatter_free(void *);
extern void ghostty_free(void *, uint8_t *, size_t);
static void *term;
static uint8_t *snapshot;
static size_t length;
void vt_drop(void) {
  if (snapshot)
    ghostty_free(NULL, snapshot, length);
  snapshot = NULL;
  length = 0;
  if (term)
    ghostty_terminal_free(term);
  term = NULL;
}
int vt_start(int c, int r) {
  if (term || c < 1 || c > 65535 || r < 1 || r > 65535 || ghostty_terminal_new(NULL, &term, c, r) || !term)
    return -1;
  size_t max = 8 * 1024 * 1024;
  ghostty_terminal_set(term, 28, &max);
  return 0;
}
int vt_resize(int c, int r) {
  return term && c > 0 && c <= 65535 && r > 0 && r <= 65535 ? ghostty_terminal_resize(term, c, r, 8, 16) : -1;
}
void vt_write(const uint8_t *p, int n) {
  if (term && p && n > 0)
    ghostty_terminal_vt_write(term, p, n);
}
int vt_capture(void) {
  void *f = NULL;
  if (!term || ghostty_formatter_terminal_new(NULL, &f, term) || !f)
    return -1;
  int emit = 1;
  bool trim = false;
  uint32_t extras = 0xfff;
  if (snapshot)
    ghostty_free(NULL, snapshot, length);
  snapshot = NULL;
  length = 0;
  int bad = ghostty_formatter_set(f, 1, &emit) || ghostty_formatter_set(f, 3, &trim) ||
            ghostty_formatter_set(f, 5, &extras) || ghostty_formatter_format_alloc(f, NULL, &snapshot, &length);
  ghostty_formatter_free(f);
  return bad || length > INT_MAX || (!snapshot && length) ? -1 : (int)length;
}
uint8_t *vt_data(void) { return snapshot; }
void *rr_offset(uint8_t *p, int64_t n) { return p && n >= 0 && n <= 20 ? p + n : NULL; }
