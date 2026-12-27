// What the share extension (ios_share.m) decides of what is shared, apart from UIKit so a Mac can test it
// (pion/app/scripts/ios-product-test.sh).
#import "share_said.h"

// A provider can supply a compatible JPEG under the original photo's HEIC name.
BOOL mb_share_needs_jpeg_name(NSString *name, UTType *encoded) {
  if (![encoded isEqual:UTTypeJPEG]) return NO;
  NSString *ext = name.pathExtension.lowercaseString;
  return [ext isEqualToString:@"heic"] || [ext isEqualToString:@"heif"];
}

void mb_share_load_file(NSItemProvider *p, void (^loaded)(NSURL *, UTType *, NSError *)) {
  // A file representation of public.file-url or public.url holds the address as text. Take the
  // provider's first document representation instead, while its temporary copy still exists.
  NSArray<NSString *> *types = p.registeredTypeIdentifiers;
  if (!types.count) types = @[UTTypeData.identifier];
  for (NSString *type in types) {
    UTType *t = [UTType typeWithIdentifier:type];
    if ([t conformsToType:UTTypeURL]) continue;
    [p loadFileRepresentationForTypeIdentifier:type completionHandler:^(NSURL *url, NSError *e) {
      loaded(url, t, e);
    }];
    return;
  }
  // With just a file URL, copy the file it names while the provider grants access.
  [p loadItemForTypeIdentifier:UTTypeFileURL.identifier options:nil completionHandler:^(NSURL *url, NSError *e) {
    if (![url isKindOfClass:NSURL.class] || !url.isFileURL) {
      loaded(nil, nil, e);
      return;
    }
    BOOL scoped = [url startAccessingSecurityScopedResource];
    NSNumber *regular = nil;
    NSError *error = nil;
    [url getResourceValue:&regular forKey:NSURLIsRegularFileKey error:&error];
    loaded(regular.boolValue ? url : nil, [UTType typeWithFilenameExtension:url.pathExtension], error);
    if (scoped) [url stopAccessingSecurityScopedResource];
  }];
}

// Whether `text` already says the link `url` whole (web/src/app/share.ts linkSaid): followed by its end, a sentence's
// stops or closing marks then a character no link has, and not just after what goes on a link before it (an opening
// bracket or quote may be): never part of a longer link (`https://example.org/a` is not said by
// `https://example.org/abc`, nor by `https://web.archive.org/web/2026/https://example.org/a`).
BOOL mb_share_link_said(NSString *text, NSString *url) {
  if (!url.length) return NO;
  static NSRegularExpression *ends;
  static NSCharacterSet *before;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    before = [NSCharacterSet characterSetWithCharactersInString:
                                 @"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~:/?#[]@!$&*+,;=%"];
    ends = [NSRegularExpression regularExpressionWithPattern:@"^[.,;:!?'\")\\]}>]*(?:[^A-Za-z0-9\\-._~:/?#\\[\\]@!$&'()*+,;=%]|$)" options:0 error:nil];
  });
  NSRange from = NSMakeRange(0, text.length);
  for (;;) {
    NSRange at = [text rangeOfString:url options:NSLiteralSearch range:from];
    if (at.location == NSNotFound) return NO;
    NSUInteger after = NSMaxRange(at);
    BOOL starts = at.location == 0 || ![before characterIsMember:[text characterAtIndex:at.location - 1]];
    if (starts && [ends firstMatchInString:text options:NSMatchingAnchored range:NSMakeRange(after, text.length - after)]) return YES;
    from = NSMakeRange(at.location + 1, text.length - at.location - 1);
  }
}

// The native providers can answer in any order. Keep the input order and let a
// link in the shared words count even if its text provider answered last.
NSString *mb_share_text(NSDictionary<NSNumber *, id> *parts) {
  NSArray<NSNumber *> *keys = [parts.allKeys sortedArrayUsingSelector:@selector(compare:)];
  NSMutableArray<NSString *> *prose = [NSMutableArray new];
  for (NSNumber *key in keys) {
    id part = [parts objectForKey:key];
    if ([part isKindOfClass:NSString.class]) [prose addObject:part];
  }
  NSString *words = [prose componentsJoinedByString:@"\n"];
  NSMutableSet<NSString *> *links = [NSMutableSet new];
  NSMutableArray<NSString *> *ordered = [NSMutableArray new];
  for (NSNumber *key in keys) {
    id part = [parts objectForKey:key];
    if ([part isKindOfClass:NSString.class]) {
      [ordered addObject:part];
    } else if ([part isKindOfClass:NSURL.class]) {
      NSString *url = [(NSURL *)part absoluteString];
      if (url.length && ![links containsObject:url] && !mb_share_link_said(words, url)) {
        [links addObject:url];
        [ordered addObject:url];
      }
    }
  }
  return [ordered componentsJoinedByString:@"\n"];
}
