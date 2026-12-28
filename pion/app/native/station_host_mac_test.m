// The Mac host's `open` for real (packages/stillfail_host/native/stillfail_station_apple.m): a station release carried
// is unpacked and run as this process's child, its door said, and it ends once this process is gone. Run by hand on a
// Mac with a release to carry (scripts/station_host_mac_test.sh), its home a directory of its own.
#import <Cocoa/Cocoa.h>
#include <stdio.h>
#include <stdlib.h>
typedef void (*sink)(void *, const char *, size_t);
static void (*said_)(const char *, size_t, sink, void *);
static void (*tell_)(const char *, size_t, const char *, size_t);
void invar_host_app_calls_utf8(void *said, void *tell) { said_ = said; tell_ = tell; }
void mb_post(const char *c, const char *j, size_t n, const uint8_t *b, size_t m) { (void)c, (void)j, (void)n, (void)b, (void)m; }
int sf_speech_said_utf8(const char *n, size_t l, sink r, void *c) { (void)n, (void)l, (void)r, (void)c; return 0; }
int sf_permissions_said_utf8(const char *n, size_t l, sink r, void *c) { (void)n, (void)l, (void)r, (void)c; return 0; }
int sf_permissions_tell_utf8(const char *n, size_t l, const char *a, size_t m) { (void)n, (void)l, (void)a, (void)m; return 0; }
int sf_speech_tell_utf8(const char *n, size_t l, const char *a, size_t m) { (void)n, (void)l, (void)a, (void)m; return 0; }
int sf_handover_said_utf8(const char *n, size_t l, sink r, void *c) { (void)n, (void)l, (void)r, (void)c; return 0; }
int sf_handover_tell_utf8(const char *n, size_t l, const char *a, size_t m) { (void)n, (void)l, (void)a, (void)m; return 0; }
void stillfail_host_station_apple_init(void);
static void put(void *ctx, const char *s, size_t n) { [(__bridge NSMutableString *)ctx appendString:[[NSString alloc] initWithBytes:s length:n encoding:NSUTF8StringEncoding]]; }
static NSString *ask(const char *name) {
  NSMutableString *out = [NSMutableString string];
  said_(name, strlen(name), put, (__bridge void *)out);
  return out;
}
int main(void) {
  @autoreleasepool {
    stillfail_host_station_apple_init();
    printf("before: door=%s station=%s\n", ask("local_door").UTF8String, ask("local_station").UTF8String);
    NSDate *from = [NSDate date];
    tell_("local_station_act", 17, "open", 4);
    BOOL up = NO;
    for (int i = 0; i < 1200 && !up; i++) {
      [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.05]];
      up = [ask("local_door") containsString:@"\"port\""];
      NSString *now = ask("local_station");
      if ([now containsString:@"\"failed\""]) { printf("failed: %s\n", now.UTF8String); return 1; }
    }
    printf("door %s in %.2f s\nstation=%s\n", up ? "up" : "never up", -from.timeIntervalSinceNow, ask("local_station").UTF8String);
    fflush(stdout);
    if (getenv("HOLD_MS")) [NSThread sleepForTimeInterval:atoi(getenv("HOLD_MS")) / 1000.0];
    return up ? 0 : 1;
  }
}
