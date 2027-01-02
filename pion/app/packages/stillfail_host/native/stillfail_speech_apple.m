// The app's voice input on Apple's systems (macOS and iOS): its native half of sfbase's speech_input.pion, asked by
// name in UTF-8 (`speech.capabilities`, `speech.start {mode, locale}`, `speech.stop {reason}`: speech_calls_utf8.h)
// and saying what it hears on the `speech` channel (speech_pcm.h's messages, `mb_post`, from any thread).
//
// The microphone is AVAudioEngine's input, its samples made 16 kHz mono s16le in 100 ms pieces (speech_pcm.h's
// framer): `pcm` hands each piece on (a plugin's session takes them: sfbase sends them to the core), `native` feeds
// them to the system's own dictation (Speech's SFSpeechRecognizer over an SFSpeechAudioBufferRecognitionRequest, on
// the device where the recognizer can, `requiresOnDeviceRecognition`), saying its guesses (`partial`) and, as it is
// stopped with a commit, its last words (`final`) then `ended`. A cancel lets all of it go and says `ended` at once.
// The microphone runs only between a start and its stop: nothing is heard, kept or sent otherwise. Permissions are
// asked as a start needs them (the microphone; for `native` the recognizer too), a refusal said as `error denied`.
// OS 26's SpeechAnalyzer is Swift-only API: the recognizer here is the one Objective-C reaches on every system the app
// runs on.
//
// One input at a time, on its own serial queue; a start while one runs ends that one first. Each start has a
// generation, and what an older one's callbacks say after it is let go of is dropped.

#import <AVFoundation/AVFoundation.h>
#import <Foundation/Foundation.h>
#import <Speech/Speech.h>
#include <TargetConditionals.h>
#include <os/lock.h>
#include <stdatomic.h>

#include "speech_calls_utf8.h"
#include "speech_pcm.h"

#if TARGET_OS_IPHONE
#if defined(__IPHONE_26_0) && __IPHONE_OS_VERSION_MAX_ALLOWED >= __IPHONE_26_0
#define SF_AUDIO_ALLOW_BLUETOOTH AVAudioSessionCategoryOptionAllowBluetoothHFP
#else
#define SF_AUDIO_ALLOW_BLUETOOTH AVAudioSessionCategoryOptionAllowBluetooth
#endif
#endif

extern void mb_post(const char *channel, const char *json, size_t len, const uint8_t *bytes, size_t blen);

static dispatch_queue_t sf_speech_q(void) {
  static dispatch_queue_t q;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    q = dispatch_queue_create("fail.still.speech", DISPATCH_QUEUE_SERIAL);
  });
  return q;
}

// (what runs now, touched on sf_speech_q alone; the generation also as an atomic, for the tap and the start's own thread)
static atomic_uint_fast64_t g_speech_gen;
static sf_speech_gate g_gate;
static AVAudioEngine *g_engine;
static id g_config_obs;
static AVAudioFormat *g_req_fmt;
static SFSpeechRecognizer *g_recognizer;
static SFSpeechAudioBufferRecognitionRequest *g_request;
static SFSpeechRecognitionTask *g_task;
static int g_native;
static int g_voice_call;
static int g_piece_len = SF_SPEECH_PIECE;
static uint64_t g_req_gen;

// The unfinished 100 ms piece belongs to the recording, across engine replacements. Retire the old tap under
// the same lock as its writes: a late buffer from it has the same speech generation as the new tap.
static sf_speech_framer g_framer;
static uint64_t g_tap;
static os_unfair_lock g_framer_lock = OS_UNFAIR_LOCK_INIT;

static void sf_speech_post(const char *json, int len) {
  if (len > 0) mb_post("speech", json, (size_t)len, NULL, 0);
}

static void sf_speech_post_simple(const char *event, uint64_t req_gen) {
  char buf[96];
  int n = sf_speech_json_event_gen(buf, sizeof buf, event, req_gen);
  sf_speech_post(buf, n);
}

static void sf_speech_post_error(const char *code, NSString *message, uint64_t req_gen) {
  const char *m = message ? message.UTF8String : "";
  char buf[1024];
  int n = sf_speech_json_error_gen(buf, sizeof buf, code, m, strlen(m), req_gen);
  if (n < 0) n = sf_speech_json_error_gen(buf, sizeof buf, code, "", 0, req_gen);
  sf_speech_post(buf, n);
}

