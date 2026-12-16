// stillfail_app_icon_apple.m on macOS, its program a bundle of its own: no icons beside it, nothing offered; three
// beside it (AppIcons/<id>.jpg, as mac-app.sh puts monoid's), offered in order; one chosen put on the Dock
// (applicationIconImage: macOS's grid, the art clipped to its rounded square, the corners clear), kept, said on the
// `app_icon` channel and put on again as the app starts; the default, an unknown id and an unreadable picture.
//   clang -fobjc-arc -Wall -Wextra -Werror -fsanitize=address,undefined -framework Foundation -framework AppKit \
//     pion/app/packages/stillfail_host/native/stillfail_app_icon_apple_test.m -o app_icon_test && ./app_icon_test
#include "stillfail_app_icon_apple.m"

#include <assert.h>
#include <stdio.h>

static NSMutableArray<NSDictionary *> *g_posts;

void mb_post(const char *channel, const char *json, size_t len, const uint8_t *bytes, size_t blen) {
  (void)bytes;
  (void)blen;
  assert(strcmp(channel, "app_icon") == 0);
  NSData *d = [NSData dataWithBytes:json length:len];
  [g_posts addObject:[NSJSONSerialization JSONObjectWithData:d options:0 error:nil]];
}

static void sink(void *ctx, const char *utf8, size_t len) {
  NSMutableString *out = (__bridge NSMutableString *)ctx;
  [out appendString:[[NSString alloc] initWithBytes:utf8 length:len encoding:NSUTF8StringEncoding]];
}

