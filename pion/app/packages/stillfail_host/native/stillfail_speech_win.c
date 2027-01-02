// The app's voice input on Windows: its native half of sfbase's speech_input.pion (speech_calls_utf8.h's calls). The
// microphone is the system's default recording device through waveIn (winmm), opened at 16 kHz mono 16-bit (the
// system's mapper converts), its buffers read on a thread of their own as they fill and handed on in 100 ms pieces as
// `pcm` (speech_pcm.h), detached: a stop moves the generation on, wakes it and says `ended` at once. Windows' own dictation is reached by no API a desktop app may drive: `native` is
// `unavailable` and `speech.capabilities` says so, so the app offers a plugin's way; with no recording device, neither.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <mmsystem.h>
#include <stdint.h>
#include <stdlib.h>

#include "speech_calls_utf8.h"
#include "speech_pcm.h"

extern void mb_post(const char *channel, const char *json, size_t len, const uint8_t *bytes, size_t blen);

#define SF_WIN_BUFS 4

static SRWLOCK g_speech_lock = SRWLOCK_INIT;
static volatile LONG g_speech_gen;
// (under g_speech_lock) the reader running now: its generation (0 none) and the event that wakes it, which it closes
// itself as it ends (taking the lock, so a stop never sets one closed). A stop moves the generation on and sets it,
// never waiting for the reader: the UI's thread is never held by the device.
static LONG g_live;
static uint64_t g_live_req_gen;
static HANDLE g_live_filled;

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
  LONG gen;
  uint64_t req_gen;
  HANDLE filled;
  int piece_len;
  // (each reader's own buffers: one let go of may still be ending as the next begins)
  int16_t data[SF_WIN_BUFS][SF_SPEECH_PIECE];
} sf_speech_run;

// (a reader done: its event closed under the lock, its failure said where it is still the one running)
static void sf_speech_reader_done(sf_speech_run *run, const char *failed) {
  AcquireSRWLockExclusive(&g_speech_lock);
  int mine = run->gen == g_speech_gen && g_live == run->gen;
  if (g_live_filled == run->filled) g_live_filled = NULL;
  if (mine && failed) g_live = 0;
  CloseHandle(run->filled);
  ReleaseSRWLockExclusive(&g_speech_lock);
  if (mine && failed) sf_speech_post_error(failed, run->req_gen);
  free(run);
}

static void sf_speech_piece(void *ctx, const int16_t *s16, int n, double level) {
  sf_speech_run *run = (sf_speech_run *)ctx;
  if (run->gen != g_speech_gen) return;
  char head[128];
  int len = sf_speech_json_pcm_gen(head, sizeof head, level, n * 1000 / SF_SPEECH_RATE, run->req_gen);
  if (len > 0) mb_post("speech", head, (size_t)len, (const uint8_t *)s16, (size_t)n * 2);
}

static DWORD WINAPI sf_speech_reader(LPVOID arg) {
  sf_speech_run *run = (sf_speech_run *)arg;
  WAVEFORMATEX fmt = {0};
  fmt.wFormatTag = WAVE_FORMAT_PCM;
  fmt.nChannels = 1;
  fmt.nSamplesPerSec = SF_SPEECH_RATE;
  fmt.wBitsPerSample = 16;
  fmt.nBlockAlign = 2;
  fmt.nAvgBytesPerSec = SF_SPEECH_RATE * 2;
  HWAVEIN in = NULL;
  if (waveInOpen(&in, WAVE_MAPPER, &fmt, (DWORD_PTR)run->filled, 0, CALLBACK_EVENT) != MMSYSERR_NOERROR) {
    sf_speech_reader_done(run, "unavailable");
    return 0;
  }
  int piece_len = (run->piece_len > 0 && run->piece_len <= SF_SPEECH_PIECE) ? run->piece_len : SF_SPEECH_PIECE;
  WAVEHDR hdr[SF_WIN_BUFS];
  for (int i = 0; i < SF_WIN_BUFS; i++) {
    memset(&hdr[i], 0, sizeof hdr[i]);
    hdr[i].lpData = (LPSTR)run->data[i];
    hdr[i].dwBufferLength = (DWORD)(piece_len * (int)sizeof(int16_t));
    waveInPrepareHeader(in, &hdr[i], sizeof hdr[i]);
    waveInAddBuffer(in, &hdr[i], sizeof hdr[i]);
  }
  sf_speech_framer framer;
  sf_speech_framer_reset(&framer, SF_SPEECH_RATE);
  sf_speech_framer_set_piece_len(&framer, piece_len);
  const char *failed = NULL;
  if (waveInStart(in) != MMSYSERR_NOERROR) {
    failed = "unavailable";
  } else {
    if (run->gen == g_speech_gen) sf_speech_post_simple("started", run->req_gen);
    while (run->gen == g_speech_gen) {
      WaitForSingleObject(run->filled, 100);
      for (int i = 0; i < SF_WIN_BUFS && run->gen == g_speech_gen; i++) {
        if (hdr[i].dwFlags & WHDR_DONE) {
          sf_speech_framer_push_s16(&framer, (const int16_t *)hdr[i].lpData, (int)(hdr[i].dwBytesRecorded / 2), sf_speech_piece, run);
          hdr[i].dwFlags &= ~WHDR_DONE;
          hdr[i].dwBytesRecorded = 0;
          waveInAddBuffer(in, &hdr[i], sizeof hdr[i]);
        }
      }
    }
  }
  waveInReset(in);
  for (int i = 0; i < SF_WIN_BUFS; i++) waveInUnprepareHeader(in, &hdr[i], sizeof hdr[i]);
  waveInClose(in);
  sf_speech_reader_done(run, failed);
  return 0;
}

