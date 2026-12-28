// What the two desktops' ways of handing an account from still.fail to monoid share (stillfail_handover_apple.m,
// stillfail_handover_win.c): whose app is beside this one, and what is said between the two. Pure C on no system header,
// checked everywhere by handover_local_test.c.
//
// monoid asks and still.fail answers, one line each way a connection:
//   {"op":"intent"}               -> {"give": what still.fail's app gave (`handover.give`)}
//   {"op":"ask","request": R}     -> {"answer": A} or {"error": code}, once its core answered
//   {"op":"done","id": I}         -> {}
#ifndef SF_HANDOVER_LOCAL_H
#define SF_HANDOVER_LOCAL_H
#include <stddef.h>
#include <stdio.h>
#include <string.h>

// (a line, longer than any is: refused)
#define SF_HANDOVER_MOST 131072
// how long an exchange may take, and an answer, whose person is asked meanwhile (a request lives ten minutes)
#define SF_HANDOVER_SOON_MS 10000
#define SF_HANDOVER_ANSWER_MS 600000
// how long still.fail may take to open and listen
#define SF_HANDOVER_OPEN_MS 30000

typedef struct {
  const char *legacy; // still.fail's app of a channel
  const char *monoid; // monoid's
} sf_handover_pair;

static inline const sf_handover_pair *sf_handover_pairs(size_t *n) {
  static const sf_handover_pair pairs[] = {
      {"fail.still.desktop", "build.monoid.desktop"},
      {"fail.still.desktop.beta", "build.monoid.desktop.beta"},
  };
  *n = sizeof pairs / sizeof pairs[0];
  return pairs;
}

// The other product's app beside `id`, of its channel; NULL where it has none (a preview, a checkout's own build).
static inline const char *sf_handover_beside(const char *id) {
  size_t n = 0;
  const sf_handover_pair *p = sf_handover_pairs(&n);
  for (size_t i = 0; id && i < n; i++) {
    if (!strcmp(p[i].legacy, id)) return p[i].monoid;
    if (!strcmp(p[i].monoid, id)) return p[i].legacy;
  }
  return NULL;
}

// Whether `id` is still.fail's app, which keeps and answers.
static inline int sf_handover_gives(const char *id) {
  size_t n = 0;
  const sf_handover_pair *p = sf_handover_pairs(&n);
  for (size_t i = 0; id && i < n; i++)
    if (!strcmp(p[i].legacy, id)) return 1;
  return 0;
}

// `s` as JSON's string, its quotes with it, added to `out` at `*at`: 0 where it does not fit.
static inline int sf_handover_quote(char *out, size_t cap, size_t *at, const char *s) {
  size_t n = *at;
#define SF_HANDOVER_PUT(c)      \
  do {                          \
    if (n + 1 >= cap) return 0; \
    out[n++] = (char)(c);       \
  } while (0)
  SF_HANDOVER_PUT('"');
  for (; *s; s++) {
    unsigned char c = (unsigned char)*s;
    if (c == '"' || c == '\\') {
      SF_HANDOVER_PUT('\\');
      SF_HANDOVER_PUT(c);
    } else if (c < 0x20) {
      char u[8];
      (void)snprintf(u, sizeof u, "\\u%04x", c);
      for (const char *p = u; *p; p++) SF_HANDOVER_PUT(*p);
    } else {
      SF_HANDOVER_PUT(c);
    }
  }
  SF_HANDOVER_PUT('"');
#undef SF_HANDOVER_PUT
  out[n] = 0;
  *at = n;
  return 1;
}

// {k: v, …} of texts (`kv`: key, value, …, NULL): its length, 0 where it does not fit.
static inline size_t sf_handover_object(char *out, size_t cap, const char *const *kv) {
  size_t n = 0;
  if (cap < 3) return 0;
  out[n++] = '{';
  for (size_t i = 0; kv[i]; i += 2) {
    if (i) {
      if (n + 1 >= cap) return 0;
      out[n++] = ',';
    }
    if (!sf_handover_quote(out, cap, &n, kv[i])) return 0;
    if (n + 1 >= cap) return 0;
    out[n++] = ':';
    if (!sf_handover_quote(out, cap, &n, kv[i + 1])) return 0;
  }
  if (n + 1 >= cap) return 0;
  out[n++] = '}';
  out[n] = 0;
  return n;
}

#endif
