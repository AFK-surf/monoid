// Run the Apple speech bridge on macOS, replacing only the engine and its input. No microphone or recognizer.
// Exercise the actual configuration observer and the taps installed before and after an engine restart.
// clang -fobjc-arc -Wall -Wextra -Werror -fsanitize=address,undefined -framework Foundation -framework AVFoundation \
//   -framework Speech stillfail_speech_apple_test.m -o /tmp/speech_test && /tmp/speech_test
#import <AVFoundation/AVFoundation.h>
#import <Speech/Speech.h>
#include <assert.h>

static AVAudioFormat *format;
static AVAudioNodeTapBlock tap;

@interface TestEngine : NSObject
@end
@implementation TestEngine
- (instancetype)inputNode { return self; }
- (AVAudioFormat *)inputFormatForBus:(AVAudioNodeBus)bus { assert(bus == 0); return format; }
- (AVAudioFormat *)outputFormatForBus:(AVAudioNodeBus)bus { assert(bus == 0); return format; }
- (void)installTapOnBus:(AVAudioNodeBus)bus bufferSize:(AVAudioFrameCount)size
                 format:(AVAudioFormat *)fmt block:(AVAudioNodeTapBlock)block {
  assert(bus == 0 && size && !fmt && !tap);
  tap = [block copy];
}
- (void)removeTapOnBus:(AVAudioNodeBus)bus { assert(bus == 0); tap = nil; }
- (void)prepare {}
- (BOOL)startAndReturnError:(NSError **)error { (void)error; return YES; }
- (void)stop {}
@end

#define AVAudioEngine TestEngine
#define AVAudioInputNode TestEngine
#include "stillfail_speech_apple.m"

static int samples;
static int wrong;

void mb_post(const char *channel, const char *json, size_t len, const uint8_t *bytes, size_t blen) {
  assert(strcmp(channel, "speech") == 0);
  if (!bytes) return;
  assert(len && strstr(json, "\"pcm\"") && blen == 2 * SF_SPEECH_PIECE);
  for (int i = 0; i < SF_SPEECH_PIECE; i++, samples++) {
    if (((const int16_t *)bytes)[i] != (samples < 2400 ? 8192 : -8192)) wrong++;
  }
}

static void feed(AVAudioNodeTapBlock receive, AVAudioFormat *fmt, AVAudioFrameCount frames, float value) {
  AVAudioPCMBuffer *b = [[AVAudioPCMBuffer alloc] initWithPCMFormat:fmt frameCapacity:frames];
  b.frameLength = frames;
  for (AVAudioFrameCount i = 0; i < frames; i++) b.floatChannelData[0][i] = value;
  receive(b, [AVAudioTime timeWithSampleTime:0 atRate:fmt.sampleRate]);
}

static void begin(AVAudioFormat *fmt) {
  uint64_t gen = atomic_fetch_add(&g_speech_gen, 1) + 1;
  sf_speech_gate_start_at(&g_gate, gen);
  format = fmt;
  int started = sf_speech_start_engine(gen, 0);
  assert(started);
  sf_speech_gate_ran(&g_gate, gen);
}

static int test_pcm_across_engine_restart(void) {
  AVAudioFormat *mic = [[AVAudioFormat alloc] initStandardFormatWithSampleRate:48000 channels:1];
  AVAudioFormat *headset = [[AVAudioFormat alloc] initStandardFormatWithSampleRate:16000 channels:1];
  __block AVAudioNodeTapBlock first;
  __block int failed = 0;
  dispatch_sync(sf_speech_q(), ^{
    begin(mic);
    first = tap;
    feed(tap, mic, 7200, 0.25f); // 150 ms, leaving half a piece in the first tap.
    assert(samples == 1600);
    format = headset;
    [[NSNotificationCenter defaultCenter] postNotificationName:AVAudioEngineConfigurationChangeNotification object:g_engine];
  });
  // The observer has queued the restart ahead of this block.
  dispatch_sync(sf_speech_q(), ^{
    assert(tap && tap != first);
    feed(tap, headset, 2400, -0.25f); // Another 150 ms, now from the headset.
    printf("test_pcm_across_engine_restart: expected 4800 samples, got %d, %d misplaced\n", samples, wrong);
    failed = samples != 4800 || wrong != 0;
    int before = samples;
    feed(first, mic, 4800, 0.25f);
    printf("retired tap: expected 0 more samples, got %d\n", samples - before);
    failed |= samples != before;
  });
  sf_speech_stop(0);
  dispatch_sync(sf_speech_q(), ^{ assert(!tap); });
  return failed;
}

static void test_cancel_drops_partial_piece(void) {
  AVAudioFormat *mic = [[AVAudioFormat alloc] initStandardFormatWithSampleRate:16000 channels:1];
  dispatch_sync(sf_speech_q(), ^{
    samples = wrong = 0;
    begin(mic);
    feed(tap, mic, 800, -0.25f);
  });
  sf_speech_stop(0);
  dispatch_sync(sf_speech_q(), ^{
    begin(mic);
    feed(tap, mic, 800, 0.25f);
    assert(samples == 0);
    feed(tap, mic, 800, 0.25f);
    assert(samples == 1600 && wrong == 0);
    sf_speech_teardown();
  });
  puts("test_cancel_drops_partial_piece: ok");
}

int main(void) {
  @autoreleasepool {
    int failed = test_pcm_across_engine_restart();
    test_cancel_drops_partial_piece();
    return failed;
  }
}