static NSDictionary *state(void) {
  NSMutableString *out = [NSMutableString string];
  assert(sf_icon_said_utf8("appIcon.state", 13, sink, (__bridge void *)out) == 1);
  if (out.length == 0) return nil;
  return [NSJSONSerialization JSONObjectWithData:[out dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
}

static void set(const char *id) {
  NSUInteger before = g_posts.count;
  assert(sf_icon_tell_utf8("appIcon.set", 11, id, strlen(id)) == 1);
  for (int i = 0; i < 200 && g_posts.count == before; i++) {
    [NSRunLoop.mainRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
  }
  assert(g_posts.count == before + 1);
}

// a picture's pixel at (x, y) from its top left, as RGBA (premultiplied), drawn at 1024 into a context of known order
static void pixel(NSImage *im, int x, int y, uint8_t out[4]) {
  NSRect r = NSMakeRect(0, 0, 1024, 1024);
  CGImageRef cg = [im CGImageForProposedRect:&r context:nil hints:nil];
  assert(cg != NULL);
  static uint8_t buf[1024 * 1024 * 4];
  memset(buf, 0, sizeof buf);
  CGColorSpaceRef cs = CGColorSpaceCreateDeviceRGB();
  CGContextRef c = CGBitmapContextCreate(buf, 1024, 1024, 8, 1024 * 4, cs, (CGBitmapInfo)kCGImageAlphaPremultipliedLast);
  CGContextDrawImage(c, CGRectMake(0, 0, 1024, 1024), cg);
  CGContextRelease(c);
  CGColorSpaceRelease(cs);
  memcpy(out, buf + ((size_t)y * 1024 + (size_t)x) * 4, 4);
}

static void write_jpeg(NSString *path, NSColor *colour) {
  NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithBitmapDataPlanes:NULL pixelsWide:64 pixelsHigh:64
                                                                bitsPerSample:8 samplesPerPixel:4 hasAlpha:YES isPlanar:NO
                                                               colorSpaceName:NSDeviceRGBColorSpace bytesPerRow:0 bitsPerPixel:0];
  [NSGraphicsContext saveGraphicsState];
  NSGraphicsContext.currentContext = [NSGraphicsContext graphicsContextWithBitmapImageRep:rep];
  [colour setFill];
  NSRectFill(NSMakeRect(0, 0, 64, 64));
  [NSGraphicsContext restoreGraphicsState];
  assert([[rep representationUsingType:NSBitmapImageFileTypeJPEG properties:@{}] writeToFile:path atomically:YES]);
}

int main(void) {
  @autoreleasepool {
    g_posts = [NSMutableArray array];
    [NSApplication sharedApplication];
    [NSUserDefaults.standardUserDefaults removeObjectForKey:SFIconKept];
    NSString *dir = [NSBundle.mainBundle.resourcePath stringByAppendingPathComponent:@"AppIcons"];
    [NSFileManager.defaultManager removeItemAtPath:dir error:nil];
    assert([NSFileManager.defaultManager createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:nil error:nil]);
    write_jpeg([dir stringByAppendingPathComponent:@"02.jpg"], NSColor.blueColor);
    write_jpeg([dir stringByAppendingPathComponent:@"01.jpg"], NSColor.redColor);
    // (one named an icon that is no picture: refused as unreadable, the icon as it was)
    assert([@"not a picture" writeToFile:[dir stringByAppendingPathComponent:@"03.jpg"] atomically:YES
                                encoding:NSUTF8StringEncoding error:nil]);

    // offered in order, the default shown at first
    NSDictionary *s = state();
    assert(s != nil);
    assert([s[@"icons"] isEqual:(@[ @"01", @"02", @"03" ])]);
    assert([s[@"current"] isEqual:@""] && [s[@"way"] isEqual:@"dock"]);
    assert(sf_icon_said_utf8("speech.capabilities", 19, sink, NULL) == 0);
    assert(sf_icon_tell_utf8("speech.stop", 11, "", 0) == 0);

    // 01 chosen: on the Dock, red inside its square, clear in its corners, kept and said
    set("01");
    assert([g_posts.lastObject isEqual:(@{@"current" : @"01"})]);
    NSImage *icon = NSApp.applicationIconImage;
    assert(icon != nil);
    uint8_t px[4];
    pixel(icon, 512, 512, px);
    assert(px[0] > 200 && px[1] < 60 && px[2] < 60 && px[3] == 255);
    pixel(icon, 110, 110, px);
    assert(px[3] < 80);
    pixel(icon, 4, 4, px);
    assert(px[3] == 0);
    assert([state()[@"current"] isEqual:@"01"]);
    assert([[NSUserDefaults.standardUserDefaults stringForKey:SFIconKept] isEqual:@"01"]);

    // refused: an unreadable picture, an id it does not carry, one that is no id; the icon as it was
    set("03");
    assert([g_posts.lastObject isEqual:(@{@"current" : @"01", @"error" : @"unreadable"})]);
    set("09");
    assert([g_posts.lastObject isEqual:(@{@"current" : @"01", @"error" : @"unknown"})]);
    set("../x");
    assert([g_posts.lastObject isEqual:(@{@"current" : @"01", @"error" : @"unknown"})]);
    assert([state()[@"current"] isEqual:@"01"]);
    pixel(NSApp.applicationIconImage, 512, 512, px);
    assert(px[0] > 200 && px[2] < 60);

    // the app started again: what is kept put on before its window
    NSApp.applicationIconImage = nil;
    stillfail_host_app_icon_mac_init();
    pixel(NSApp.applicationIconImage, 512, 512, px);
    assert(px[0] > 200 && px[2] < 60);

    // 02, then the default: the bundle's own icon back, nothing kept
    set("02");
    pixel(NSApp.applicationIconImage, 512, 512, px);
    assert(px[2] > 200 && px[0] < 60);
    set("");
    assert([g_posts.lastObject isEqual:(@{@"current" : @""})]);
    assert([state()[@"current"] isEqual:@""]);
    assert([NSUserDefaults.standardUserDefaults stringForKey:SFIconKept] == nil);

    [NSFileManager.defaultManager removeItemAtPath:dir error:nil];
    printf("stillfail_app_icon_apple_test: ok\n");
  }
  return 0;
}
