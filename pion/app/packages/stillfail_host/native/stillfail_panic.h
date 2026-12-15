// A Pion panic's words as a native crash's detail says them (`panic=<value>`, `stillfail_reports_{win.c,apple.m,
// android.c}`): Pion's runtime hands `pion_set_panic_hook`'s hook its message, file and line once, before it aborts
// (`AFK-surf/pion` `runtime/pion_rt.h`); each host keeps what this makes of them and says it the next start, so one
// parser reads every platform's `key=value` words.
//
//   panic=sfbase/src/chat_view.pion:120:index_7_out_of_bounds_len_3
//
// What leaves the device: the file from the component before its last `src/` (a package's `<pkg>/src/<file>.pion`),
// else its base name, so no folder above the package (a home, a user name) gets out, of `[A-Za-z0-9._/-]` alone, its
// last SF_PANIC_FILE_MAX bytes; the line only when positive; the message's words joined by `_`, of
// `[A-Za-z0-9._:/+-]` alone, a word naming an address, a mail or a path from its root (`@`, `\`, `://`, a `/` not
// after a name's letter: `/Users/…`, `C:/…`, `~/…`) said as `_`, runs of `_` made one; at most SF_PANIC_MAX bytes in
// all. No space, `=` or `,` is in it, so it stays one word. Only static and stack memory: the hook runs as the
// process is about to abort, with a heap that may be what failed.
#ifndef STILLFAIL_PANIC_H
#define STILLFAIL_PANIC_H

#include <stddef.h>
#include <stdint.h>

#define SF_PANIC_MAX 160
#define SF_PANIC_FILE_MAX 64

/// The hook Pion's runtime takes (`PionPanicHook`).
// (inline: each host uses only some of these, and none may warn as unused)
#if defined(_MSC_VER) && !defined(__clang__)
#define SF_PANIC_FN static __inline
#else
#define SF_PANIC_FN static inline
#endif

typedef void (*sf_pion_panic_hook_fn)(const char *msg, const char *file, int32_t line);

SF_PANIC_FN int sf_panic_name_char(char c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '-';
}

/// A byte of the value as it may stay (`[A-Za-z0-9._:/+-]`), else 0.
SF_PANIC_FN char sf_panic_value_char(char c) {
  return (sf_panic_name_char(c) || c == ':' || c == '/' || c == '+') ? c : 0;
}

/// `c` written at `out[*o]` unless it would make a second `_` in a row or pass `lim`.
SF_PANIC_FN void sf_panic_put(char *out, size_t lim, size_t *o, char c) {
  if (*o >= lim) return;
  if (c == '_' && *o > 0 && out[*o - 1] == '_') return;
  out[(*o)++] = c;
}

/// The file as the value says it, into `out` (`cap` bytes, NUL-ended): its length.
SF_PANIC_FN size_t sf_panic_file(const char *file, char *out, size_t cap) {
  if (!out || cap == 0) return 0;
  out[0] = '\0';
  if (!file || !*file) return 0;
  size_t n = 0;
  while (file[n] && n < 4096) n++;
  // (from the component before the last `src/`, else after the last separator)
  size_t base = 0, from = (size_t)-1;
  for (size_t i = 0; i < n; i++) {
    char c = file[i];
    if (c != '/' && c != '\\') continue;
    base = i + 1;
    if (i >= 3 && (file[i - 1] == 'c') && file[i - 2] == 'r' && file[i - 3] == 's' &&
        (i == 3 || file[i - 4] == '/' || file[i - 4] == '\\')) {
      size_t s = i - 3;
      // the package's component, before `src/`
      size_t p = s >= 1 ? s - 1 : 0;
      size_t start = p;
      while (start > 0 && file[start - 1] != '/' && file[start - 1] != '\\') start--;
      from = s >= 1 ? start : s;
    }
  }
  size_t begin = from != (size_t)-1 ? from : base;
  // (a `..` or `.` component left at the head says nothing)
  for (;;) {
    if (file[begin] == '/' || file[begin] == '\\') begin += 1;
    else if (file[begin] == '.' && file[begin + 1] == '.' && (file[begin + 2] == '/' || file[begin + 2] == '\\')) begin += 3;
    else if (file[begin] == '.' && (file[begin + 1] == '/' || file[begin + 1] == '\\')) begin += 2;
    else break;
  }
  size_t lim = cap - 1 < SF_PANIC_FILE_MAX ? cap - 1 : SF_PANIC_FILE_MAX;
  if (n - begin > lim) begin = n - lim;
  size_t o = 0;
  for (size_t i = begin; i < n && o < lim; i++) {
    char c = file[i] == '\\' ? '/' : file[i];
    out[o++] = (sf_panic_name_char(c) || c == '/') ? c : '_';
  }
  out[o] = '\0';
  return o;
}