static void sf_speech_post_words(const char *event, NSString *text, uint64_t req_gen) {
  const char *t = text ? text.UTF8String : "";
  size_t len = strlen(t);
  size_t cap = len * 6 + 96;
  char *buf = malloc(cap);
  if (!buf) return;
  int n = sf_speech_json_words_gen(buf, cap, event, "text", t, len, req_gen);
  sf_speech_post(buf, n);
  free(buf);
}

// (on sf_speech_q) stop the audio engine and its configuration observer
static void sf_speech_stop_engine(BOOL restarting) {
  if (g_config_obs) {
    [[NSNotificationCenter defaultCenter] removeObserver:g_config_obs];
    g_config_obs = nil;
  }
  if (g_engine) {
    [g_engine.inputNode removeTapOnBus:0];
    [g_engine stop];
    g_engine = nil;
  }
  os_unfair_lock_lock(&g_framer_lock);
  g_tap++;
  if (!restarting) sf_speech_framer_reset(&g_framer, 0);
  sf_speech_framer_set_piece_len(&g_framer, g_piece_len);
  os_unfair_lock_unlock(&g_framer_lock);
}

// (on sf_speech_q) the engine and the recognizer let go of, nothing said
static void sf_speech_teardown(void) {
  sf_speech_stop_engine(NO);
  if (g_task) {
    [g_task cancel];
    g_task = nil;
  }
  g_request = nil;
  g_req_fmt = nil;
  g_recognizer = nil;
#if TARGET_OS_IPHONE
  [[AVAudioSession sharedInstance] setActive:NO withOptions:AVAudioSessionSetActiveOptionNotifyOthersOnDeactivation error:nil];
#endif
}

// (on sf_speech_q) once: what ended it said, all let go of
static void sf_speech_end(uint64_t gen, uint64_t req_gen) {
  if (!sf_speech_gate_end(&g_gate, gen)) return;
  sf_speech_teardown();
  sf_speech_post_simple("ended", req_gen);
}

static void sf_speech_fail(uint64_t gen, uint64_t req_gen, const char *code, NSString *message) {
  if (!sf_speech_gate_end(&g_gate, gen)) return;
  sf_speech_teardown();
  sf_speech_post_error(code, message, req_gen);
}

typedef struct {
  uint64_t gen;
  uint64_t req_gen;
  int native;
} sf_speech_piece_ctx;

static void sf_speech_piece(void *ctx, const int16_t *s16, int n, double level) {
  sf_speech_piece_ctx *c = (sf_speech_piece_ctx *)ctx;
  if (c->gen != atomic_load(&g_speech_gen)) return;
  char head[128];
  if (c->native) {
    int len = sf_speech_json_level_gen(head, sizeof head, level, c->req_gen);
    sf_speech_post(head, len);
  } else {
    int len = sf_speech_json_pcm_gen(head, sizeof head, level, n * 1000 / SF_SPEECH_RATE, c->req_gen);
    if (len > 0) mb_post("speech", head, (size_t)len, (const uint8_t *)s16, (size_t)n * 2);
  }
}

static BOOL sf_speech_format_valid(AVAudioFormat *fmt) {
  return fmt != nil && fmt.sampleRate > 0.0 && fmt.channelCount > 0;
}

