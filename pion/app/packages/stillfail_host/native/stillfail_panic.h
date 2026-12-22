// A Pion panic's words as a native crash's detail says them (`panic=<value>`, `stillfail_reports_{win.c,apple.m,
// android.c}`): Pion's runtime hands `pion_set_panic_hook`'s hook its message, file and line once, before it aborts
// (`AFK-surf/pion` `runtime/pion_rt.h`); each host keeps what this makes of them and says it the next start, so one
// parser reads every platform's `key=value` words.
//
//   panic=sfbase/src/chat_view.pion:120:index_7_out_of_bounds_len_3
//
// What leaves the device:
// - the file from the component before its last `src/` (a package's `<pkg>/src/<file>.pion`), or from `src/` itself
//   where that component sits in a home (`Users/<name>/src/…`, `home/<name>/src/…`), else its base name: no folder
//   above the package (a home, a user name) gets out. Of `[A-Za-z0-9._/-]` alone, its last SF_PANIC_FILE_MAX bytes,
//   none where they hold `@`, `~` or a component of 7 digits or more, or end in no source file's suffix
//   (`.pion`, `.c`, `.h`, `.m`, `.mm`);
// - the line, only when positive;
// - the message's words joined by `_`, of `[A-Za-z0-9._:+-]` alone. A word with `/`, `\`, `@` or `~` (a path, an
//   address, a mail) or with 7 digits or more (a phone number, an account's or a time's number) is said as `_`; a
//   path's words after it too, up to a bracket, a quote, `,`, `;` or the line's end (a name may hold spaces). Runs
//   of `_` are made one.
// At most SF_PANIC_MAX bytes in all, with no space, `=` or `,`, so it stays one word. A value read back from where a
// host kept it is made again by the same rules (`sf_panic_clean`). Only static and stack memory: the hook runs as the
// process is about to abort, with a heap that may be what failed.
#ifndef STILLFAIL_PANIC_H
#define STILLFAIL_PANIC_H

#include <stddef.h>
#include <stdint.h>

#define SF_PANIC_MAX 160
#define SF_PANIC_FILE_MAX 64

// (inline: each host uses only some of these, and none may warn as unused)
#if defined(_MSC_VER) && !defined(__clang__)
#define SF_PANIC_FN static __inline
#else
#define SF_PANIC_FN static inline
#endif

/// The hook Pion's runtime takes (`PionPanicHook`).
typedef void (*sf_pion_panic_hook_fn)(const char *msg, const char *file, int32_t line);

SF_PANIC_FN int sf_panic_name_char(char c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '-';
}

SF_PANIC_FN int sf_panic_sep(char c) { return c == '/' || c == '\\'; }

/// A byte of the message as it may stay (`[A-Za-z0-9._:+-]`), else 0.
SF_PANIC_FN char sf_panic_word_char(char c) { return (sf_panic_name_char(c) || c == ':' || c == '+') ? c : 0; }

/// `c` written at `out[*o]` unless it would make a second `_` in a row or pass `lim`.
SF_PANIC_FN void sf_panic_put(char *out, size_t lim, size_t *o, char c) {
  if (*o >= lim) return;
  if (c == '_' && *o > 0 && out[*o - 1] == '_') return;
  out[(*o)++] = c;
}

/// Whether `file[a..b)` is `w` (ASCII, any case).
SF_PANIC_FN int sf_panic_is(const char *file, size_t a, size_t b, const char *w) {
  size_t i = 0;
  for (; a + i < b && w[i]; i++) {
    char c = file[a + i];
    if (c >= 'A' && c <= 'Z') c = (char)(c - 'A' + 'a');
    if (c != w[i]) return 0;
  }
  return a + i == b && !w[i];
}

