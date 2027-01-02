// What every platform's speech bridge shares (stillfail_speech_{apple.m,android.c,linux.c,win.c}): the microphone's
// samples, at whatever rate and as floats or 16-bit, made 16 kHz mono s16le and cut into 100 ms pieces, each with how
// loud it was (`sf_speech_framer`); and the messages the app's speech input (sfbase's speech_input.pion) reads, posted
// on the `speech` channel (`mb_post`, any thread): `pcm` (its bytes beside the JSON), `level`, `partial`, `final`,
// `started`, `ended`, `error`. Pure C with no platform in it, so its own test runs anywhere (speech_pcm_test.c).
#ifndef SF_SPEECH_PCM_H
#define SF_SPEECH_PCM_H
#include <math.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#define SF_SPEECH_RATE 16000
// (default piece: 100 ms; voice call piece: 20 ms)
#define SF_SPEECH_PIECE 1600
#define SF_SPEECH_VOICE_PIECE 320

typedef void (*sf_speech_piece_fn)(void *ctx, const int16_t *s16, int n, double level);

typedef struct {
  double in_rate;
  // (where the next output sample falls between the last input sample and the next, in input samples)
  double at;
  float last;
  int has_last;
  int piece_len;
  int16_t piece[SF_SPEECH_PIECE];
  int n;
  double sumsq;
} sf_speech_framer;

static inline void sf_speech_framer_reset(sf_speech_framer *f, double in_rate) {
  memset(f, 0, sizeof(*f));
  f->in_rate = in_rate > 0.0 ? in_rate : SF_SPEECH_RATE;
  f->piece_len = SF_SPEECH_PIECE;
}

static inline void sf_speech_framer_set_piece_len(sf_speech_framer *f, int piece_len) {
  if (piece_len <= 0 || piece_len > SF_SPEECH_PIECE) {
    f->piece_len = SF_SPEECH_PIECE;
  } else if (piece_len < 160) {
    f->piece_len = 160;
  } else {
    f->piece_len = piece_len;
  }
}

static inline int sf_speech_piece_len_for(int voice_call, int piece_ms) {
  if (piece_ms >= 10 && piece_ms <= 100) {
    int n = (SF_SPEECH_RATE * piece_ms) / 1000;
    return n > SF_SPEECH_PIECE ? SF_SPEECH_PIECE : (n < 160 ? 160 : n);
  }
  return voice_call ? SF_SPEECH_VOICE_PIECE : SF_SPEECH_PIECE;
}

// Update the input sample rate across a route change without discarding the partial 100 ms piece in flight.
static inline void sf_speech_framer_set_rate(sf_speech_framer *f, double in_rate) {
  double r = in_rate > 0.0 ? in_rate : SF_SPEECH_RATE;
  if (f->in_rate == r) return;
  f->in_rate = r;
  f->at = 0.0;
  f->has_last = 0;
}

// How loud a piece's RMS (0..1 of full scale) is shown: -50 dBFS silent, -10 dBFS and over full.
static inline double sf_speech_level_of(double rms) {
  if (rms <= 0.0) return 0.0;
  double db = 20.0 * log10(rms);
  double l = (db + 50.0) / 40.0;
  return l < 0.0 ? 0.0 : (l > 1.0 ? 1.0 : l);
}

static inline void sf_speech_framer_out(sf_speech_framer *f, float x, sf_speech_piece_fn emit, void *ctx) {
  if (x > 1.0f) x = 1.0f;
  if (x < -1.0f) x = -1.0f;
  int target = (f->piece_len > 0 && f->piece_len <= SF_SPEECH_PIECE) ? f->piece_len : SF_SPEECH_PIECE;
  f->piece[f->n++] = (int16_t)lrintf(x * 32767.0f);
  f->sumsq += (double)x * (double)x;
  if (f->n >= target) {
    double rms = sqrt(f->sumsq / (double)f->n);
    emit(ctx, f->piece, f->n, sf_speech_level_of(rms));
    f->n = 0;
    f->sumsq = 0.0;
  }
}

