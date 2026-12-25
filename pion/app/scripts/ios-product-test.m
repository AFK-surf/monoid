#import <Foundation/Foundation.h>
#include "../native/apple_product.h"
#import "../ios/share_said.h"

int main(int argc, const char **argv) {
  @autoreleasepool {
    if (argc != 2) return 1;
    unsetenv("STILLFAIL_PRODUCT");
    unsetenv("STILLFAIL_APP_CLOUD");
    unsetenv("STILLFAIL_CORE_ACCOUNT");
    NSDictionary *info = [NSDictionary dictionaryWithContentsOfFile:@(argv[1])];
    sf_product_environment(info[@"StillfailEnvironment"]);
    if (!getenv("STILLFAIL_PRODUCT") || strcmp(getenv("STILLFAIL_PRODUCT"), "monoid")) return 2;
    if (!getenv("STILLFAIL_APP_CLOUD") || strcmp(getenv("STILLFAIL_APP_CLOUD"), "https://app.monoid.build")) return 3;
    // A simulator's explicit cloud takes precedence; unrecognized or malformed settings do nothing.
    setenv("STILLFAIL_APP_CLOUD", "http://127.0.0.1:18900", 1);
    sf_product_environment(@{@"STILLFAIL_APP_CLOUD": @"https://other.example", @"STILLFAIL_CORE_ACCOUNT": @"no", @"STILLFAIL_PRODUCT": @7});
    sf_product_environment(NSNull.null);
    if (strcmp(getenv("STILLFAIL_APP_CLOUD"), "http://127.0.0.1:18900")) return 4;
    if (strcmp(getenv("STILLFAIL_PRODUCT"), "monoid") || getenv("STILLFAIL_CORE_ACCOUNT")) return 5;
  }
  // The share extension adds a shared link after the words only when they do not say it whole already.
  @autoreleasepool {
    NSString *a = @"https://example.org/a";
    if (mb_share_link_said(@"see https://example.org/abc", a)) return 6;
    if (mb_share_link_said(@"https://example.org/a/b and https://example.org/a?q=1", a)) return 7;
    if (!mb_share_link_said(@"https://example.org/a", a)) return 8;
    if (!mb_share_link_said(@"看这里https://example.org/a。", a)) return 9;
    if (!mb_share_link_said(@"(https://example.org/a).", a)) return 10;
    if (!mb_share_link_said(@"https://example.org/abc, then https://example.org/a", a)) return 11;
    if (mb_share_link_said(@"anything", @"")) return 12;
    if (mb_share_link_said(@"https://web.archive.org/web/2026/https://example.org/a", a)) return 13;
    if (mb_share_link_said(@"https://proxy.example/?next=https://example.org/a", a)) return 14;
    if (!mb_share_link_said(@"\"https://example.org/a\"", a)) return 15;
    NSURL *link = [NSURL URLWithString:a];
    // The providers answered 4, 2, then 1. The shared words still follow input order.
    NSMutableDictionary<NSNumber *, id> *parts = [NSMutableDictionary new];
    parts[@4] = @"last words";
    parts[@2] = link;
    parts[@1] = @"first words";
    if (![mb_share_text(parts) isEqualToString:@"first words\nhttps://example.org/a\nlast words"]) return 16;
    // Text that arrives late and already includes the whole URL suppresses the standalone URL.
    parts[@4] = @"details (https://example.org/a).";
    if (![mb_share_text(parts) isEqualToString:@"first words\ndetails (https://example.org/a)."]) return 17;
    // Duplicate standalone URLs collapse to one, and a longer URL sharing the same prefix does not suppress it.
    if (![mb_share_text(@{@0: @"https://example.org/archive", @1: link, @2: link})
            isEqualToString:@"https://example.org/archive\nhttps://example.org/a"]) return 18;
    if (![mb_share_text(@{}) isEqualToString:@""]) return 19;
    // The name can describe the original photo even when the shared bytes are already JPEG.
    if (!mb_share_needs_jpeg_name(@"IMG_20261225.HEIC", UTTypeJPEG) ||
        !mb_share_needs_jpeg_name(@"IMG_20261225.heif", UTTypeJPEG)) return 21;
    if (mb_share_needs_jpeg_name(@"IMG_20261225.HEIC", UTTypeHEIC) ||
        mb_share_needs_jpeg_name(@"IMG_20261225.HEIC", nil) ||
        mb_share_needs_jpeg_name(@"IMG_20261225.jpeg", UTTypeJPEG) ||
        mb_share_needs_jpeg_name(@"IMG_20261225.pdf", UTTypeJPEG)) return 22;
  }
  @autoreleasepool {
    // Keep the main queue free for the provider. Check the copy before its callback returns.
    dispatch_group_t files = dispatch_group_create();
    __block int status = 0;
    void (^check)(NSString *, NSItemProvider *, NSData *, UTType *) = ^(NSString *name, NSItemProvider *p, NSData *want, UTType *type) {
      dispatch_group_enter(files);
      mb_share_load_file(p, ^(NSURL *url, UTType *t, NSError *e) {
        NSData *got = url ? [NSData dataWithContentsOfURL:url] : nil;
        BOOL ok = want ? [got isEqualToData:want] && [t isEqual:type] : url == nil;
        dispatch_async(dispatch_get_main_queue(), ^{
          if (!ok) {
            NSLog(@"%@: got %@ (%lu bytes), expected %@ (%lu bytes), error %@", name, t, (unsigned long)got.length,
                  type, (unsigned long)want.length, e);
            status = 20;
          }
          dispatch_group_leave(files);
        });
      });
    };
    NSURL *file = [NSURL fileURLWithPath:@(argv[1])];
    NSData *bytes = [NSData dataWithContentsOfURL:file];
    UTType *plist = [UTType typeWithFilenameExtension:file.pathExtension];
    // A provider may offer the file's URL alone, or list it ahead of a copy of the document.
    NSItemProvider *only = [[NSItemProvider alloc] initWithObject:file];
    check(@"file URL alone", only, bytes, plist);
    check(@"directory URL", [[NSItemProvider alloc] initWithObject:file.URLByDeletingLastPathComponent], nil, nil);
    NSItemProvider *mixed = [[NSItemProvider alloc] initWithObject:file];
    NSData *pdf = [@"%PDF-1.7" dataUsingEncoding:NSUTF8StringEncoding];
    [mixed registerDataRepresentationForTypeIdentifier:UTTypePDF.identifier visibility:NSItemProviderRepresentationVisibilityAll
        loadHandler:^NSProgress *(void (^give)(NSData *, NSError *)) {
          give(pdf, nil);
          return nil;
        }];
    check(@"file URL before PDF", mixed, pdf, UTTypePDF);
    check(@"document alone", [[NSItemProvider alloc] initWithItem:pdf typeIdentifier:UTTypePDF.identifier], pdf, UTTypePDF);
    dispatch_group_notify(files, dispatch_get_main_queue(), ^{
      if (status == 0) puts("iOS bundle product environment and shared files: passed");
      exit(status);
    });
  }
  dispatch_main();
}
