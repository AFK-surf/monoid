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
  }
  puts("iOS bundle product environment: passed");
  return 0;
}