// (on sf_speech_q) create a fresh audio engine, tap its input node with the current hardware format, and start it;
// re-entered on AVAudioEngineConfigurationChangeNotification when the route switches (built-in mic <-> Bluetooth HFP)
static int sf_speech_start_engine(uint64_t gen, uint64_t req_gen, int native, int voice_call) {
  sf_speech_stop_engine(YES);
  AVAudioEngine *engine = [[AVAudioEngine alloc] init];
  AVAudioInputNode *input = engine.inputNode;
  if (voice_call) {
    if (@available(macOS 10.15, iOS 13.0, *)) {
      if ([input respondsToSelector:@selector(setVoiceProcessingEnabled:error:)]) {
        NSError *vpErr = nil;
        (void)[input setVoiceProcessingEnabled:YES error:&vpErr];
      }
    }
  }
  AVAudioFormat *hwFmt = [input inputFormatForBus:0];
  AVAudioFormat *outFmt = [input outputFormatForBus:0];
  if (!sf_speech_format_valid(hwFmt) || !sf_speech_format_valid(outFmt)) {
    sf_speech_fail(gen, req_gen, "unavailable", nil);
    return 0;
  }
  uint64_t tap = g_tap;
  SFSpeechAudioBufferRecognitionRequest *request = g_request;
  if (request && !g_req_fmt) g_req_fmt = outFmt;
  AVAudioFormat *reqFmt = g_req_fmt;
  __block AVAudioConverter *converter = nil;
  __block AVAudioFormat *convSrcFmt = nil;
  @try {
    // Pass nil format so the tap adopts the input node's native bus format across route switches
    // (such as 48 kHz built-in mic vs 8/16/24 kHz mono Bluetooth HFP) without format-mismatch exceptions.
    [input installTapOnBus:0
                bufferSize:1024
                    format:nil
                     block:^(AVAudioPCMBuffer *buffer, AVAudioTime *when) {
                       (void)when;
                       if (gen != atomic_load(&g_speech_gen)) return;
                       AVAudioFormat *bufFmt = buffer.format;
                       AVAudioFrameCount frames = buffer.frameLength;
                       if (!sf_speech_format_valid(bufFmt) || frames == 0) return;
                       if (request) {
                         if (reqFmt && ![bufFmt isEqual:reqFmt]) {
                           if (!converter || ![convSrcFmt isEqual:bufFmt]) {
                             converter = [[AVAudioConverter alloc] initFromFormat:bufFmt toFormat:reqFmt];
                             convSrcFmt = bufFmt;
                           }
                           if (converter) {
                             double ratio = reqFmt.sampleRate / bufFmt.sampleRate;
                             AVAudioFrameCount outCap = (AVAudioFrameCount)ceil((double)frames * ratio) + 16;
                             AVAudioPCMBuffer *outBuf = [[AVAudioPCMBuffer alloc] initWithPCMFormat:reqFmt frameCapacity:outCap];
                             if (outBuf) {
                               __block BOOL fed = NO;
                               NSError *convErr = nil;
                               AVAudioConverterOutputStatus st =
                                   [converter convertToBuffer:outBuf
                                                        error:&convErr
                                           withInputFromBlock:^AVAudioBuffer *(AVAudioPacketCount inNumberOfPackets,
                                                                               AVAudioConverterInputStatus *outStatus) {
                                             (void)inNumberOfPackets;
                                             if (fed) {
                                               *outStatus = AVAudioConverterInputStatus_NoDataNow;
                                               return nil;
                                             }
                                             fed = YES;
                                             *outStatus = AVAudioConverterInputStatus_HaveData;
                                             return buffer;
                                           }];
                               if ((st == AVAudioConverterOutputStatus_HaveData ||
                                    st == AVAudioConverterOutputStatus_InputRanDry) &&
                                   outBuf.frameLength > 0) {
                                 [request appendAudioPCMBuffer:outBuf];
                               }
                             }
                           } else {
                             [request appendAudioPCMBuffer:buffer];
                           }
                         } else {
                           [request appendAudioPCMBuffer:buffer];
                         }
                       }
                       const AVAudioChannelCount ch = bufFmt.channelCount;
                       const BOOL interleaved = bufFmt.isInterleaved;
                       sf_speech_piece_ctx ctx = {gen, req_gen, native};
                       float *const *f = buffer.floatChannelData;
                       int16_t *const *s16 = buffer.int16ChannelData;
                       if (!f && !s16) return;
                       float mono[1024];
                       AVAudioFrameCount at = 0;
                       while (at < frames) {
                         AVAudioFrameCount k = frames - at > 1024 ? 1024 : frames - at;
                         if (f) {
                           if (interleaved) {
                             const float *p = f[0];
                             for (AVAudioFrameCount i = 0; i < k; i++) {
                               float s = 0.0f;
                               size_t base = (size_t)(at + i) * (size_t)ch;
                               for (AVAudioChannelCount c = 0; c < ch; c++) s += p[base + c];
                               mono[i] = s / (float)ch;
                             }
                           } else {
                             for (AVAudioFrameCount i = 0; i < k; i++) {
                               float s = 0.0f;
                               for (AVAudioChannelCount c = 0; c < ch; c++) s += f[c][at + i];
                               mono[i] = s / (float)ch;
                             }
                           }
                         } else {
                           if (interleaved) {
                             const int16_t *p = s16[0];
                             for (AVAudioFrameCount i = 0; i < k; i++) {
                               float s = 0.0f;
                               size_t base = (size_t)(at + i) * (size_t)ch;
                               for (AVAudioChannelCount c = 0; c < ch; c++) s += (float)p[base + c] / 32768.0f;
                               mono[i] = s / (float)ch;
                             }
                           } else {
                             for (AVAudioFrameCount i = 0; i < k; i++) {
                               float s = 0.0f;
                               for (AVAudioChannelCount c = 0; c < ch; c++) s += (float)s16[c][at + i] / 32768.0f;
                               mono[i] = s / (float)ch;
                             }
                           }
                         }
                         os_unfair_lock_lock(&g_framer_lock);
                         if (tap != g_tap) {
                           os_unfair_lock_unlock(&g_framer_lock);
                           return;
                         }
                         sf_speech_framer_set_rate(&g_framer, bufFmt.sampleRate);
                         sf_speech_framer_push_f32(&g_framer, mono, (int)k, sf_speech_piece, &ctx);
                         os_unfair_lock_unlock(&g_framer_lock);
                         at += k;
                       }
                     }];
  } @catch (NSException *ex) {
    sf_speech_fail(gen, req_gen, "unavailable", ex.reason);
    return 0;
  }
  // Dispatch asynchronously to sf_speech_q so the engine is never torn down on Apple's internal notification queue.
  __weak AVAudioEngine *weakEngine = engine;
  g_config_obs = [[NSNotificationCenter defaultCenter]
      addObserverForName:AVAudioEngineConfigurationChangeNotification
                  object:engine
                   queue:nil
              usingBlock:^(NSNotification *note) {
                (void)note;
                dispatch_async(sf_speech_q(), ^{
                  AVAudioEngine *cur = weakEngine;
                  if (!cur || gen != g_gate.gen || g_gate.ended || g_gate.committing || g_engine != cur) return;
                  sf_speech_start_engine(gen, req_gen, g_native, g_voice_call);
                });
              }];
  NSError *startErr = nil;
  [engine prepare];
  if (![engine startAndReturnError:&startErr]) {
    if (g_config_obs) {
      [[NSNotificationCenter defaultCenter] removeObserver:g_config_obs];
      g_config_obs = nil;
    }
    [input removeTapOnBus:0];
    sf_speech_fail(gen, req_gen, "unavailable", startErr.localizedDescription);
    return 0;
  }
  g_engine = engine;
  return 1;
}