// Mono float samples at the framer's rate in; each 100 ms of 16 kHz out to `emit` (linear between samples: speech's
// band is well under 8 kHz, and what a recognizer is fed needs no better).
static inline void sf_speech_framer_push_f32(sf_speech_framer *f, const float *x, int n, sf_speech_piece_fn emit, void *ctx) {
  double step = f->in_rate / (double)SF_SPEECH_RATE;
  for (int i = 0; i < n; i++) {
    float cur = x[i];
    if (!f->has_last) {
      f->last = cur;
      f->has_last = 1;
      f->at = 0.0;
      sf_speech_framer_out(f, cur, emit, ctx);
      f->at += step;
      continue;
    }
    // (the output samples that fall between the last input sample and this one)
    while (f->at <= 1.0) {
      float y = f->last + (cur - f->last) * (float)f->at;
      sf_speech_framer_out(f, y, emit, ctx);
      f->at += step;
    }
    f->at -= 1.0;
    f->last = cur;
  }
}

static inline void sf_speech_framer_push_s16(sf_speech_framer *f, const int16_t *x, int n, sf_speech_piece_fn emit, void *ctx) {
  float buf[512];
  while (n > 0) {
    int k = n > 512 ? 512 : n;
    for (int i = 0; i < k; i++) buf[i] = (float)x[i] / 32768.0f;
    sf_speech_framer_push_f32(f, buf, k, emit, ctx);
    x += k;
    n -= k;
  }
}

// ---- the messages

// `text` (`len` bytes of UTF-8) as a JSON string's inside, into `out` (`cap` bytes, NUL-ended); its length, or -1
// where it does not fit.
static inline int sf_speech_json_escape(char *out, size_t cap, const char *text, size_t len) {
  size_t o = 0;
  for (size_t i = 0; i < len; i++) {
    unsigned char c = (unsigned char)text[i];
    const char *esc = NULL;
    char u[8];
    if (c == '"') esc = "\\\"";
    else if (c == '\\') esc = "\\\\";
    else if (c == '\n') esc = "\\n";
    else if (c == '\r') esc = "\\r";
    else if (c == '\t') esc = "\\t";
    else if (c < 0x20) {
      snprintf(u, sizeof u, "\\u%04x", c);
      esc = u;
    }
    if (esc) {
      size_t k = strlen(esc);
      if (o + k + 1 > cap) return -1;
      memcpy(out + o, esc, k);
      o += k;
    } else {
      if (o + 2 > cap) return -1;
      out[o++] = (char)c;
    }
  }
  out[o] = 0;
  return (int)o;
}

// `{"event":EVENT,"text":TEXT}` (partial, final) or `{"event":"error","code":CODE,"message":TEXT}` into `out`; its
// length, or -1.
static inline int sf_speech_json_words_gen(char *out, size_t cap, const char *event, const char *key, const char *text, size_t len, uint64_t req_gen) {
  int head = req_gen > 0
      ? snprintf(out, cap, "{\"event\":\"%s\",\"gen\":%llu,\"%s\":\"", event, (unsigned long long)req_gen, key)
      : snprintf(out, cap, "{\"event\":\"%s\",\"%s\":\"", event, key);
  if (head < 0 || (size_t)head >= cap) return -1;
  int body = sf_speech_json_escape(out + head, cap - (size_t)head, text, len);
  if (body < 0 || (size_t)(head + body + 3) > cap) return -1;
  memcpy(out + head + body, "\"}", 3);
  return head + body + 2;
}

static inline int sf_speech_json_words(char *out, size_t cap, const char *event, const char *key, const char *text, size_t len) {
  return sf_speech_json_words_gen(out, cap, event, key, text, len, 0);
}

static inline int sf_speech_json_event_gen(char *out, size_t cap, const char *event, uint64_t req_gen) {
  return req_gen > 0
      ? snprintf(out, cap, "{\"event\":\"%s\",\"gen\":%llu}", event, (unsigned long long)req_gen)
      : snprintf(out, cap, "{\"event\":\"%s\"}", event);
}

