// The app's icon on Apple's systems: the native half of sfbase's app_icon_choice.pion (app_icon_calls_utf8.h), offered
// only where the build carries monoid's icons (mac-app.sh and ios.sh put them in monoid's apps alone).
//
// macOS (`way: dock`): the icons are the app's `Contents/Resources/AppIcons/NN.jpg` (each a full-bleed square), drawn on
// macOS's icon grid (the rounded square 100 to 924 of 1024, its corners 185, Apple's template's shadow under it:
// mac-icon.swift's) and set as `NSApp.applicationIconImage`, which the Dock, the app switcher and the about panel show
// while the app runs; the bundle and its signature are never touched, so a Dock keeps the app's own icon while it is
// not running. The one chosen is kept in the app's defaults (`StillfailAppIcon`) and set again as the app starts
// (`stillfail_host_app_icon_mac_init`, before its first window).
//
// iOS (`way: home`): the icons are the asset catalog's alternates (`AppIcon01` to `AppIcon10`, `CFBundleAlternateIcons`:
// ios.sh), set by `setAlternateIconName`, which the system keeps and says once to the person; its completion's error is
// said as a refusal. `alternateIconName` is UIKit's, read on the main thread: what it says is kept in the defaults too,
// read from any thread, and set right from the system's own as the app starts.
//
// What it made of a change is posted on the `app_icon` channel: `{current}`, with `error` where it was refused (the icon
// as it was).

#import <Foundation/Foundation.h>
#include <TargetConditionals.h>
#if TARGET_OS_IPHONE
#import <UIKit/UIKit.h>
#else
#import <AppKit/AppKit.h>
#endif

#include "app_icon_calls_utf8.h"

extern void mb_post(const char *channel, const char *json, size_t len, const uint8_t *bytes, size_t blen);

static NSString *const SFIconKept = @"StillfailAppIcon";

// the icons the build put in, in their order (their ids sorted): what is offered, however many
static NSArray<NSString *> *sf_icon_ids(void) {
  static NSArray<NSString *> *ids;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    NSMutableArray<NSString *> *out = [NSMutableArray array];
#if TARGET_OS_IPHONE
    NSDictionary *alts = NSBundle.mainBundle.infoDictionary[@"CFBundleIcons"][@"CFBundleAlternateIcons"];
    if ([alts isKindOfClass:NSDictionary.class]) {
      for (NSString *name in alts) {
        if ([name hasPrefix:@"AppIcon"] && name.length > 7) [out addObject:[name substringFromIndex:7]];
      }
    }
#else
    for (NSString *path in [NSBundle.mainBundle pathsForResourcesOfType:@"jpg" inDirectory:@"AppIcons"]) {
      [out addObject:path.lastPathComponent.stringByDeletingPathExtension];
    }
#endif
    ids = [out sortedArrayUsingSelector:@selector(compare:)];
  });
  return ids;
}

static NSString *sf_icon_kept(void) {
  NSString *id = [NSUserDefaults.standardUserDefaults stringForKey:SFIconKept] ?: @"";
  return [sf_icon_ids() containsObject:id] ? id : @"";
}

static void sf_icon_keep(NSString *id) {
  if (id.length == 0) [NSUserDefaults.standardUserDefaults removeObjectForKey:SFIconKept];
  else [NSUserDefaults.standardUserDefaults setObject:id forKey:SFIconKept];
}

static void sf_icon_post(NSString *current, NSString *error) {
  NSMutableDictionary *said = [NSMutableDictionary dictionaryWithObject:current forKey:@"current"];
  if (error.length > 0) said[@"error"] = error;
  NSData *json = [NSJSONSerialization dataWithJSONObject:said options:0 error:nil];
  if (json.length > 0) mb_post("app_icon", json.bytes, json.length, NULL, 0);
}

#if !TARGET_OS_IPHONE
// `id`'s icon on macOS's grid at 1024 pixels (nil: the default's, or one that cannot be read)
static NSImage *sf_icon_image(NSString *id) {
  if (id.length == 0) return nil;
  NSString *path = [NSBundle.mainBundle pathForResource:id ofType:@"jpg" inDirectory:@"AppIcons"];
  NSImage *art = path ? [[NSImage alloc] initWithContentsOfFile:path] : nil;
  if (art == nil || !art.isValid) return nil;
  NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithBitmapDataPlanes:NULL pixelsWide:1024 pixelsHigh:1024
                                                                bitsPerSample:8 samplesPerPixel:4 hasAlpha:YES isPlanar:NO
                                                               colorSpaceName:NSDeviceRGBColorSpace bytesPerRow:0 bitsPerPixel:0];
  if (rep == nil) return nil;
  [NSGraphicsContext saveGraphicsState];
  NSGraphicsContext.currentContext = [NSGraphicsContext graphicsContextWithBitmapImageRep:rep];
  NSGraphicsContext.currentContext.imageInterpolation = NSImageInterpolationHigh;
  NSRect square = NSMakeRect(100, 100, 824, 824);
  NSBezierPath *shape = [NSBezierPath bezierPathWithRoundedRect:square xRadius:185 yRadius:185];
  // (Apple's template's shadow under it, as mac-icon.swift draws the app's own)
  [NSGraphicsContext saveGraphicsState];
  NSShadow *shadow = [NSShadow new];
  shadow.shadowOffset = NSMakeSize(0, -10);
  shadow.shadowBlurRadius = 24;
  shadow.shadowColor = [NSColor colorWithWhite:0 alpha:0.28];
  [shadow set];
  [NSColor.blackColor setFill];
  [shape fill];
  [NSGraphicsContext restoreGraphicsState];
  [shape addClip];
  [art drawInRect:square fromRect:NSZeroRect operation:NSCompositingOperationCopy fraction:1];
  [NSGraphicsContext restoreGraphicsState];
  NSImage *icon = [[NSImage alloc] initWithSize:NSMakeSize(1024, 1024)];
  [icon addRepresentation:rep];
  return icon;
}