/// The file `file[0..n)` as the value says it, into `out` (`cap` bytes, NUL-ended): its length.
SF_PANIC_FN size_t sf_panic_file_n(const char *file, size_t n, char *out, size_t cap) {
  if (!out || cap == 0) return 0;
  out[0] = '\0';
  if (!file || n == 0) return 0;
  // (from the component before the last `src/`, else after the last separator)
  size_t base = 0, from = (size_t)-1;
  for (size_t i = 0; i < n; i++) {
    if (!sf_panic_sep(file[i])) continue;
    base = i + 1;
    if (i < 3 || !sf_panic_is(file, i - 3, i, "src") || (i > 3 && !sf_panic_sep(file[i - 4]))) continue;
    size_t s = i - 3;  // where `src` starts
    if (s == 0) {
      from = 0;
      continue;
    }
    // the package's component, `file[p..s-1)`
    size_t p = s - 1;
    while (p > 0 && !sf_panic_sep(file[p - 1])) p--;
    from = p;
    // one in a home (`Users/<name>/src`, `home/<name>/src`) is a person's name, not a package's
    if (p >= 2) {
      size_t q = p - 1;
      while (q > 0 && !sf_panic_sep(file[q - 1])) q--;
      if (sf_panic_is(file, q, p - 1, "users") || sf_panic_is(file, q, p - 1, "home")) from = s;
    }
  }
  size_t begin = from != (size_t)-1 ? from : base;
  // (a separator, `..` or `.` left at the head says nothing)
  for (;;) {
    if (begin < n && sf_panic_sep(file[begin])) begin += 1;
    else if (begin + 2 < n && file[begin] == '.' && file[begin + 1] == '.' && sf_panic_sep(file[begin + 2])) begin += 3;
    else if (begin + 1 < n && file[begin] == '.' && sf_panic_sep(file[begin + 1])) begin += 2;
    else break;
  }
  size_t lim = cap - 1 < SF_PANIC_FILE_MAX ? cap - 1 : SF_PANIC_FILE_MAX;
  if (n - begin > lim) begin = n - lim;
  // (a mail, a home's `~` or a component of 7 digits or more is no source file's: nothing said of it)
  size_t digits = 0;
  for (size_t i = begin; i < n; i++) {
    char c = file[i];
    if (c == '@' || c == '~') return 0;
    if (sf_panic_sep(c)) digits = 0;
    else if (c >= '0' && c <= '9' && ++digits >= 7) return 0;
  }
  size_t o = 0;
  for (size_t i = begin; i < n && o < lim; i++) {
    char c = sf_panic_sep(file[i]) ? '/' : file[i];
    out[o++] = (sf_panic_name_char(c) || c == '/') ? c : '_';
  }
  out[o] = '\0';
  // (only a source file's name, by its suffix, is said as one: any other word is not taken for it)
  static const char *const kinds[] = {".pion", ".c", ".h", ".m", ".mm"};
  int source = 0;
  for (size_t k = 0; k < sizeof kinds / sizeof kinds[0] && !source; k++) {
    size_t kl = 0;
    while (kinds[k][kl]) kl++;
    if (o > kl && sf_panic_is(out, o - kl, o, kinds[k])) source = 1;
  }
  if (!source) {
    out[0] = '\0';
    return 0;
  }
  return o;
}

SF_PANIC_FN size_t sf_panic_file(const char *file, char *out, size_t cap) {
  size_t n = 0;
  while (file && file[n] && n < 4096) n++;
  return sf_panic_file_n(file, n, out, cap);
}

/// Whether the word `w` (`n` bytes) may name a person's thing: a path, an address or a mail (`/`, `\`, `@`, `~`), or
/// a number of 7 digits or more.
SF_PANIC_FN int sf_panic_word_private(const char *w, size_t n) {
  size_t digits = 0;
  for (size_t i = 0; i < n; i++) {
    char c = w[i];
    if (c == '/' || c == '\\' || c == '@' || c == '~') return 1;
    if (c >= '0' && c <= '9' && ++digits >= 7) return 1;
  }
  return 0;
}

/// Whether `c` ends a path a message says (a bracket, a quote, a list's mark, the line's end): the words after a
/// path's first are its own until one.
SF_PANIC_FN int sf_panic_path_end(char c) {
  return c == ')' || c == ']' || c == '"' || c == '\'' || c == ',' || c == ';' || c == '\n' || c == '\r';
}