// (on sf_speech_q) the microphone opened and tapped, its pieces framed; for `native`, each buffer also handed to the
// recognizer as it came
static int sf_speech_open_mic(uint64_t gen, uint64_t req_gen, int native, int voice_call) {
#if TARGET_OS_IPHONE
  AVAudioSession *session = [AVAudioSession sharedInstance];
  NSError *err = nil;
  AVAudioSessionCategoryOptions opts =
      AVAudioSessionCategoryOptionDuckOthers |
      AVAudioSessionCategoryOptionDefaultToSpeaker |
      SF_AUDIO_ALLOW_BLUETOOTH;
  // Use AVAudioSessionModeVoiceChat only for full-duplex voice calls; keep Default for dictation.
  AVAudioSessionMode mode = voice_call ? AVAudioSessionModeVoiceChat : AVAudioSessionModeDefault;
  if (![session setCategory:AVAudioSessionCategoryPlayAndRecord
                       mode:mode
                    options:opts
                      error:&err] ||
      ![session setActive:YES withOptions:0 error:&err]) {
    sf_speech_fail(gen, req_gen, "unavailable", err.localizedDescription);
    return 0;
  }
#endif
  return sf_speech_start_engine(gen, req_gen, native, voice_call);
}

// (on sf_speech_q) the recognizer begun over what the microphone hears, its guesses and last words said
static int sf_speech_open_native(uint64_t gen, uint64_t req_gen, NSString *locale) {
  SFSpeechRecognizer *rec = locale.length > 0 ? [[SFSpeechRecognizer alloc] initWithLocale:[NSLocale localeWithLocaleIdentifier:locale]] : [[SFSpeechRecognizer alloc] init];
  if (!rec || !rec.isAvailable) {
    sf_speech_fail(gen, req_gen, "unavailable", nil);
    return 0;
  }
  SFSpeechAudioBufferRecognitionRequest *request = [[SFSpeechAudioBufferRecognitionRequest alloc] init];
  request.shouldReportPartialResults = YES;
  if (rec.supportsOnDeviceRecognition) request.requiresOnDeviceRecognition = YES;
  g_recognizer = rec;
  g_request = request;
  g_task = [rec recognitionTaskWithRequest:request
                             resultHandler:^(SFSpeechRecognitionResult *result, NSError *error) {
                               NSString *said = result.bestTranscription.formattedString;
                               BOOL fin = result.isFinal;
                               dispatch_async(sf_speech_q(), ^{
                                 if (gen != g_gate.gen || g_gate.ended) return;
                                 if (said) sf_speech_post_words(fin ? "final" : "partial", said, req_gen);
                                 if (fin) {
                                   sf_speech_end(gen, req_gen);
                                 } else if (error) {
                                   // (stopped with nothing heard after its last guess: as a commit's end; else failed)
                                   if (g_gate.committing) sf_speech_end(gen, req_gen);
                                   else sf_speech_fail(gen, req_gen, "failed", error.localizedDescription);
                                 }
                               });
                             }];
  return 1;
}

