// The iOS app's notification service extension ("Notify.appex" in the app's PlugIns, built by scripts/ios.sh). A push of a
// station's failure or block comes with the station's words as a code (`noticeCode`, cloud/src/push.ts `withCode`) beside
// the text the cloud made of it, and `mutable-content`: iOS gives it to this extension before it shows it, and the
// extension says the code in the person's language (notify_said.m), as the web's service worker and Android do. Only
// the body: the title is the chat's, the thread and what a tap opens stay as the cloud sent them.
//
// It starts no core, opens no SQLite and reads no share inbox: its words are its bundle's (words/<lang>.json, written by
// scripts/gen-carried.mjs), the language one small file of the app group's container (native/push_lang.h; no
// NSUserDefaults, which Apple asks a reason for), the product its Info.plist's.
// Where anything is missing or wrong it shows the cloud's text, which is always right and only maybe not in the
// person's language; and it hands the system the notification exactly once, though its time may run out.
#import <UserNotifications/UserNotifications.h>
#import <os/lock.h>
#import "notify_said.h"
#include "../../native/push_lang.h"

#ifdef SF_NOTIFY_TEST
NSString *(^sf_notify_group_hook)(NSString *key);
NSURL *(^sf_notify_group_dir_hook)(void);
NSString *(^sf_notify_device_hook)(void);
NSString *(^sf_notify_words_hook)(void);
NSString *(^sf_notify_origin_hook)(void);
void (^sf_notify_render_hook)(dispatch_block_t render);
#endif

// What the file `push-lang.json` of the directory `dir` says under `key` (the app writes it: stillfail_host_pushed_apple.m
// `push.lang`): nil where there is no directory, no file, a file past SF_PUSH_LANG_FILE_MAX bytes or not a JSON object,
// or no text of that name.
NSString *sf_notify_lang_file_value(NSURL *dir, NSString *key) {
  if (!dir) return nil;
  NSFileHandle *file = [NSFileHandle fileHandleForReadingFromURL:[dir URLByAppendingPathComponent:SF_PUSH_LANG_FILE] error:nil];
  if (!file) return nil;
  NSData *data = [file readDataUpToLength:SF_PUSH_LANG_FILE_MAX + 1 error:nil];
  [file closeAndReturnError:nil];
  if (!data || data.length > SF_PUSH_LANG_FILE_MAX) return nil;
  NSString *text = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
  id said = text ? sf_json_parse(text) : nil;
  id value = [said isKindOfClass:NSDictionary.class] ? said[key] : nil;
  return [value isKindOfClass:NSString.class] ? value : nil;
}

static NSString *sf_notify_group_value(NSString *key) {
#ifdef SF_NOTIFY_TEST
  if (sf_notify_group_hook) return sf_notify_group_hook(key);
  if (sf_notify_group_dir_hook) return sf_notify_lang_file_value(sf_notify_group_dir_hook(), key);
#endif
  id group = NSBundle.mainBundle.infoDictionary[@"InvarAppGroup"];
  if (![group isKindOfClass:NSString.class] || [group length] == 0) return nil;
  return sf_notify_lang_file_value([NSFileManager.defaultManager containerURLForSecurityApplicationGroupIdentifier:group], key);
}

// The cloud's origin as the app's own run says it (its environment first, else what its signed metadata says, else
// still.fail's). It reads and never sets: setenv is not safe beside another thread's getenv, and pushes run in turn
// on threads of the system's.
static NSString *sf_notify_origin(void) {
#ifdef SF_NOTIFY_TEST
  if (sf_notify_origin_hook) return sf_notify_origin_hook();
#endif
  const char *cloud = getenv("STILLFAIL_APP_CLOUD");
  if (cloud && *cloud) return @(cloud);
  id env = NSBundle.mainBundle.infoDictionary[@"StillfailEnvironment"];
  id value = [env isKindOfClass:NSDictionary.class] ? env[@"STILLFAIL_APP_CLOUD"] : nil;
  return [value isKindOfClass:NSString.class] && [value length] > 0 ? value : @"https://app.still.fail";
}