// `id`'s icon put on the Dock (the default's: nil, the bundle's own); whether it could be
static BOOL sf_icon_show(NSString *id) {
  if (id.length == 0) {
    NSApp.applicationIconImage = nil;
    return YES;
  }
  NSImage *icon = sf_icon_image(id);
  if (icon == nil) return NO;
  NSApp.applicationIconImage = icon;
  return YES;
}

void stillfail_host_app_icon_mac_init(void) {
  if (sf_icon_ids().count == 0) return;
  NSString *id = sf_icon_kept();
  if (id.length == 0) return;
  void (^put)(void) = ^{
    [NSApplication sharedApplication];
    if (!sf_icon_show(id)) sf_icon_keep(@"");
  };
  if (NSThread.isMainThread) put();
  else dispatch_async(dispatch_get_main_queue(), put);
}
#else
void stillfail_host_app_icon_ios_init(void) {
  if (sf_icon_ids().count == 0) return;
  // (the system's word, which it keeps: the defaults set right from it, said where they were not)
  dispatch_async(dispatch_get_main_queue(), ^{
    NSString *name = UIApplication.sharedApplication.alternateIconName ?: @"";
    NSString *id = [name hasPrefix:@"AppIcon"] ? [name substringFromIndex:7] : @"";
    if (![sf_icon_ids() containsObject:id]) id = @"";
    if (![id isEqualToString:sf_icon_kept()]) {
      sf_icon_keep(id);
      sf_icon_post(id, nil);
    }
  });
}
#endif

int sf_icon_said_utf8(const char *name, size_t name_len, sf_icon_sink_fn reply, void *reply_ctx) {
  if (!sf_icon_name_is(name, name_len, "appIcon.state")) return 0;
  @autoreleasepool {
    NSArray<NSString *> *ids = sf_icon_ids();
    if (ids.count == 0) return 1;
    NSString *bundle = NSBundle.mainBundle.bundleIdentifier ?: @"";
    NSDictionary *said = @{
      @"icons" : ids,
      @"current" : sf_icon_kept(),
#if TARGET_OS_IPHONE
      @"way" : @"home",
#else
      @"way" : @"dock",
#endif
      @"face" : [bundle hasSuffix:@".beta"] ? @"beta" : @"stable",
    };
    NSData *json = [NSJSONSerialization dataWithJSONObject:said options:0 error:nil];
    if (reply && json.length > 0) reply(reply_ctx, json.bytes, json.length);
  }
  return 1;
}

int sf_icon_tell_utf8(const char *name, size_t name_len, const char *arg, size_t arg_len) {
  if (!sf_icon_name_is(name, name_len, "appIcon.set")) return 0;
  @autoreleasepool {
    NSString *before = sf_icon_kept();
    if (!sf_icon_id_ok(arg, arg_len)) {
      sf_icon_post(before, @"unknown");
      return 1;
    }
    NSString *id = [[NSString alloc] initWithBytes:arg length:arg_len encoding:NSUTF8StringEncoding] ?: @"";
    if (id.length > 0 && ![sf_icon_ids() containsObject:id]) {
      sf_icon_post(before, @"unknown");
      return 1;
    }
    dispatch_async(dispatch_get_main_queue(), ^{
#if TARGET_OS_IPHONE
      UIApplication *app = UIApplication.sharedApplication;
      if (!app.supportsAlternateIcons) {
        sf_icon_post(before, @"unsupported");
        return;
      }
      [app setAlternateIconName:(id.length == 0 ? nil : [@"AppIcon" stringByAppendingString:id])
              completionHandler:^(NSError *error) {
                dispatch_async(dispatch_get_main_queue(), ^{
                  if (error != nil) {
                    sf_icon_post(sf_icon_kept(), error.localizedDescription ?: @"failed");
                    return;
                  }
                  sf_icon_keep(id);
                  sf_icon_post(id, nil);
                });
              }];
#else
      if (!sf_icon_show(id)) {
        sf_icon_post(before, @"unreadable");
        return;
      }
      sf_icon_keep(id);
      sf_icon_post(id, nil);
#endif
    });
  }
  return 1;
}
