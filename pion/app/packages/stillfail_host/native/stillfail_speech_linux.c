// The app's voice input on Linux: its native half of sfbase's speech_input.pion (speech_calls_utf8.h's calls). The
// microphone is PulseAudio's (PipeWire answers it too) through its simple API, opened at 16 kHz mono s16le from
// `libpulse-simple.so.0` as it is first asked for (dlopen: a desktop with neither has the app all the same, its voice
// input said `unavailable`), read on a thread of its own in 100 ms pieces handed on as `pcm` (speech_pcm.h), detached:
// a stop moves the generation on and says `ended` at once, the reader letting its stream go as it sees it. Linux has
// no system dictation of its own: `native` is `unavailable` and `speech.capabilities` says so, so the app offers a
// plugin's way.
#define _GNU_SOURCE
#include <dlfcn.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "speech_calls_utf8.h"
#include "speech_pcm.h"

extern void mb_post(const char *channel, const char *json, size_t len, const uint8_t *bytes, size_t blen);

// (pulse/simple.h's, as the library has them: declared here, the library opened as it is needed)
typedef struct pa_simple pa_simple;
typedef struct {
  int format;
  uint32_t rate;
  uint8_t channels;
} sf_pa_sample_spec;
#define SF_PA_SAMPLE_S16LE 3
#define SF_PA_STREAM_RECORD 2
typedef pa_simple *(*sf_pa_new_fn)(const char *, const char *, int, const char *, const char *, const sf_pa_sample_spec *, const void *, const void *, int *);
typedef int (*sf_pa_read_fn)(pa_simple *, void *, size_t, int *);
typedef void (*sf_pa_free_fn)(pa_simple *);

static struct {
  int tried;
  sf_pa_new_fn open;
  sf_pa_read_fn read;
  sf_pa_free_fn free;
} g_pa;
static pthread_mutex_t g_speech_lock = PTHREAD_MUTEX_INITIALIZER;
static atomic_uint_fast64_t g_speech_gen;
// (under g_speech_lock) the generation of the reader running now, 0 none: a stop only moves the generation on, the
// reader (detached) seeing it within a piece and letting its stream go itself, so the UI's thread never waits for it
static uint64_t g_live;
static uint64_t g_live_req_gen;

static int sf_pa_load(void) {
  if (!g_pa.tried) {
    g_pa.tried = 1;
    void *lib = dlopen("libpulse-simple.so.0", RTLD_NOW | RTLD_LOCAL);
    if (lib) {
      g_pa.open = (sf_pa_new_fn)dlsym(lib, "pa_simple_new");
      g_pa.read = (sf_pa_read_fn)dlsym(lib, "pa_simple_read");
      g_pa.free = (sf_pa_free_fn)dlsym(lib, "pa_simple_free");
    }
  }
  return g_pa.open && g_pa.read && g_pa.free;
}

static void sf_speech_post_simple(const char *event, uint64_t req_gen) {
  char buf[96];
  int n = sf_speech_json_event_gen(buf, sizeof buf, event, req_gen);
  mb_post("speech", buf, (size_t)n, NULL, 0);
}

static void sf_speech_post_error(const char *code, uint64_t req_gen) {
  char buf[160];
  int n = sf_speech_json_error_gen(buf, sizeof buf, code, "", 0, req_gen);
  if (n > 0) mb_post("speech", buf, (size_t)n, NULL, 0);
}

typedef struct {
  uint64_t gen;
  uint64_t req_gen;
  int piece_len;
} sf_speech_run;

static void sf_speech_piece(void *ctx, const int16_t *s16, int n, double level) {
  sf_speech_run *run = (sf_speech_run *)ctx;
  if (run->gen != atomic_load(&g_speech_gen)) return;
  char head[128];
  int len = sf_speech_json_pcm_gen(head, sizeof head, level, n * 1000 / SF_SPEECH_RATE, run->req_gen);
  if (len > 0) mb_post("speech", head, (size_t)len, (const uint8_t *)s16, (size_t)n * 2);
}

// (a reader's failure: said where it is still the one running, which then runs no more)
static void sf_speech_reader_failed(sf_speech_run *run, const char *code) {
  pthread_mutex_lock(&g_speech_lock);
  int mine = run->gen == atomic_load(&g_speech_gen) && g_live == run->gen;
  if (mine) g_live = 0;
  pthread_mutex_unlock(&g_speech_lock);
  if (mine) sf_speech_post_error(code, run->req_gen);
}

// (whose app the system's sound settings say records: the product this app is, as stillfail_station_linux.c reads it)
static const char *sf_speech_product(void) {
  const char *id = getenv("STILLFAIL_STATION_ID");
  return id && strcmp(id, "monoid") == 0 ? "monoid" : "still.fail";
}