/// Whether the word `w` (`n` bytes) names an address, a mail or a path from its root.
SF_PANIC_FN int sf_panic_word_private(const char *w, size_t n) {
  for (size_t i = 0; i < n; i++) {
    char c = w[i];
    if (c == '@' || c == '\\') return 1;
    if (c == '/' && (i == 0 || !sf_panic_name_char(w[i - 1]))) return 1;
  }
  return 0;
}

/// A Pion panic's value (no `panic=`), into `out` (`cap` bytes, NUL-ended): its length, 0 for nothing to say.
SF_PANIC_FN size_t sf_panic_format(const char *msg, const char *file, int32_t line, char *out, size_t cap) {
  if (!out || cap == 0) return 0;
  out[0] = '\0';
  size_t lim = cap - 1 < SF_PANIC_MAX ? cap - 1 : SF_PANIC_MAX;
  char f[SF_PANIC_FILE_MAX + 1];
  size_t fl = sf_panic_file(file, f, sizeof f);
  size_t o = 0;
  for (size_t i = 0; i < fl && o < lim; i++) out[o++] = f[i];
  if (line > 0) {
    char digits[12];
    size_t d = 0;
    uint32_t v = (uint32_t)line;
    while (v && d < sizeof digits) {
      digits[d++] = (char)('0' + v % 10);
      v /= 10;
    }
    if (o + 1 + d <= lim) {
      out[o++] = ':';
      while (d) out[o++] = digits[--d];
    }
  }
  if (msg && *msg && o + 2 <= lim) {
    size_t head = o;
    out[o++] = ':';
    size_t at = o;
    const char *p = msg;
    size_t seen = 0;
    while (*p && seen < 4096 && o < lim) {
      // one word: what lies between bytes of space or control
      while (*p && (unsigned char)*p <= 0x20 && seen < 4096) p++, seen++;
      const char *w = p;
      while (*p && (unsigned char)*p > 0x20 && (unsigned char)*p != 0x7f && seen < 4096) p++, seen++;
      size_t wn = (size_t)(p - w);
      if (wn == 0) {
        if (*p) p++, seen++;
        continue;
      }
      if (o > at) sf_panic_put(out, lim, &o, '_');
      if (sf_panic_word_private(w, wn)) {
        sf_panic_put(out, lim, &o, '_');
        continue;
      }
      for (size_t i = 0; i < wn; i++) {
        char c = sf_panic_value_char(w[i]);
        sf_panic_put(out, lim, &o, c ? c : '_');
      }
    }
    while (o > at && out[o - 1] == '_') o--;
    size_t lead = at;
    while (lead < o && out[lead] == '_') lead++;
    if (lead > at) {
      for (size_t i = lead; i < o; i++) out[at + i - lead] = out[i];
      o -= lead - at;
    }
    if (o == at) o = head;
  }
  if (o == 0 && msg && *msg) {
    // (a message with nothing left of it still says there was a panic)
    out[o++] = '_';
  }
  out[o] = '\0';
  return o;
}

/// A value read back from where a host kept it (its own file, which anything on the device could have changed): held
/// to the value's bytes again, into `out` (`cap` bytes, NUL-ended), its length.
SF_PANIC_FN size_t sf_panic_clean(const char *kept, char *out, size_t cap) {
  if (!out || cap == 0) return 0;
  out[0] = '\0';
  if (!kept) return 0;
  size_t lim = cap - 1 < SF_PANIC_MAX ? cap - 1 : SF_PANIC_MAX, o = 0;
  for (const char *p = kept; *p && o < lim; p++) {
    char c = sf_panic_value_char(*p);
    out[o++] = c ? c : '_';
  }
  while (o > 0 && (out[o - 1] == '_' || out[o - 1] == '\n')) o--;
  out[o] = '\0';
  return o;
}

#endif