/// The message's words (split by space and control bytes, and by `_` too with `underscores`) into `out` from `*o`,
/// up to `lim`. A path (a word with `/` or `\`) is said as `_` with the words after it to a path's end
/// (`sf_panic_path_end`): a folder's or file's name may hold spaces.
SF_PANIC_FN void sf_panic_words(const char *msg, int underscores, char *out, size_t lim, size_t *o) {
  size_t at = *o;
  const char *p = msg;
  size_t seen = 0;
  int in_path = 0;
  char closer = 0;  // the quote a quoted path ends at, 0 for any of `sf_panic_path_end`
  while (*p && seen < 4096 && *o < lim) {
    while (*p && seen < 4096 && ((unsigned char)*p <= 0x20 || (underscores && *p == '_'))) {
      if (sf_panic_path_end(*p)) in_path = 0;
      p++, seen++;
    }
    const char *w = p;
    while (*p && seen < 4096 && (unsigned char)*p > 0x20 && (unsigned char)*p != 0x7f && !(underscores && *p == '_'))
      p++, seen++;
    size_t wn = (size_t)(p - w);
    if (wn == 0) {
      if (*p) p++, seen++;
      continue;
    }
    // (a path begins at a word's first separator; what ends it is looked for only after that, so an opening quote
    // before it is not taken for its end but for what its closing one ends)
    size_t sep = wn;
    for (size_t i = 0; i < wn && sep == wn; i++)
      if (w[i] == '/' || w[i] == '\\') sep = i;
    if (in_path || sep < wn) {
      if (!in_path) {
        if (*o > at) sf_panic_put(out, lim, o, '_');
        sf_panic_put(out, lim, o, '_');
        closer = (w[0] == '\'' || w[0] == '"') ? w[0] : 0;
      }
      int ends = 0;
      for (size_t i = in_path ? 0 : sep + 1; i < wn && !ends; i++)
        ends = closer ? w[i] == closer : sf_panic_path_end(w[i]);
      in_path = !ends;
      continue;
    }
    if (*o > at) sf_panic_put(out, lim, o, '_');
    if (sf_panic_word_private(w, wn)) {
      sf_panic_put(out, lim, o, '_');
      continue;
    }
    for (size_t i = 0; i < wn; i++) {
      char c = sf_panic_word_char(w[i]);
      sf_panic_put(out, lim, o, c ? c : '_');
    }
  }
  // (no `_` at either end)
  while (*o > at && out[*o - 1] == '_') (*o)--;
  size_t lead = at;
  while (lead < *o && out[lead] == '_') lead++;
  if (lead > at) {
    for (size_t i = lead; i < *o; i++) out[at + i - lead] = out[i];
    *o -= lead - at;
  }
}

SF_PANIC_FN size_t sf_panic_make(const char *msg, int underscores, const char *file, size_t file_len, int32_t line,
                                 char *out, size_t cap) {
  if (!out || cap == 0) return 0;
  out[0] = '\0';
  size_t lim = cap - 1 < SF_PANIC_MAX ? cap - 1 : SF_PANIC_MAX;
  char f[SF_PANIC_FILE_MAX + 1];
  size_t fl = sf_panic_file_n(file, file_len, f, sizeof f);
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
    sf_panic_words(msg, underscores, out, lim, &o);
    if (o == at) o = head;
  }
  // (a message with nothing left of it still says there was a panic, as the hook makes it; read back, only `_` itself)
  if (o == 0 && msg && *msg && !underscores) out[o++] = '_';
  out[o] = '\0';
  return o;
}

/// A Pion panic's value (no `panic=`), into `out` (`cap` bytes, NUL-ended): its length, 0 for nothing to say.
SF_PANIC_FN size_t sf_panic_format(const char *msg, const char *file, int32_t line, char *out, size_t cap) {
  size_t n = 0;
  while (file && file[n] && n < 4096) n++;
  return sf_panic_make(msg, 0, file, n, line, out, cap);
}

/// A value read back from where a host kept it (its own file, which anything on the device could have changed),
/// made again by the same rules (`file[:line][:words]`, its words split at `_` too), into `out` (`cap` bytes,
/// NUL-ended): its length. A value this made is made the same again.
SF_PANIC_FN size_t sf_panic_clean(const char *kept, char *out, size_t cap) {
  if (!out || cap == 0) return 0;
  out[0] = '\0';
  if (!kept) return 0;
  char raw[SF_PANIC_MAX + 1];
  size_t n = 0;
  while (kept[n] && n < SF_PANIC_MAX && kept[n] != '\n' && kept[n] != '\r') {
    raw[n] = kept[n];
    n++;
  }
  raw[n] = '\0';
  size_t f = 0;
  while (f < n && raw[f] != ':') f++;
  const char *rest = f < n ? raw + f + 1 : raw + n;
  int32_t line = 0;
  size_t d = 0;
  while (rest[d] >= '0' && rest[d] <= '9' && d < 9) line = line * 10 + (rest[d] - '0'), d++;
  if (d > 0 && (rest[d] == ':' || rest[d] == '\0')) rest += rest[d] == ':' ? d + 1 : d;
  else line = 0;
  if (n == 1 && raw[0] == '_' && cap > 1) {
    out[0] = '_';
    out[1] = '\0';
    return 1;
  }
  return sf_panic_make(rest, 1, raw, f, line, out, cap);
}

#endif
