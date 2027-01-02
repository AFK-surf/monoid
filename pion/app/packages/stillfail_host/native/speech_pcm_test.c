// speech_pcm.h's own test (pure C, any platform; pion-ui.yml runs it under ASan/UBSan): the framer makes 16 kHz
// 100 ms pieces of any rate, as many as the time it was given and no sample lost between pushes, louder for louder
// sound; what is said is valid JSON, escaped; the app's two keys read by length alone.
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>

#include "speech_pcm.h"

#define CHECK(c, msg)                                   \
  do {                                                  \
    if (!(c)) {                                         \
      fprintf(stderr, "speech_pcm_test: %s\n", (msg));  \
      exit(1);                                          \
    }                                                   \
  } while (0)

typedef struct {
  int pieces;
  int samples;
  double level;
  int16_t first;
} said;

static void take(void *ctx, const int16_t *s16, int n, double level) {
  said *s = (said *)ctx;
  if (s->pieces == 0) s->first = s16[0];
  s->pieces++;
  s->samples += n;
  s->level = level;
}

// `secs` of a sine of `amp` at `rate`, pushed in uneven pieces
static said run(double rate, double secs, float amp) {
  sf_speech_framer f;
  sf_speech_framer_reset(&f, rate);
  said s = {0, 0, 0.0, 0};
  int total = (int)(rate * secs);
  float *x = malloc(sizeof(float) * (size_t)total);
  for (int i = 0; i < total; i++) x[i] = amp * sinf((float)(2.0 * 3.141592653589793 * 440.0 * i / rate));
  int at = 0, step = 37;
  while (at < total) {
    int k = total - at < step ? total - at : step;
    sf_speech_framer_push_f32(&f, x + at, k, take, &s);
    at += k;
    step = step == 37 ? 1013 : 37;
  }
  free(x);
  return s;
}