NSString *sf_notify_render(NSDictionary *userInfo) {
  id kind = userInfo[@"kind"], code = userInfo[@"noticeCode"];
  if (![kind isKindOfClass:NSString.class] || ![code isKindOfClass:NSString.class] || [code length] == 0) return nil;
  if (![kind isEqualToString:@"block"] && ![kind isEqualToString:@"failed"]) return nil;
  id pushed = userInfo[@"lang"];
  NSString *device = NSLocale.preferredLanguages.firstObject;
  NSString *dir = [NSBundle.mainBundle.bundlePath stringByAppendingPathComponent:@"words"];
#ifdef SF_NOTIFY_TEST
  if (sf_notify_device_hook) device = sf_notify_device_hook();
  if (sf_notify_words_hook) dir = sf_notify_words_hook();
#endif
  NSString *lang = sf_notify_lang(sf_notify_group_value(SF_PUSH_LANGUAGE_KEY), [pushed isKindOfClass:NSString.class] ? pushed : nil, device);
  NSDictionary *words = sf_push_words_load(dir, lang);
  if (!words) return nil;
  return sf_push_body(kind, code, words, lang, sf_notify_origin());
}

// What the system is given, once: the first answer is the one given, whichever comes (the rendering's end or the
// system's time running out). It holds the notification as it came, so the time running out hands that over from
// whatever thread, with nothing else of the service read.
@interface SFOnce : NSObject
- (instancetype)initWithHandler:(void (^)(UNNotificationContent *))handler fallback:(UNNotificationContent *)fallback;
- (void)deliver:(UNNotificationContent *)content;
- (void)expire;
@end

@implementation SFOnce {
  os_unfair_lock _lock;
  void (^_handler)(UNNotificationContent *);
  UNNotificationContent *_fallback;
}
- (instancetype)initWithHandler:(void (^)(UNNotificationContent *))handler fallback:(UNNotificationContent *)fallback {
  if ((self = [super init])) {
    _lock = OS_UNFAIR_LOCK_INIT;
    _handler = [handler copy];
    _fallback = fallback;
  }
  return self;
}
- (void)deliver:(UNNotificationContent *)content {
  os_unfair_lock_lock(&_lock);
  void (^handler)(UNNotificationContent *) = _handler;
  _handler = nil;
  os_unfair_lock_unlock(&_lock);
  if (handler) handler(content);
}
// The time is up: what came, as it came.
- (void)expire {
  [self deliver:_fallback];
}
@end

@interface SFNotifyService : UNNotificationServiceExtension
@end

@implementation SFNotifyService {
  // (set once, before anything renders, under the lock: the system may call `serviceExtensionTimeWillExpire` from
  // another thread, and what it then reads is what the first call built)
  os_unfair_lock _lock;
  SFOnce *_once;
}
- (instancetype)init {
  if ((self = [super init])) _lock = OS_UNFAIR_LOCK_INIT;
  return self;
}
- (void)didReceiveNotificationRequest:(UNNotificationRequest *)request withContentHandler:(void (^)(UNNotificationContent *))handler {
  UNNotificationContent *original = request.content;
  SFOnce *once = [[SFOnce alloc] initWithHandler:handler fallback:original];
  os_unfair_lock_lock(&_lock);
  _once = once;
  os_unfair_lock_unlock(&_lock);
  dispatch_block_t render = ^{
    UNMutableNotificationContent *best = [original mutableCopy];
    @try {
      NSString *body = sf_notify_render(original.userInfo);
      if (body.length > 0) best.body = body;
    } @catch (NSException *e) {
      NSLog(@"notify: %@", e.name);
    }
    [once deliver:best];
  };
#ifdef SF_NOTIFY_TEST
  if (sf_notify_render_hook) {
    sf_notify_render_hook(render);
    return;
  }
#endif
  render();
}

- (void)serviceExtensionTimeWillExpire {
  os_unfair_lock_lock(&_lock);
  SFOnce *once = _once;
  os_unfair_lock_unlock(&_lock);
  [once expire];
}
@end