static void sf_speech_begin(uint64_t gen, uint64_t req_gen, int native, int voice_call, NSString *locale) {
  dispatch_async(sf_speech_q(), ^{
    // (its permission answered after it was stopped, or another begun since: the microphone stays shut)
    if (!sf_speech_gate_may_run(&g_gate, gen)) return;
    sf_speech_teardown();
    if (native && !sf_speech_open_native(gen, req_gen, locale)) return;
    if (!sf_speech_open_mic(gen, req_gen, native, voice_call)) return;
    sf_speech_gate_ran(&g_gate, gen);
    sf_speech_post_simple("started", req_gen);
  });
}

// The microphone asked of the person (and for `native`, the recognizer), then begun.
static void sf_speech_start(int native, int voice_call, int piece_len, uint64_t req_gen, NSString *locale) {
  uint64_t gen = atomic_fetch_add(&g_speech_gen, 1) + 1;
  void (^mic)(void) = ^{
#if TARGET_OS_IPHONE
    [AVAudioApplication requestRecordPermissionWithCompletionHandler:^(BOOL granted) {
      if (granted) sf_speech_begin(gen, req_gen, native, voice_call, locale);
      else dispatch_async(sf_speech_q(), ^{ sf_speech_fail(gen, req_gen, "denied", nil); });
    }];
#else
    [AVCaptureDevice requestAccessForMediaType:AVMediaTypeAudio
                             completionHandler:^(BOOL granted) {
                               if (granted) sf_speech_begin(gen, req_gen, native, voice_call, locale);
                               else dispatch_async(sf_speech_q(), ^{ sf_speech_fail(gen, req_gen, "denied", nil); });
                             }];
#endif
  };
  // (a new start: whatever ran ended first, quietly, as the new one is asked for; its own end and refusals said anew)
  dispatch_async(sf_speech_q(), ^{
    if (g_engine || g_task) sf_speech_teardown();
    if (gen == atomic_load(&g_speech_gen)) {
      sf_speech_gate_start_at(&g_gate, gen);
      g_native = native;
      g_voice_call = voice_call;
      g_piece_len = piece_len;
      g_req_gen = req_gen;
      os_unfair_lock_lock(&g_framer_lock);
      sf_speech_framer_set_piece_len(&g_framer, piece_len);
      os_unfair_lock_unlock(&g_framer_lock);
    }
  });
  if (!native) {
    mic();
    return;
  }
  [SFSpeechRecognizer requestAuthorization:^(SFSpeechRecognizerAuthorizationStatus status) {
    if (status == SFSpeechRecognizerAuthorizationStatusAuthorized) mic();
    else if (status == SFSpeechRecognizerAuthorizationStatusDenied || status == SFSpeechRecognizerAuthorizationStatusRestricted)
      dispatch_async(sf_speech_q(), ^{ sf_speech_fail(gen, req_gen, "denied", nil); });
    else dispatch_async(sf_speech_q(), ^{ sf_speech_fail(gen, req_gen, "unavailable", nil); });
  }];
}

static void sf_speech_stop(int commit) {
  dispatch_async(sf_speech_q(), ^{
    switch (sf_speech_gate_stop(&g_gate, commit, g_native && g_task != nil)) {
      case SF_SPEECH_STOP_AWAIT:
        // (its last words come as the recognizer finishes what it was handed: `final`, then `ended`)
        sf_speech_stop_engine(NO);
        [g_request endAudio];
        return;
      case SF_SPEECH_STOP_END:
        // (ended now, its permission's answer or its recognizer's words still to come another generation's)
        // (never back: a start asked meanwhile keeps its newer generation)
        if (atomic_load(&g_speech_gen) < g_gate.gen) atomic_store(&g_speech_gen, g_gate.gen);
        {
          uint64_t done_req_gen = g_req_gen;
          sf_speech_teardown();
          sf_speech_post_simple("ended", done_req_gen);
        }
        return;
      default:
        return;
    }
  });
}

