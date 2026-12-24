// What macOS lets this app do, for the app's 客户端权限 page (settings' device_grants.pion): `permissions` says each grant's
// state, `permissions.ask {owner, grant}` asks the person for one, and a `permissions` message is posted as one may
// have changed: the app come to the front again (back from System Settings), or a prompt answered. macOS says no more
// of the screen's two than given or not (`default`), and a running process keeps the Screen Recording it began with:
// one given since is seen once the app starts again, which macOS offers itself.
#include <TargetConditionals.h>
#if !TARGET_OS_IPHONE
#import <AVFoundation/AVFoundation.h>
#import <Cocoa/Cocoa.h>
#include "speech_calls_utf8.h"

// (asked by station_calls_utf8.h)
int sf_permissions_said_utf8(const char *name, size_t name_len, invar_utf8_sink_fn reply, void *reply_ctx);
int sf_permissions_tell_utf8(const char *name, size_t name_len, const char *arg, size_t arg_len);

extern void mb_post(const char *channel, const char *json, size_t len, const uint8_t *bytes, size_t blen);

static void sf_grants_changed(void) { mb_post("permissions", "{}", 2, NULL, 0); }

static const char *sf_microphone_state(void) {
  switch ([AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio]) {
    case AVAuthorizationStatusAuthorized: return "granted";
    case AVAuthorizationStatusNotDetermined: return "default";
    default: return "denied";
  }
}

int sf_permissions_said_utf8(const char *name, size_t name_len, invar_utf8_sink_fn reply, void *reply_ctx) {
  if (!sf_speech_name_is(name, name_len, "permissions")) return 0;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    [NSNotificationCenter.defaultCenter addObserverForName:NSApplicationDidBecomeActiveNotification object:nil
                                                     queue:NSOperationQueue.mainQueue
                                                usingBlock:^(NSNotification *n) { (void)n; sf_grants_changed(); }];
  });
  char said[256];
  int n = snprintf(said, sizeof said,
                   "{\"app\":{\"grants\":[{\"grant\":\"capture\",\"state\":\"%s\"},{\"grant\":\"control\",\"state\":\"%s\"},"
                   "{\"grant\":\"microphone\",\"state\":\"%s\"}]}}",
                   CGPreflightScreenCaptureAccess() ? "granted" : "default", AXIsProcessTrusted() ? "granted" : "default",
                   sf_microphone_state());
  if (n > 0 && (size_t)n < sizeof said) reply(reply_ctx, said, (size_t)n);
  return 1;
}

static void sf_grants_open(NSString *pane) {
  NSString *at = [@"x-apple.systempreferences:com.apple.preference.security?Privacy_" stringByAppendingString:pane];
  [NSWorkspace.sharedWorkspace openURL:[NSURL URLWithString:at]];
}

int sf_permissions_tell_utf8(const char *name, size_t name_len, const char *arg, size_t arg_len) {
  if (!sf_speech_name_is(name, name_len, "permissions.ask")) return 0;
  NSData *data = arg == NULL ? NSData.data : [NSData dataWithBytes:arg length:arg_len];
  NSDictionary *ask = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
  if (![ask isKindOfClass:NSDictionary.class] || ![ask[@"owner"] isEqual:@"app"]) return 1;
  NSString *grant = ask[@"grant"];
  dispatch_async(dispatch_get_main_queue(), ^{
    // (the screen's two: asked, which puts the app in the system's list, and the list opened)
    if ([grant isEqual:@"capture"]) {
      if (!CGRequestScreenCaptureAccess()) sf_grants_open(@"ScreenCapture");
    } else if ([grant isEqual:@"control"]) {
      if (!AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)@{(__bridge id)kAXTrustedCheckOptionPrompt : @NO}))
        sf_grants_open(@"Accessibility");
    } else if ([grant isEqual:@"microphone"]) {
      if ([AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio] == AVAuthorizationStatusNotDetermined)
        [AVCaptureDevice requestAccessForMediaType:AVMediaTypeAudio
                                 completionHandler:^(BOOL granted) { (void)granted; sf_grants_changed(); }];
      else sf_grants_open(@"Microphone");
    }
    sf_grants_changed();
  });
  return 1;
}
#endif