static inline int sf_speech_json_error_gen(char *out, size_t cap, const char *code, const char *message, size_t len, uint64_t req_gen) {
  int head = req_gen > 0
      ? snprintf(out, cap, "{\"event\":\"error\",\"gen\":%llu,\"code\":\"%s\",\"message\":\"", (unsigned long long)req_gen, code)
      : snprintf(out, cap, "{\"event\":\"error\",\"code\":\"%s\",\"message\":\"", code);
  if (head < 0 || (size_t)head >= cap) return -1;
  int body = sf_speech_json_escape(out + head, cap - (size_t)head, message, len);
  if (body < 0 || (size_t)(head + body + 3) > cap) return -1;
  memcpy(out + head + body, "\"}", 3);
  return head + body + 2;
}

static inline int sf_speech_json_error(char *out, size_t cap, const char *code, const char *message, size_t len) {
  return sf_speech_json_error_gen(out, cap, code, message, len, 0);
}

static inline int sf_speech_json_pcm_gen(char *out, size_t cap, double level, int ms, uint64_t req_gen) {
  return req_gen > 0
      ? snprintf(out, cap, "{\"event\":\"pcm\",\"gen\":%llu,\"rms\":%.3f,\"ms\":%d}", (unsigned long long)req_gen, level, ms)
      : snprintf(out, cap, "{\"event\":\"pcm\",\"rms\":%.3f,\"ms\":%d}", level, ms);
}

static inline int sf_speech_json_pcm(char *out, size_t cap, double level, int ms) {
  return sf_speech_json_pcm_gen(out, cap, level, ms, 0);
}

static inline int sf_speech_json_level_gen(char *out, size_t cap, double level, uint64_t req_gen) {
  return req_gen > 0
      ? snprintf(out, cap, "{\"event\":\"level\",\"gen\":%llu,\"level\":%.3f}", (unsigned long long)req_gen, level)
      : snprintf(out, cap, "{\"event\":\"level\",\"level\":%.3f}", level);
}

static inline int sf_speech_json_level(char *out, size_t cap, double level) {
  return sf_speech_json_level_gen(out, cap, level, 0);
}

// What `speech.start`'s argument says: its mode (`native` or `pcm`) and locale, into `mode` and `locale` (NUL-ended,
// `cap` bytes each; "" where not said). A small reader of the app's own two keys, read by length (never NUL-ended).
static inline void sf_speech_arg_text(const char *arg, size_t len, const char *key, char *out, size_t cap) {
  out[0] = 0;
  char pat[32];
  int pl = snprintf(pat, sizeof pat, "\"%s\":\"", key);
  if (pl <= 0 || (size_t)pl >= sizeof pat) return;
  for (size_t i = 0; i + (size_t)pl <= len; i++) {
    if (memcmp(arg + i, pat, (size_t)pl) == 0) {
      size_t j = i + (size_t)pl, o = 0;
      while (j < len && arg[j] != '"' && o + 1 < cap) {
        // (an escaped character taken as it is: the app's mode and locale never hold one)
        out[o++] = arg[j++];
      }
      out[o] = 0;
      return;
    }
  }
}

static inline int sf_speech_arg_bool(const char *arg, size_t len, const char *key) {
  char pat[32];
  int pl = snprintf(pat, sizeof pat, "\"%s\":", key);
  if (pl <= 0 || (size_t)pl >= sizeof pat) return 0;
  for (size_t i = 0; i + (size_t)pl <= len; i++) {
    if (memcmp(arg + i, pat, (size_t)pl) == 0) {
      size_t j = i + (size_t)pl;
      while (j < len && (arg[j] == ' ' || arg[j] == '\t')) j++;
      if (j + 4 <= len && memcmp(arg + j, "true", 4) == 0) return 1;
      return 0;
    }
  }
  return 0;
}