int main(void) {
  // (a second at any rate: ten pieces of 1600)
  double rates[] = {8000.0, 16000.0, 44100.0, 48000.0};
  for (int i = 0; i < 4; i++) {
    said s = run(rates[i], 1.0, 0.5f);
    CHECK(s.pieces == 10 || s.pieces == 9, "a second is ten pieces at any rate");
    CHECK(s.samples == s.pieces * SF_SPEECH_PIECE, "pieces are whole");
  }
  said loud = run(48000.0, 0.5, 0.5f);
  said quiet = run(48000.0, 0.5, 0.005f);
  said none = run(48000.0, 0.5, 0.0f);
  CHECK(loud.level > quiet.level && quiet.level > none.level, "louder is louder");
  CHECK(none.level == 0.0 && loud.level <= 1.0, "levels within 0..1");
  CHECK(sf_speech_level_of(1.0) == 1.0 && sf_speech_level_of(0.001) < 0.3, "dB scale");

  // (a second across route switches: 48 kHz built-in mic <-> 16 kHz / 8 kHz Bluetooth HFP)
  sf_speech_framer fr_switch;
  sf_speech_framer_reset(&fr_switch, 48000.0);
  said sw = {0, 0, 0.0, 0};
  double switch_rates[] = {48000.0, 16000.0, 8000.0, 48000.0};
  for (int r = 0; r < 4; r++) {
    sf_speech_framer_set_rate(&fr_switch, switch_rates[r]);
    int n = (int)(switch_rates[r] * 0.25);
    float *seg = malloc(sizeof(float) * (size_t)n);
    for (int i = 0; i < n; i++) seg[i] = 0.5f * sinf((float)(2.0 * 3.141592653589793 * 440.0 * i / switch_rates[r]));
    sf_speech_framer_push_f32(&fr_switch, seg, n, take, &sw);
    free(seg);
  }
  CHECK(sw.pieces == 10 || sw.pieces == 9, "route switches preserve total 100 ms pieces");
  CHECK(sw.samples == sw.pieces * SF_SPEECH_PIECE && sw.level > 0.0 && sw.level <= 1.0, "route switches keep valid levels");

  // (16-bit in: the same)
  sf_speech_framer f;
  sf_speech_framer_reset(&f, SF_SPEECH_RATE);
  said s16 = {0, 0, 0.0, 0};
  int16_t pcm[4000];
  for (int i = 0; i < 4000; i++) pcm[i] = (int16_t)(i % 2 ? 1000 : -1000);
  sf_speech_framer_push_s16(&f, pcm, 4000, take, &s16);
  CHECK(s16.pieces == 2 && s16.first == -1000, "16-bit kept as it was at 16 kHz");

  // (what is said)
  char buf[256];
  int n = sf_speech_json_words(buf, sizeof buf, "partial", "text", "说\"hi\"\n\\", strlen("说\"hi\"\n\\"));
  CHECK(n > 0 && strcmp(buf, "{\"event\":\"partial\",\"text\":\"说\\\"hi\\\"\\n\\\\\"}") == 0, "words escaped");
  n = sf_speech_json_error(buf, sizeof buf, "denied", "\x01", 1);
  CHECK(n > 0 && strcmp(buf, "{\"event\":\"error\",\"code\":\"denied\",\"message\":\"\\u0001\"}") == 0, "control characters escaped");
  char small[24];
  CHECK(sf_speech_json_words(small, sizeof small, "final", "text", "0123456789abcdef", 16) == -1, "too long refused, never cut");
  n = sf_speech_json_pcm(buf, sizeof buf, 0.25, 100);
  CHECK(n > 0 && strcmp(buf, "{\"event\":\"pcm\",\"rms\":0.250,\"ms\":100}") == 0, "pcm head");

  // (the start's argument, never NUL-ended: read by its length alone)
  const char arg[] = "{\"mode\":\"native\",\"locale\":\"zh-CN\"}XXXX";
  char mode[16], locale[16], none_said[8];
  sf_speech_arg_text(arg, sizeof arg - 5, "mode", mode, sizeof mode);
  sf_speech_arg_text(arg, sizeof arg - 5, "locale", locale, sizeof locale);
  sf_speech_arg_text(arg, 10, "locale", none_said, sizeof none_said);
  CHECK(strcmp(mode, "native") == 0 && strcmp(locale, "zh-CN") == 0, "keys read");
  CHECK(none_said[0] == 0, "nothing read past its length");

  // (20 ms voice-call framing and arg parsing; default stays 100 ms / 1600 samples)
  const char varg[] = "{\"mode\":\"pcm\",\"voiceCall\":true,\"pieceMs\":20,\"gen\":42}XXXX";
  CHECK(sf_speech_arg_bool(varg, sizeof varg - 5, "voiceCall") == 1, "voiceCall bool parsed");
  CHECK(sf_speech_arg_bool(arg, sizeof arg - 5, "voiceCall") == 0, "missing voiceCall defaults to 0");
  CHECK(sf_speech_arg_int(varg, sizeof varg - 5, "pieceMs", 0) == 20, "pieceMs int parsed");
  CHECK(sf_speech_arg_u64(varg, sizeof varg - 5, "gen") == 42ULL, "gen u64 parsed");
  CHECK(sf_speech_arg_u64(arg, sizeof arg - 5, "gen") == 0ULL, "missing gen defaults to 0");
  n = sf_speech_json_event_gen(buf, sizeof buf, "ended", 42ULL);
  CHECK(n > 0 && strcmp(buf, "{\"event\":\"ended\",\"gen\":42}") == 0, "ended with gen");
  n = sf_speech_json_pcm_gen(buf, sizeof buf, 0.25, 20, 42ULL);
  CHECK(n > 0 && strcmp(buf, "{\"event\":\"pcm\",\"gen\":42,\"rms\":0.250,\"ms\":20}") == 0, "pcm with gen");
  n = sf_speech_json_error_gen(buf, sizeof buf, "denied", "no", 2, 42ULL);
  CHECK(n > 0 && strcmp(buf, "{\"event\":\"error\",\"gen\":42,\"code\":\"denied\",\"message\":\"no\"}") == 0, "error with gen");
  CHECK(sf_speech_piece_len_for(0, 0) == SF_SPEECH_PIECE, "dictation default stays 1600");
  CHECK(sf_speech_piece_len_for(1, 0) == SF_SPEECH_VOICE_PIECE, "voiceCall default is 320 (20 ms)");
  CHECK(sf_speech_piece_len_for(1, 20) == 320, "pieceMs 20 is 320 samples");
  CHECK(sf_speech_piece_len_for(0, 999) == SF_SPEECH_PIECE, "out-of-range pieceMs falls back to 1600");
  sf_speech_framer fv;
  sf_speech_framer_reset(&fv, 48000.0);
  sf_speech_framer_set_piece_len(&fv, SF_SPEECH_VOICE_PIECE);
  said sv = {0, 0, 0.0, 0};
  float x48[4800];
  for (int i = 0; i < 4800; i++) x48[i] = 0.25f * sinf((float)(2.0 * 3.141592653589793 * 440.0 * i / 48000.0));
  sf_speech_framer_push_f32(&fv, x48, 4800, take, &sv);
  CHECK(sv.pieces == 5 || sv.pieces == 4, "100 ms at 48 kHz yields ~5 pieces of 20 ms");
  CHECK(sv.samples == sv.pieces * SF_SPEECH_VOICE_PIECE && sv.level > 0.0, "20 ms voice pieces are exact 320 samples");
  // (one voice input at a time: a stop before its permission is answered keeps the microphone shut after it)
  sf_speech_gate gate = {0, 0, 0, 0};
  CHECK(sf_speech_gate_stop(&gate, 1, 0) == SF_SPEECH_STOP_NOTHING, "nothing begun: nothing to stop");
  uint64_t g1 = sf_speech_gate_start(&gate);
  CHECK(sf_speech_gate_stop(&gate, 1, 1) == SF_SPEECH_STOP_END, "let go before it ran: ended at once");
  CHECK(!sf_speech_gate_may_run(&gate, g1), "allowed after it was let go: the microphone stays shut");
  CHECK(!sf_speech_gate_end(&gate, g1), "and nothing more said of it");
  CHECK(sf_speech_gate_stop(&gate, 0, 0) == SF_SPEECH_STOP_NOTHING, "stopped twice: once");
  // (refused, then begun again and refused again: each refusal said)
  uint64_t g2 = sf_speech_gate_start(&gate);
  CHECK(sf_speech_gate_end(&gate, g2), "the first refusal said");
  CHECK(!sf_speech_gate_end(&gate, g2), "once");
  uint64_t g3 = sf_speech_gate_start(&gate);
  CHECK(g3 != g2 && sf_speech_gate_end(&gate, g3), "the next start's refusal said too");
  // (a recognizer's commit: its last words awaited, its end said once)
  uint64_t g4 = sf_speech_gate_start(&gate);
  CHECK(sf_speech_gate_may_run(&gate, g4), "its own may run");
  sf_speech_gate_ran(&gate, g4);
  CHECK(sf_speech_gate_stop(&gate, 1, 1) == SF_SPEECH_STOP_AWAIT && gate.committing, "its last words awaited");
  CHECK(sf_speech_gate_end(&gate, g4) && !sf_speech_gate_end(&gate, g4), "ended once");
  // (a cancel of one that runs: ended now, an older generation's words after it dropped)
  uint64_t g5 = sf_speech_gate_start(&gate);
  sf_speech_gate_ran(&gate, g5);
  CHECK(sf_speech_gate_stop(&gate, 0, 1) == SF_SPEECH_STOP_END && !sf_speech_gate_end(&gate, g5), "cancelled at once, said once");
  printf("speech_pcm_test: ok\n");
  return 0;
}