// (under g_speech_lock) the reader running now let go of: its generation moved on and its wait woken, never waited
// for; whether one ran
static int sf_speech_let_go(uint64_t *out_req_gen) {
  if (!g_live) return 0;
  if (out_req_gen) *out_req_gen = g_live_req_gen;
  InterlockedIncrement(&g_speech_gen);
  if (g_live_filled) SetEvent(g_live_filled);
  g_live = 0;
  g_live_req_gen = 0;
  g_live_filled = NULL;
  return 1;
}

int sf_speech_said_utf8(const char *name, size_t name_len, invar_utf8_sink_fn reply, void *reply_ctx) {
  if (!sf_speech_name_is(name, name_len, "speech.capabilities")) return 0;
  const char *said = waveInGetNumDevs() > 0 ? "{\"native\":false,\"pcm\":true,\"device\":true}" : "{\"native\":false,\"pcm\":false,\"device\":true}";
  reply(reply_ctx, said, strlen(said));
  return 1;
}

int sf_speech_tell_utf8(const char *name, size_t name_len, const char *arg, size_t arg_len) {
  if (sf_speech_name_is(name, name_len, "speech.start")) {
    char mode[16];
    sf_speech_arg_text(arg, arg_len, "mode", mode, sizeof mode);
    uint64_t req_gen = sf_speech_arg_u64(arg, arg_len, "gen");
    AcquireSRWLockExclusive(&g_speech_lock);
    sf_speech_let_go(NULL);
    if (strcmp(mode, "pcm") != 0 || waveInGetNumDevs() == 0) {
      ReleaseSRWLockExclusive(&g_speech_lock);
      sf_speech_post_error("unavailable", req_gen);
      return 1;
    }
    sf_speech_run *run = (sf_speech_run *)calloc(1, sizeof *run);
    if (run) {
      int voice_call = sf_speech_arg_bool(arg, arg_len, "voiceCall");
      int piece_ms = sf_speech_arg_int(arg, arg_len, "pieceMs", 0);
      run->piece_len = sf_speech_piece_len_for(voice_call, piece_ms);
      run->req_gen = req_gen;
      run->filled = CreateEventW(NULL, FALSE, FALSE, NULL);
    }
    if (run && run->filled) run->gen = InterlockedIncrement(&g_speech_gen);
    HANDLE thread = run && run->filled ? CreateThread(NULL, 0, sf_speech_reader, run, 0, NULL) : NULL;
    if (thread) {
      // (detached: the reader ends itself)
      CloseHandle(thread);
      g_live = run->gen;
      g_live_req_gen = run->req_gen;
      g_live_filled = run->filled;
      ReleaseSRWLockExclusive(&g_speech_lock);
    } else {
      ReleaseSRWLockExclusive(&g_speech_lock);
      if (run && run->filled) CloseHandle(run->filled);
      free(run);
      sf_speech_post_error("failed", req_gen);
    }
    return 1;
  }
  if (sf_speech_name_is(name, name_len, "speech.stop")) {
    uint64_t done_req_gen = 0;
    AcquireSRWLockExclusive(&g_speech_lock);
    int was = sf_speech_let_go(&done_req_gen);
    ReleaseSRWLockExclusive(&g_speech_lock);
    if (was) sf_speech_post_simple("ended", done_req_gen);
    return 1;
  }
  return 0;
}