static inline int sf_speech_arg_int(const char *arg, size_t len, const char *key, int fallback) {
  char pat[32];
  int pl = snprintf(pat, sizeof pat, "\"%s\":", key);
  if (pl <= 0 || (size_t)pl >= sizeof pat) return fallback;
  for (size_t i = 0; i + (size_t)pl <= len; i++) {
    if (memcmp(arg + i, pat, (size_t)pl) == 0) {
      size_t j = i + (size_t)pl;
      while (j < len && (arg[j] == ' ' || arg[j] == '\t')) j++;
      if (j >= len || arg[j] < '0' || arg[j] > '9') return fallback;
      int v = 0;
      while (j < len && arg[j] >= '0' && arg[j] <= '9') {
        if (v > 100000) return fallback;
        v = v * 10 + (arg[j] - '0');
        j++;
      }
      return v;
    }
  }
  return fallback;
}

static inline uint64_t sf_speech_arg_u64(const char *arg, size_t len, const char *key) {
  char pat[32];
  int pl = snprintf(pat, sizeof pat, "\"%s\":", key);
  if (pl <= 0 || (size_t)pl >= sizeof pat) return 0;
  for (size_t i = 0; i + (size_t)pl <= len; i++) {
    if (memcmp(arg + i, pat, (size_t)pl) == 0) {
      size_t j = i + (size_t)pl;
      while (j < len && (arg[j] == ' ' || arg[j] == '\t')) j++;
      if (j >= len || arg[j] < '0' || arg[j] > '9') return 0;
      uint64_t v = 0;
      while (j < len && arg[j] >= '0' && arg[j] <= '9') {
        uint64_t d = (uint64_t)(arg[j] - '0');
        if (v > (UINT64_MAX - d) / 10) return 0;
        v = v * 10 + d;
        j++;
      }
      return v;
    }
  }
  return 0;
}

// ---- one voice input at a time (the platforms' own threads and callbacks around it)
//
// Each start is a generation of its own; what a callback of an older one says (a permission answered after its stop,
// a recognizer's words after a cancel) is dropped. A stop before the microphone runs (its permission still asked) ends
// it at once and makes any later answer an older generation's, so the microphone never opens after it was let go.
// Its end is said once a generation; a new start may be ended (and refused) again.

typedef struct {
  uint64_t gen;
  int ended;
  int committing;
  int running;
} sf_speech_gate;

// A start as generation `gen` (newer than any before it).
static inline void sf_speech_gate_start_at(sf_speech_gate *g, uint64_t gen) {
  g->gen = gen;
  g->ended = 0;
  g->committing = 0;
  g->running = 0;
}

// A start: its generation.
static inline uint64_t sf_speech_gate_start(sf_speech_gate *g) {
  sf_speech_gate_start_at(g, g->gen + 1);
  return g->gen;
}

// Whether start `gen` may still open the microphone (its permission answered): its own and not ended.
static inline int sf_speech_gate_may_run(const sf_speech_gate *g, uint64_t gen) {
  return gen == g->gen && !g->ended;
}

// Start `gen`'s microphone running.
static inline void sf_speech_gate_ran(sf_speech_gate *g, uint64_t gen) {
  if (gen == g->gen && !g->ended) g->running = 1;
}

#define SF_SPEECH_STOP_NOTHING 0
#define SF_SPEECH_STOP_END 1
#define SF_SPEECH_STOP_AWAIT 2

// A stop: nothing where nothing runs (none begun, or ended); its last words awaited where a recognizer has them (a
// commit with `awaits`: `final` then `ended` to come); else ended now, every older callback then another
// generation's.
static inline int sf_speech_gate_stop(sf_speech_gate *g, int commit, int awaits) {
  if (g->ended || g->gen == 0) return SF_SPEECH_STOP_NOTHING;
  if (commit && awaits && g->running) {
    g->committing = 1;
    return SF_SPEECH_STOP_AWAIT;
  }
  g->ended = 1;
  g->running = 0;
  g->gen++;
  return SF_SPEECH_STOP_END;
}

// Generation `gen` ended (its last words come, or it failed): whether its end is to be said (once, its own).
static inline int sf_speech_gate_end(sf_speech_gate *g, uint64_t gen) {
  if (gen != g->gen || g->ended) return 0;
  g->ended = 1;
  g->running = 0;
  return 1;
}

#endif