int sf_speech_said_utf8(const char *name, size_t name_len, invar_utf8_sink_fn reply, void *reply_ctx) {
  if (!sf_speech_name_is(name, name_len, "speech.capabilities")) return 0;
  BOOL native = NO;
  if ([SFSpeechRecognizer class]) {
    SFSpeechRecognizerAuthorizationStatus st = [SFSpeechRecognizer authorizationStatus];
    native = st != SFSpeechRecognizerAuthorizationStatusRestricted && [[SFSpeechRecognizer alloc] init] != nil;
  }
  const char *said = native ? "{\"native\":true,\"pcm\":true,\"device\":true}" : "{\"native\":false,\"pcm\":true,\"device\":true}";
  reply(reply_ctx, said, strlen(said));
  return 1;
}

int sf_speech_tell_utf8(const char *name, size_t name_len, const char *arg, size_t arg_len) {
  if (sf_speech_name_is(name, name_len, "speech.start")) {
    char mode[16], locale[40];
    sf_speech_arg_text(arg, arg_len, "mode", mode, sizeof mode);
    sf_speech_arg_text(arg, arg_len, "locale", locale, sizeof locale);
    int voice_call = sf_speech_arg_bool(arg, arg_len, "voiceCall");
    int piece_ms = sf_speech_arg_int(arg, arg_len, "pieceMs", 0);
    uint64_t req_gen = sf_speech_arg_u64(arg, arg_len, "gen");
    int is_native = strcmp(mode, "native") == 0;
    int piece_len = is_native ? SF_SPEECH_PIECE : sf_speech_piece_len_for(voice_call, piece_ms);
    sf_speech_start(is_native, voice_call && !is_native, piece_len, req_gen, [NSString stringWithUTF8String:locale] ?: @"");
    return 1;
  }
  if (sf_speech_name_is(name, name_len, "speech.stop")) {
    char reason[16];
    sf_speech_arg_text(arg, arg_len, "reason", reason, sizeof reason);
    sf_speech_stop(strcmp(reason, "commit") == 0);
    return 1;
  }
  return 0;
}

#if TARGET_OS_IPHONE
// iOS also accepts the Live Activity calls. Register both together: there is only one app call table.
extern void sf_activity_receive(const uint8_t *, intptr_t, void (*)(const uint8_t *, intptr_t));

static void sf_activity_post(const uint8_t *json, intptr_t n) {
  mb_post("chatActivity", (const char *)json, (size_t)n, NULL, 0);
}

static void sf_ios_said(const char *name, size_t n, invar_utf8_sink_fn reply, void *ctx) {
  if (sf_speech_said_utf8(name, n, reply, ctx)) return;
  if (sf_speech_name_is(name, n, "chatActivity.scheme") &&
      [[NSBundle.mainBundle objectForInfoDictionaryKey:@"NSSupportsLiveActivities"] boolValue]) {
    NSString *scheme = [NSBundle.mainBundle.bundleIdentifier stringByAppendingString:@".activity"];
    reply(ctx, scheme.UTF8String, [scheme lengthOfBytesUsingEncoding:NSUTF8StringEncoding]);
  }
}

// (stillfail_host_pushed_apple.m: the person's language, into the app group's defaults for the notification extension)
extern int stillfail_push_lang_tell(const char *arg, size_t len);

static void sf_ios_tell(const char *name, size_t n, const char *arg, size_t len) {
  if (sf_speech_tell_utf8(name, n, arg, len)) return;
  if (sf_speech_name_is(name, n, "push.lang")) {
    stillfail_push_lang_tell(arg, len);
    return;
  }
  if (sf_speech_name_is(name, n, "chatActivity") && arg && len && len <= 65536 &&
      [[NSBundle.mainBundle objectForInfoDictionaryKey:@"NSSupportsLiveActivities"] boolValue]) {
    sf_activity_receive((const uint8_t *)arg, (intptr_t)len, sf_activity_post);
  }
}

void stillfail_speech_calls_use(void) { invar_host_app_calls_utf8(sf_ios_said, sf_ios_tell); }
__attribute__((constructor)) static void sf_ios_calls_at_start(void) { stillfail_speech_calls_use(); }
#endif