static void *sf_speech_reader(void *arg) {
  sf_speech_run *run = (sf_speech_run *)arg;
  sf_pa_sample_spec spec = {SF_PA_SAMPLE_S16LE, SF_SPEECH_RATE, 1};
  int err = 0;
  pa_simple *pa = g_pa.open(NULL, sf_speech_product(), SF_PA_STREAM_RECORD, NULL, "voice input", &spec, NULL, NULL, &err);
  if (!pa) {
    sf_speech_reader_failed(run, "unavailable");
    free(run);
    return NULL;
  }
  if (run->gen == atomic_load(&g_speech_gen)) sf_speech_post_simple("started", run->req_gen);
  sf_speech_framer framer;
  sf_speech_framer_reset(&framer, SF_SPEECH_RATE);
  int piece_len = (run->piece_len > 0 && run->piece_len <= SF_SPEECH_PIECE) ? run->piece_len : SF_SPEECH_PIECE;
  sf_speech_framer_set_piece_len(&framer, piece_len);
  int chunk_samples = piece_len / 2;
  if (chunk_samples < 160) chunk_samples = 160;
  int16_t buf[SF_SPEECH_PIECE / 2];
  while (run->gen == atomic_load(&g_speech_gen)) {
    if (g_pa.read(pa, buf, (size_t)chunk_samples * sizeof(int16_t), &err) < 0) {
      sf_speech_reader_failed(run, "failed");
      break;
    }
    sf_speech_framer_push_s16(&framer, buf, chunk_samples, sf_speech_piece, run);
  }
  g_pa.free(pa);
  free(run);
  return NULL;
}

// (under g_speech_lock) the reader running now let go of: its generation moved on, never waited for; whether one ran
static int sf_speech_let_go(uint64_t *out_req_gen) {
  if (!g_live) return 0;
  if (out_req_gen) *out_req_gen = g_live_req_gen;
  atomic_fetch_add(&g_speech_gen, 1);
  g_live = 0;
  g_live_req_gen = 0;
  return 1;
}

int sf_speech_said_utf8(const char *name, size_t name_len, invar_utf8_sink_fn reply, void *reply_ctx) {
  if (!sf_speech_name_is(name, name_len, "speech.capabilities")) return 0;
  const char *said = sf_pa_load() ? "{\"native\":false,\"pcm\":true,\"device\":true}" : "{\"native\":false,\"pcm\":false,\"device\":true}";
  reply(reply_ctx, said, strlen(said));
  return 1;
}

int sf_speech_tell_utf8(const char *name, size_t name_len, const char *arg, size_t arg_len) {
  if (sf_speech_name_is(name, name_len, "speech.start")) {
    char mode[16];
    sf_speech_arg_text(arg, arg_len, "mode", mode, sizeof mode);
    uint64_t req_gen = sf_speech_arg_u64(arg, arg_len, "gen");
    pthread_mutex_lock(&g_speech_lock);
    sf_speech_let_go(NULL);
    if (strcmp(mode, "pcm") != 0 || !sf_pa_load()) {
      pthread_mutex_unlock(&g_speech_lock);
      sf_speech_post_error("unavailable", req_gen);
      return 1;
    }
    sf_speech_run *run = calloc(1, sizeof *run);
    if (run) {
      int voice_call = sf_speech_arg_bool(arg, arg_len, "voiceCall");
      int piece_ms = sf_speech_arg_int(arg, arg_len, "pieceMs", 0);
      run->piece_len = sf_speech_piece_len_for(voice_call, piece_ms);
      run->req_gen = req_gen;
      run->gen = atomic_fetch_add(&g_speech_gen, 1) + 1;
    }
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    pthread_t thread;
    if (run && pthread_create(&thread, &attr, sf_speech_reader, run) == 0) {
      g_live = run->gen;
      g_live_req_gen = run->req_gen;
      pthread_mutex_unlock(&g_speech_lock);
    } else {
      pthread_mutex_unlock(&g_speech_lock);
      free(run);
      sf_speech_post_error("failed", req_gen);
    }
    pthread_attr_destroy(&attr);
    return 1;
  }
  if (sf_speech_name_is(name, name_len, "speech.stop")) {
    uint64_t done_req_gen = 0;
    pthread_mutex_lock(&g_speech_lock);
    int was = sf_speech_let_go(&done_req_gen);
    pthread_mutex_unlock(&g_speech_lock);
    if (was) sf_speech_post_simple("ended", done_req_gen);
    return 1;
  }
  return 0;
}
