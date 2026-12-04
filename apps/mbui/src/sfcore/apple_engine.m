// The core's engine on Apple's systems, for an app's native stub to #include (moon.pkg cannot pick stubs per OS, and
// cc-link-flags go only on a main package, so the app links it: src/coredemo/core_engine.m, src/stillfail/core_engine.m;
// moon does not track this file: touch the app's stub after changing it). Hermes on the Rust shell (src/host/apple_core.mm,
// built by scripts/core.sh engine into out/core/<target>/libmbui_core.a, which the app links with
// out/core/<target>/libstillfail_shell.a and Hermes's framework) and, on iOS, the browser session that brings a sign-in
// back (src/host/apple_auth.m), handed to mbui/core as the app loads. On macOS none (web_auth NULL): the app signs in on
// @hostapi.browser_login (a loopback listener and the default browser, as the desktop app's), not in
// ASWebAuthenticationSession's, which is Safari's whatever the browser chosen.
#include "../host/apple_auth.m"
#include "../core/core_client.h"
#include "../host/apple.h"
#if TARGET_OS_IPHONE
#include "apple_product.h"
#endif

// $MBUI_CORE_DATA, else ~/Library/Application Support/<bundle id, or mbui>/core: the app's own, never the installed
// still.fail app's. Built as still.fail's desktop app itself (scripts/mac-app.sh's stable and beta: Electron's ids,
// fail.still.desktop and .beta), that app's data where it kept it (its userData, named as the app: still.fail,
// youdid.wtf; core/ there, as its core's: apps/desktop/src/main.ts): signed in, its prefs and its chats as they were,
// its sealed keys taken as they are first asked for (src/host/apple_core.mm electron_sealed).
static const char *core_data_dir(void) {
  static char *dir;
  if (dir) return dir;
  const char *env = getenv("MBUI_CORE_DATA");
  NSString *path = env && *env ? @(env) : nil;
  if (!path) {
    NSURL *support = [NSFileManager.defaultManager URLsForDirectory:NSApplicationSupportDirectory inDomains:NSUserDomainMask].firstObject;
    NSString *app = NSBundle.mainBundle.bundleIdentifier ?: @"mbui";
    NSString *electron = @{@"fail.still.desktop" : @"still.fail", @"fail.still.desktop.beta" : @"youdid.wtf"}[app];
    path = [[support.path stringByAppendingPathComponent:electron ?: app] stringByAppendingPathComponent:@"core"];
  }
  [NSFileManager.defaultManager createDirectoryAtPath:path withIntermediateDirectories:YES attributes:nil error:nil];
  dir = strdup(path.fileSystemRepresentation);
  return dir;
}

#if TARGET_OS_IPHONE
static const mbc_engine hermes_engine = {mb_core_start, mb_core_send, mb_core_stop, core_data_dir, mb_web_auth, mb_post, mb_post_drop, mb_core_screen_ack, NULL, mb_core_screen_input};
#else
static const mbc_engine hermes_engine = {mb_core_start, mb_core_send, mb_core_stop, core_data_dir, NULL, mb_post, mb_post_drop, mb_core_screen_ack, NULL, mb_core_screen_input};
#endif

#ifdef STILLFAIL_CORE_PION
extern void mb_core_attach_pion_runtime(void);
#endif

__attribute__((constructor)) static void use_hermes_engine(void) {
#ifdef STILLFAIL_CORE_PION
  mb_core_attach_pion_runtime();
#endif
#if TARGET_OS_IPHONE
  sf_product_environment(NSBundle.mainBundle.infoDictionary[@"MBUIEnvironment"]);
#endif
  mbc_use(&hermes_engine);
  // a remote screen's frames and sound the shell reads itself go to the stream the app routed them to, past its queue
  // (mbui's apple_stream.m), acknowledged to the station through the shell
  mb_core_route_media(mb_stream_route_take);
  mb_stream_route_acks(mb_core_screen_ack);
  mb_stream_route_acks_wait(mb_core_screen_ack_wait);
}

// iOS background push prefetch (`mb_core_pushed`, replacing `ios_app.m`'s weak hook) lives in
// `src/host/apple_core.mm` (`libmbui_core.a`) so both `IOS_UI=mbui` and `IOS_UI=pion` share it.

#if TARGET_OS_IPHONE
#include <sys/utsname.h>
// The phone's model, as Android's CoreHost.java puts its maker's and model in MBUI_DEVICE_MODEL (the device's name the
// core makes: signin.mbt tell_device): its machine identifier (iPhone17,1; the simulator's the device it plays).
__attribute__((constructor)) static void device_model(void) {
  const char *sim = getenv("SIMULATOR_MODEL_IDENTIFIER");
  struct utsname u;
  if (!sim && uname(&u) != 0) return;
  setenv("MBUI_DEVICE_MODEL", sim ? sim : u.machine, 0);
}
// Whether this is the App Store's build (MBUI_STORE=appstore): no prompt then to update from TestFlight
// (updates.mbt stale_build), which is TestFlight's and a development build's alone. The App Store's receipt is
// `receipt`, TestFlight's and a development build's `sandboxReceipt`; the simulator's none. Not over one given.
__attribute__((constructor)) static void store_build(void) {
#if !TARGET_OS_SIMULATOR
  @autoreleasepool {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    NSURL *receipt = NSBundle.mainBundle.appStoreReceiptURL;
#pragma clang diagnostic pop
    if (receipt && ![receipt.lastPathComponent isEqualToString:@"sandboxReceipt"]) setenv("MBUI_STORE", "appstore", 0);
  }
#endif
}
#else
#include <SystemConfiguration/SystemConfiguration.h>
// The Mac's name as its owner knows it (系统设置 › 通用 › 关于本机: 左子健的 MacBook Air) in MBUI_DEVICE_NAME, the
// machine the core names this device by where the person's devices are listed (signin.mbt tell_device): which of their
// Macs it is. Not over one given (a scripted run's empty one: e2e/run.sh, the same wherever it is recorded).
__attribute__((constructor)) static void device_name(void) {
  CFStringRef name = SCDynamicStoreCopyComputerName(NULL, NULL);
  if (!name) return;
  char utf8[256];
  if (CFStringGetCString(name, utf8, sizeof utf8, kCFStringEncodingUTF8) && *utf8) setenv("MBUI_DEVICE_NAME", utf8, 0);
  CFRelease(name);
}
#endif

// The device's language for the app's words until the core says, and the core's when none is chosen (signin.mbt
// tell_device): MBUI_LOCALE, as Android's CoreHost.java and linux_engine.c put it, from the person's first preferred
// language (en-US, zh-Hans-CN: a BCP 47 tag); not over one given (a scripted run's own).
__attribute__((constructor)) static void device_locale(void) {
  @autoreleasepool {
    NSString *lang = NSLocale.preferredLanguages.firstObject;
    if (lang.length) setenv("MBUI_LOCALE", lang.UTF8String, 0);
  }
}
